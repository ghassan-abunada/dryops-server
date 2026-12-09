// TV wall-board: a no-login page for an office TV (GET /board/<token>).
//
// One board = one board_links row (app repo: supabase/add_tv_board.sql): a token,
// the locations it shows and a little config (office pin, standing demo teams,
// which base map). The token is the only credential, as with tech and route
// links. Everything is read-only.
//
//   GET /board/:token              the page (boardPage.html)
//   GET /board/:token/data         everything the page draws, as JSON
//   GET /board/:token/photo/:jnid  one of today's JobNimbus photos, shrunk for the TV (?l=1: the large copy)
//   GET /board/:token/logo/:locId  a location's logo with its transparent margin trimmed
//
// Sources: stats = board_location_stats (the Executive dashboard's own function),
// schedule = today's visits, job board + map = live Mitigation jobs, photos =
// JobNimbus files on the board's open jobs since local midnight (crews shoot in
// JobNimbus, not DryOps). Each section is cached for a short time so a wall of
// TVs costs the same as one.

const fs = require('fs');
const path = require('path');

// ── Pure helpers ─────────────────────────────────────────────────────────────

const BRANDS = [
  [/^24 Hour Flood Pros/i, '24', '24'],
  [/^One Stop Restoration/i, 'One Stop', 'OSR'],
  [/^A1 Restoration/i, 'A1', 'A1'],
  [/^Texas Water and Fire/i, 'TXWF', 'TXWF'],
  [/^American Packout/i, 'AP', 'AP'],
  [/^American Fire and Flood/i, 'AFF', 'AFF'],
  [/^1st Choice Restoration/i, '1st Choice', '1C'],
  [/^Prime Packouts/i, 'Prime', 'PP'],
];

// "24 Hour Flood Pros of Dallas" → { name: '24', city: 'Dallas', tag: '24' }
function shortLocation(fullName) {
  const full = String(fullName || '').trim();
  const m = / of (.+)$/i.exec(full);
  const city = m ? m[1].replace(/,.*$/, '').replace(/^Fort /i, 'Ft ').trim() : '';
  const brandText = m ? full.slice(0, m.index) : full;
  const hit = BRANDS.find((b) => b[0].test(brandText));
  if (hit) return { name: hit[1], city, tag: hit[2] };
  const initials = brandText.split(/\s+/).filter(Boolean).map((w) => w[0]).join('').toUpperCase().slice(0, 4) || '?';
  return { name: brandText || '?', city, tag: initials };
}

// "Mohamed Sayed (TXWF - DAL - MIT)" → "Mohamed Sayed"
function cleanName(clientName, jobName) {
  const raw = String(clientName || '').trim() || String(jobName || '').split(' (')[0];
  return raw.split(' (')[0].replace(/\s+/g, ' ').replace(/\d+$/, '').trim() || 'Job';
}

// Schedule order: technicians, then project managers, then owners.
function roleOf(profile, appRoles) {
  const app = profile && profile.app_role_id && appRoles ? appRoles[profile.app_role_id] : null;
  if (app && /project manager/i.test(app.name || '')) return 'pm';
  const role = String((profile && profile.role) || '');
  if (/^technician/.test(role)) return 'tech';
  return 'owner';
}

function tzParts(date, tz) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23' })
    .formatToParts(date).forEach((x) => { p[x.type] = x.value; });
  return p;
}

// Wall-clock facts for `now` in a zone, plus the UTC instants of local midnight and the 1st of the month.
function localClock(now, tz) {
  const p = tzParts(now, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const offset = asUtc - Math.floor(now.getTime() / 1000) * 1000;
  const min = +p.hour * 60 + +p.minute;
  const dayStart = new Date(Date.UTC(+p.year, +p.month - 1, +p.day) - offset);
  const monthStart = new Date(Date.UTC(+p.year, +p.month - 1, 1) - offset);
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    min,
    dayStart, monthStart,
    dayLabel: new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(now).replace(',', ''),
    monthLabel: new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'long' }).format(now),
  };
}

function timeLabel(date, tz, now) {
  const t = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(date);
  if (!now) return t;
  const sameDay = tzParts(date, tz).day === tzParts(now, tz).day && Math.abs(now - date) < 36 * 3600e3;
  return sameDay ? t : `${new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(date)} ${t}`;
}

