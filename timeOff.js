'use strict';
// Time off (owner 2026-12-27; dryops repo supabase/add_time_off.sql + lib/timeOff.ts).
//
// The app writes through an RPC, then calls POST /time-off/:id/notify and this
// module tells the other side:
//   * pending, called by the person           → the owners who can approve it
//   * approved / denied, called by the owner  → the person
//   * approved time off cancelled             → the person, or the owners when
//                                               the person cancelled it
// People with no phone registered get an email instead. Each side is told once
// (the *_notified_at columns are claimed before sending).

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function first(name) { return String(name || '').trim().split(/\s+/)[0] || ''; }

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** "Mon, Dec 28" from a date column (no time zone involved). */
function day(iso) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${DAYS[dt.getUTCDay()]}, ${MONTHS[m - 1]} ${d}`;
}

function clock(min) {
  const h = Math.floor(min / 60) % 24;
  const m = min % 60;
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`;
}

/** "Mon, Dec 28" · "Mon, Dec 28 – Fri, Jan 1" · "Mon, Dec 28, 1pm–5pm" */
function whenText(r) {
  if (r.start_min != null && r.end_min != null) return `${day(r.start_date)}, ${clock(r.start_min)}–${clock(r.end_min)}`;
  return r.start_date === r.end_date ? day(r.start_date) : `${day(r.start_date)} – ${day(r.end_date)}`;
}

/** Who to tell now, or why nothing is sent. Pure. */
function notifyPlan(r, actorId) {
  if (!r) return { send: false, reason: 'not_found' };
  const me = String(actorId || '');
  const person = String(r.profile_id);
  if (r.status === 'pending') {
    if (person !== me) return { send: false, reason: 'not_requester' };
    if (r.request_notified_at) return { send: false, reason: 'already_sent' };
    return { send: true, side: 'request', to: 'approvers', claim: 'request_notified_at' };
  }
  if (r.status === 'approved' || r.status === 'denied') {
    if (String(r.decided_by || '') !== me) return { send: false, reason: 'not_decider' };
    if (person === me) return { send: false, reason: 'self' };
    if (r.decision_notified_at) return { send: false, reason: 'already_sent' };
    return { send: true, side: 'decision', to: person, claim: 'decision_notified_at' };
  }
  if (r.status === 'cancelled') {
    if (String(r.cancelled_by || '') !== me) return { send: false, reason: 'not_canceller' };
    // Taken back before anyone answered, or an owner's own: nobody was counting on it.
    if (!r.decided_at || (person === me && String(r.decided_by || '') === me)) return { send: false, reason: 'nobody_to_tell' };
    if (r.cancel_notified_at) return { send: false, reason: 'already_sent' };
    return { send: true, side: 'cancelled', to: person === me ? 'approvers' : person, claim: 'cancel_notified_at' };
  }
  return { send: false, reason: String(r.status) };
}

function message(r, plan, names) {
  const when = whenText(r);
  const data = { url: `/schedule?timeoff=${r.id}`, request_id: r.id };
  if (plan.side === 'request') {
    return {
      title: `${first(names.person) || 'Someone'} asks for time off`,
      body: [when, r.reason ? `Reason: ${clip(r.reason, 160)}` : ''].filter(Boolean).join('\n'),
      data: { kind: 'time_off_request', ...data },
    };
  }
  const who = first(names.actor) || 'An owner';
  if (plan.side === 'decision') {
    return {
      title: r.status === 'approved' ? 'Your time off is approved' : 'Your time off was not approved',
      body: [when, r.decision_note ? `${who}: “${clip(r.decision_note, 160)}”` : `Answered by ${who}`].join('\n'),
      data: { kind: 'time_off_decision', ...data },
    };
  }
  return {
    title: plan.to === 'approvers' ? `${first(names.person) || 'Someone'} cancelled their time off` : `${who} cancelled your time off`,
    body: `${when}\n${plan.to === 'approvers' ? 'They are' : 'You are'} available on the schedule again.`,
    data: { kind: 'time_off_cancelled', ...data },
  };
}

