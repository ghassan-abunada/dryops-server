'use strict';
// ── Arrive / leave at job sites ──────────────────────────────────────────────
// A technician's phone fences the day's scheduled jobs and reports "entered" /
// "left" even with the app closed (app: lib/arrivals/*). Tables:
// supabase/add_visit_arrivals.sql in the app repo.
//
//   POST /arrivals/device    (signed in) → { token }   the phone's reporting key
//   POST /arrivals/events    (no login)  { token, events: [{ visit_id, event, at }] }
//   GET  /visits/:id/arrivals (signed in) who arrived and left, for the visit sheet
//
// A phone in the background cannot refresh its sign-in, so it reports with its
// own key. The key can do exactly one thing: say that ITS owner entered or left
// the fence of a visit that person is assigned to, within a day of the visit.
// The server decides whether to believe the time (judgeEvent) and stamps its
// own clock on anything that feeds commissions.

const crypto = require('crypto');
const { makeRateLimiter } = require('./homeowner');

const FENCE_RADIUS_M = 150;
const MAX_AGE_MS = 18 * 3600e3;      // older than this is ignored
const LATE_MS = 10 * 60e3;           // reported this long after the fact = "late"
const LIVE_MS = 5 * 60e3;            // only a live arrival may feed commissions
const FUTURE_SLACK_MS = 2 * 60e3;
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

// Should this report be recorded, and with what time? Pure.
// visit: { status, scheduled_date, assigned_to_ids, job_id }
function judgeEvent({ event, at, visit, profileId, now = Date.now() }) {
  if (event !== 'enter' && event !== 'exit') return { ok: false, reason: 'bad_event' };
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return { ok: false, reason: 'bad_time' };
  if (t - now > FUTURE_SLACK_MS) return { ok: false, reason: 'future' };
  if (now - t > MAX_AGE_MS) return { ok: false, reason: 'too_old' };
  if (!visit) return { ok: false, reason: 'no_visit' };
  if (visit.status === 'cancelled') return { ok: false, reason: 'cancelled' };
  if (!(visit.assigned_to_ids || []).map(String).includes(String(profileId))) return { ok: false, reason: 'not_assigned' };
  // The visit's day, give or take one (a late evening job, a time zone edge).
  const day = Date.parse(`${visit.scheduled_date}T12:00:00Z`);
  if (!Number.isFinite(day) || Math.abs(t - day) > 36 * 3600e3) return { ok: false, reason: 'wrong_day' };
  return { ok: true, at: new Date(Math.min(t, now)).toISOString(), late: now - t > LATE_MS, live: now - t <= LIVE_MS };
}

// What the row becomes: the FIRST arrival and the LAST leave are kept.
function mergeArrival(row, event, at) {
  const out = { arrived_at: (row && row.arrived_at) || null, left_at: (row && row.left_at) || null };
  if (event === 'enter') {
    if (!out.arrived_at || Date.parse(at) < Date.parse(out.arrived_at)) out.arrived_at = at;
  } else if (!out.left_at || Date.parse(at) > Date.parse(out.left_at)) {
    // A leave with no arrival on record still counts; a leave before the arrival does not.
    if (!out.arrived_at || Date.parse(at) >= Date.parse(out.arrived_at)) out.left_at = at;
  }
  return out;
}