const num = (v) => (v == null || v === '' ? 0 : Number(v) || 0);

// exec_location_stats rows → the page's per-location numbers. A Contents location has
// no call tracking, no testing rate and refers no packouts: those cells stay empty.
function shapeStats(location, todayRow, monthRow) {
  const mit = location.location_type === 'Mitigation';
  const t = todayRow || {}, m = monthRow || {};
  return {
    today: { leads: num(t.leads), landed: num(t.landed), calls: mit ? num(t.total_calls) : null, missed: mit ? num(t.missed_calls) : null },
    month: {
      leads: num(m.leads), landed: num(m.landed), ins: num(m.insurance), tested: mit ? num(m.tested) : null,
      po: mit ? num(m.packouts_sold) : null, invoiced: num(m.invoiced), collected: num(m.collected), ar: num(m.ar != null ? m.ar : t.ar),
    },
  };
}

// The app's board columns that are still live work (lib/boardColumns.ts). The Mitigation
// stages come first in each column; the Contents (packout) and Abatement boards' own
// stage names follow, so a board that mixes the three reads on the same seven columns.
const BOARD_COLUMNS = [
  { name: 'Leads', statuses: ['Lead', 'Initial Inspection', 'Customer Requested Hold', 'Inspection'], staleAfter: 3 },
  { name: 'Estimating', statuses: ['Estimate Needed', 'Pending Approval', 'Estimate Submitted', 'Estimate Approved', 'Pending Insurance', 'Revision Requested'], staleAfter: 2 },
  { name: 'In Progress', statuses: ['Scheduled', 'Pending Results', 'Pending Abatement', 'In Progress', 'PO in progress', 'PB In Progress', 'Jobs In Progress', 'Waiting for Post Clearance'] },
  { name: 'Work Complete', statuses: ['Work Complete', 'PO Complete', 'PB complete'], staleAfter: 7 },
  { name: 'Invoice Created', statuses: ['Invoice Created'] },
  { name: 'Invoiced', statuses: ['Invoiced', 'In storage'], money: true },
  { name: 'Pending Payment', statuses: ['Pending Payment', 'Pending Payments', 'Payment Plan'], money: true },
];
// Screens a board link may switch off in its config (`hide`). A link that hides all of them hides none.
const SCREENS = ['stats', 'schedule', 'board', 'map', 'photos'];
function hiddenScreens(cfg) {
  const hide = Array.isArray(cfg && cfg.hide) ? SCREENS.filter((s) => cfg.hide.includes(s)) : [];
  return hide.length < SCREENS.length ? hide : [];
}
const LIVE_STATUSES = BOARD_COLUMNS.flatMap((c) => c.statuses);
const CLOSED_STATUSES = ['Paid & Closed', 'Paid and Closed', 'Not Sold', 'Non-Opportunity', 'Attorney', 'Lost', 'Lost Sales'];

function daysInStatus(job, now) {
  const since = job.status_changed_at || job.jn_updated || job.jn_created;
  const ms = since ? now - new Date(since).getTime() : 0;
  return Math.max(0, Math.floor(ms / 86400e3));
}

// jobs → the job board (longest in status first, top `top` cards per column) and the map's In Progress jobs.
// A link's own map stages (config.map_stages: [{ label, statuses, color }]): which stages get a pin and
// what colour each is. Without them the map shows the In Progress column, grey for Pending Abatement.
function mapStages(cfg) {
  const list = Array.isArray(cfg && cfg.map_stages) ? cfg.map_stages : [];
  return list.filter((s) => s && typeof s.label === 'string' && Array.isArray(s.statuses) && s.statuses.length)
    .slice(0, 8).map((s) => ({
      label: s.label.slice(0, 40), statuses: s.statuses.map(String),
      color: /^#[0-9a-fA-F]{6}$/.test(String(s.color || '')) ? s.color : '#2A8FD3',
    }));
}

