'use strict';
// ── Staff notifications (Telegram / Slack) ───────────────────────────────────
// Per-location channels live in public.notification_channels
// { kind: 'telegram' | 'slack', config: { bot_token, chat_id } | { webhook_url },
//   events: text[], location_id: uuid | null, active }.
// Extracted from intake.js (New Job alerts) so homeowner.js can post portal
// requests to the SAME channels. A message is { lines: Line[], buttons: [{ text, url }] }
// where a Line is one of:
//   'plain text'                       plain line ('' = blank line)
//   { b: 'text' }                      bold line
//   { i: 'text' }                      italic line
//   { label: 'Phone', value: '…', url?, prefix? }   "• Phone: value" (prefix defaults
//                                      to '• '; value links to url when given)
// Buttons: up to two per row (Open in JobNimbus / Open in DryOps side by side).

const clean = (v, max = 200) => (v === undefined || v === null ? '' : String(v)).trim().slice(0, max);
const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function renderLine(l, fmt) {
  if (typeof l === 'string') return fmt.text(l);
  if (l && typeof l.b === 'string') return fmt.bold(l.b);
  if (l && typeof l.i === 'string') return fmt.italic(l.i);
  if (l && typeof l.label === 'string') {
    const prefix = l.prefix === undefined ? '• ' : String(l.prefix);
    const value = l.url ? fmt.link(l.value, l.url) : fmt.text(l.value);
    return `${fmt.text(prefix)}${fmt.bold(l.label + ':')} ${value}`;
  }
  return '';
}
const TG_FMT = { text: escHtml, bold: (s) => `<b>${escHtml(s)}</b>`, italic: (s) => `<i>${escHtml(s)}</i>`, link: (s, u) => `<a href="${escHtml(u)}">${escHtml(s)}</a>` };
const SLACK_FMT = { text: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), bold: (s) => `*${SLACK_FMT.text(s)}*`, italic: (s) => `_${SLACK_FMT.text(s)}_`, link: (s, u) => `<${u}|${SLACK_FMT.text(s)}>` };
function buttonRows(buttons) {
  const rows = [];
  for (const b of buttons || []) { const last = rows[rows.length - 1]; if (last && last.length < 2) last.push(b); else rows.push([b]); }
  return rows;
}

