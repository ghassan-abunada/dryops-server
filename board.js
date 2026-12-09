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
  return raw.split(/\s*\(/)[0].replace(/\s+/g, ' ').replace(/\d+$/, '').trim() || 'Job';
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

// ── Expansion board (config.kind = 'expansion'): one tab per location ──────────

const phoneLabel = (n) => { const d = String(n || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : 'Unknown caller'; };
const personLabel = (name, phone) => { const n = String(name || '').trim(); return n && !/^(unknown|wireless caller|anonymous|unavailable|no id|google local services|toll free)/i.test(n) && !/^[\d\s()+-]+$/.test(n) ? n.replace(/\s*,\s*/g, ', ').replace(/\b([A-Z])([A-Z]+)\b/g, (m, a, b) => a + b.toLowerCase()) : phoneLabel(phone); };
const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || '';
// JobNimbus notes carry a few HTML entities and tags from its editor.
const plain = (t) => String(t || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'");
const clip = (t, n) => { const x = plain(t).replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1).trimEnd()}…` : x; };
const money = (v) => `$${Math.round(num(v)).toLocaleString('en-US')}`;
// CallRail's source names → what a manager calls them.
function sourceLabel(source) {
  const s = String(source || '');
  if (/local services/i.test(s)) return 'Google LSA';
  if (/google ads/i.test(s)) return 'Google Ads';
  if (/google my business/i.test(s)) return 'Google profile';
  if (/google/i.test(s)) return 'Google';
  if (/umbrella|kall8/i.test(s)) return 'Brand line';
  if (/\.com$|website/i.test(s)) return 'Website';
  if (!s || /unknown|direct/i.test(s)) return 'Direct';
  return s.replace(/ organic$/i, '');
}
const tabLabel = (name) => { const s = shortLocation(name); return s.city || String(name || '').replace(/\s+(Water and Fire|Restoration|Packout).*$/i, '').trim() || s.name; };

// A call or text thread Google Local Services sent (CallRail names the texter "Google Local Services" when it hides the number).
const isLsa = (x) => /local services/i.test(`${x.source || ''} ${x.customer_name || ''}`);

// How long a call ran: "45 sec", "3 min", "1 h 5 min". Empty when the length is unknown.
function callLength(seconds) {
  const sec = Math.round(num(seconds));
  if (sec <= 0) return '';
  if (sec < 60) return `${sec} sec`;
  const min = Math.round(sec / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

// The lead feed: every Google LSA call and text, other first-time callers and new text threads, and jobs created
// with no call behind them. Newest first.
function shapeLeadFeed({ calls = [], threads = [], jobs = [], lines = new Map() }, tz, now, top = 24) {
  const rows = [];
  // The tracking number a call or text came in on, by the name it has in Call Tracking. Shown when the row is opened.
  const digits = (n) => String(n || '').replace(/\D/g, '').slice(-10);
  const line = (n) => { const label = lines.get(digits(n)); return label ? { full: label } : null; };
  calls.forEach((c) => rows.push({
    id: `c${c.id}`, at: new Date(c.start_time), kind: 'call', tone: c.answered ? 'lead' : 'miss', title: personLabel(c.customer_name, c.customer_phone_number),
    parts: [sourceLabel(c.source), c.answered ? ['answered', 'lead'] : [c.voicemail ? 'missed, left a voicemail' : 'missed', 'miss'], c.answered ? callLength(c.duration) : null].filter(Boolean),
    more: [['Phone', phoneLabel(c.customer_phone_number)], ['Called', line(c.tracking_phone_number) ? `${line(c.tracking_phone_number).full} · ${phoneLabel(c.tracking_phone_number)}` : (digits(c.tracking_phone_number) ? phoneLabel(c.tracking_phone_number) : null)], ['Source', sourceLabel(c.source)], ['Call', c.answered ? `Answered${callLength(c.duration) ? `, ${callLength(c.duration)}` : ''}` : (c.voicemail ? 'Missed, left a voicemail' : 'Missed')],
      [c.first_call ? 'Caller' : null, 'First time calling'], [(c.tags || []).length ? 'Tags' : null, (c.tags || []).map((t) => (t && t.name) || t).join(', ')]],
    body: c.call_summary, bodyLabel: 'CallRail summary',
  }));
  threads.forEach((t) => {
    const again = t.last_inbound_at && t.last_inbound_at !== t.first_inbound_at;      // a thread that wrote in again shows at its latest text
    const mins = t.first_reply_at ? Math.max(1, Math.round((new Date(t.first_reply_at) - new Date(t.first_inbound_at)) / 60000)) : null;
    const state = again
      ? (t.last_direction === 'inbound' ? ['waiting for a reply', 'miss'] : ['replied', 'text'])
      : (mins == null ? ['waiting for a reply', 'miss'] : [`replied in ${mins < 90 ? `${mins} min` : `${Math.round(mins / 60)} h`}${t.first_reply_by_name ? ` by ${firstName(t.first_reply_by_name)}` : ''}`, 'text']);
    rows.push({
      id: `t${t.id}:${again ? t.last_inbound_at : ''}`, at: new Date(again ? t.last_inbound_at : t.first_inbound_at), kind: 'text', tone: 'text', title: personLabel(t.customer_name, t.customer_phone_number),
      parts: [`${sourceLabel(isLsa(t) ? 'Google Local Services Ads' : t.source)} text`, state],
      more: [['Phone', phoneLabel(t.customer_phone_number)], ['Texted', line(t.tracking_phone_norm || t.tracking_phone_number) ? `${line(t.tracking_phone_norm || t.tracking_phone_number).full} · ${phoneLabel(t.tracking_phone_norm || t.tracking_phone_number)}` : null], ['Source', sourceLabel(isLsa(t) ? 'Google Local Services Ads' : t.source)], ['Reply', state[0]]],
      body: t.last_preview, bodyLabel: t.last_direction === 'inbound' ? 'Their last text' : 'Our last text',
    });
  });
  jobs.forEach((j) => rows.push({
    id: `j${j.id}`, at: new Date(j.jn_created), kind: 'job', tone: 'lead', title: cleanName(j.client_name, j.name),
    parts: ['New job', j.lead_type || 'No lead type', j.jn_source_name && j.jn_source_name !== j.lead_type ? j.jn_source_name : null].filter(Boolean),
    more: [['Stage', j.status], ['Lead type', j.lead_type], ['Source', j.jn_source_name], ['Sales rep', j.sales_rep], ['Address', j.address], ['Insurance', j.insurance_type]],
  }));
  return finishFeed(rows, tz, now, top);
}

// Notes DryOps itself writes into JobNimbus say what happened in a house format ("WYH - Jared Lovell …"). The board
// says the same thing in plain words instead of quoting the note. Null = not one of ours, or a kind with no short form.
function ownNote(n) {
  if (!/^dryops$/i.test(String(n.by || '').trim())) return null;
  const text = String(n.text || '');
  let m = /^WYH - (\S+)/.exec(text);
  if (m) return { kind: 'wash', tone: 'wash', title: `${m[1]} washed their hands`, parts: [n.job] };
  if (/^Testing job created:/i.test(text)) return { kind: 'doc', tone: 'lead', title: 'Testing job created', parts: [n.job] };
  m = /^Created automatically from (.+?) work order/i.exec(text);
  if (m) return { kind: 'doc', tone: 'lead', title: `Created from ${/^[aeiou]/i.test(m[1]) ? 'an' : 'a'} ${m[1]} work order`, parts: [n.job] };
  return { kind: 'note', tone: 'note', title: `Note on ${n.job}`, parts: [clip(text, 90)] };
}

// The activity feed: what happened on the location's jobs in DryOps and JobNimbus. Stage changes, payments,
// invoices and estimates created, and notes. No calls or texts: those are the lead feed's.
function shapeActivityFeed({ moves = [], payments = [], docs = [], notes = [] }, jobName, tz, now, top = 24) {
  const rows = [];
  moves.forEach((m) => rows.push({ id: `s${m.id}`, at: new Date(m.changed_at), kind: 'move', tone: 'move', title: m.job, parts: [`${m.old_status} → `, [m.new_status, 'move']], join: '', more: [['From', m.old_status], ['To', m.new_status]] }));
  payments.forEach((p) => rows.push({ id: `p${p.id}`, at: new Date(p.jn_created), kind: 'pay', tone: 'pay', title: `${money(p.amount)} received`, parts: [jobName(p.job_id) || 'Payment'], more: [['Job', jobName(p.job_id)], ['Amount', `$${num(p.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`]], body: p.note, bodyLabel: 'Payment note' }));
  docs.forEach((d) => rows.push({ id: `d${d.id}`, at: new Date(d.at), kind: 'doc', tone: 'lead', title: `${d.what} on ${d.job}`, parts: [d.by ? `by ${firstName(d.by)}` : 'JobNimbus'], more: [['Job', d.job], ['By', d.by]] }));
  const others = rows.length, room = Math.max(Math.ceil(top / 2), top - others);
  notes.slice().sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, room)
    .forEach((n) => rows.push({ id: `n${n.id}`, at: new Date(n.at), more: [['Job', n.job], ['Written by', n.by]], body: clip(n.full || n.text, 900), bodyLabel: 'Note', ...(ownNote(n) || { kind: 'note', tone: 'note', title: `Note on ${n.job}`, parts: [`${n.by ? `${firstName(n.by)}: ` : ''}${clip(n.text, 90)}`] }) }));
  return finishFeed(rows, tz, now, top);
}

function finishFeed(rows, tz, now, top) {
  return rows.filter((r) => !Number.isNaN(r.at.getTime())).sort((a, b) => b.at - a.at).slice(0, top).map((r) => ({
    id: r.id, t: r.dayOnly ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'numeric', day: 'numeric' }).format(r.at) : timeLabel(r.at, tz, now),
    at: r.dayOnly ? null : r.at.toISOString(), kind: r.kind, tone: r.tone, title: r.title, parts: r.parts, join: r.join,
    more: (r.more || []).filter((m) => m[0] && m[1] != null && String(m[1]).trim() !== ''), body: r.body ? clip(r.body, 900) : undefined, bodyLabel: r.body ? r.bodyLabel : undefined, age: Math.max(0, Math.round((now - r.at) / 60000)),
  }));
}

// One location's Google standing from its profiles' daily readings (lsa_account_reports rows, oldest first).
// The headline profile is the one with the most reviews; gain = its change since the earliest reading in view.
function shapeGoogle(readings) {
  const by = new Map();
  (readings || []).forEach((r) => { if (r.total_reviews != null) (by.get(r.account_id) || by.set(r.account_id, []).get(r.account_id)).push(r); });
  const profiles = [...by.values()].map((list) => {
    const first = list[0], last = list[list.length - 1], rises = [];
    for (let i = 1; i < list.length; i += 1) {
      const gain = num(list[i].total_reviews) - num(list[i - 1].total_reviews);
      if (gain > 0) rises.push({ account_id: last.account_id, day: list[i].day, gain, total: num(list[i].total_reviews), rating: num(list[i].avg_rating), name: list[i].business_name });
    }
    return { name: last.business_name, reviews: num(last.total_reviews), rating: num(last.avg_rating), answered: last.phone_responsiveness == null ? null : Math.round(num(last.phone_responsiveness) * 100), gain: num(last.total_reviews) - num(first.total_reviews), since: first.day, rises };
  }).sort((a, b) => b.reviews - a.reviews);
  if (!profiles.length) return null;
  const top = profiles[0];
  return { name: top.name, reviews: top.reviews, rating: top.rating, answered: top.answered, gain: profiles.reduce((t, p) => t + p.gain, 0), since: top.since, profiles: profiles.length, rises: profiles.flatMap((p) => p.rises) };
}

// Does a JobNimbus webhook record change what a board shows? An activity: a note, or an invoice or estimate being
// created. An attachment: a photo. A record whose kind cannot be read counts, so an unknown payload shape never hides news.
function boardCares(kind, rec) {
  const r = rec || {}, type = String(r.record_type_name || '');
  if (kind === 'activity') return !type || /^(Note|Invoice Created|Estimate Created)$/.test(type);
  if (kind === 'attachment') { const t = `${type} ${r.content_type || ''} ${r.filename || ''}`; return !t.trim() || /photo|image|\.(jpe?g|png|heic|webp)\b/i.test(t); }
  return false;
}

// The best profile's share of impressions in the very first ad spot, as a whole percent (null with no impressions).
function topShare(rows) {
  const by = new Map();
  (rows || []).forEach((r) => { if (r.abs_top_impression_pct == null || !num(r.impressions)) return; const a = by.get(r.account_id) || by.set(r.account_id, [0, 0]).get(r.account_id); a[0] += num(r.impressions) * num(r.abs_top_impression_pct); a[1] += num(r.impressions); });
  const shares = [...by.values()].map(([w, n]) => Math.round(100 * w / n));
  return shares.length ? Math.max(...shares) : null;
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

  // A JobNimbus webhook says something new exists: the matching sections reload on the next read instead of
  // waiting out their timer. The old value is kept, so a failed reload still shows what was there.
  const NUDGE = { activity: ['notes:', 'feeds:'], attachment: ['photos:'] };
  function nudge(kind) {
    let n = 0;
    cache.forEach((hit, key) => { if ((NUDGE[kind] || []).some((p) => key.startsWith(p)) && !hit.p && hit.t) { cache.set(key, { ...hit, t: 0 }); n += 1; } });
    return n;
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
        sbGet(`locations?id=in.(${link.location_ids.map(enc).join(',')})&select=id,name,location_type,logo_url,timezone,jn_location_id`),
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
      const per = new Map();
      all.forEach(({ f, job }) => {
        const p = per.get(job.location_id) || per.set(job.location_id, { total: 0, people: new Set(), list: [] }).get(job.location_id);
        p.total += 1; p.people.add(f.created_by_name || '?');
        if (p.list.length < 24) p.list.push({ id: f.jnid, at: new Date(f.date_created * 1000).toISOString(), t: timeLabel(new Date(f.date_created * 1000), b.tz), by: String(f.created_by_name || 'Team member').replace(/\s*\(.*?\)\s*/g, ' ').trim(), who: cleanName(job.client_name, job.name) });
      });
      const shown = new Set(list.map((p) => p.id));
      per.forEach((p) => p.list.forEach((x) => shown.add(x.id)));
      return { list, total: all.length, people: all.length ? people.size : 0, ids: shown, per };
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

  // ── Expansion board data ──
  const DAY = 86400e3;
  const loc = (link) => `location_id=in.(${link.location_ids.map(enc).join(',')})`;
  function feeds(link, b) {
    return cached(`feeds:${link.id}`, 45e3, async () => {
      const now = clock(), since = new Date(now - 7 * DAY).toISOString(), recent = new Date(now - 3 * DAY).toISOString();
      const soft = (p) => p.catch((err) => { log('[board] feed part failed', err.message); return []; });
      const [calls, threads, jobs, payments, history, numbers] = await Promise.all([
        soft(sbGet(`calls?${loc(link)}&direction=eq.inbound&start_time=gte.${enc(since)}&order=start_time.desc&limit=600`
          + '&select=id,location_id,start_time,answered,voicemail,first_call,source,customer_name,customer_phone_number,duration,call_summary,tags,tracking_phone_number')),
        soft(sbGet(`sms_conversations?${loc(link)}&last_inbound_at=gte.${enc(since)}&order=last_inbound_at.desc&limit=300`
          + '&select=id,location_id,customer_name,customer_phone_number,source,first_inbound_at,first_reply_at,first_reply_by_name,last_inbound_at,last_direction,last_preview,tracking_phone_norm,tracking_phone_number')),
        soft(sbGet(`jobs?${loc(link)}&jn_created=gte.${enc(since)}&callrail_call_id=is.null&or=(is_active.is.null,is_active.eq.true)&order=jn_created.desc&limit=300`
          + '&select=id,location_id,client_name,name,jn_created,lead_type,jn_source_name,status,sales_rep,address,insurance_type')),
        soft(sbGet(`payments?${loc(link)}&jn_created=gte.${enc(recent)}&method_id=not.eq.-1&amount=gt.0&order=jn_created.desc&limit=300&select=id,location_id,job_id,amount,jn_created,note`)),
        soft(sbGet(`job_status_history?changed_at=gte.${enc(recent)}&old_status=not.is.null&jobs.${loc(link)}&order=changed_at.desc&limit=400`
          + '&select=id,old_status,new_status,changed_at,jobs!inner(location_id,client_name,name)')),
        soft(sbGet(`location_tracking_numbers?${loc(link)}&select=phone_norm,label`)),
      ]);
      const lines = new Map(numbers.filter((n) => n.phone_norm && n.label).map((n) => [String(n.phone_norm).slice(-10), n.label]));
      const moves = history.filter((h) => h.jobs && h.new_status && h.old_status !== h.new_status)
        .map((h) => ({ id: h.id, location_id: h.jobs.location_id, changed_at: h.changed_at, old_status: h.old_status, new_status: h.new_status, job: cleanName(h.jobs.client_name, h.jobs.name) }));
      const jobIds = [...new Set(payments.map((p) => p.job_id).filter(Boolean))];
      const named = jobIds.length ? await soft(sbGet(`jobs?id=in.(${jobIds.slice(0, 200).map(enc).join(',')})&select=id,client_name,name`)) : [];
      const names = new Map(named.map((j) => [j.id, cleanName(j.client_name, j.name)]));
      return { calls, threads, jobs, payments, moves, lines, recent, jobName: (id) => names.get(id) || '' };
    });
  }

  // Notes written on the locations' jobs in JobNimbus over the last three days (JobNimbus files a note under its own location id).
  const JN_ACTIVITY = { Note: 'note', 'Invoice Created': 'Invoice created', 'Estimate Created': 'Estimate created' };
  function notes(link, b) {
    return cached(`notes:${link.id}`, 90e3, async () => {
      const byJn = new Map(b.locations.filter((l) => l.jn_location_id != null).map((l) => [String(l.jn_location_id), l.id]));
      if (!byJn.size) return [];
      const since = Math.floor((clock().getTime() - 3 * DAY) / 1000);
      const filter = { must: [{ range: { date_created: { gte: since } } }, { terms: { record_type_name: Object.keys(JN_ACTIVITY) } }, { terms: { 'location.id': [...byJn.keys()].map(Number) } }] };
      const j = await jnFetch(`activities?size=400&sort_field=date_created&sort_direction=desc&filter=${enc(JSON.stringify(filter))}`);
      return ((j && (j.activity || j.activities || j.results)) || []).map((a) => {
        const lid = byJn.get(String(a.location && a.location.id)), text = plain(a.note).replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
        const what = JN_ACTIVITY[a.record_type_name], job = a.primary && a.primary.type === 'job' ? a.primary : (a.related || []).find((r) => r.type === 'job');
        if (!lid || !what || !job || !job.name || (what === 'note' && !text)) return null;
        return { id: a.jnid, location_id: lid, what, at: new Date(a.date_created * 1000).toISOString(), job: cleanName(job.name, job.name), by: String(a.created_by_name || '').replace(/\s*\(.*?\)\s*/g, ' ').trim(), text, full: String(a.note || '').replace(/@\S+/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() };
      }).filter(Boolean);
    });
  }

  // In progress = Mitigation jobs in JobNimbus's "In Production" stage right now, except Work Complete
  // (owner 2026-12-09): In Progress, Scheduled, Pending Results, Pending Abatement. Per location.
  function inProduction(link) {
    return cached(`production:${link.id}`, 60e3, async () => {
      const rows = (await sbGet(`jobs?${loc(link)}&stage=eq.${enc('In Production')}&status=neq.${enc('Work Complete')}&record_type=eq.Mitigation&or=(is_active.is.null,is_active.eq.true)&select=location_id&limit=5000`)) || [];
      const out = new Map();
      rows.forEach((r) => out.set(String(r.location_id), (out.get(String(r.location_id)) || 0) + 1));
      return out;
    });
  }

  function google(link) {
    return cached(`google:${link.id}`, 600e3, async () => {
      const numbers = (await sbGet(`location_tracking_numbers?${loc(link)}&select=location_id,phone_norm`)) || [];
      const norms = [...new Set(numbers.map((n) => n.phone_norm).filter(Boolean))];
      if (!norms.length) return new Map();
      const accounts = (await sbGet(`lsa_account_numbers?phone_norm=in.(${norms.map(enc).join(',')})&select=account_id,phone_norm`)) || [];
      if (!accounts.length) return new Map();
      const from = new Date(clock().getTime() - 30 * DAY).toISOString().slice(0, 10);
      const rows = (await sbGet(`lsa_account_reports?account_id=in.(${accounts.map((a) => enc(a.account_id)).join(',')})&day=gte.${from}&order=day.asc&limit=5000`
        + '&select=account_id,day,business_name,total_reviews,avg_rating,phone_responsiveness')) || [];
      // Top %: how often the profile's ad was the very first one shown, over the last 7 days (weighted by impressions).
      const week = new Date(clock().getTime() - 7 * DAY).toISOString().slice(0, 10);
      const ads = (await sbGet(`lsa_campaign_daily?account_id=in.(${accounts.map((a) => enc(a.account_id)).join(',')})&day=gte.${week}&channel_type=eq.LOCAL_SERVICES&limit=5000`
        + '&select=account_id,impressions,abs_top_impression_pct').catch(() => [])) || [];
      const locOf = new Map(numbers.map((n) => [n.phone_norm, n.location_id])), accLoc = new Map(accounts.map((a) => [String(a.account_id), locOf.get(a.phone_norm)]));
      const out = new Map();
      link.location_ids.forEach((id) => {
        const g = shapeGoogle(rows.filter((r) => accLoc.get(String(r.account_id)) === id));
        if (g) g.top = topShare(ads.filter((r) => accLoc.get(String(r.account_id)) === id));
        out.set(id, g);
      });
      return out;
    });
  }

  async function expansionData(link) {
    const b = await base(link), now = clock(), c = localClock(now, b.tz);
    const part = (p, fallback) => p.catch((err) => { log('[board] section failed', err.message); return fallback; });
    const [st, fd, nt, gg, ph, ip] = await Promise.all([
      part(stats(link, b, c), null), part(feeds(link, b), null), part(notes(link, b), []), part(google(link), new Map()), part(photos(link, b, c), null), part(inProduction(link), null),
    ]);
    const locations = b.locations.map((l) => {
      const tz = b.tz, mine = (rows) => (rows || []).filter((r) => String(r.location_id) === l.id);
      const s = (st || []).find((x) => x.id === l.id) || { key: b.tagOf(l.id), name: b.short.get(l.id).name, city: b.short.get(l.id).city, logo: l.logo_url ? `logo/${l.id}` : null, today: null, month: null };
      const g = gg.get(l.id) || null, calls = fd ? mine(fd.calls) : [], threads = fd ? mine(fd.threads) : [], p = ph && ph.per && ph.per.get(l.id);
      const known = (t) => t.first_inbound_at !== t.last_inbound_at;
      return {
        id: l.id, tab: tabLabel(l.name), brand: String(l.name || '').replace(/ of .+$/i, ''), city: s.city, logo: s.logo, today: s.today, month: s.month, inProgress: ip ? ip.get(l.id) || 0 : null,
        google: g && { name: g.name, reviews: g.reviews, rating: g.rating, answered: g.answered, top: g.top, gain: g.gain, since: g.since, profiles: g.profiles },
        leads: shapeLeadFeed({ calls: calls.filter((x) => x.first_call || isLsa(x)), threads: threads.filter((t) => t.first_inbound_at && (!known(t) || isLsa(t))), jobs: fd ? mine(fd.jobs) : [], lines: fd ? fd.lines : undefined }, tz, now),
        activity: shapeActivityFeed({
          moves: fd ? mine(fd.moves) : [], payments: fd ? mine(fd.payments) : [],
          docs: mine(nt).filter((n) => n.what !== 'note'), notes: mine(nt).filter((n) => n.what === 'note'),
        }, fd ? fd.jobName : () => '', tz, now),
        photos: p ? { total: p.total, people: p.people.size, list: p.list } : { total: 0, people: 0, list: [] },
      };
    });
    return { kind: 'expansion', name: link.name, tz: b.tz, now: now.toISOString(), dayLabel: c.dayLabel, monthLabel: c.monthLabel, locations };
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

  const pages = {};
  const isExpansion = (link) => (link.config || {}).kind === 'expansion';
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
    app.get('/board/:token', guard(async (req, res, link) => {
      const file = isExpansion(link) ? 'boardExpansionPage.html' : 'boardPage.html';
      if (!pages[file] || process.env.NODE_ENV !== 'production') pages[file] = fs.readFileSync(path.join(__dirname, file), 'utf8');
      res.set('Cache-Control', 'no-store').type('html').send(pages[file]);
    }));
    app.get('/board/:token/data', guard(async (req, res, link) => {
      res.set('Cache-Control', 'no-store').json(await (isExpansion(link) ? expansionData(link) : data(link)));
    }));
    const image = (load) => guard(async (req, res, link) => {
      const img = await load(link, String(req.params.id), req.query.l === '1');
      if (!img) return res.status(404).end();
      res.set('Cache-Control', 'private, max-age=86400').type(img.type).send(img.body);
    });
    app.get('/board/:token/photo/:id', image(photo));
    app.get('/board/:token/logo/:id', image(logo));
  }

  return { mount, loadLink, data, expansionData, nudge };
}

module.exports = { createBoard, shortLocation, cleanName, roleOf, localClock, timeLabel, shapeStats, shapeJobs, shapeSchedule, BOARD_COLUMNS, hiddenScreens, mapStages, shapeLeadFeed, shapeActivityFeed, shapeGoogle, topShare, sourceLabel, tabLabel, boardCares, ownNote, callLength };