function shapeJobs(jobs, tagOf, now, top = 8, stages = []) {
  const board = BOARD_COLUMNS.map((col) => {
    const mine = jobs.filter((j) => col.statuses.includes(j.status))
      .map((j) => ({ j, days: daysInStatus(j, now) }))
      .sort((a, b) => b.days - a.days);
    const out = { name: col.name, n: mine.length, cards: mine.slice(0, top).map(({ j, days }) => {
      const card = [cleanName(j.client_name, j.name), tagOf(j.location_id), days];
      if (col.money) card.push(Math.round(num(j.approved_invoice_due)));
      return card;
    }) };
    if (col.staleAfter != null) out.staleAfter = col.staleAfter;
    if (col.money) out.total = Math.round(mine.reduce((t, x) => t + num(x.j.approved_invoice_due), 0));
    return out;
  });
  const inProgress = BOARD_COLUMNS[2].statuses;
  const stageOf = (j) => stages.findIndex((s) => s.statuses.includes(j.status));
  const onMap = stages.length ? (j) => stageOf(j) >= 0 : (j) => inProgress.includes(j.status);
  const mark = stages.length ? stageOf : (j) => (j.status === 'Pending Abatement' ? 1 : 0);
  const mapJobs = jobs.filter((j) => onMap(j) && j.lat != null && j.lng != null)
    .map((j) => ({ j, days: daysInStatus(j, now) }))
    .sort((a, b) => b.days - a.days)
    .map(({ j, days }) => [cleanName(j.client_name, j.name), tagOf(j.location_id), days, Number(j.lat), Number(j.lng), mark(j)]);
  return { board, mapJobs };
}