// Telegram / Slack calls are retried: a lead alert used to be lost to one
// slow handshake (Railway → api.telegram.org, "fetch failed" after Node's
// 250 ms happy-eyeballs switch to IPv6, which has no route out). A network
// error, 429 or 5xx is tried again (3 tries, 1 s then 3 s, Telegram's
// retry_after honoured up to 10 s); any other answer is final.
const RETRY_WAITS_MS = [1000, 3000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// "fetch failed" hides the reason in e.cause (ECONNRESET, ETIMEDOUT, …).
function netError(e) {
  const c = e && e.cause;
  const code = c && (c.code || (c.errors && c.errors[0] && c.errors[0].code));
  return [e && e.message, code || (c && c.message)].filter(Boolean).join(' · ') || 'network error';
}
async function postJson(url, body, { fetchImpl = fetch, waits = RETRY_WAITS_MS, timeoutMs = 15000 } = {}) {
  let last = null;
  for (let attempt = 0; ; attempt += 1) {
    let wait = waits[attempt];
    try {
      const r = await fetchImpl(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (r.status !== 429 && r.status < 500) return { res: r, attempts: attempt + 1 };
      last = { res: r };
      if (r.status === 429) {
        const j = await r.clone().json().catch(() => null);
        const after = Number(j && j.parameters && j.parameters.retry_after);
        if (after > 0) wait = wait === undefined ? undefined : Math.min(after * 1000, 10000);
      }
    } catch (e) {
      last = { error: netError(e) };
    }
    if (wait === undefined) return { ...last, attempts: attempt + 1 };
    await sleep(wait);
  }
}

async function sendTelegram(cfg, msg, opts) {
  const token = clean(cfg.bot_token, 200), chat = clean(cfg.chat_id, 64);
  if (!token || !chat) return { ok: false, error: 'Telegram bot_token / chat_id missing' };
  const text = msg.lines.map((l) => renderLine(l, TG_FMT)).join('\n');
  const out = await postJson(`https://api.telegram.org/bot${token}/sendMessage`, {
    chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: buttonRows(msg.buttons).map((row) => row.map((b) => ({ text: b.text, url: b.url }))) },
  }, opts);
  const tries = out.attempts > 1 ? ` (after ${out.attempts} tries)` : '';
  if (!out.res) return { ok: false, error: `${out.error}${tries}` };
  const j = await out.res.json().catch(() => null);
  return out.res.ok && j && j.ok ? { ok: true, attempts: out.attempts } : { ok: false, error: `${(j && j.description) || `Telegram ${out.res.status}`}${tries}` };
}

async function sendSlack(cfg, msg, opts) {
  const url = clean(cfg.webhook_url, 300);
  if (!/^https:\/\/hooks\.slack\.com\//.test(url)) return { ok: false, error: 'Slack webhook_url must start with https://hooks.slack.com/' };
  const text = msg.lines.map((l) => renderLine(l, SLACK_FMT)).join('\n');
  const out = await postJson(url, { text, blocks: [
    { type: 'section', text: { type: 'mrkdwn', text } },
    { type: 'actions', elements: msg.buttons.map((b) => ({ type: 'button', text: { type: 'plain_text', text: b.text }, url: b.url })) },
  ] }, opts);
  const tries = out.attempts > 1 ? ` (after ${out.attempts} tries)` : '';
  if (!out.res) return { ok: false, error: `${out.error}${tries}` };
  return out.res.ok ? { ok: true, attempts: out.attempts } : { ok: false, error: `Slack ${out.res.status} ${(await out.res.text()).slice(0, 120)}${tries}` };
}

async function deliver(channel, msg) {
  const cfg = channel.config || {};
  return channel.kind === 'telegram' ? sendTelegram(cfg, msg) : channel.kind === 'slack' ? sendSlack(cfg, msg) : { ok: false, error: 'Unknown channel kind' };
}

// The locations a channel sends for: its `location_ids` list, else the older
// single `location_id`; null = company-wide (every location).
function channelLocationIds(ch) {
  const ids = Array.isArray(ch.location_ids) ? ch.location_ids.filter(Boolean).map(String) : [];
  if (ids.length) return ids;
  return ch.location_id ? [String(ch.location_id)] : null;
}

// Active channels for a location (one channel may list several locations in
// `location_ids`; company-wide ones have no location at all) subscribed to
// ANY of `events`. A Demo location (the App Review account's, location_type
// 'Demo') never reaches company-wide channels. Until `location_ids` exists
// (DryOps supabase/add_channel_locations.sql) the first query fails and the
// lookup falls back to the single `location_id` column.
async function loadChannels(sbGet, events, locationId) {
  const evs = (Array.isArray(events) ? events : [events]).filter(Boolean);
  if (!evs.length) return [];
  const evFilter = evs.length === 1 ? `events.cs.{${evs[0]}}` : `or(${evs.map((e) => `events.cs.{${e}}`).join(',')})`;
  const loc = locationId ? encodeURIComponent(String(locationId)) : null;
  const multiFilter = loc ? `or(location_id.is.null,location_id.eq.${loc},location_ids.cs.{${loc}})` : 'location_id.is.null';
  const singleFilter = loc ? `or(location_id.is.null,location_id.eq.${loc})` : 'location_id.is.null';
  let rows = await sbGet(`notification_channels?active=eq.true&and=(${evFilter},${multiFilter})&select=id,kind,name,config,location_id,location_ids`);
  if (!Array.isArray(rows)) rows = await sbGet(`notification_channels?active=eq.true&and=(${evFilter},${singleFilter})&select=id,kind,name,config,location_id`);
  if (!Array.isArray(rows)) return [];
  // The query is a superset: keep a channel only when its own list covers this location.
  rows = rows.filter((r) => {
    const ids = channelLocationIds(r);
    return ids == null || (locationId != null && ids.includes(String(locationId)));
  });
  if (locationId && rows.some((r) => channelLocationIds(r) == null)) {
    const l = await sbGet(`locations?id=eq.${loc}&select=location_type`);
    if (Array.isArray(l) && l[0] && l[0].location_type === 'Demo') return rows.filter((r) => channelLocationIds(r) != null);
  }
  return rows;
}

// Fan out one message; failures are logged, never thrown.
async function notifyChannels({ sbGet, events, locationId, msg, log }) {
  const warn = log || ((...a) => console.warn('[notify]', ...a));
  let channels = [];
  try { channels = await loadChannels(sbGet, events, locationId); } catch (e) { warn('channels lookup failed', e.message); return 0; }
  let sent = 0;
  for (const ch of channels) {
    const r = await deliver(ch, msg).catch((e) => ({ ok: false, error: e.message }));
    if (r.ok) sent += 1; else warn(ch.kind, ch.name, r.error);
  }
  return sent;
}

module.exports = { postJson, netError, sendTelegram, sendSlack, deliver, loadChannels, channelLocationIds, notifyChannels, escHtml };