module.exports = function mountArrivals(app, deps) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY, requireAuth, sbGet, sbInsert, sbPatch } = deps;
  const limiter = makeRateLimiter({ limit: 120, windowMs: 10 * 60 * 1000 });
  const headers = { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' };

  app.post('/arrivals/device', requireAuth, async (req, res) => {
    try {
      const token = crypto.randomBytes(32).toString('base64url');
      await sbInsert('arrival_devices', { token_hash: hashToken(token), profile_id: req.userId, platform: String((req.body && req.body.platform) || '').slice(0, 20) || null });
      res.json({ token, radius_m: FENCE_RADIUS_M });
    } catch (err) {
      console.error('[arrivals] device', err.message);
      res.status(500).json({ error: 'Could not set up arrival reporting.' });
    }
  });

  // A commission rep's live arrival also stamps job_arrivals, with the server's clock.
  async function stampCommission(profileId, visit) {
    const reps = await sbGet(`commission_reps?profile_id=eq.${profileId}&select=rep_name`);
    const rep = reps && reps[0];
    if (!rep || !isUuid(visit.job_id)) return;
    const jobs = await sbGet(`jobs?id=eq.${visit.job_id}&select=id,record_type,sales_rep,sales_rep_profile_id,jn_created,created_at,lat,lng`);
    const j = jobs && jobs[0];
    if (!j || j.record_type !== 'Mitigation' || j.lat == null || j.lng == null) return;
    const mine = (j.sales_rep && j.sales_rep === rep.rep_name) || (!j.sales_rep && String(j.sales_rep_profile_id || '') === String(profileId));
    const created = Date.parse(j.jn_created || j.created_at);
    if (!mine || !Number.isFinite(created) || Date.now() - created > 4 * 86400e3) return;
    await fetch(`${SUPABASE_URL}/rest/v1/job_arrivals?on_conflict=job_id,profile_id`, {
      method: 'POST', headers: { ...headers, Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({ job_id: j.id, profile_id: profileId, lat: j.lat, lng: j.lng, accuracy_m: FENCE_RADIUS_M, distance_m: FENCE_RADIUS_M }),
    });
  }

  app.post('/arrivals/events', async (req, res) => {
    const token = String((req.body && req.body.token) || '');
    const events = Array.isArray(req.body && req.body.events) ? req.body.events.slice(0, 40) : [];
    if (token.length < 20 || !events.length) return res.status(400).json({ error: 'Nothing to record' });
    const key = hashToken(token);
    if (!limiter.hit(key)) return res.status(429).json({ error: 'Too many reports' });
    try {
      const devs = await sbGet(`arrival_devices?token_hash=eq.${key}&revoked_at=is.null&select=profile_id`);
      const profileId = devs && devs[0] && devs[0].profile_id;
      if (!profileId) return res.status(401).json({ error: 'Unknown device' });
      const ids = [...new Set(events.map(e => e && e.visit_id).filter(isUuid))];
      const visits = ids.length ? (await sbGet(`inspections?id=in.(${ids.join(',')})&select=id,job_id,status,scheduled_date,assigned_to_ids,location_id`)) || [] : [];
      const byId = new Map(visits.map(v => [v.id, v]));
      const results = [];
      // Oldest first, so an enter and exit sent together land in order.
      for (const e of events.slice().sort((a, b) => Date.parse(a && a.at) - Date.parse(b && b.at))) {
        const visit = byId.get(e && e.visit_id);
        const verdict = judgeEvent({ event: e && e.event, at: e && e.at, visit, profileId });
        if (!verdict.ok) { results.push({ visit_id: (e && e.visit_id) || null, ok: false, reason: verdict.reason }); continue; }
        const rows = await sbGet(`visit_arrivals?visit_id=eq.${visit.id}&profile_id=eq.${profileId}&select=id,arrived_at,left_at`);
        const row = rows && rows[0];
        const next = mergeArrival(row, e.event, verdict.at);
        if (row) await sbPatch('visit_arrivals', `id=eq.${row.id}`, { ...next, updated_at: new Date().toISOString(), ...(verdict.late ? { reported_late: true } : {}) });
        else await sbInsert('visit_arrivals', { visit_id: visit.id, job_id: visit.job_id || null, profile_id: profileId, location_id: visit.location_id || null, ...next, reported_late: verdict.late });
        if (e.event === 'enter' && verdict.live) await stampCommission(profileId, visit).catch(err => console.error('[arrivals] commission', err.message));
        results.push({ visit_id: visit.id, ok: true });
      }
      sbPatch('arrival_devices', `token_hash=eq.${key}`, { last_seen_at: new Date().toISOString() }).catch(() => {});
      // 200 even when some were refused: the phone must not keep resending them.
      res.json({ results });
    } catch (err) {
      console.error('[arrivals] events', err.message);
      res.status(500).json({ error: 'Could not record that.' });
    }
  });

  app.get('/visits/:id/arrivals', requireAuth, async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Not found' });
      // Read as the caller (their token), so the table's own rules decide what they see.
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const r = await fetch(`${SUPABASE_URL}/rest/v1/visit_arrivals?visit_id=eq.${req.params.id}&select=profile_id,arrived_at,left_at,reported_late`, { headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` } });
      const rows = r.ok ? await r.json() : [];
      const ids = [...new Set(rows.map(x => x.profile_id))];
      const names = ids.length ? (await sbGet(`profiles?select=id,full_name&id=in.(${ids.join(',')})`)) || [] : [];
      const by = new Map(names.map(n => [n.id, n.full_name]));
      res.json({ arrivals: rows.map(x => ({ ...x, name: by.get(x.profile_id) || 'Unknown' })) });
    } catch (err) {
      console.error('[arrivals] read', err.message);
      res.status(500).json({ error: 'Could not load arrivals.' });
    }
  });
};

module.exports.judgeEvent = judgeEvent;
module.exports.mergeArrival = mergeArrival;
module.exports.hashToken = hashToken;
module.exports.FENCE_RADIUS_M = FENCE_RADIUS_M;