const KNOWN_TYPES = ['inspection', 'monitor', 'demo', 'closeout'];
const titleCase = (s) => String(s || '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

// Today's visits → the schedule's blocks, the people on it and their roles.
function shapeSchedule(visits, profiles, appRoles, demoTeamIds, tagOf) {
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const nameOf = (id) => { const p = byId.get(id); return p && p.full_name ? String(p.full_name).replace(/\s*\(.*?\)\s*/g, ' ').trim() : null; };
  const order = [], seen = new Set();
  const add = (id) => { const n = nameOf(id); if (n && !seen.has(n)) { seen.add(n); order.push(id); } return n; };
  const out = visits.map((v) => {
    const techs = (v.assigned_to_ids || []).map(add).filter(Boolean);
    const anytime = v.slot_start_min == null || v.slot_end_min == null;
    const fullDay = v.block_kind === 'full_day';
    const known = KNOWN_TYPES.includes(v.task_type);
    const row = {
      type: known ? v.task_type : String(v.task_type || 'other'),
      s: anytime || fullDay ? 480 : v.slot_start_min, e: anytime || fullDay ? 1080 : v.slot_end_min,
      loc: tagOf(v.location_id), who: v.jobs ? cleanName(v.jobs.client_name, v.jobs.name) : '',   // a visit with no job shows its label only
      techs, status: v.status,
    };
    if (!known) row.label = v.task_label || (v.task_type === 'adjuster_walk' ? 'Adjuster' : titleCase(v.task_type));
    if (v.task_type === 'demo' && num(v.completion_pct) > 0 && v.status !== 'completed') row.pct = num(v.completion_pct);
    return row;
  });
  const demoTeams = (demoTeamIds || []).map((team) => (team || []).map(add).filter(Boolean)).filter((t) => t.length > 1);
  const roles = {};
  const techs = order.map((id) => { const n = nameOf(id); const r = roleOf(byId.get(id), appRoles); if (r !== 'tech') roles[n] = r; return n; });
  return { visits: out, unassigned: out.filter((v) => !v.techs.length).length, techs, roles, demoTeams };
}

// ── The board ────────────────────────────────────────────────────────────────

const enc = encodeURIComponent;
const inList = (ids) => ids.map((x) => `"${String(x).replace(/"/g, '')}"`).join(',');

function createBoard({ sbGet, sbRpcJson, jnFetch, fetchBytes, sharp, log = () => {}, clock = () => new Date() }) {
  const TTL = { link: 60e3, base: 300e3, stats: 30e3, schedule: 20e3, jobs: 60e3, calls: 30e3, photos: 90e3 };
  const cache = new Map();
  async function cached(key, ttl, load) {
    const hit = cache.get(key), now = Date.now();
    if (hit && now - hit.t < ttl) return hit.v;
    if (hit && hit.p) return hit.p;                       // one loader at a time per key
    const p = Promise.resolve().then(load).then(
      (v) => { cache.set(key, { t: Date.now(), v }); return v; },
      (err) => { if (hit && 'v' in hit) { cache.set(key, { t: hit.t, v: hit.v }); log('[board] stale', key, err.message); return hit.v; } cache.delete(key); throw err; },
    );
    cache.set(key, { ...(hit || { t: 0 }), p });
    return p;
  }

  async function loadLink(token) {
    if (!/^[0-9a-f]{32}$/.test(String(token || ''))) return null;
    return cached(`link:${token}`, TTL.link, async () => {
      const rows = await sbGet(`board_links?token=eq.${token}&disabled=eq.false&select=id,token,name,location_ids,config&limit=1`);
      return (rows && rows[0]) || null;
    });
  }

  async function base(link) {
    return cached(`base:${link.id}`, TTL.base, async () => {
      const [locs, roles] = await Promise.all([
        sbGet(`locations?id=in.(${link.location_ids.map(enc).join(',')})&select=id,name,location_type,logo_url,timezone`),
        sbGet('app_roles?select=id,name'),
      ]);
      const ordered = link.location_ids.map((id) => (locs || []).find((l) => l.id === id)).filter(Boolean);
      const tz = (ordered.find((l) => l.timezone) || {}).timezone || 'America/Chicago';
      const short = new Map(ordered.map((l) => [l.id, shortLocation(l.name)]));
      return {
        tz, locations: ordered, short,
        tagOf: (id) => (short.get(id) || { tag: '?' }).tag,
        mitIds: ordered.filter((l) => l.location_type === 'Mitigation').map((l) => l.id),
        appRoles: Object.fromEntries((roles || []).map((r) => [r.id, r])),
      };
    });
  }

  function stats(link, b, c) {
    return cached(`stats:${link.id}`, TTL.stats, async () => {
      const call = (start) => sbRpcJson('board_location_stats', { p_start: start.toISOString(), p_end: null, p_location_ids: link.location_ids });
      const [today, month] = await Promise.all([call(c.dayStart), call(c.monthStart)]);
      const find = (rows, id) => (rows || []).find((r) => r && r.location_id === id);
      return b.locations.map((l) => {
        const s = b.short.get(l.id);
        return { id: l.id, key: s.tag, name: s.name, city: s.city, kind: l.location_type, logo: l.logo_url ? `logo/${l.id}` : null, ...shapeStats(l, find(today, l.id), find(month, l.id)) };
      });
    });
  }

  function schedule(link, b, c) {
    return cached(`schedule:${link.id}`, TTL.schedule, async () => {
      if (!b.mitIds.length) return shapeSchedule([], [], b.appRoles, [], b.tagOf);
      const visits = (await sbGet(`inspections?scheduled_date=eq.${c.date}&location_id=in.(${b.mitIds.map(enc).join(',')})&status=neq.cancelled`
        + '&select=id,task_type,task_label,status,slot_start_min,slot_end_min,block_kind,assigned_to_ids,completion_pct,location_id,jobs(client_name,name)&order=slot_start_min.asc.nullslast&limit=500')) || [];
      const teams = Array.isArray(link.config && link.config.demo_teams) ? link.config.demo_teams : [];
      const ids = [...new Set(visits.flatMap((v) => v.assigned_to_ids || []).concat(teams.flat()))];
      const profiles = ids.length ? (await sbGet(`profiles?id=in.(${ids.map(enc).join(',')})&select=id,full_name,role,app_role_id`)) || [] : [];
      return shapeSchedule(visits, profiles, b.appRoles, teams, b.tagOf);
    });
  }

  function jobs(link, b) {
    return cached(`jobs:${link.id}`, TTL.jobs, async () => {
      // Mitigation locations only, unless the link asks for every location's jobs (config.jobs = 'all').
      const ids = (link.config || {}).jobs === 'all' ? link.location_ids : b.mitIds;
      if (!ids.length) return { board: [], mapJobs: [] };
      const rows = (await sbGet(`jobs?location_id=in.(${ids.map(enc).join(',')})&or=(is_active.is.null,is_active.eq.true)&status=in.(${enc(inList(LIVE_STATUSES))})`
        + '&select=id,client_name,name,status,location_id,status_changed_at,jn_updated,jn_created,approved_invoice_due,lat,lng&limit=1000')) || [];
      return shapeJobs(rows, b.tagOf, clock().getTime(), 8, mapStages(link.config));
    });
  }

  function calls(link, b) {
    return cached(`calls:${link.id}`, TTL.calls, async () => {
      const rows = (await sbGet(`calls?location_id=in.(${link.location_ids.map(enc).join(',')})&direction=eq.inbound&first_call=is.true`
        + '&order=start_time.desc&limit=2&select=start_time,answered,location_id').catch(() => [])) || [];
      const now = clock();
      return rows.map((r) => {
        const s = b.short.get(String(r.location_id)) || { name: '?', city: '' };
        return { t: timeLabel(new Date(r.start_time), b.tz, now), loc: `${s.name} ${s.city}`.trim(), text: r.answered ? 'new caller answered' : 'missed new caller', miss: !r.answered };
      });
    });
  }

  // Today's JobNimbus photos on the board's open jobs. JobNimbus files carry no
  // location, so they are found through the jobs they hang on.
  function photos(link, b, c) {
    return cached(`photos:${link.id}`, TTL.photos, async () => {
      const open = (await sbGet(`jobs?location_id=in.(${link.location_ids.map(enc).join(',')})&status=not.in.(${enc(inList(CLOSED_STATUSES))})`
        + '&select=jn_id,client_name,name,location_id&limit=1000')) || [];
      const byJn = new Map(open.filter((j) => j.jn_id).map((j) => [j.jn_id, j]));
      const ids = [...byJn.keys()], since = Math.floor(c.dayStart.getTime() / 1000), found = new Map();
      const chunks = [];
      for (let i = 0; i < ids.length; i += 40) chunks.push(ids.slice(i, i + 40));
      for (let i = 0; i < chunks.length; i += 4) {
        await Promise.all(chunks.slice(i, i + 4).map(async (chunk) => {
          const filter = { must: [{ range: { date_created: { gte: since } } }, { terms: { 'related.id': chunk } }] };
          const j = await jnFetch(`files?size=200&sort_field=date_created&sort_direction=desc&filter=${enc(JSON.stringify(filter))}`);
          ((j && j.files) || []).forEach((f) => {
            if (!f || !f.jnid || typeof f.content_type !== 'string' || !f.content_type.startsWith('image/')) return;
            const job = (f.related || []).map((r) => byJn.get(r.id)).find(Boolean);
            if (job) found.set(f.jnid, { f, job });
          });
        }));
      }
      const all = [...found.values()].sort((x, y) => y.f.date_created - x.f.date_created);
      const people = new Set(all.map((x) => x.f.created_by_name || '?'));
      const list = all.slice(0, 240).map(({ f, job }) => ({
        id: f.jnid, t: timeLabel(new Date(f.date_created * 1000), b.tz),
        by: String(f.created_by_name || 'Team member').replace(/\s*\(.*?\)\s*/g, ' ').trim(),
        who: cleanName(job.client_name, job.name), loc: b.tagOf(job.location_id), room: '',
      }));
      return { list, total: all.length, people: all.length ? people.size : 0, ids: new Set(list.map((p) => p.id)) };
    });
  }

  async function data(link) {
    const b = await base(link), now = clock(), c = localClock(now, b.tz);
    const part = (p, fallback) => p.catch((err) => { log('[board] section failed', err.message); return fallback; });
    const hide = hiddenScreens(link.config);
    const [st, sc, jb, ev, ph] = await Promise.all([
      hide.includes('stats') ? Promise.resolve(null) : part(stats(link, b, c), null), hide.includes('schedule') ? Promise.resolve(null) : part(schedule(link, b, c), null), part(jobs(link, b), null), part(calls(link, b), []), part(photos(link, b, c), null),
    ]);
    const cfg = link.config || {};
    return {
      name: link.name, tz: b.tz, now: now.toISOString(), nowMin: c.min, dayLabel: c.dayLabel, monthLabel: c.monthLabel,
      locations: st, hide,
      schedule: sc && { visits: sc.visits, techs: sc.techs, roles: sc.roles, demoTeams: sc.demoTeams },
      board: jb && jb.board, mapJobs: jb && jb.mapJobs,
      mapStages: mapStages(cfg).map((s) => ({ label: s.label, color: s.color })),
      office: cfg.office && cfg.office.lat != null ? cfg.office : null,
      map: /^[a-z0-9-]{1,24}$/.test(String(cfg.map || '')) ? cfg.map : null,
      events: ev,
      photos: ph && { list: ph.list, total: ph.total, people: ph.people },
    };
  }

  // ── Images: shrunk once, kept in memory ──
  const images = new Map();
  let imageBytes = 0;
  const IMAGE_BUDGET = 160 * 1024 * 1024;
  function keep(key, value) {
    if (images.has(key)) imageBytes -= images.get(key).body.length;
    images.delete(key); images.set(key, value); imageBytes += value.body.length;
    while (imageBytes > IMAGE_BUDGET && images.size > 1) {
      const oldest = images.keys().next().value;
      imageBytes -= images.get(oldest).body.length; images.delete(oldest);
    }
    return value;
  }

  // Grid tiles get a small copy; the one large photo on screen gets a copy sharp enough for a 4K panel.
  async function photo(link, jnid, large) {
    const key = `p:${jnid}:${large ? 'l' : 's'}`;
    if (images.has(key)) return images.get(key);
    const b = await base(link), ph = await photos(link, b, localClock(clock(), b.tz));
    if (!ph.ids.has(jnid)) return null;                    // only today's photos of this board
    const raw = await fetchBytes('jn', `files/${enc(jnid)}`);
    if (!raw) return null;
    const side = large ? 2200 : 1000;
    const body = await sharp(raw).rotate().resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: large ? 80 : 72 }).toBuffer();
    return keep(key, { type: 'image/jpeg', body });
  }

  async function logo(link, locId) {
    const key = `l:${locId}`;
    if (images.has(key)) return images.get(key);
    const b = await base(link), loc = b.locations.find((l) => l.id === locId);
    if (!loc || !loc.logo_url) return null;
    const raw = await fetchBytes('url', loc.logo_url);
    if (!raw) return null;
    let img = sharp(raw);
    try { img = sharp(await img.trim().toBuffer()); } catch { img = sharp(raw); }      // nothing to trim is fine
    const body = await img.resize({ height: 200, withoutEnlargement: true }).png().toBuffer();
    return keep(key, { type: 'image/png', body });
  }

  let page = null;
  function mount(app) {
    const guard = (fn) => async (req, res) => {
      try {
        const link = await loadLink(req.params.token);
        if (!link) return res.status(404).type('text/plain').send('This board link is not active.');
        await fn(req, res, link);
      } catch (err) {
        log('[board] error', err.message);
        res.status(502).json({ error: 'The board could not load right now.' });
      }
    };
    app.get('/board/:token', guard(async (req, res) => {
      if (!page || process.env.NODE_ENV !== 'production') page = fs.readFileSync(path.join(__dirname, 'boardPage.html'), 'utf8');
      res.set('Cache-Control', 'no-store').type('html').send(page);
    }));
    app.get('/board/:token/data', guard(async (req, res, link) => {
      res.set('Cache-Control', 'no-store').json(await data(link));
    }));
    const image = (load) => guard(async (req, res, link) => {
      const img = await load(link, String(req.params.id), req.query.l === '1');
      if (!img) return res.status(404).end();
      res.set('Cache-Control', 'private, max-age=86400').type(img.type).send(img.body);
    });
    app.get('/board/:token/photo/:id', image(photo));
    app.get('/board/:token/logo/:id', image(logo));
  }

  return { mount, loadLink, data };
}

module.exports = { createBoard, shortLocation, cleanName, roleOf, localClock, timeLabel, shapeStats, shapeJobs, shapeSchedule, BOARD_COLUMNS, hiddenScreens, mapStages };