function emailHtml(msg, link, escapeHtml) {
  const lines = String(msg.body).split('\n').map((l) => `<p style="margin:0 0 8px;font-size:15px;line-height:22px;color:#0F172A">${escapeHtml(l)}</p>`).join('');
  return `<!doctype html><html><body style="margin:0;background:#F1F5F9;font-family:-apple-system,Segoe UI,Roboto,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:12px"><tr><td style="padding:24px">
<p style="margin:0 0 14px;font-size:18px;font-weight:700;color:#0F172A">${escapeHtml(msg.title)}</p>
${lines}
<p style="margin:18px 0 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#1D6FB8;color:#fff;text-decoration:none;font-weight:700;padding:12px 18px;border-radius:10px">Open in DryOps</a></p>
</td></tr></table></td></tr></table></body></html>`;
}

function mount(app, deps) {
  const { requireAuth, sbGet, sbPatch, push, sendEmail, escapeHtml, UUID_RE, WEB_APP_URL, SUPABASE_URL, SUPABASE_SERVICE_KEY, log = console } = deps;
  const enc = encodeURIComponent;
  const headers = { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` };

  async function emailOf(profileId) {
    try {
      const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${enc(profileId)}`, { headers });
      if (!r.ok) return null;
      const u = await r.json().catch(() => null);
      return (u && u.email) || null;
    } catch { return null; }
  }

  async function approversOf(id) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/time_off_approver_ids`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_id: id }),
    });
    if (!r.ok) throw new Error(`time_off_approver_ids ${r.status}`);
    return ((await r.json()) || []).map(String);
  }

  async function nameOf(id) {
    if (!id) return '';
    const p = ((await sbGet(`profiles?id=eq.${enc(id)}&select=full_name`)) || [])[0];
    return (p && p.full_name) || '';
  }

  app.post('/time-off/:id/notify', requireAuth, async (req, res) => {
    const id = String(req.params.id || '');
    if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Bad id' });
    try {
      const r = ((await sbGet(`time_off_requests?id=eq.${enc(id)}&select=*`)) || [])[0] || null;
      const plan = notifyPlan(r, req.userId);
      if (!plan.send) return res.json({ sent: false, reason: plan.reason });

      const ids = (plan.to === 'approvers' ? await approversOf(id) : [plan.to]).filter((x) => x !== String(req.userId));
      if (!ids.length) return res.json({ sent: false, reason: 'nobody_to_tell' });

      // Claim the side first so two taps never send twice.
      const claimed = await sbPatch('time_off_requests', `id=eq.${enc(id)}&${plan.claim}=is.null`, { [plan.claim]: new Date().toISOString() });
      if (!Array.isArray(claimed) || !claimed.length) return res.json({ sent: false, reason: 'already_sent' });

      const msg = message(r, plan, { person: await nameOf(r.profile_id), actor: await nameOf(req.userId) });
      const link = `${String(WEB_APP_URL || 'https://dryops.app').replace(/\/$/, '')}${msg.data.url}`;
      // Each person on their own: one owner with a phone must not hide the request from one without.
      const out = await Promise.all(ids.map(async (to) => {
        if ((await push.toProfiles([to], msg, msg.data.kind)) > 0) return 'push';
        const address = await emailOf(to);
        if (!address) return null;
        const mail = await sendEmail(address, msg.title, emailHtml(msg, link, escapeHtml));
        return mail && mail.ok ? 'email' : null;
      }));
      return res.json({ sent: out.some(Boolean), push: out.filter((x) => x === 'push').length, email: out.filter((x) => x === 'email').length });
    } catch (e) {
      log.warn('[time-off] notify', id, e.message);
      return res.status(500).json({ error: 'Could not send the notification' });
    }
  });
}

module.exports = mount;
module.exports.whenText = whenText;
module.exports.notifyPlan = notifyPlan;
module.exports.message = message;
