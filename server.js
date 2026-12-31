const express = require('express');
const path = require('path');
const crypto = require('crypto');
const callAccess = require('./callAccess');
const { createCallrailBudget, orderAccounts } = require('./callrailBudget');
const { readCallrailCall, describeBody: describeCallrailBody } = require('./callrailPayload');
const jnScope = require('./jnScope');
const { descriptionCol, clientPhoneCol } = require('./jobSync');
const { storageCols } = require('./storage');
const jobPdf = require('./jobPdf');
const { clearDeleted } = require('./finSweep');

const app = express();
const PORT = process.env.PORT || 3000;
// DEPRECATED FALLBACK: this token is already exposed in git history and must be
// rotated in JobNimbus. Once rotated, set JN_TOKEN in Railway and delete the
// fallback below — the server will then refuse to start without the env var.
const JN_TOKEN = (process.env.JN_TOKEN || 'mg16mu4lyx064qcj').trim();
const JN_BASE = 'https://app.jobnimbus.com/api1';
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://aurbjoqmuzbisoirotdm.supabase.co').trim();
const SUPABASE_SERVICE_KEY = (process.env.SUPABASE_SERVICE_KEY || '').trim();
// Jobs ↔ DryOps lead sources: a job whose JobNimbus source is linked to a lead
// source gets that lead source (webhook, reconcile, backfill). leadSourceSync.js.
const leadSourceSync = require('./leadSourceSync')({ SUPABASE_URL, SUPABASE_SERVICE_KEY });
const { solePartnerId } = require('./leadSourceModel');
// Shared secret for the JobNimbus job webhook. Set in Railway env and include
// as ?token=... in the webhook URL configured in JobNimbus.
const JN_WEBHOOK_TOKEN = (process.env.JN_WEBHOOK_TOKEN || '').trim();
// Google Maps key for server-side geocoding in the job webhook. If unset,
// geocoding is skipped (jobs still upsert; they just won't get map coordinates).
const GOOGLE_MAPS_KEY = (process.env.GOOGLE_MAPS_KEY || '').trim();
// Where invite email links should land — the deployed DryOps WEB app. This URL
// must also be listed in Supabase Auth → URL Configuration → Redirect URLs, or
// Supabase ignores redirect_to and uses the project Site URL instead.
const WEB_APP_URL = (process.env.WEB_APP_URL || 'https://dryops.app').trim();
// Twilio (SMS for referral-program lead source invites). If unset, invite rows
// are still created but SMS sending reports "not configured" so owners can
// resend once the vars are added in Railway.
const TWILIO_ACCOUNT_SID = (process.env.TWILIO_ACCOUNT_SID || '').trim();
const TWILIO_AUTH_TOKEN = (process.env.TWILIO_AUTH_TOKEN || '').trim();
const TWILIO_FROM_NUMBER = (process.env.TWILIO_FROM_NUMBER || '').trim();
// Resend (email for referral-program invites while Twilio A2P approval is
// pending). EMAIL_FROM e.g. "DryOps <invites@yourdomain.com>" — the domain must
// be verified in Resend. Invites prefer SMS whenever Twilio is configured and
// the lead source has a phone; otherwise they go out by email.
const RESEND_API_KEY = (process.env.RESEND_API_KEY || '').trim();
const EMAIL_FROM = (process.env.EMAIL_FROM || '').trim();
// Lead-source portal field encryption (full TIN / bank numbers). 32-byte
// base64 key per version; AES-256-GCM with AAD binding ciphertext to
// row+field. Rotation: add LEAD_ENC_KEY_V2, flip LEAD_ENC_CURRENT, keep V1
// for reads until no v1: prefixes remain.
const LEAD_ENC_KEYS = {};
for (const [env, ver] of [['LEAD_ENC_KEY_V1', 'v1'], ['LEAD_ENC_KEY_V2', 'v2']]) {
  const raw = (process.env[env] || '').trim();
  if (!raw) continue;
  const buf = Buffer.from(raw, 'base64');
  if (buf.length === 32) LEAD_ENC_KEYS[ver] = buf;
  else console.warn(`WARNING: ${env} is not 32 bytes of base64 — ignored`);
}
const LEAD_ENC_CURRENT = LEAD_ENC_KEYS.v2 ? 'v2' : 'v1';
if (!LEAD_ENC_KEYS[LEAD_ENC_CURRENT]) {
  console.warn('WARNING: LEAD_ENC_KEY_V1 not set — lead-source portal signup/bank endpoints will 503 until it is.');
}
// CallRail (call tracking). API key + account id for pulling numbers/calls;
// a separate shared secret gates the post-call webhook (?token=... in the URL).
const CALLRAIL_API_KEY = (process.env.CALLRAIL_API_KEY || '').trim();
// Per-account API keys. A CallRail key belongs to a user, and CallRail refuses
// the same email on two separate accounts, so an expansion with its own
// account (BCI, A3) gets its own user + key. Comma-separated, each entry either
//   <key>                — the server asks CallRail which account(s) the key
//                          sees and registers them at boot (retrying if
//                          CallRail is down), or
//   <accountId>=<key>    — pinned to that account, no lookup.
// CALLRAIL_API_KEY stays the default for every account not listed (JN ENT and
// OGS Expansion share one user). Accounts reached this way are ingested even
// if CALLRAIL_ACCOUNT_IDS doesn't name them.
const CALLRAIL_API_KEYS = {};      // accountId → key
const CALLRAIL_BARE_KEYS = [];     // keys still waiting for their account lookup
const CALLRAIL_KEY_STATUS = {};    // key → { hint, state, error, accounts, at } for the admin listing (never the key itself)
const keyHint = (k) => '…' + String(k).slice(-4);
for (const entry of (process.env.CALLRAIL_API_KEYS || '').split(',').map(s => s.trim()).filter(Boolean)) {
  const i = entry.search(/[=:]/);
  if (i > 0) { const id = entry.slice(0, i).trim(), key = entry.slice(i + 1).trim(); if (id && key) CALLRAIL_API_KEYS[id] = key; }
  else CALLRAIL_BARE_KEYS.push(entry);
}
// Also accept one variable per account named by CallRail's numeric account
// id (what the CallRail UI shows, e.g. 938747669=BCI) with the key as the
// value — that is how the owner entered them on Railway. The numeric id is
// not the ACC… id the v3 API uses, so these are treated as bare keys and the
// account is looked up at boot like any other.
// Node quirk: process.env lists an all-digits name but returns undefined for
// its value (integer-like property names), so read the raw environment —
// /proc/self/environ on Linux (Railway), `env` elsewhere.
function rawEnvEntries() {
  const parse = (text, sep) => text.split(sep).filter(Boolean).map(l => { const i = l.indexOf('='); return i > 0 ? [l.slice(0, i), l.slice(i + 1)] : null; }).filter(Boolean);
  try { const fs = require('fs'); if (fs.existsSync('/proc/self/environ')) return parse(fs.readFileSync('/proc/self/environ', 'utf8'), '\0'); } catch {}
  try { return parse(require('child_process').execFileSync('env', { encoding: 'utf8' }), '\n'); } catch { return []; }
}
for (const [name, val] of rawEnvEntries()) {
  if (/^\d{6,}$/.test(name) && val && val.trim()) CALLRAIL_BARE_KEYS.push(val.trim());
}
function callrailKeyFor(accountId) { return CALLRAIL_API_KEYS[String(accountId)] || CALLRAIL_API_KEY; }
function callrailAuth(accountId) { return { Authorization: `Token token="${callrailKeyFor(accountId)}"`, Accept: 'application/json' }; }
// One or more CallRail account ids (comma-separated) — one API key can span
// several accounts. Accepts CALLRAIL_ACCOUNT_IDS or the legacy singular; ids
// that carry their own key in CALLRAIL_API_KEYS are included automatically
// (bare keys add theirs once the boot lookup resolves — the array is mutated
// in place so every module holding a reference sees them).
const CALLRAIL_ACCOUNT_IDS = Array.from(new Set([
  ...(process.env.CALLRAIL_ACCOUNT_IDS || process.env.CALLRAIL_ACCOUNT_ID || '').split(',').map(s => s.trim()).filter(Boolean),
  ...Object.keys(CALLRAIL_API_KEYS),
]));
function registerCallrailAccount(id, key) {
  id = String(id);
  if (!CALLRAIL_API_KEYS[id]) CALLRAIL_API_KEYS[id] = key;
  if (!CALLRAIL_ACCOUNT_IDS.includes(id)) CALLRAIL_ACCOUNT_IDS.push(id);
}
// Resolve bare keys → account ids. Runs at boot and again every 5 minutes
// until every bare key has resolved (a key whose user has no account, or
// that CallRail rejects, is logged each pass so it shows in Railway).
async function resolveBareCallrailKeys() {
  for (const key of CALLRAIL_BARE_KEYS.slice()) {
    const st = CALLRAIL_KEY_STATUS[key] = { hint: keyHint(key), state: 'pending', error: null, accounts: [], at: new Date().toISOString() };
    try {
      const r = await fetch('https://api.callrail.com/v3/a.json?per_page=100', { headers: { Authorization: `Token token="${key}"`, Accept: 'application/json' } });
      if (!r.ok) { st.error = `CallRail HTTP ${r.status}`; console.warn('[callrail] bare key', st.hint, 'rejected by CallRail:', r.status); continue; }
      const j = await r.json();
      const accounts = (j && (j.accounts || j.data)) || [];
      if (!accounts.length) { st.error = 'key sees no accounts'; console.warn('[callrail] bare key', st.hint, 'sees no accounts'); continue; }
      for (const a of accounts) registerCallrailAccount(a.id, key);
      CALLRAIL_BARE_KEYS.splice(CALLRAIL_BARE_KEYS.indexOf(key), 1);
      st.state = 'resolved'; st.accounts = accounts.map(a => `${a.id} ${a.name}`);
      console.log('[callrail] key', st.hint, '→ account(s)', st.accounts.join(', '));
    } catch (e) { st.error = e.message; console.warn('[callrail] bare key lookup failed:', e.message); }
  }
  if (CALLRAIL_BARE_KEYS.length) setTimeout(resolveBareCallrailKeys, 5 * 60 * 1000);
}
for (const [id, key] of Object.entries(CALLRAIL_API_KEYS)) CALLRAIL_KEY_STATUS[key] = { hint: keyHint(key), state: 'pinned', error: null, accounts: [id], at: null };
if (CALLRAIL_BARE_KEYS.length) resolveBareCallrailKeys();
const CALLRAIL_WEBHOOK_TOKEN = (process.env.CALLRAIL_WEBHOOK_TOKEN || '').trim();

// ── Fail fast on missing secrets ──────────────────────────────────────────────
if (!process.env.JN_TOKEN) {
  console.warn('WARNING: JN_TOKEN env var not set — using deprecated embedded token. Rotate the JobNimbus token and set JN_TOKEN in Railway.');
}
if (!SUPABASE_SERVICE_KEY) {
  console.error('FATAL: SUPABASE_SERVICE_KEY environment variable is not set. Refusing to start.');
  process.exit(1);
}

// ── CORS (allow all browser origins) ─────────────────────────────────────────
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Serve static files ────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
// The job PDF routes may carry a whole drying log in the body (jobPdf.js);
// a parser bound to that path runs first so the global 2 MB limit skips it.
app.use(jobPdf.JSON_LIMIT_PATH, express.json({ limit: jobPdf.JSON_LIMIT }));
app.use(express.json({ limit: '2mb' }));

// ── Auth middleware ───────────────────────────────────────────────────────────
// Clients send `Authorization: Bearer <Supabase user access token>` (a Supabase
// Auth JWT). We verify it against Supabase Auth and cache the result briefly so
// we don't hit Supabase on every proxied request.
const AUTH_CACHE_TTL_MS = 60 * 1000;
const AUTH_CACHE_MAX = 500;
const authCache = new Map(); // token → { userId, expiresAt }

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return res.status(401).json({ error: 'Missing bearer token' });
  const token = match[1];

  const cached = authCache.get(token);
  if (cached && cached.expiresAt > Date.now()) {
    req.userId = cached.userId;
    return next();
  }
  authCache.delete(token); // drop stale entry, if any

  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${token}`,
      },
    });
    if (r.status !== 200) return res.status(401).json({ error: 'Invalid or expired token' });
    const user = await r.json();
    if (!user || !user.id) return res.status(401).json({ error: 'Invalid or expired token' });

    if (authCache.size >= AUTH_CACHE_MAX) {
      authCache.delete(authCache.keys().next().value); // evict oldest entry
    }
    authCache.set(token, { userId: user.id, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
    req.userId = user.id;
    next();
  } catch (err) {
    console.error('[auth error]', err.message);
    res.status(502).json({ error: 'Auth verification failed' });
  }
}

// Must run after requireAuth. Looks up the caller's role in the profiles table.
async function requireAdmin(req, res, next) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${req.userId}&select=role`, {
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
      },
    });
    if (!r.ok) return res.status(403).json({ error: 'Admin access required' });
    const rows = await r.json();
    const role = Array.isArray(rows) && rows[0] ? rows[0].role : null;
    if (role !== 'admin' && role !== 'owner') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    next();
  } catch (err) {
    console.error('[admin check error]', err.message);
    res.status(502).json({ error: 'Role verification failed' });
  }
}

// Must run after requireAuth. Admin ONLY — unlike requireAdmin, owners are NOT
// admitted. Used for the user-lifecycle endpoints (list/ban/delete/password):
// the app exposes those to admins only, and letting owners at them would allow
// modifying other owners outside the UI's rules.
async function requireStrictAdmin(req, res, next) {
  try {
    const rows = await sbGet(`profiles?id=eq.${req.userId}&select=role`);
    const role = Array.isArray(rows) && rows[0] ? rows[0].role : null;
    if (role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    next();
  } catch (err) {
    console.error('[strict-admin check error]', err.message);
    res.status(502).json({ error: 'Role verification failed' });
  }
}

// Like requireAdmin but also allows the executive role — used ONLY for the
// CallRail endpoints (executives manage call tracking; they get no other writes).
// The verified role is left on req.callRole for handlers that scope by it.
function callAccessFor(roles) {
  return async function (req, res, next) {
    return requireAuth(req, res, async () => {
      try {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${req.userId}&select=role`, {
          headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
        });
        if (!r.ok) return res.status(403).json({ error: 'Access required' });
        const rows = await r.json();
        const role = Array.isArray(rows) && rows[0] ? rows[0].role : null;
        if (!roles.includes(role)) return res.status(403).json({ error: 'Access required' });
        req.callRole = role;
        next();
      } catch (err) {
        console.error('[call-access check error]', err.message);
        res.status(502).json({ error: 'Role verification failed' });
      }
    });
  };
}
const requireCallAccess = callAccessFor(['admin', 'owner', 'executive']);
// Settings → Call Tracking read access: expansion managers too (owner decision
// 2026-10-29), scoped to their locations' + unassigned numbers by the handler.
const requireCallViewAccess = callAccessFor(['admin', 'owner', 'executive', callAccess.MANAGER_ROLE]);

// ── JobNimbus API proxy (avoids CORS) ─────────────────────────────────────────
// EXCEPTION (deliberate, per owner decision 2026-07-02): the drying-log web
// tool served from public/ does an unauthenticated `GET /jnapi/jobs?q=...`
// job-search from the browser. That exact path+method stays open; everything
// else on /jnapi requires a Supabase JWT. Trade-off: anyone with the URL can
// search jobs by name. Remove this bypass if the drying-log tool is retired.
function jnapiAuth(req, res, next) {
  if (req.method === 'GET' && req.path === '/jobs') return next();
  return requireAuth(req, res, next);
}

// Demo profiles (profiles.is_demo — the App Review account) only reach JN jobs
// in their own locations, through the calls the app makes (jnScope.js).
// Everyone else passes through unchanged for now.
// select=* so a deploy ahead of the is_demo migration still resolves (is_demo
// is then undefined → pass-through). Cached like authCache.
const jnScopeCache = new Map(); // userId → { p, expiresAt }
async function loadJnScopeProfile(userId) {
  const hit = jnScopeCache.get(userId);
  if (hit && hit.expiresAt > Date.now()) return hit.p;
  const rows = await sbGet(`profiles?id=eq.${encodeURIComponent(userId)}&select=*`);
  const p = rows && rows[0] ? { is_demo: rows[0].is_demo === true, location_id: rows[0].location_id, location_ids: rows[0].location_ids } : null;
  if (p) {
    if (jnScopeCache.size >= AUTH_CACHE_MAX) jnScopeCache.delete(jnScopeCache.keys().next().value);
    jnScopeCache.set(userId, { p, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
  }
  return p;
}
async function jnapiScope(req, res, next) {
  if (!req.userId) return next(); // the open GET /jobs search above
  try {
    const p = await loadJnScopeProfile(req.userId);
    if (!p) return res.status(403).json({ error: 'Profile not found' });
    if (!p.is_demo) return next();
    const ids = jnScope.jnRequestJobIds(req.method, req.path, req.query, req.body);
    if (!ids) return res.status(403).json({ error: 'Not available on this account' });
    const rows = await sbGet(`jobs?jn_id=in.(${ids.map(encodeURIComponent).join(',')})&select=jn_id,location_id`);
    if (!jnScope.jobsInScope(ids, rows, jnScope.profileLocationIds(p))) return res.status(403).json({ error: 'Not available on this account' });
    next();
  } catch (err) {
    console.error('[jnapi scope error]', err.message);
    res.status(502).json({ error: 'Access check failed' });
  }
}
async function jnfilesScope(req, res, next) {
  try {
    const p = await loadJnScopeProfile(req.userId);
    if (!p) return res.status(403).json({ error: 'Profile not found' });
    if (p.is_demo) return res.status(403).json({ error: 'Not available on this account' });
    next();
  } catch (err) {
    console.error('[jnfiles scope error]', err.message);
    res.status(502).json({ error: 'Access check failed' });
  }
}

app.use('/jnapi', jnapiAuth, jnapiScope, async (req, res) => {
  const url = `${JN_BASE}${req.path}${req.url.includes('?') ? '?' + req.url.split('?')[1] : ''}`;
  console.log('[JN]', req.method, url);
  const hasBody = ['PUT', 'POST', 'PATCH'].includes(req.method) && req.body && Object.keys(req.body).length > 0;
  try {
    // NOTE: upstream headers are built fresh here — the client's Supabase JWT
    // (its Authorization header) is intentionally NOT forwarded to JobNimbus.
    const upstream = await fetch(url, {
      method: req.method,
      headers: {
        'Authorization': `bearer ${JN_TOKEN}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: hasBody ? JSON.stringify(req.body) : undefined,
    });
    const body = await upstream.text();
    res.status(upstream.status).set('Content-Type', 'application/json').send(body);
  } catch (err) {
    console.error('[JN proxy error]', err.message);
    res.status(502).json({ error: 'Proxy error', detail: err.message });
  }
});

// ── JobNimbus job webhook ─────────────────────────────────────────────────────
// JobNimbus POSTs here whenever a job is created or updated. Secret-gated by
// JN_WEBHOOK_TOKEN (Railway env), supplied as ?token=... in the webhook URL (or
// an X-Webhook-Token header). Maps the JN job payload to our jobs columns and
// upserts into Supabase with the service key. Uses PostgREST merge-duplicates so
// an update only touches the columns present in the payload (no accidental
// nulling of fields JobNimbus omits). `stage` is a generated column — never sent.
const WEBHOOK_DEPRECATED_TYPES = new Set([
  'Contents (do not use)', 'CONTENTS (old)', 'Abatement (Hidden)', 'Testing (not copied)',
  'MITIGATION (non contact)', 'A1 - SEATTLE', 'A1 RECON - SEATTLE', 'RECON', '24HR ROOFING PROS',
]);

function webhookTokenOk(req) {
  if (!JN_WEBHOOK_TOKEN) return false;
  const provided = String(req.query.token || req.headers['x-webhook-token'] || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(JN_WEBHOOK_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// JobNimbus timestamps are unix seconds; be tolerant of ISO strings too.
// JN account renames leave old name stamps behind, and DryOps groups metrics
// by sales_rep NAME — so alias all known variants of one human to a single
// canonical name at every ingestion point (webhook + backfill). One-time DB
// updates applied when an alias is added; this map keeps future syncs from
// re-splitting them.
const REP_NAME_ALIASES = {
  'Dylan Haycock PPO': 'Dylan Haycock', // same JN user (mc3jgr05pje9aho8vpmd1ba),
  'Dylan Haycock APO': 'Dylan Haycock', // renamed APO→PPO; merged 2026-08-21
};
function normalizeRepName(n) {
  const t = typeof n === 'string' ? n.trim() : n;
  return (t && REP_NAME_ALIASES[t]) || t;
}

function jnToISO(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return v > 0 ? new Date(v * 1000).toISOString() : undefined;
  if (/^\d+$/.test(String(v))) { const n = Number(v); return n > 0 ? new Date(n * 1000).toISOString() : undefined; }
  const d = new Date(v); return isNaN(d.getTime()) ? undefined : d.toISOString();
}
function jnToDate(v) { const iso = jnToISO(v); return iso ? iso.slice(0, 10) : undefined; }

// JobNimbus rolls each job's APPROVED invoices up onto the job record:
// approved_invoice_total / approved_invoice_due (+ last_invoice_date_invoice
// for the newest invoice's date). DryOps' Open AR sums approved_invoice_due
// over jobs in an AR status (see supabase/add_job_invoice_balance.sql in the
// app repo), so every path that writes a job row stores these. Only the
// job-level fields — parent_approved_* are the CONTACT's rollup across all its
// jobs and must not be used. Absent keys are left untouched (undefined).
function jnNum(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v); return Number.isFinite(n) ? n : undefined;
}
// JobNimbus job.source (JobSourceId) + source_name → jobs.jn_source_id / jn_source_name.
function jnSourceCols(job) {
  const out = {};
  if (!job || typeof job !== 'object') return out;
  const raw = job.source != null && typeof job.source === 'object' ? job.source.id : job.source;
  if (raw !== undefined && raw !== null && raw !== '' && /^\d+$/.test(String(raw))) out.jn_source_id = Number(raw);
  else if (raw === null || raw === '' || raw === 0) out.jn_source_id = null;
  if (job.source_name !== undefined) out.jn_source_name = job.source_name ? String(job.source_name).trim() : null;
  return out;
}

function invoiceBalanceCols(job) {
  const out = {};
  const total = jnNum(job.approved_invoice_total);
  const due = jnNum(job.approved_invoice_due);
  if (total !== undefined) out.approved_invoice_total = total;
  if (due !== undefined) out.approved_invoice_due = due;
  if (total !== undefined || due !== undefined) {
    // 0 means "no invoice yet" — keep the column null rather than epoch.
    const d = jnNum(job.last_invoice_date_invoice);
    out.last_invoice_date = d ? jnToDate(d) : null;
    out.invoice_balance_synced = new Date().toISOString();
  }
  return out;
}

// Modules mounted at the bottom of this file register here (homeowner.js:
// stage texts when a job's status moves forward). Fire-and-forget.
const hooks = { jobStatusChanged: null };

// The mirrored job columns from one JobNimbus job record (webhook payload or
// GET /jobs/:id) — shared by the webhook and jobSync.js (reconcile + per-job
// refresh), so every path maps the same fields the same way. Prefer JobNimbus
// cf_string_* keys; fall back to display-name keys where webhooks drop them.
function jnJobFields(job) {
  const pick = (...keys) => { for (const k of keys) { const v = job[k]; if (v !== undefined && v !== null && v !== '') return v; } return undefined; };
  const row = {};
  const set = (col, val) => { if (val !== undefined) row[col] = val; };
  const recordType = job.record_type_name;
  const addrParts = [job.address_line1, job.city, (job.state_text || job.state), job.zip].filter(Boolean);
  set('name', job.name || undefined);
  set('number', job.number != null && job.number !== '' ? String(job.number) : undefined);
  set('address', addrParts.length ? addrParts.join(', ') : undefined);
  set('claim_number', pick('cf_string_2', 'Claim Number', 'Claim #'));
  // Mobile, else home, else work: offices type the number into different
  // boxes (jobSync.clientPhoneCol). No number in the payload = column untouched.
  Object.assign(row, clientPhoneCol(job));
  set('adjuster_name', pick('cf_string_3', 'Adjuster Name', 'Adjuster'));
  set('adjuster_phone', pick('cf_string_4', 'Adjuster Phone'));
  set('adjuster_email', pick('cf_string_5', 'Adjuster Email'));
  set('lead_type', pick('cf_string_6', 'Lead Type'));
  set('insurance_type', pick('cf_string_7', 'Insurance or Not Insurance'));
  set('tested', pick('cf_string_8', 'Tested or Not Tested'));
  set('insurer', pick('cf_string_9', 'Insurance Company', 'Insurance Carrier', 'Carrier', 'Insurer'));
  set('cat', pick('cf_string_18', 'Category', 'Water Category'));
  set('sales_rep', normalizeRepName(pick('sales_rep_name'))); // JN built-in display name, e.g. "Jane Smith"
  set('date_loss', jnToDate(job.cf_date_1));
  set('date_start', jnToDate(job.start_date));
  set('record_type', recordType || undefined);
  set('status', job.status_name || undefined);
  // JN description → jobs.description ('' clears it; jobSync.descriptionCol).
  Object.assign(row, descriptionCol(job));
  // "In Storage?" / "# of Vaults" / "Supplemental Price" → in_storage,
  // storage_vaults, storage_monthly_price (storage.js; columns from the app's
  // supabase/add_job_storage.sql). Explicit false is kept; absent keys leave
  // the columns alone.
  Object.assign(row, storageCols(job));
  // JobNimbus lead source (every record type): the Stats "Lead Sources" panel
  // at testing locations groups by it (columns from add_job_intake.sql).
  Object.assign(row, jnSourceCols(job));
  if (job.active !== undefined) set('is_active', !!job.active);
  else if (job.is_active !== undefined) set('is_active', !!job.is_active);
  set('jn_created', jnToISO(job.date_created));
  set('jn_updated', jnToISO(job.date_modified || job.date_updated));
  Object.assign(row, invoiceBalanceCols(job));
  return row;
}

app.post('/webhooks/jobnimbus/jobs', async (req, res) => {
  if (!webhookTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });

  // Accept the record directly, or wrapped as {data:...} / an array of one.
  let job = req.body;
  if (job && typeof job === 'object' && job.data && typeof job.data === 'object') job = job.data;
  if (Array.isArray(job)) job = job[0];
  if (!job || typeof job !== 'object') return res.status(200).json({ ok: true, skipped: 'empty body' });

  const jnid = job.jnid || job.id || job.recid;
  if (!jnid) {
    console.warn('[jn-webhook] no jnid; keys=', Object.keys(job).slice(0, 40).join(','));
    return res.status(200).json({ ok: true, skipped: 'no jnid' });
  }
  // Log the payload key set (no PII) so we can confirm/adjust field mapping.
  console.log('[jn-webhook]', String(jnid), 'type=', job.record_type_name, 'status=', job.status_name, 'keys=', Object.keys(job).length);

  const recordType = job.record_type_name;
  if (recordType && WEBHOOK_DEPRECATED_TYPES.has(recordType)) {
    return res.status(200).json({ ok: true, skipped: 'deprecated type' });
  }

  const row = { jn_id: String(jnid), last_synced: new Date().toISOString(), ...jnJobFields(job) };
  const set = (col, val) => { if (val !== undefined) row[col] = val; };
  // JN's sales_rep user id → profiles.jn_user_id (salesRep.js), next to the name above.
  Object.assign(row, await salesRep.profileCol(job));

  // Resolve JobNimbus numeric location id -> our locations.id UUID. Unknown
  // ids (a location created in JN after our seed) get a placeholder row
  // auto-created so the job attaches immediately — an admin renames it later
  // in Settings → Locations (JN's API exposes no location names anywhere).
  const jnLocRaw = job.location && (job.location.id ?? job.location);
  if (jnLocRaw != null && /^\d+$/.test(String(jnLocRaw))) {
    const jnLocId = Number(jnLocRaw);
    set('jn_location_id', jnLocId);
    try {
      const locUuid = await ensureLocationForJnId(jnLocId);
      if (locUuid) set('location_id', locUuid);
    } catch (err) { console.error('[jn-webhook] location resolve error', err.message); }
  }

  // What we already have for this job (drives the enrichment-only-when-needed
  // logic below, so steady-state updates skip the extra contact/geocode calls).
  const existing = await getExistingJob(String(jnid));

  // Client name + contact_created from the related contact. Use the name in the
  // payload if present; fetch the contact from JobNimbus for the creation date
  // (needed by the stats "new contact within 120 days" rule) only when we don't
  // already have it stored.
  const rel = Array.isArray(job.related) ? job.related : [];
  const contactRef = rel.find(r => r && r.type === 'contact' && r.id);
  // Contact jnid: sibling jobs (mitigation ↔ contents) share it, which is the
  // first matching rule for "POs Referred" (packouts_by_location in the app
  // repo's add_po_contact_link_matching.sql).
  if (contactRef) set('jn_contact_id', String(contactRef.id));
  if (contactRef && contactRef.name) set('client_name', contactRef.name);
  if (contactRef && !(existing && existing.contact_created)) {
    const c = await jnGetContact(contactRef.id);
    if (c) {
      if (!row.client_name && c.name) set('client_name', c.name);
      if (c.contact_created) set('contact_created', c.contact_created);
    }
  }

  // Geocode when we have an address and either the job is new, has no
  // coordinates yet, or the address changed. Skips silently when neither
  // Apple Maps nor a Google key is configured.
  if (row.address && (apple.configured() || GOOGLE_MAPS_KEY)) {
    const needsGeocode = !existing || existing.lat == null || existing.address !== row.address;
    if (needsGeocode) {
      const coords = await geocode(row.address);
      if (coords) { set('lat', coords.lat); set('lng', coords.lng); }
    }
  }

  try {
    const up = await fetch(`${SUPABASE_URL}/rest/v1/jobs?on_conflict=jn_id`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify(row),
    });
    if (!up.ok) {
      const t = await up.text();
      console.error('[jn-webhook] upsert failed', up.status, t.slice(0, 300));
      return res.status(502).json({ ok: false, error: 'upsert failed' }); // JN may retry
    }
    if (row.jn_source_id !== undefined) {
      // The JobNimbus source → the DryOps lead source linked to it (fire-and-forget).
      leadSourceSync.applyToJnJob(String(jnid), {
        location_id: row.location_id || (existing && existing.location_id) || null,
        jn_source_id: row.jn_source_id,
        lead_source_company_id: existing ? existing.lead_source_company_id || null : null,
      });
    }
    const prevStatus = existing ? existing.status || null : null;
    if (row.status && row.status !== prevStatus && hooks.jobStatusChanged) {
      Promise.resolve()
        .then(() => hooks.jobStatusChanged({ jnId: String(jnid), prevStatus, newStatus: row.status, isNew: !existing }))
        .catch((e) => console.warn('[jn-webhook] status hook', e.message));
    }
    return res.status(200).json({ ok: true, jn_id: String(jnid) });
  } catch (err) {
    console.error('[jn-webhook] error', err.message);
    return res.status(502).json({ ok: false });
  }
});

// Current stored row for a job (null if new) — used to enrich only when needed.
async function getExistingJob(jnId) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/jobs?jn_id=eq.${encodeURIComponent(jnId)}&select=id,address,lat,contact_created,status,location_id,lead_source_company_id`, {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
    });
    const rows = await r.json();
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  } catch (err) { console.error('[jn-webhook] existing job lookup error', err.message); return null; }
}

// Fetch a JobNimbus contact for its name + creation date (contact_created).
async function jnGetContact(contactId) {
  try {
    const r = await fetch(`${JN_BASE}/contacts/${contactId}`, {
      headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
    });
    if (!r.ok) return null;
    const c = await r.json();
    const name = [c.first_name, c.last_name].filter(Boolean).join(' ');
    const contact_created = c.date_created ? new Date(c.date_created * 1000).toISOString() : undefined;
    return { name, contact_created };
  } catch (err) { console.error('[jn-webhook] contact fetch error', err.message); return null; }
}

// ── Free geocoding fallbacks (no key, no billing) ────────────────────────────
// Google returns REQUEST_DENIED while the Cloud project that owns
// GOOGLE_MAPS_KEY has no billing. Three keyless services back it up:
//   • US Census geocoder — exact US street addresses, no rate limit to speak of.
//   • Nominatim (OpenStreetMap) — exact addresses; policy is 1 req/s + UA, so
//     calls are throttled and cached.
//   • Photon (komoot / OSM) — partial input (streets, cities, POIs) for
//     type-ahead; weak on house numbers, which is why Census runs alongside.
// All return [{ formatted, lat, lng }], US-only.
const GEO_UA = 'DryOps/1.0 (https://dryops.app)';
const geoCache = new Map(); // key → { t, v }
function geoCacheGet(key) {
  const hit = geoCache.get(key);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.v;
  geoCache.delete(key);
  return null;
}
function geoCacheSet(key, v) {
  if (geoCache.size > 2000) geoCache.clear();
  geoCache.set(key, { t: Date.now(), v });
  return v;
}
function titleCase(str) {
  return String(str || '').toLowerCase().replace(/\b([a-z])/g, m => m.toUpperCase())
    .replace(/\b(Tx|Ok|Nm|La|Ar|Co|Ca|Az|Ny|Nj|Nc|Sc|Ga|Fl|Il|Oh|Mi|Wi|Mn|Mo|Ks|Ne|Nd|Sd|Wy|Mt|Id|Ut|Nv|Or|Wa|Ak|Hi|Va|Wv|Md|De|Pa|Ct|Ri|Ma|Vt|Nh|Me|Ky|Tn|Al|Ms|Ia|In|Dc)\b/g, m => m.toUpperCase());
}

async function censusGeocode(address) {
  const key = `census:${address.toLowerCase()}`;
  const cached = geoCacheGet(key);
  if (cached) return cached;
  try {
    const params = new URLSearchParams({ address: address.slice(0, 200), benchmark: 'Public_AR_Current', format: 'json' });
    const r = await fetch(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?${params}`, { headers: { 'User-Agent': GEO_UA } });
    if (!r.ok) return [];
    const d = await r.json().catch(() => null);
    const out = (((d || {}).result || {}).addressMatches || []).slice(0, 3).map(m => ({
      formatted: titleCase(m.matchedAddress).replace(/, (\d{5})$/, ' $1'),
      lat: Number(m.coordinates && m.coordinates.y),
      lng: Number(m.coordinates && m.coordinates.x),
    })).filter(x => Number.isFinite(x.lat) && Number.isFinite(x.lng) && x.formatted);
    return geoCacheSet(key, out);
  } catch (err) { console.error('[census] error', err.message); return []; }
}

let nominatimLast = 0;
async function nominatimSearch(q, limit = 5) {
  const key = `nominatim:${q.toLowerCase()}:${limit}`;
  const cached = geoCacheGet(key);
  if (cached) return cached;
  // Usage policy: max 1 request/second. Skip rather than queue when busy.
  const now = Date.now();
  if (now - nominatimLast < 1100) return [];
  nominatimLast = now;
  try {
    const params = new URLSearchParams({ q: q.slice(0, 200), format: 'jsonv2', countrycodes: 'us', limit: String(limit), addressdetails: '1' });
    const r = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, { headers: { 'User-Agent': GEO_UA } });
    if (!r.ok) return [];
    const rows = await r.json().catch(() => []);
    const out = (Array.isArray(rows) ? rows : []).map(x => {
      const a = x.address || {};
      const line1 = [a.house_number, a.road].filter(Boolean).join(' ') || (x.name || '');
      const city = a.city || a.town || a.village || a.hamlet || a.municipality || a.county || '';
      const formatted = [line1, city, [a.state, a.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
      return { formatted, lat: Number(x.lat), lng: Number(x.lon) };
    }).filter(x => x.formatted && Number.isFinite(x.lat) && Number.isFinite(x.lng));
    return geoCacheSet(key, out);
  } catch (err) { console.error('[nominatim] error', err.message); return []; }
}

// Photon ranks by proximity to lat/lon when given — default to the DFW metro
// (where the jobs are) so partial text doesn't wander to other states. The
// app can pass its own ?lat=&lng= to bias toward the device instead.
const GEO_BIAS_DEFAULT = { lat: 32.8, lon: -96.8 };
async function photonSearch(q, limit = 5, bias = GEO_BIAS_DEFAULT) {
  const query = String(q || '').trim();
  if (query.length < 3) return [];
  const key = `photon:${query.toLowerCase()}:${limit}:${bias.lat.toFixed(1)},${bias.lon.toFixed(1)}`;
  const cached = geoCacheGet(key);
  if (cached) return cached;
  try {
    const params = new URLSearchParams({
      q: query.slice(0, 200), limit: String(Math.min(limit * 2, 10)), lang: 'en',
      lat: String(bias.lat), lon: String(bias.lon),
    });
    const r = await fetch(`https://photon.komoot.io/api/?${params}`, { headers: { 'User-Agent': GEO_UA } });
    if (!r.ok) return [];
    const d = await r.json().catch(() => null);
    const seen = new Set();
    const out = [];
    for (const f of (d && d.features) || []) {
      const p = f.properties || {};
      const c = f.geometry && f.geometry.coordinates;
      if (p.countrycode !== 'US' || !Array.isArray(c) || c.length < 2) continue;
      const line1 = [p.housenumber, p.street].filter(Boolean).join(' ') || p.name || '';
      const cityLine = p.city || p.town || p.village || p.district || p.county || '';
      const stateLine = [p.state, p.postcode].filter(Boolean).join(' ');
      const formatted = [line1, cityLine, stateLine].filter(Boolean).join(', ');
      if (!formatted || seen.has(formatted)) continue;
      seen.add(formatted);
      // Components ride along so /places/details can fill street/city/state/zip
      // for a synthetic geo: place id (the New Job form needs them).
      out.push({ formatted, lat: Number(c[1]), lng: Number(c[0]),
        street: line1, city: cityLine, state: String(p.state || ''), zip: String(p.postcode || '') });
      if (out.length >= limit) break;
    }
    return geoCacheSet(key, out);
  } catch (err) { console.error('[photon] error', err.message); return []; }
}

function dedupeGeo(lists, limit = 5) {
  const seen = new Set();
  const out = [];
  for (const list of lists) for (const x of list || []) {
    const k = x.formatted.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
    if (out.length >= limit) return out;
  }
  return out;
}

/** Exact-address fallback chain (JN sync, /geocode best match). */
async function freeGeocode(address) {
  const census = await censusGeocode(address);
  if (census[0]) return census[0];
  const nom = await nominatimSearch(address, 1);
  if (nom[0]) return nom[0];
  const ph = await photonSearch(address, 1);
  return ph[0] || null;
}

/** Type-ahead fallback: Photon for partials, Census alongside when the text starts with a house number. */
async function freeSuggest(q, limit = 5, bias = GEO_BIAS_DEFAULT) {
  const startsWithNumber = /^\s*\d/.test(q);
  const [ph, census] = await Promise.all([photonSearch(q, limit, bias), startsWithNumber ? censusGeocode(q) : Promise.resolve([])]);
  return dedupeGeo([census, ph], limit);
}

function biasFromQuery(query) {
  const lat = Number(query.lat); const lon = Number(query.lng);
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : GEO_BIAS_DEFAULT;
}

// Apple Maps Server API (apple.js) — primary provider for geocode, type-ahead,
// ETAs and snapshots when APPLE_MAPS_* are set. Autocomplete pre-seeds
// `details:geo:<lat>,<lng>` in geoCache so /places/details answers from it.
const apple = require('./apple')(process.env, { geoCacheSet });
const { parseLatLng, simplifyPath, PATH_MAX_POINTS, fillZip } = require('./apple');

// Server-side geocode: Apple first, then Google (only when GOOGLE_MAPS_KEY is
// set; mirrors the app's geocodeAddress), then the keyless chain.
async function geocode(address) {
  if (apple.configured()) {
    const hits = await apple.geocode(address);
    if (hits[0]) return { lat: hits[0].lat, lng: hits[0].lng };
  }
  if (GOOGLE_MAPS_KEY) {
    try {
      const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${GOOGLE_MAPS_KEY}`);
      const d = r.ok ? await r.json().catch(() => null) : null;
      if (d && d.status === 'OK' && d.results && d.results.length) {
        const loc = d.results[0].geometry.location;
        return { lat: loc.lat, lng: loc.lng };
      }
      if (d && d.status !== 'ZERO_RESULTS') console.warn('[jn-webhook] geocode status', d.status, d.error_message || '');
    } catch (err) { console.error('[jn-webhook] geocode error', err.message); }
  }
  const alt = await freeGeocode(address);
  return alt ? { lat: alt.lat, lng: alt.lng } : null;
}

// Unwrap a webhook record that JobNimbus may send directly, as {data:...}, or
// as a one-element array.
function unwrapRecord(body) {
  let r = body;
  if (r && typeof r === 'object' && r.data && typeof r.data === 'object') r = r.data;
  if (Array.isArray(r)) r = r[0];
  return r && typeof r === 'object' ? r : null;
}

// Resolve the related job → our jobs.id (uuid) + location_id, so invoices and
// payments attach to the right job/location. Returns {} if no job match.
async function resolveJobRef(rec) {
  const rel = Array.isArray(rec.related) ? rec.related : [];
  const jobRef = rel.find(r => r && r.type === 'job' && r.id);
  if (!jobRef) return {};
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/jobs?jn_id=eq.${encodeURIComponent(jobRef.id)}&select=id,location_id`, {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
    });
    const rows = await r.json();
    if (Array.isArray(rows) && rows[0]) return { job_id: rows[0].id, location_id: rows[0].location_id || undefined };
  } catch (err) { console.error('[jn-webhook] job ref lookup error', err.message); }
  return {};
}

async function upsertRow(table, row) {
  const up = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=jn_id`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(row),
  });
  if (!up.ok) { const t = await up.text(); throw new Error(`${up.status} ${t.slice(0, 300)}`); }
}

// ── CallRail integration ──────────────────────────────────────────────────────
function callrailWebhookOk(req) {
  if (!CALLRAIL_WEBHOOK_TOKEN) return false;
  const provided = String(req.query.token || req.headers['x-webhook-token'] || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(CALLRAIL_WEBHOOK_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function normPhone(v) {
  const d = String(v ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : (d || null);
}
// Strict E.164 for outbound SMS (unlike normPhone's last-10 matching form).
// Bare 10-digit numbers are assumed US (+1).
function toE164(v) {
  const raw = String(v ?? '').trim();
  if (/^\+\d{8,15}$/.test(raw)) return raw;
  const d = raw.replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
}
async function sendSms(to, body) {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
    return { ok: false, error: 'SMS not configured (set TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER)' };
  }
  try {
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: to, From: TWILIO_FROM_NUMBER, Body: body }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) return { ok: false, error: (j && j.message) || `Twilio error ${r.status}` };
    return { ok: true, sid: j && j.sid };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
function callrailToISO(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const d = new Date(v); return isNaN(d.getTime()) ? undefined : d.toISOString();
}
async function sbGet(pathAndQuery) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
  });
  return r.ok ? r.json() : null;
}
async function sbUpsert(table, rowOrRows, conflictCol) {
  const up = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflictCol}`, {
    method: 'POST',
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(rowOrRows),
  });
  if (!up.ok) { const t = await up.text(); throw new Error(`${up.status} ${t.slice(0, 300)}`); }
}
async function sbRpc(fn) {
  await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
}
// Every request is counted per account (callrailBudget.js): CallRail allows
// 1,000 an hour / 10,000 a day per account, and a spent day blocks playback
// and the call strip for everyone. A 429 pauses reads on that account.
const callrailBudget = createCallrailBudget({
  hourlyLimit: Number(process.env.CALLRAIL_HOURLY_LIMIT) || 1000,
  dailyLimit: Number(process.env.CALLRAIL_DAILY_LIMIT) || 10000,
});
const callrailCallAccount = new Map(); // callrail call id → the account that answered for it
async function callrailApi(accountId, pathAndQuery) {
  if (callrailBudget.blockedMs(accountId) > 0) return { ok: false, status: 429, json: null, paused: true };
  callrailBudget.note(accountId);
  const r = await fetch(`https://api.callrail.com/v3/a/${accountId}/${pathAndQuery}`, {
    headers: callrailAuth(accountId),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  if (r.status === 429) {
    callrailBudget.block(accountId, r.headers.get('retry-after'));
    const u = callrailBudget.usage(accountId);
    console.warn(`[callrail] 429 on ${accountId} — reads paused ${Math.ceil(callrailBudget.blockedMs(accountId) / 60000)} min (counted here: ${u.hour}/h, ${u.day}/24h)`);
  } else if (r.ok) {
    const m = /^calls\/([^/.?]+)\.json/.exec(pathAndQuery);
    if (m) {
      if (callrailCallAccount.size > 5000) callrailCallAccount.clear();
      callrailCallAccount.set(decodeURIComponent(m[1]), String(accountId));
    }
  }
  return { ok: r.ok, status: r.status, json };
}
// Which accounts to ask for one call, likeliest first: the account that
// answered for it before, then the one that owns its tracking number, then
// the rest. Asking every account in turn cost up to four requests a lookup
// and charged the first account for calls that were never its own.
let callrailNumberAccounts = { at: 0, byNorm: new Map() };
async function callrailAccountsFor(callrailId) {
  const id = String(callrailId || '');
  const known = callrailCallAccount.get(id);
  if (known) return orderAccounts(CALLRAIL_ACCOUNT_IDS, known);
  if (!id || CALLRAIL_ACCOUNT_IDS.length < 2) return CALLRAIL_ACCOUNT_IDS.slice();
  try {
    if (Date.now() - callrailNumberAccounts.at > 10 * 60 * 1000) {
      const rows = (await sbGet('location_tracking_numbers?select=phone_norm,callrail_account_id&callrail_account_id=not.is.null&limit=2000')) || [];
      callrailNumberAccounts = { at: Date.now(), byNorm: new Map(rows.map((r) => [String(r.phone_norm), String(r.callrail_account_id)])) };
    }
    const call = ((await sbGet(`calls?callrail_id=eq.${encodeURIComponent(id)}&select=tracking_phone_number&limit=1`)) || [])[0];
    const norm = call && call.tracking_phone_number ? normPhone(call.tracking_phone_number) : null;
    return orderAccounts(CALLRAIL_ACCOUNT_IDS, norm ? callrailNumberAccounts.byNorm.get(String(norm)) : null);
  } catch { return CALLRAIL_ACCOUNT_IDS.slice(); }
}
if (SUPABASE_SERVICE_KEY) setInterval(() => {
  const rows = callrailBudget.snapshot().filter((u) => u.day);
  if (rows.length) console.log('[callrail] requests', rows.map((u) => `${u.account.slice(-6)} ${u.hour}/h ${u.day}/24h${u.paused_seconds ? ' PAUSED' : ''}`).join(' · '));
}, 60 * 60 * 1000).unref();
// Writes (POST/PUT) against the same account-scoped API.
async function callrailApiWrite(accountId, method, path, body) {
  callrailBudget.note(accountId);
  const r = await fetch(`https://api.callrail.com/v3/a/${accountId}/${path}`, {
    method,
    headers: { ...callrailAuth(accountId), 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { ok: r.ok, status: r.status, json, text: text.slice(0, 300) };
}
// Every account any of our keys can see (deduped by id). Each entry carries
// `key`: 'default' or the account id whose per-account key saw it.
async function callrailAccounts() {
  const keys = [['default', CALLRAIL_API_KEY], ...Object.entries(CALLRAIL_API_KEYS), ...CALLRAIL_BARE_KEYS.map(k => ['unresolved', k])].filter(([, k]) => k);
  const byId = new Map();
  for (const [label, key] of keys) {
    try {
      const r = await fetch('https://api.callrail.com/v3/a.json?per_page=100', {
        headers: { Authorization: `Token token="${key}"`, Accept: 'application/json' },
      });
      if (!r.ok) { console.warn('[callrail] accounts list failed for key', label, r.status); continue; }
      const j = await r.json();
      for (const a of (j && (j.accounts || j.data)) || []) if (!byId.has(String(a.id))) byId.set(String(a.id), { ...a, key: label });
    } catch (e) { console.warn('[callrail] accounts list error for key', label, e.message); }
  }
  return [...byId.values()];
}
// Optional CallRail fields we ask for on every pull: attribution (source…),
// plus the WYH review signals — tags ("Schedule Booked"), lead_status, the
// agent note, company and the shareable recording player link.
const CALLRAIL_CALL_FIELDS = 'source,medium,campaign,first_call,gclid,tags,lead_status,note,company_name,recording,recording_player,recording_duration';

// Fetch one page of calls. If the optional `fields` param 400s (a field name not
// valid for the account's plan poisons the whole request), retry with defaults.
async function fetchCallsPage(acct, page, fields, dateQ) {
  let r = await callrailApi(acct, `calls.json?per_page=250&page=${page}&fields=${fields}${dateQ}`);
  if (!r.ok && fields) r = await callrailApi(acct, `calls.json?per_page=250&page=${page}${dateQ}`);
  return r;
}

// Map a CallRail call object → our `calls` row (raw fields only; location/job
// resolution is done separately: inline for the webhook, set-based for backfill).
// `sparse` (webhook, single row): leave out the optional WYH fields CallRail
// did not send so a merge-duplicates upsert can't clobber tags / recording
// filled by the reconcile pull. Batch callers keep every key (PGRST102).
function mapCallRow(call, { sparse = false } = {}) {
  // Use null (not undefined) for every field: JSON.stringify drops undefined
  // keys, and PostgREST bulk insert requires all objects to share identical keys
  // (else PGRST102 "All object keys must match" rejects the whole batch).
  const src = call.source || (call.lead_source && call.lead_source.source) || null;
  // CallRail `tags` are an array of names (objects carry .name in some payloads).
  const tags = Array.isArray(call.tags)
    ? call.tags.map((t) => (typeof t === 'string' ? t : (t && (t.name || t.label)) || '')).map((t) => String(t).trim()).filter(Boolean)
    : (call.tags === undefined ? undefined : []);
  const optional = {
    tags: tags === undefined ? (sparse ? undefined : []) : tags,
    lead_status: call.lead_status === undefined ? (sparse ? undefined : null) : (call.lead_status || null),
    callrail_note: call.note === undefined ? (sparse ? undefined : null) : (call.note || null),
    company_name: call.company_name === undefined ? (sparse ? undefined : null) : (call.company_name || null),
    recording_url: (call.recording_player === undefined && call.recording === undefined) ? (sparse ? undefined : null) : (call.recording_player || call.recording || null),
    recording_duration: call.recording_duration === undefined ? (sparse ? undefined : null)
      : (call.recording_duration != null && call.recording_duration !== '' ? Number(call.recording_duration) : null),
  };
  if (sparse) for (const k of Object.keys(optional)) if (optional[k] === undefined) delete optional[k];
  return {
    ...optional,
    callrail_id: String(call.id ?? call.call_id ?? ''),
    tracking_phone_number: call.tracking_phone_number || null,
    customer_phone_number: call.customer_phone_number || null,
    direction: call.direction || null,
    duration: call.duration != null && call.duration !== '' ? Number(call.duration) : null,
    answered: typeof call.answered === 'boolean' ? call.answered : null,
    voicemail: typeof call.voicemail === 'boolean' ? call.voicemail : null,
    first_call: typeof call.first_call === 'boolean' ? call.first_call : null,
    source: src,
    medium: call.medium || null,
    campaign: call.campaign || null,
    gclid: call.gclid || null,
    customer_name: call.customer_name || null,
    customer_city: call.customer_city || null,
    customer_state: call.customer_state || null,
    value: call.value != null && call.value !== '' ? Number(call.value) : null,
    start_time: callrailToISO(call.start_time) ?? null,
    last_synced: new Date().toISOString(),
  };
}

// Call pushes (callAlerts.js): owners on a ringing new caller, expansion
// managers once a call is ready to review. One Expo sender (push.js).
const pushSender = require('./push')({ SUPABASE_URL, SUPABASE_SERVICE_KEY, sbGet });
// Schedule pushes (assigned / taken off / cancelled), fed by syncVisitJnTask below.
const { createPhotoSync, registerPhotoSyncRoutes } = require('./photoSync');
const visitPush = require('./visitPush')({ push: pushSender, sbGet, sbPatch: (...a) => sbPatch(...a) });
const callAlerts = require('./callAlerts')({ SUPABASE_URL, SUPABASE_SERVICE_KEY, sbGet, push: pushSender, callrailApi, callrailAccountsFor, CALLRAIL_ACCOUNT_IDS });

// Post-call webhook: CallRail POSTs each completed call here in real time.
// CallRail may post JSON or a form with the call as a JSON string; both parse.
app.post('/webhooks/callrail/calls', express.urlencoded({ extended: true, limit: '2mb' }), async (req, res) => {
  if (!callrailWebhookOk(req)) {
    // Loud on purpose: the Aug 2026 outage was invisible because rejected
    // deliveries logged nothing — CallRail showed the webhook "live" while
    // every POST 401'd. This line makes token drift show up in Railway logs.
    console.warn('[callrail-webhook] rejected delivery:',
      CALLRAIL_WEBHOOK_TOKEN ? 'token mismatch (check ?token= in the CallRail webhook URL)' : 'CALLRAIL_WEBHOOK_TOKEN env var is not set');
    return res.status(401).json({ error: 'unauthorized' });
  }
  // Any envelope CallRail uses, with the CAL… id from resource_id / id / call_id
  // (callrailPayload.js). A skipped delivery is LOGGED (keys only): on
  // 2026-11-03 every delivery was silently skipped as "no id".
  const call = readCallrailCall(req.body);
  if (!call) {
    console.warn('[callrail-webhook] skipped delivery (no call id):', JSON.stringify(describeCallrailBody(req.body, req.get('content-type'))));
    return res.status(200).json({ ok: true, skipped: 'no id' });
  }

  const row = mapCallRow(call, { sparse: true });
  if (!row.callrail_id) {
    console.warn('[callrail-webhook] skipped delivery (unmapped id):', JSON.stringify(describeCallrailBody(req.body, req.get('content-type'))));
    return res.status(200).json({ ok: true, skipped: 'no id' });
  }

  // Pre-call deliveries (phone still ringing) carry the caller but no
  // duration/answered/voicemail yet. Drop those keys so a pre-call that lands
  // late or is retried can never blank a finished call; the post-call delivery
  // or the reconcile fills them in. The app treats "started recently, no
  // answered/duration" as a live call (lib/calls.ts isLiveCall).
  // Which delivery this is: the installer tags each URL (&event=pre_call |
  // post_call | outbound | updated). Untagged (old URLs, until the refresh
  // reinstalls them): a ringing call carries no duration / answer, or an
  // unanswered zero-length call a few seconds old — never a finished miss yet.
  const event = String(req.query.event || '');
  const startedAgo = Date.now() - (Date.parse(call.start_time) || Date.now());
  const preCall = event
    ? event === 'pre_call'
    : (call.duration === undefined && call.answered === undefined)
      || (call.answered !== true && !(Number(call.duration) > 0) && startedAgo < 20 * 1000);
  const settled = event === 'post_call' || event === 'outbound' || event === 'updated';
  if (preCall) { delete row.duration; delete row.answered; delete row.voicemail; }

  try {
    // Resolve location from the tracking-number assignment.
    const trackNorm = normPhone(call.tracking_phone_number);
    if (trackNorm) {
      const t = await sbGet(`location_tracking_numbers?phone_norm=eq.${trackNorm}&select=location_id&limit=1`);
      if (Array.isArray(t) && t[0] && t[0].location_id) row.location_id = t[0].location_id;
    }
    // Resolve job from the caller number. CallRail lines are mitigation
    // lines, so prefer a Mitigation job, then the tracking number's location,
    // then an active job, then the newest (same order as callrail_resolve_all
    // in the app repo's supabase/add_call_matching_mitigation.sql).
    const custNorm = normPhone(call.customer_phone_number);
    if (custNorm) {
      const pick = (rows) => {
        const list = Array.isArray(rows) ? rows : [];
        const rank = (j) => [j.record_type === 'Mitigation' ? 0 : 1, row.location_id && j.location_id === row.location_id ? 0 : 1, j.is_active === false ? 1 : 0];
        return list.slice().sort((a, b) => {
          const ra = rank(a), rb = rank(b);
          for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
          return String(b.jn_created || '').localeCompare(String(a.jn_created || ''));
        })[0] || null;
      };
      const j = [pick(await sbGet(`jobs?client_phone_norm=eq.${custNorm}&select=id,date_contacted,location_id,record_type,is_active,jn_created&order=jn_created.desc&limit=25`))];
      if (j[0]) {
        row.job_id = j[0].id;
        // Set date_contacted to the earliest matched INBOUND call (outbound
        // callbacks now arrive here too — they are WYH's callback signal, not
        // first contact).
        if (row.direction !== 'outbound' && row.start_time && (!j[0].date_contacted || new Date(row.start_time) < new Date(j[0].date_contacted))) {
          await fetch(`${SUPABASE_URL}/rest/v1/jobs?id=eq.${row.job_id}`, {
            method: 'PATCH',
            headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
            body: JSON.stringify({ date_contacted: row.start_time }),
          });
        }
      }
    }
    await sbUpsert('calls', row, 'callrail_id');
    // Call-modified delivery carrying the AI summary → post the JobNimbus
    // "Phone Call" activity now (intake.js postCallActivities, targeted) instead
    // of at the next 10-minute sweep. Harmless when the call has no job yet or
    // the activity already exists: the targeted run finds nothing to do.
    const changes = Array.isArray(call.changes) ? call.changes.map(String)
      : (call.changes && typeof call.changes === 'object') ? Object.keys(call.changes) : [];
    const summaryReady = !preCall && (changes.includes('call_summary') || (typeof call.call_summary === 'string' && call.call_summary.trim().length > 0));
    if (summaryReady) {
      setTimeout(() => intake.postCallActivities({ callrailId: row.callrail_id }).catch((e) => console.warn('[callrail-webhook] instant activity failed', e.message)), 500);
    }
    // Push owners / managers (never blocks the 200 CallRail waits for).
    callAlerts.onCallEvent({ ...row }, { preCall, settled }).catch((e) => console.warn('[callrail-webhook] call push failed', e.message));
    return res.status(200).json({ ok: true, callrail_id: row.callrail_id, event: event || null, pre_call: preCall, summary_ready: summaryReady, location_id: row.location_id || null, job_id: row.job_id || null });
  } catch (err) {
    console.error('[callrail-webhook] error', err.message);
    return res.status(502).json({ ok: false, error: err.message });
  }
});

// ── CallRail webhook installer ────────────────────────────────────────────────
// CallRail configures webhooks per company (one "Webhooks" integration each),
// so a new company or a URL change means clicking through every company in
// both accounts. These routes do it through the API instead:
//   GET  /admin/callrail/webhooks          what every company points at today
//   POST /admin/callrail/webhooks          { dry_run?: true, company_ids?: [] }
// POST makes sure each active company's Webhooks integration lists our
// /webhooks/callrail/calls URL (with the token) for pre-call, post-call,
// outbound post-call and call-modified events. Other URLs and other event
// keys already on the integration are kept. dry_run defaults to TRUE — the
// response shows what would change; send { dry_run: false } to apply.
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://dryops-server-production.up.railway.app').trim().replace(/\/+$/, '');
// Texting (sms.js, 2026-10-28): the two SMS keys post to /webhooks/callrail/sms
// instead, so every key has its own URL — webhookTargets() is the single map.
const { webhookTargets: callrailWebhookTargets } = require('./sms');
const CALLRAIL_WEBHOOK_EVENTS = ['pre_call_webhook', 'post_call_webhook', 'post_outbound_call_webhook', 'updated_call_webhook', 'sms_received_webhook', 'sms_sent_webhook'];
function callrailWebhookUrls() { return callrailWebhookTargets(PUBLIC_BASE_URL, CALLRAIL_WEBHOOK_TOKEN); }
function callrailWebhookUrl() { return callrailWebhookUrls().post_call_webhook; }
async function callrailCompanies(acct) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await callrailApi(acct, `companies.json?per_page=250&page=${page}`);
    if (!r.ok) throw new Error(`companies ${acct} HTTP ${r.status}`);
    const list = (r.json && (r.json.companies || r.json.data)) || [];
    out.push(...list);
    if (list.length < 250) break;
  }
  return out;
}
async function callrailWebhookIntegration(acct, companyId) {
  const r = await callrailApi(acct, `integrations.json?company_id=${encodeURIComponent(companyId)}&per_page=100`);
  if (!r.ok) throw new Error(`integrations ${companyId} HTTP ${r.status}`);
  const list = (r.json && (r.json.integrations || r.json.data)) || [];
  return list.find(i => String(i.type || '').toLowerCase() === 'webhooks') || null;
}
// Per event: 'ok' (our URL, current token), 'stale' (our URL, old token) or 'missing'.
function callrailWebhookCoverage(config, urls) {
  const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String);
  return Object.fromEntries(CALLRAIL_WEBHOOK_EVENTS.map(k => {
    const target = urls[k];
    const base = target.split('?')[0];
    const ours = arr(config && config[k]).filter(u => u.split('?')[0] === base);
    return [k, ours.includes(target) ? 'ok' : ours.length ? 'stale' : 'missing'];
  }));
}
app.get('/admin/callrail/webhooks', requireCallAccess, async (req, res) => {
  if (!CALLRAIL_API_KEY || !CALLRAIL_ACCOUNT_IDS.length) return res.status(400).json({ error: 'CallRail is not configured on the server' });
  if (!CALLRAIL_WEBHOOK_TOKEN) return res.status(400).json({ error: 'CALLRAIL_WEBHOOK_TOKEN is not set' });
  try {
    const url = callrailWebhookUrl();
    const urls = callrailWebhookUrls();
    const nameById = Object.fromEntries((await callrailAccounts()).map(a => [String(a.id), a.name]));
    const companies = [];
    for (const acct of CALLRAIL_ACCOUNT_IDS) {
      for (const c of await callrailCompanies(acct)) {
        let integration = null, error;
        try { integration = await callrailWebhookIntegration(acct, c.id); } catch (e) { error = e.message; }
        const config = (integration && integration.config) || {};
        companies.push({
          account_id: acct, account: nameById[String(acct)] || null,
          company_id: c.id, company: c.name, status: c.status || null,
          integration_id: integration ? integration.id : null,
          state: integration ? integration.state : null,
          events: callrailWebhookCoverage(config, urls),
          other_urls: Object.fromEntries(Object.entries(config).filter(([k]) => !CALLRAIL_WEBHOOK_EVENTS.includes(k))),
          error,
        });
      }
    }
    return res.json({ ok: true, webhook_url: url.replace(/token=[^&]*/, 'token=…'), companies });
  } catch (err) { return res.status(502).json({ error: err.message }); }
});
// Core of the installer, shared by the admin route and the weekly refresh.
// Resolves { summary, results } — never throws for a single company; a
// companies-list failure for an account is reported as one 'failed' entry.
async function installCallrailWebhooks({ dryRun = true, only = null } = {}) {
  const urls = callrailWebhookUrls();
  const url = urls.post_call_webhook;
  const results = [];
  for (const acct of CALLRAIL_ACCOUNT_IDS) {
    let companies;
    try { companies = await callrailCompanies(acct); }
    catch (e) { results.push({ account_id: acct, company_id: null, company: null, action: 'failed', error: e.message }); continue; }
    for (const c of companies) {
      if (only && !only.has(String(c.id))) continue;
      const entry = { account_id: acct, company_id: c.id, company: c.name, action: 'unchanged' };
      results.push(entry);
      if (c.status && String(c.status).toLowerCase() !== 'active') { entry.action = 'skipped'; entry.reason = `company ${c.status}`; continue; }
      try {
        const existing = await callrailWebhookIntegration(acct, c.id);
        const config = { ...((existing && existing.config) || {}) };
        let changed = false;
        for (const k of CALLRAIL_WEBHOOK_EVENTS) {
          const target = urls[k];
          const base = target.split('?')[0];
          const cur = (Array.isArray(config[k]) ? config[k] : config[k] ? [config[k]] : []).map(String);
          // Replace any older URL of ours (e.g. rotated token), keep foreign URLs.
          const next = [...cur.filter(u => u.split('?')[0] !== base), target];
          if (cur.length !== next.length || cur.some((u, i) => u !== next[i])) { config[k] = next; changed = true; }
        }
        const wasInactive = !!(existing && existing.state && existing.state !== 'active');
        if (existing && !changed && !wasInactive) continue;
        entry.action = existing ? 'updated' : 'created';
        entry.events = Object.fromEntries(CALLRAIL_WEBHOOK_EVENTS.map(k => [k, config[k]]));
        if (dryRun) continue;
        const r = existing
          ? await callrailApiWrite(acct, 'PUT', `integrations/${encodeURIComponent(existing.id)}.json`, { state: 'active', config })
          : await callrailApiWrite(acct, 'POST', 'integrations.json', { type: 'Webhooks', company_id: c.id, config });
        if (!r.ok) { entry.action = 'failed'; entry.error = `CallRail HTTP ${r.status} ${r.text}`; }
        else entry.integration_id = (r.json && r.json.id) || (existing && existing.id) || null;
      } catch (e) { entry.action = 'failed'; entry.error = e.message; }
    }
  }
  const summary = results.reduce((m, r) => { m[r.action] = (m[r.action] || 0) + 1; return m; }, {});
  console.log('[callrail-webhooks]', dryRun ? 'dry run' : 'applied', JSON.stringify(summary));
  return { summary, results, url };
}
app.post('/admin/callrail/webhooks', requireCallAccess, async (req, res) => {
  if (!CALLRAIL_API_KEY || !CALLRAIL_ACCOUNT_IDS.length) return res.status(400).json({ error: 'CallRail is not configured on the server' });
  if (!CALLRAIL_WEBHOOK_TOKEN) return res.status(400).json({ error: 'CALLRAIL_WEBHOOK_TOKEN is not set' });
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  const only = Array.isArray(body.company_ids) && body.company_ids.length ? new Set(body.company_ids.map(String)) : null;
  try {
    const { summary, results, url } = await installCallrailWebhooks({ dryRun, only });
    return res.json({ ok: true, dry_run: dryRun, webhook_url: url.replace(/token=[^&]*/, 'token=…'), summary, results });
  } catch (err) { return res.status(502).json({ error: err.message }); }
});

// Weekly refresh: new CallRail companies (and new numbers under them) get the
// webhooks without anyone clicking through CallRail. Runs Monday 06:00
// America/Chicago (first hourly tick inside that hour), applies for real, and
// is idempotent — an unchanged company costs one GET and no write. A failure
// (e.g. the key went read-only again) is logged loudly for Railway.
let callrailWebhooksWeeklyKey = null;
async function callrailWebhooksWeeklyTick() {
  if (!CALLRAIL_API_KEY || !CALLRAIL_ACCOUNT_IDS.length || !CALLRAIL_WEBHOOK_TOKEN) return;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).map(p => [p.type, p.value]));
  if (parts.weekday !== 'Mon' || Number(parts.hour) !== 6) return;
  const key = `${parts.year}-${parts.month}-${parts.day}`;
  if (callrailWebhooksWeeklyKey === key) return;
  callrailWebhooksWeeklyKey = key;
  try {
    const { summary, results } = await installCallrailWebhooks({ dryRun: false });
    const failed = results.filter(r => r.action === 'failed');
    if (failed.length) console.error('[callrail-webhooks] weekly refresh had failures:', failed.map(f => `${f.company || f.account_id}: ${f.error}`).join('; '));
    else console.log('[callrail-webhooks] weekly refresh ok', JSON.stringify(summary));
  } catch (err) {
    console.error('[callrail-webhooks] weekly refresh failed:', err.message);
  }
}
if (SUPABASE_SERVICE_KEY) setInterval(callrailWebhooksWeeklyTick, 60 * 60 * 1000);
// Also once ~90 s after each deploy, so a change to the webhook URLs (e.g. the
// &event= tags, 2026-11-03) reaches CallRail without waiting for Monday.
if (SUPABASE_SERVICE_KEY && CALLRAIL_API_KEY && CALLRAIL_ACCOUNT_IDS.length && CALLRAIL_WEBHOOK_TOKEN) {
  setTimeout(async () => {
    try {
      const { summary, results } = await installCallrailWebhooks({ dryRun: false });
      const failed = results.filter(r => r.action === 'failed');
      if (failed.length) console.error('[callrail-webhooks] boot refresh had failures:', failed.map(f => `${f.company || f.account_id}: ${f.error}`).join('; '));
      else console.log('[callrail-webhooks] boot refresh ok', JSON.stringify(summary));
    } catch (err) { console.error('[callrail-webhooks] boot refresh failed:', err.message); }
  }, 90 * 1000).unref?.();
}

// Every CallRail account the API key can reach, with whether the server
// ingests it (CALLRAIL_ACCOUNT_IDS). Used when a new expansion gets its own
// CallRail account: add the API user to that account, read its id here, add
// it to CALLRAIL_ACCOUNT_IDS on Railway, then backfill + install webhooks.
// Before any ids are configured it is reachable without auth (first setup).
app.get('/admin/callrail/accounts', (req, res, next) => CALLRAIL_ACCOUNT_IDS.length ? requireCallAccess(req, res, next) : next(), async (req, res) => {
  if (!CALLRAIL_API_KEY && !Object.keys(CALLRAIL_API_KEYS).length && !CALLRAIL_BARE_KEYS.length) return res.status(400).json({ error: 'CALLRAIL_API_KEY is not set' });
  try {
    const accounts = await callrailAccounts();
    const configured = new Set(CALLRAIL_ACCOUNT_IDS.map(String));
    const seen = new Set(accounts.map(a => String(a.id)));
    return res.json({
      ok: true,
      accounts: accounts.map(a => ({ id: a.id, name: a.name, status: a.status || null, configured: configured.has(String(a.id)), key: a.key })),
      // Configured ids the key can no longer see (user removed from the account?).
      unreachable: CALLRAIL_ACCOUNT_IDS.filter(id => !seen.has(String(id))),
      // CALLRAIL_API_KEYS entries: pinned / resolved / pending (+ last error). Empty = env var not set on this deploy.
      extra_keys: Object.values(CALLRAIL_KEY_STATUS),
      // Requests this server sent per account in the last hour / 24 hours (since its last restart).
      usage: callrailBudget.snapshot(),
      default_key: CALLRAIL_API_KEY ? keyHint(CALLRAIL_API_KEY) : null,
    });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

// TEMPORARY self-disabling diagnostic: reports what CallRail's calls endpoint
// returns per account (HTTP status + total count only — NO call data), while the
// calls table is still empty. Returns 410 once any calls exist. Same safe pattern
// as the accounts setup helper; lets setup verify the pull without app/alerts.
app.get('/admin/callrail/diag', async (req, res) => {
  if (!CALLRAIL_API_KEY || !CALLRAIL_ACCOUNT_IDS.length) return res.status(400).json({ error: 'CallRail is not configured' });
  const existing = await sbGet('calls?select=id&limit=1');
  if (Array.isArray(existing) && existing.length) return res.status(410).json({ error: 'Calls already present; diagnostic disabled' });
  const err = (x) => x.ok ? undefined : ((x.json && (x.json.error || x.json.message)) || `HTTP ${x.status}`);
  const out = [];
  for (const acct of CALLRAIL_ACCOUNT_IDS) {
    const wf = await callrailApi(acct, 'calls.json?per_page=1&fields=source,medium,campaign,first_call,gclid&date_range=last_90_days');
    const nf = await callrailApi(acct, 'calls.json?per_page=1&date_range=last_90_days');
    const nfAll = await callrailApi(acct, 'calls.json?per_page=1&date_range=all_time');
    out.push({
      account: acct,
      with_fields: { status: wf.status, total_90d: wf.json ? (wf.json.total_records ?? null) : null, error: err(wf) },
      no_fields:   { status: nf.status, total_90d: nf.json ? (nf.json.total_records ?? null) : null, error: err(nf) },
      all_time:    { status: nfAll.status, total: nfAll.json ? (nfAll.json.total_records ?? null) : null, error: err(nfAll) },
    });
  }
  return res.json({ ok: true, accounts: out, running: callrailBackfillRunning, last_backfill: lastBackfillResult });
});

// List CallRail tracking numbers (flattened from trackers), for the admin
// assignment UI. The app fetches current assignments + suggestions itself.
// Expansion managers get only numbers that are unassigned or assigned to one of
// their locations (callAccess.js); same response shape.
app.get('/admin/callrail/numbers', requireCallViewAccess, async (req, res) => {
  if (!CALLRAIL_API_KEY || !CALLRAIL_ACCOUNT_IDS.length) return res.status(400).json({ error: 'CallRail is not configured on the server' });
  try {
    const nameById = Object.fromEntries((await callrailAccounts()).map(a => [a.id, a.name]));
    const numbers = [];
    for (const acct of CALLRAIL_ACCOUNT_IDS) {
      for (let page = 1; page <= 20; page++) {
        const r = await callrailApi(acct, `trackers.json?per_page=250&page=${page}`);
        if (!r.ok) break;
        const trackers = (r.json && (r.json.trackers || r.json.data)) || [];
        for (const t of trackers) {
          const nums = t.tracking_numbers || (t.tracking_number ? [t.tracking_number] : []);
          for (const n of nums) {
            numbers.push({
              tracking_phone_number: n,
              tracker_id: t.id || null,
              tracker_name: t.name || null,
              company_id: (t.company && t.company.id) || t.company_id || null,
              company_name: (t.company && t.company.name) || null,
              account_id: acct,
              account_name: nameById[acct] || null,
              status: t.status || null,
            });
          }
        }
        const totalPages = r.json && (r.json.total_pages || r.json.pages);
        if (trackers.length < 250 || (totalPages && page >= totalPages)) break;
      }
    }
    if (req.callRole === callAccess.MANAGER_ROLE) {
      const actor = await intake.loadActor(req);
      if (!actor) return res.status(403).json({ error: 'Profile not found' });
      // Fail closed: without the assignment list we can't tell what's foreign.
      const rows = await sbGet('location_tracking_numbers?active=eq.true&select=phone_norm,location_id');
      if (!Array.isArray(rows)) return res.status(502).json({ error: 'Could not load tracking number assignments' });
      const assigned = callAccess.assignmentsByNorm(rows);
      return res.json({ ok: true, numbers: numbers.filter(n => callAccess.numberVisibleTo(n.tracking_phone_number, assigned, actor.locs)) });
    }
    return res.json({ ok: true, numbers });
  } catch (err) {
    console.error('[callrail-numbers] error', err.message);
    return res.status(502).json({ error: err.message });
  }
});

// Historical backfill: pull calls (all accounts) in a date range, bulk-upsert,
// then resolve location/job/date_contacted set-based. Runs in the BACKGROUND —
// responds 202 immediately so long pulls can't time out; progress is logged.
let callrailBackfillRunning = false;
let lastBackfillResult = null; // captured for the self-disabling diag endpoint
app.post('/admin/callrail/backfill', requireCallAccess, async (req, res) => {
  if (!CALLRAIL_API_KEY || !CALLRAIL_ACCOUNT_IDS.length) return res.status(400).json({ error: 'CallRail is not configured on the server' });
  if (callrailBackfillRunning) return res.status(409).json({ error: 'A backfill is already running' });
  const { start_date, end_date, account_ids } = req.body || {};
  // Optional account_ids: backfill only those (e.g. a newly added expansion
  // account) instead of pulling every account's history again.
  const wanted = Array.isArray(account_ids) && account_ids.length ? account_ids.map(String) : null;
  const accounts = wanted ? CALLRAIL_ACCOUNT_IDS.filter(id => wanted.includes(String(id))) : CALLRAIL_ACCOUNT_IDS;
  if (!accounts.length) return res.status(400).json({ error: 'None of account_ids is in CALLRAIL_ACCOUNT_IDS', configured: CALLRAIL_ACCOUNT_IDS });
  // Only OPTIONAL attribution fields (source/medium/campaign/first_call/gclid);
  // phone, answered, duration, direction, start_time, customer_* are defaults.
  const fields = CALLRAIL_CALL_FIELDS;
  // CallRail date_range must be one of: recent,today,yesterday,last_7_days,
  // last_30_days,this_month,last_month,this_year,last_year,all_time. Default to
  // full history so job-matching / date_contacted / suggestions have everything.
  const dateQ = (start_date && end_date) ? `&start_date=${start_date}&end_date=${end_date}` : '&date_range=all_time';

  // Probe account #1 page 1 synchronously so config/auth/param errors + the
  // available call count surface in the response (the full pull runs in bg).
  const probeAcct = accounts[0];
  const p = await fetchCallsPage(probeAcct, 1, fields, dateQ);
  const pcalls = (p.json && (p.json.calls || p.json.data)) || [];
  const probe = {
    account: probeAcct,
    status: p.status,
    total_records: p.json ? (p.json.total_records ?? p.json.total ?? null) : null,
    page_count: pcalls.length,
    error: p.ok ? undefined : ((p.json && (p.json.error || p.json.message)) || `CallRail HTTP ${p.status}`),
  };

  callrailBackfillRunning = true;
  lastBackfillResult = { phase: 'started', probe, accounts, fetched: 0, upserted: 0, error: null, at: new Date().toISOString() };
  res.status(202).json({ ok: true, started: true, accounts, probe }); // respond now; process below

  (async () => {
    let fetched = 0, upserted = 0, firstErr = null;
    try {
      for (const acct of accounts) {
        for (let page = 1; page <= 200; page++) {
          const r = await fetchCallsPage(acct, page, fields, dateQ);
          if (!r.ok) { firstErr = firstErr || `fetch ${acct} p${page} HTTP ${r.status}`; console.error('[callrail-backfill] api', acct, r.status); break; }
          const calls = (r.json && (r.json.calls || r.json.data)) || [];
          // Dedupe by callrail_id within the batch — a repeated conflict target
          // in one upsert statement makes Postgres reject the whole batch.
          const seen = new Set();
          const rows = [];
          for (const c of calls) {
            const row = mapCallRow(c);
            if (row.callrail_id && !seen.has(row.callrail_id)) { seen.add(row.callrail_id); rows.push(row); }
          }
          if (rows.length) {
            try { await sbUpsert('calls', rows, 'callrail_id'); upserted += rows.length; }
            catch (ue) { firstErr = firstErr || `upsert: ${ue.message}`; throw ue; }
          }
          fetched += calls.length;
          lastBackfillResult = { phase: 'running', fetched, upserted, error: firstErr, at: new Date().toISOString() };
          if (calls.length < 250) break;
        }
      }
      await sbRpc('callrail_resolve_all'); // fill location_id/job_id + date_contacted
      lastBackfillResult = { phase: 'done', fetched, upserted, error: firstErr, at: new Date().toISOString() };
      console.log('[callrail-backfill] done', { fetched, upserted });
    } catch (err) {
      lastBackfillResult = { phase: 'error', fetched, upserted, error: firstErr || err.message, at: new Date().toISOString() };
      console.error('[callrail-backfill] error', err.message);
    } finally {
      callrailBackfillRunning = false;
    }
  })();
});

// ── CallRail calls reconcile (periodic pull) ─────────────────────────────────
// Calls were fed ONLY by the post-call webhook, and webhook delivery silently
// died (Aug 2026: three weeks of zero calls until the exec page went blank).
// Same lesson as the JN financials reconcile: webhooks are an optimization,
// pull is the mechanism of record. Every 30 minutes pull the last few days of
// calls from every account, upsert (merge-duplicates preserves the resolved
// location_id/job_id on existing rows), and re-run the set-based resolver for
// anything new. Missed webhooks now self-heal within one cycle.
const CALLS_RECONCILE_INTERVAL_MS = 30 * 60 * 1000;
const CALLS_RECONCILE_LOOKBACK_DAYS = 3;

let callsReconcileRunning = false;
async function reconcileCalls() {
  if (!CALLRAIL_API_KEY || !CALLRAIL_ACCOUNT_IDS.length) return;
  if (callsReconcileRunning || callrailBackfillRunning) return;
  callsReconcileRunning = true;
  try {
    const end = new Date(Date.now() + 86400 * 1000); // tomorrow: timezone slack
    const start = new Date(Date.now() - CALLS_RECONCILE_LOOKBACK_DAYS * 86400 * 1000);
    const dateQ = `&start_date=${start.toISOString().slice(0, 10)}&end_date=${end.toISOString().slice(0, 10)}`;
    const fields = CALLRAIL_CALL_FIELDS;
    let upserted = 0;
    for (const acct of CALLRAIL_ACCOUNT_IDS) {
      // Over the background share of the account's budget: skip this pass (the webhook still feeds calls).
      if (!callrailBudget.allowBackground(acct)) { console.warn('[calls-reconcile] skipped', acct, '— CallRail request budget'); continue; }
      for (let page = 1; page <= 40; page++) {
        const r = await fetchCallsPage(acct, page, fields, dateQ);
        if (!r.ok) { console.error('[calls-reconcile] api', acct, r.status); break; }
        const calls = (r.json && (r.json.calls || r.json.data)) || [];
        const seen = new Set();
        const rows = [];
        for (const c of calls) {
          const row = mapCallRow(c);
          if (row.callrail_id && !seen.has(row.callrail_id)) { seen.add(row.callrail_id); rows.push(row); }
        }
        if (rows.length) { await sbUpsert('calls', rows, 'callrail_id'); upserted += rows.length; }
        if (calls.length < 250) break;
      }
    }
    if (upserted) await sbRpc('callrail_resolve_all'); // location/job/date_contacted for new rows
    // Manager reviews the webhook missed (restart, late recording), last 3 hours only.
    const reviews = await callAlerts.sweep().catch((e) => { console.warn('[calls-reconcile] call push sweep failed', e.message); return 0; });
    if (reviews) console.log(`[calls-reconcile] sent ${reviews} call review push(es)`);
    console.log(`[calls-reconcile] upserted ${upserted} calls (${CALLS_RECONCILE_LOOKBACK_DAYS}d window)`);
  } catch (err) {
    console.error('[calls-reconcile] failed:', err.message);
  } finally {
    callsReconcileRunning = false;
  }
}
if (SUPABASE_SERVICE_KEY) {
  setTimeout(reconcileCalls, 45 * 1000);
  setInterval(reconcileCalls, CALLS_RECONCILE_INTERVAL_MS);
}

// ── One-click catch-up links ─────────────────────────────────────────────────
// Emails to owners carry a "Catch up billing" button per job. The link is
// GET /supp/catchup?job=<jnid>&months=2026-08,2026-09&sig=<hmac> — the GET only
// RENDERS a confirmation page (so email-scanner prefetch can't create
// invoices); the page's button POSTs the same params, and the POST creates ONE
// Draft invoice with one line per month at the job's Supplemental Price.
// sig = HMAC-SHA256(JN_WEBHOOK_TOKEN, "<jnid>|<months>") hex — links can only
// be minted by us, and each link is pinned to one job + month set. Idempotent:
// a job already carrying a catch-up invoice shows "already done" instead.
const CATCHUP_MONTH_RE = /^\d{4}-\d{2}(,\d{4}-\d{2}){0,11}$/;
function catchupSig(job, months) {
  return crypto.createHmac('sha256', JN_WEBHOOK_TOKEN).update(`${job}|${months}`).digest('hex').slice(0, 32);
}
function catchupOk(req) {
  const { job, months, sig } = { ...req.query, ...req.body };
  if (!JN_WEBHOOK_TOKEN || !job || !months || !sig) return null;
  if (!CATCHUP_MONTH_RE.test(String(months))) return null;
  const expect = catchupSig(String(job), String(months));
  const a = Buffer.from(String(sig)), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { job: String(job), months: String(months).split(',') };
}
function catchupPage(title, body, tone) {
  const color = tone === 'ok' ? '#1A7A44' : tone === 'err' ? '#A83232' : '#12617D';
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#F5F6F5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1B2427">
<div style="max-width:520px;margin:48px auto;padding:28px;background:#fff;border:1px solid #D8DEDD;border-radius:10px">
<h2 style="margin:0 0 12px;color:${color}">${title}</h2>${body}
<p style="color:#5C6B70;font-size:13px;margin-top:20px">DryOps supplemental billing</p></div></body></html>`;
}
// MONTH_NAMES is declared in the supplemental-billing section below; handlers
// only run after module load, so the call-time reference is safe.
const CATCHUP_MONTH_LABEL = (ym) => `${MONTH_NAMES[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}`;

app.get('/supp/catchup', async (req, res) => {
  const ok = catchupOk(req);
  if (!ok) return res.status(401).send(catchupPage('Link not valid', '<p>This catch-up link is invalid or expired. Ask for a fresh one.</p>', 'err'));
  try {
    const r = await fetch(`${JN_BASE}/jobs/${ok.job}`, { headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' } });
    if (!r.ok) throw new Error(`job fetch ${r.status}`);
    const job = await r.json();
    const price = Number(job.cf_double_1) || 0;
    const invR = await fetch(`${JN_BASE}/v2/invoices?size=100&related=${ok.job}`, { headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' } });
    const invs = ((await invR.json())?.results ?? []).filter(i => i && i.is_active !== false);
    const existing = invs.find(i => (i.external_id || '').startsWith(`supp-${ok.job}-catchup`));
    if (existing) {
      return res.send(catchupPage('Already caught up', `<p><strong>${escapeHtml(job.name || '')}</strong> already has catch-up invoice <strong>#${existing.number}</strong> ($${Number(existing.total).toLocaleString('en-US')}). Nothing more to do.</p>`, 'ok'));
    }
    if (!(price > 0)) {
      return res.send(catchupPage('No price set', `<p><strong>${escapeHtml(job.name || '')}</strong> has no Supplemental Price on the job. Set it in JobNimbus first, then use this link again.</p>`, 'err'));
    }
    const total = Math.round(price * ok.months.length * 100) / 100;
    const monthsLabel = ok.months.map(CATCHUP_MONTH_LABEL).join(', ');
    res.send(catchupPage('Confirm catch-up billing', `
<p><strong>${escapeHtml(job.name || '')}</strong> <span style="color:#5C6B70">#${escapeHtml(String(job.number || ''))}</span></p>
<p>This creates <strong>one Draft invoice</strong> with a line for each missed month:</p>
<p style="font-size:15px"><strong>${monthsLabel}</strong> — ${ok.months.length} × $${price.toLocaleString('en-US')} = <strong>$${total.toLocaleString('en-US')}</strong></p>
<p>It stays a Draft for your office to review and send to insurance.</p>
<form method="POST" action="/supp/catchup">
<input type="hidden" name="job" value="${escapeHtml(ok.job)}"><input type="hidden" name="months" value="${escapeHtml(ok.months.join(','))}"><input type="hidden" name="sig" value="${escapeHtml(String(req.query.sig))}">
<button type="submit" style="background:#12617D;color:#fff;border:none;border-radius:8px;padding:12px 22px;font-size:15px;font-weight:600;cursor:pointer">Create the catch-up invoice</button>
</form>`, 'info'));
  } catch (err) {
    console.error('[catchup-link]', ok.job, err.message);
    res.status(502).send(catchupPage('Something went wrong', `<p>${escapeHtml(err.message)}</p><p>Try again, or contact billing.</p>`, 'err'));
  }
});

app.post('/supp/catchup', express.urlencoded({ extended: false }), async (req, res) => {
  const ok = catchupOk(req);
  if (!ok) return res.status(401).send(catchupPage('Link not valid', '<p>This catch-up link is invalid or expired. Ask for a fresh one.</p>', 'err'));
  try {
    const r = await fetch(`${JN_BASE}/jobs/${ok.job}`, { headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' } });
    if (!r.ok) throw new Error(`job fetch ${r.status}`);
    const job = await r.json();
    const price = Number(job.cf_double_1) || 0;
    if (!(price > 0)) return res.send(catchupPage('No price set', `<p>Set the Supplemental Price on <strong>${escapeHtml(job.name || '')}</strong> first.</p>`, 'err'));
    const invR = await fetch(`${JN_BASE}/v2/invoices?size=100&related=${ok.job}`, { headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' } });
    const invs = ((await invR.json())?.results ?? []).filter(i => i && i.is_active !== false);
    const existing = invs.find(i => (i.external_id || '').startsWith(`supp-${ok.job}-catchup`));
    if (existing) {
      return res.send(catchupPage('Already caught up', `<p><strong>${escapeHtml(job.name || '')}</strong> already has catch-up invoice <strong>#${existing.number}</strong>. Nothing was created.</p>`, 'ok'));
    }
    const related = [];
    const contact = (Array.isArray(job.related) ? job.related : []).find(x => x && x.type === 'contact' && x.id);
    if (contact) related.push({ id: contact.id });
    related.push({ id: ok.job });
    const nowSecs = Math.floor(Date.now() / 1000);
    const payload = {
      related, status: 1, date_invoice: nowSecs, date_due: nowSecs,
      external_id: `supp-${ok.job}-catchup-${ok.months[0]}-${ok.months[ok.months.length - 1]}`,
      internal_note: `Catch-up: missed storage months ${CATCHUP_MONTH_LABEL(ok.months[0])} – ${CATCHUP_MONTH_LABEL(ok.months[ok.months.length - 1])} (created from owner catch-up link)`,
      sections: [{ index: 0, name: 'CONTENTS', description: '', showGroupTotal: true, group: 0 }],
      items: ok.months.map(m => ({
        jnid: SUPP_STORAGE_ITEM_JNID, name: SUPP_STORAGE_ITEM_NAME, uom: 'Items', item_type: 'material',
        description: `Storage of Insured Contents:\n\nRelocate and store contents in climate-controlled, secure facility.\n\nMonth of: ${CATCHUP_MONTH_LABEL(m)}`,
        quantity: 1, price, cost: 0, amount: price,
      })),
    };
    if (job.location && job.location.id !== undefined) payload.location = { id: job.location.id };
    const create = await fetch(`${JN_BASE}/v2/invoices`, {
      method: 'POST',
      headers: { Authorization: `bearer ${JN_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await create.text();
    if (!create.ok) throw new Error(`invoice create ${create.status} ${body.slice(0, 150)}`);
    let inv; try { inv = JSON.parse(body); } catch { inv = {}; }
    const total = Math.round(price * ok.months.length * 100) / 100;
    console.log(`[catchup-link] created #${inv.number} $${total} (${ok.months.length} mo) for ${job.name}`);
    res.send(catchupPage('Catch-up invoice created', `
<p><strong>Draft #${inv.number || '?'}</strong> for <strong>$${total.toLocaleString('en-US')}</strong> (${ok.months.map(CATCHUP_MONTH_LABEL).join(', ')}) is now on <strong>${escapeHtml(job.name || '')}</strong>.</p>
<p>Have your office review it and send it to insurance.</p>
<p><a href="${SUPP_JOB_INVOICES_URL(ok.job)}" style="color:#12617D;font-weight:600">Open the job's Payments &amp; Invoices →</a></p>
<p>Also make sure the job's <strong>In Storage?</strong> flag is on and its status reflects storage, so future months bill automatically.</p>`, 'ok'));
  } catch (err) {
    console.error('[catchup-link]', ok.job, err.message);
    res.status(502).send(catchupPage('Something went wrong', `<p>${escapeHtml(err.message)}</p><p>Nothing was created. Try again, or contact billing.</p>`, 'err'));
  }
});

// ── In-Storage flag webhook ──────────────────────────────────────────────────
// POST /webhooks/jobnimbus/storage-flag?token=...&set=on|off — replaces the
// Zapier zaps that flipped "In Storage?" (cf_boolean_1). The JobNimbus
// automations keep their own trigger conditions (status → In storage sets it
// on; PB complete / Paid & Closed clears it) and just point their webhook here
// instead of hooks.zapier.com. Idempotent: already-in-state jobs are skipped,
// so JN retries and duplicate deliveries are harmless.
app.post('/webhooks/jobnimbus/storage-flag', async (req, res) => {
  if (!webhookTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const set = String(req.query.set || '').toLowerCase();
  if (set !== 'on' && set !== 'off') return res.status(400).json({ error: 'set must be "on" or "off"' });
  const job = unwrapRecord(req.body);
  const jnid = job && (job.jnid || job.id);
  if (!jnid) {
    console.warn('[storage-flag] no jnid; keys=', Object.keys(job || {}).slice(0, 30).join(','));
    return res.status(400).json({ error: 'no job jnid in payload' });
  }
  const desired = set === 'on';
  try {
    // read current state so no-op deliveries don't burn a write (and log the
    // status we acted on for the audit trail)
    const cur = await fetch(`${JN_BASE}/jobs/${jnid}`, { headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' } });
    if (!cur.ok) throw new Error(`job fetch ${cur.status}`);
    const j = await cur.json();
    if (j.cf_boolean_1 === desired) {
      console.log(`[storage-flag] ${jnid} already ${set} (status=${j.status_name})`);
      return res.json({ ok: true, jnid, set, changed: false });
    }
    const upd = await fetch(`${JN_BASE}/jobs/${jnid}`, {
      method: 'PUT',
      headers: { Authorization: `bearer ${JN_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ cf_boolean_1: desired }),
    });
    if (!upd.ok) throw new Error(`job update ${upd.status} ${(await upd.text()).slice(0, 200)}`);
    console.log(`[storage-flag] ${jnid} → ${set} (status=${j.status_name}, ${j.name || ''})`);
    res.json({ ok: true, jnid, set, changed: true });
  } catch (err) {
    console.error('[storage-flag]', jnid, err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── JobNimbus invoice webhook ─────────────────────────────────────────────────
// POST /webhooks/jobnimbus/invoices — same secret gate as the jobs webhook.
app.post('/webhooks/jobnimbus/invoices', async (req, res) => {
  if (!webhookTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const inv = unwrapRecord(req.body);
  if (!inv) return res.status(200).json({ ok: true, skipped: 'empty body' });
  const jnid = inv.jnid || inv.id;
  if (!jnid) return res.status(200).json({ ok: true, skipped: 'no jnid' });
  console.log('[jn-webhook:invoice]', String(jnid), 'status=', inv.status_name, 'total=', inv.total);

  const row = { jn_id: String(jnid), last_synced: new Date().toISOString() };
  const set = (col, val) => { if (val !== undefined) row[col] = val; };
  const ref = await resolveJobRef(inv);
  set('job_id', ref.job_id);
  set('location_id', ref.location_id);
  set('number', inv.number != null && inv.number !== '' ? inv.number : undefined);
  set('status_name', inv.status_name || undefined);
  if (inv.total != null) set('total', inv.total);
  if (inv.total_paid != null) set('total_paid', inv.total_paid);
  if (inv.due != null) set('due', inv.due);
  set('date_invoice', jnToDate(inv.date_invoice));
  set('date_due', jnToDate(inv.date_due));
  set('date_paid_in_full', jnToDate(inv.date_paid_in_full));
  set('jn_created', jnToISO(inv.date_created));
  set('jn_updated', jnToISO(inv.date_modified || inv.date_updated));

  try {
    await upsertRow('invoices', row);
    return res.status(200).json({ ok: true, jn_id: String(jnid) });
  } catch (err) {
    console.error('[jn-webhook:invoice] upsert failed', err.message);
    return res.status(502).json({ ok: false });
  }
});

// ── JobNimbus payment webhook ─────────────────────────────────────────────────
// POST /webhooks/jobnimbus/payments — same secret gate. Payment amount is in the
// JN `total` field; method_id = -1 marks a credit memo (matches the app).
app.post('/webhooks/jobnimbus/payments', async (req, res) => {
  if (!webhookTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const pay = unwrapRecord(req.body);
  if (!pay) return res.status(200).json({ ok: true, skipped: 'empty body' });
  const jnid = pay.jnid || pay.id;
  if (!jnid) return res.status(200).json({ ok: true, skipped: 'no jnid' });
  console.log('[jn-webhook:payment]', String(jnid), 'amount=', pay.total, 'method=', pay.method_id);

  const row = { jn_id: String(jnid), last_synced: new Date().toISOString() };
  const set = (col, val) => { if (val !== undefined) row[col] = val; };
  const ref = await resolveJobRef(pay);
  set('job_id', ref.job_id);
  set('location_id', ref.location_id);
  const amount = pay.total != null ? pay.total : (pay.amount != null ? pay.amount : undefined);
  if (amount != null) set('amount', amount);
  if (pay.method_id != null) set('method_id', pay.method_id);
  set('note', (pay.note || pay.description) || undefined);
  set('jn_created', jnToISO(pay.date_payment || pay.date_created));
  set('jn_updated', jnToISO(pay.date_updated || pay.date_modified));

  try {
    await upsertRow('payments', row);
    return res.status(200).json({ ok: true, jn_id: String(jnid) });
  } catch (err) {
    console.error('[jn-webhook:payment] upsert failed', err.message);
    return res.status(502).json({ ok: false });
  }
});

// ── JobNimbus financials reconcile (periodic pull) ────────────────────────────
// The JN automation webhooks are not sufficient for financial data: payment
// events never fire at all (automation is active but JN never calls the URL),
// and invoice webhook payloads are slim — total/total_paid/due/date_invoice
// arrive as undefined, so webhook-synced invoices carry no amounts. This loop
// pulls records modified since the last sync from the JN API (date_updated
// range filter, verified working) and upserts complete rows. The first run
// after deploy automatically catches up from each table's max(last_synced).
const RECONCILE_INTERVAL_MS = 10 * 60 * 1000;
const RECONCILE_OVERLAP_MS = 24 * 60 * 60 * 1000;     // re-pull window overlap
const RECONCILE_MAX_LOOKBACK_MS = 45 * 24 * 60 * 60 * 1000;

const sbHeaders = { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` };

async function sbSelect(table, query) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${query}`, { headers: sbHeaders });
  if (!r.ok) throw new Error(`${table} select ${r.status}`);
  return r.json();
}

async function sbBulkUpsert(table, rows) {
  if (!rows.length) return;
  // JN pulls can return the same record twice (cursor-advance re-fetch), and
  // duplicate jn_ids within one INSERT make ON CONFLICT fail with 21000
  // "cannot affect row a second time" — killing the whole batch. Last one wins.
  const uniq = [...new Map(rows.map(r => [r.jn_id, r])).values()];
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=jn_id`, {
    method: 'POST',
    headers: { ...sbHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(uniq),
  });
  if (!r.ok) throw new Error(`${table} bulk upsert ${r.status} ${(await r.text()).slice(0, 300)}`);
}

// Pull all records modified since `sinceSecs` (unix). Pages with from/size and,
// if the ES 10k window cap is hit, advances the date cursor and keeps going.
// Response array key varies by endpoint: invoices/payments use results/data,
// /files uses `files`, /activities uses `activity`. `extraQuery` is appended verbatim (e.g. '&fields=…' to
// slim heavy payloads like proposals' template_json) — include date_updated in
// any fields list or the cursor can't advance.
async function jnFetchUpdatedSince(path, sinceSecs, extraQuery = '') {
  const out = [];
  let cursor = sinceSecs;
  for (let guard = 0; guard < 20; guard++) {
    const filter = encodeURIComponent(JSON.stringify({ must: [{ range: { date_updated: { gte: cursor } } }] }));
    let count = Infinity, fetched = 0, pageMax = cursor;
    for (let from = 0; from + 500 <= 10000 && fetched < count; from += 500) {
      const r = await fetch(`${JN_BASE}${path}?size=500&from=${from}&filter=${filter}${extraQuery}`, {
        headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
      });
      if (!r.ok) throw new Error(`JN ${path} ${r.status}`);
      const data = await r.json();
      const page = data?.results ?? data?.data ?? data?.activity ?? data?.files ?? [];
      count = data?.count ?? data?.total ?? page.length;
      out.push(...page);
      fetched += page.length;
      for (const it of page) {
        if (typeof it.date_updated === 'number' && it.date_updated > pageMax) pageMax = it.date_updated;
      }
      if (page.length < 500) break;
    }
    if (fetched >= count || pageMax <= cursor) return out;
    cursor = pageMax; // hit the ES from+size cap — advance the window
  }
  return out;
}

// Batch-resolve related job jn_ids → { job_id, location_id } in one pass.
async function resolveJobRefs(records) {
  const jnIds = new Set();
  for (const rec of records) {
    const ref = (Array.isArray(rec.related) ? rec.related : []).find(x => x && x.type === 'job' && x.id);
    if (ref) jnIds.add(String(ref.id));
  }
  const map = new Map();
  const ids = [...jnIds];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100).map(id => `"${id}"`).join(',');
    const rows = await sbSelect('jobs', `jn_id=in.(${encodeURIComponent(chunk)})&select=jn_id,id,location_id`);
    for (const row of rows) map.set(row.jn_id, { job_id: row.id, location_id: row.location_id || null });
  }
  return map;
}

function jobRefFor(rec, jobMap) {
  const ref = (Array.isArray(rec.related) ? rec.related : []).find(x => x && x.type === 'job' && x.id);
  return (ref && jobMap.get(String(ref.id))) || { job_id: null, location_id: null };
}

// One JN invoice record → one public.invoices row. Shared by the periodic
// reconcile and the daily invoice sweep so both write identical shapes.
function invoiceRowFromJN(inv, jobMap, nowISO) {
  const ref = jobRefFor(inv, jobMap);
  return {
    jn_id: String(inv.jnid ?? inv.id),
    job_id: ref.job_id,
    location_id: ref.location_id,
    number: inv.number ?? null,
    status_name: inv.status_name ?? null,
    total: inv.total ?? null,
    total_paid: inv.total_paid ?? null,
    due: inv.due ?? null,
    date_invoice: jnToDate(inv.date_invoice) ?? null,
    date_due: jnToDate(inv.date_due) ?? null,
    date_paid_in_full: jnToDate(inv.date_paid_in_full) ?? null,
    jn_created: jnToISO(inv.date_created) ?? null,
    jn_updated: jnToISO(inv.date_updated ?? inv.date_modified) ?? null,
    last_synced: nowISO,
  };
}

// One JN payment record → one public.payments row. Same sharing as above.
function paymentRowFromJN(pay, jobMap, nowISO) {
  const ref = jobRefFor(pay, jobMap);
  return {
    jn_id: String(pay.jnid ?? pay.id),
    job_id: ref.job_id,
    location_id: ref.location_id,
    amount: pay.total ?? pay.amount ?? null,
    method_id: pay.method_id ?? null,
    note: pay.note ?? pay.description ?? null,
    jn_created: jnToISO(pay.date_payment ?? pay.date_created) ?? null,
    jn_updated: jnToISO(pay.date_updated ?? pay.date_modified) ?? null,
    last_synced: nowISO,
  };
}

// Since-cursor per table: catch up from the newest last_synced (minus overlap).
// Gotcha: webhooks also bump last_synced, so that cursor alone can leave older
// webhook-created rows amount-less forever (slim payloads). Guard: also look
// back to the oldest recent row whose amount column is still NULL and widen
// the window to include it — those rows get re-pulled until they heal.
async function reconcileSinceSecs(table, amountCol) {
  const now = Date.now();
  const floor = now - RECONCILE_MAX_LOOKBACK_MS;
  let since = floor;
  try {
    const rows = await sbSelect(table, 'select=last_synced&order=last_synced.desc.nullslast&limit=1');
    const last = rows?.[0]?.last_synced ? new Date(rows[0].last_synced).getTime() : NaN;
    if (!isNaN(last)) since = Math.max(since, last - RECONCILE_OVERLAP_MS);

    const floorISO = new Date(floor).toISOString();
    const nullRows = await sbSelect(table,
      `select=jn_created&${amountCol}=is.null&jn_created=gt.${encodeURIComponent(floorISO)}&order=jn_created.asc&limit=1`);
    const oldestNull = nullRows?.[0]?.jn_created ? new Date(nullRows[0].jn_created).getTime() : NaN;
    if (!isNaN(oldestNull)) since = Math.min(since, Math.max(floor, oldestNull - RECONCILE_OVERLAP_MS));
  } catch (err) {
    console.error(`[jn-reconcile] ${table} cursor lookup failed, using max lookback:`, err.message);
  }
  return Math.floor(since / 1000);
}

let reconcileRunning = false;
async function reconcileFinancials() {
  if (reconcileRunning) return;
  reconcileRunning = true;
  const nowISO = new Date().toISOString();
  try {
    const [invSince, paySince] = await Promise.all([
      reconcileSinceSecs('invoices', 'total'),
      reconcileSinceSecs('payments', 'amount'),
    ]);
    const [invoices, payments] = await Promise.all([
      jnFetchUpdatedSince('/v2/invoices', invSince),
      jnFetchUpdatedSince('/payments', paySince),
    ]);
    const jobMap = await resolveJobRefs([...invoices, ...payments]);

    const invoiceRows = invoices
      .filter(inv => inv.jnid || inv.id)
      .map(inv => invoiceRowFromJN(inv, jobMap, nowISO));

    const paymentRows = payments
      .filter(pay => pay.jnid || pay.id)
      .map(pay => paymentRowFromJN(pay, jobMap, nowISO));

    await sbBulkUpsert('invoices', invoiceRows);
    await sbBulkUpsert('payments', paymentRows);
    console.log(`[jn-reconcile] upserted ${invoiceRows.length} invoices, ${paymentRows.length} payments`);
  } catch (err) {
    console.error('[jn-reconcile] failed:', err.message);
  } finally {
    reconcileRunning = false;
  }
}

if (SUPABASE_SERVICE_KEY) {
  setTimeout(reconcileFinancials, 15 * 1000); // catch-up shortly after boot
  setInterval(reconcileFinancials, RECONCILE_INTERVAL_MS);
}

// ── Invoice-balance reconcile (Open AR) ───────────────────────────────────────
// Open AR = sum(jobs.approved_invoice_due) over jobs in an AR status. The job
// webhook stores those fields on every job event, but paying an invoice down
// in JobNimbus does not reliably fire a JOB webhook — so once an hour we
// re-pull every JN job currently in an AR status (ALL record types: mitigation
// locations also run Contents / Rebuild jobs) and refresh the three columns.
// Rows are only written for jn_ids we already track (jn_id in local `jobs`),
// via merge-duplicates upsert touching just these columns — never a skeleton
// row for an untracked JN job. Jobs that LEFT an AR status drop out of the AR
// sum by predicate, so there is nothing to zero.
const AR_STATUSES = ['Invoice Created', 'Invoiced', 'Pending Payment', 'Pending Payments'];
const INVOICE_BALANCE_INTERVAL_MS = 60 * 60 * 1000;
let invoiceBalanceRunning = false;
let lastInvoiceBalanceSync = null;

// Every JN job in an AR status, slimmed to the fields we store. A terms filter
// over status_name keeps the pull far under the ES 10k from+size cap (~6.5k
// jobs across all record types as of 2026-10). Throws on any short page so a
// flaky pull never writes a partial result.
async function jnFetchArJobs() {
  const out = [];
  const filter = encodeURIComponent(JSON.stringify({ must: [{ terms: { status_name: AR_STATUSES } }] }));
  const fields = 'jnid,status_name,record_type_name,approved_invoice_total,approved_invoice_due,last_invoice_date_invoice,date_updated,source,source_name';
  let count = Infinity;
  for (let from = 0; from < 10000 && out.length < count; from += 500) {
    const r = await fetch(`${JN_BASE}/jobs?size=500&from=${from}&filter=${filter}&fields=${fields}`, {
      headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`JN /jobs ${r.status}`);
    const data = await r.json();
    const page = data?.results ?? data?.data ?? [];
    count = data?.count ?? data?.total ?? page.length;
    out.push(...page);
    if (page.length < 500) break;
  }
  if (count !== Infinity && out.length < Math.min(count, 10000)) {
    throw new Error(`JN /jobs AR pull incomplete: ${out.length}/${count}`);
  }
  return out;
}

async function reconcileInvoiceBalances() {
  if (invoiceBalanceRunning) return;
  invoiceBalanceRunning = true;
  lastInvoiceBalanceSync = { phase: 'started', at: new Date().toISOString() };
  try {
    const jnJobs = await jnFetchArJobs();

    // Which of those do we track? (paged: PostgREST caps a response at max-rows)
    const ids = jnJobs.map(j => String(j.jnid || j.id || j.recid || '')).filter(Boolean);
    const tracked = new Set();
    for (let i = 0; i < ids.length; i += 200) {
      const inList = ids.slice(i, i + 200).map(id => `"${id}"`).join(',');
      const rows = await sbSelect('jobs', `select=jn_id&jn_id=in.(${encodeURIComponent(inList)})`);
      for (const r of rows) tracked.add(r.jn_id);
    }

    const rows = [];
    for (const j of jnJobs) {
      const id = String(j.jnid || j.id || j.recid || '');
      if (!id || !tracked.has(id)) continue;
      const cols = invoiceBalanceCols(j);
      if (cols.approved_invoice_due === undefined && cols.approved_invoice_total === undefined) continue;
      rows.push({ jn_id: id, ...cols, ...jnSourceCols(j) });
    }
    for (let i = 0; i < rows.length; i += 500) await sbBulkUpsert('jobs', rows.slice(i, i + 500));

    const withDue = rows.filter(r => (r.approved_invoice_due ?? 0) > 0).length;
    console.log(`[ar-reconcile] JN AR-status jobs ${jnJobs.length}, tracked ${rows.length}, with balance ${withDue}`);
    lastInvoiceBalanceSync = { phase: 'done', jn_jobs: jnJobs.length, updated: rows.length, with_balance: withDue, at: new Date().toISOString() };
  } catch (err) {
    console.error('[ar-reconcile] failed:', err.message);
    lastInvoiceBalanceSync = { phase: 'error', error: err.message, at: new Date().toISOString() };
  } finally {
    invoiceBalanceRunning = false;
  }
}

if (SUPABASE_SERVICE_KEY) {
  setTimeout(reconcileInvoiceBalances, 45 * 1000); // first fill shortly after boot
  setInterval(reconcileInvoiceBalances, INVOICE_BALANCE_INTERVAL_MS);
}

// Manual run + status (admin only).
app.post('/admin/jobs/invoice-balances', requireAuth, requireAdmin, (req, res) => {
  if (invoiceBalanceRunning) return res.status(409).json({ error: 'Reconcile already running', last: lastInvoiceBalanceSync });
  reconcileInvoiceBalances(); // runs in background
  res.status(202).json({ ok: true, started: true });
});
app.get('/admin/jobs/invoice-balances', requireAuth, requireAdmin, (req, res) => {
  res.json({ running: invoiceBalanceRunning, last: lastInvoiceBalanceSync });
});

// ── JN lead-source backfill ───────────────────────────────────────────────────
// One-time: fill jobs.jn_source_id / jn_source_name for every tracked job of a
// record type (default Testing; also Abatements). The webhook keeps them
// current from here on. Pages JN /jobs filtered to the workflow id (the ES
// from+size cap is 10k; Testing ≈ 8.6k across both testing locations) and
// bulk-upserts only jnids we already track, so no skeleton rows appear.
//   POST /admin/jobs/backfill-sources?record_type=Testing[&dryrun=1]
let sourceBackfill = { running: false, last: null };
async function jnWorkflowIdByName(name) {
  const j = await jnGetJson('account/settings');
  const w = (Array.isArray(j && j.workflows) ? j.workflows : [])
    .find((x) => x.object_type === 'job' && String(x.name || '').trim().toLowerCase() === String(name).toLowerCase());
  return w ? Number(w.id) : null;
}
async function jnFetchJobsByWorkflow(wfId) {
  const out = [];
  const filter = encodeURIComponent(JSON.stringify({ must: [{ term: { record_type: wfId } }] }));
  const fields = 'jnid,record_type_name,source,source_name,date_updated';
  let count = Infinity;
  for (let from = 0; from < 10000 && out.length < count; from += 500) {
    const r = await fetch(`${JN_BASE}/jobs?size=500&from=${from}&sort_field=date_created&sort_direction=desc&filter=${filter}&fields=${fields}`, {
      headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`JN /jobs ${r.status}`);
    const data = await r.json();
    const page = data?.results ?? data?.data ?? [];
    count = data?.count ?? data?.total ?? page.length;
    out.push(...page);
    if (page.length < 500) break;
  }
  return { jobs: out, count: count === Infinity ? out.length : count };
}
async function backfillJobSources({ recordType, dryrun }) {
  sourceBackfill = { running: true, last: { phase: 'started', record_type: recordType, dryrun, at: new Date().toISOString() } };
  try {
    const wfId = await jnWorkflowIdByName(recordType);
    if (!wfId) throw new Error(`No JobNimbus job workflow named "${recordType}"`);
    const { jobs, count } = await jnFetchJobsByWorkflow(wfId);
    const ids = jobs.map(j => String(j.jnid || j.id || '')).filter(Boolean);
    const tracked = new Set();
    for (let i = 0; i < ids.length; i += 200) {
      const inList = ids.slice(i, i + 200).map(id => `"${id}"`).join(',');
      const rows = await sbSelect('jobs', `select=jn_id&jn_id=in.(${encodeURIComponent(inList)})`);
      for (const r of rows) tracked.add(r.jn_id);
    }
    const rows = [];
    let withSource = 0;
    for (const j of jobs) {
      const id = String(j.jnid || j.id || '');
      if (!id || !tracked.has(id)) continue;
      const cols = jnSourceCols(j);
      if (cols.jn_source_id === undefined && cols.jn_source_name === undefined) continue;
      if (cols.jn_source_id) withSource++;
      rows.push({ jn_id: id, ...cols });
    }
    if (!dryrun) for (let i = 0; i < rows.length; i += 500) await sbBulkUpsert('jobs', rows.slice(i, i + 500));
    const summary = { phase: 'done', record_type: recordType, workflow_id: wfId, dryrun, jn_jobs: jobs.length, jn_count: count, tracked: rows.length, with_source: withSource, capped: count > 10000, at: new Date().toISOString() };
    console.log('[source-backfill]', JSON.stringify(summary));
    sourceBackfill = { running: false, last: summary };
    return summary;
  } catch (err) {
    console.error('[source-backfill] failed:', err.message);
    sourceBackfill = { running: false, last: { phase: 'error', record_type: recordType, error: err.message, at: new Date().toISOString() } };
    throw err;
  }
}
app.post('/admin/jobs/backfill-sources', requireAuth, requireAdmin, async (req, res) => {
  if (sourceBackfill.running) return res.status(409).json({ error: 'Backfill already running', last: sourceBackfill.last });
  const recordType = String(req.query.record_type || 'Testing');
  const dryrun = req.query.dryrun === '1';
  try {
    if (dryrun) return res.json({ ok: true, ...(await backfillJobSources({ recordType, dryrun: true })) });
    backfillJobSources({ recordType, dryrun: false }).catch(() => {}); // background
    res.status(202).json({ ok: true, started: true, record_type: recordType });
  } catch (err) { res.status(502).json({ error: err.message }); }
});
app.get('/admin/jobs/backfill-sources', requireAuth, requireAdmin, (req, res) => res.json(sourceBackfill));

// ── JN contact-id backfill ────────────────────────────────────────────────────
// One-time: fill jobs.jn_contact_id (the job's related contact jnid) for every
// tracked job that doesn't have one. The webhook keeps new/updated jobs
// current. Pulls every JN job in fixed month windows (the sales-rep backfill's
// proven pattern), keeps only jnids we track, and bulk-upserts jn_id +
// jn_contact_id in chunks — merge-duplicates touches just that column and can
// never create a skeleton row because untracked ids are filtered out first.
let contactBackfillRunning = false;
let lastContactBackfill = null;

async function backfillJnContactIds() {
  if (contactBackfillRunning) return;
  contactBackfillRunning = true;
  lastContactBackfill = { phase: 'started', at: new Date().toISOString() };
  try {
    const missing = new Set();
    for (let offset = 0; ; offset += 1000) {
      const page = await sbSelect('jobs', `select=jn_id&jn_contact_id=is.null&order=jn_id&limit=1000&offset=${offset}`);
      for (const r of page) missing.add(r.jn_id);
      if (page.length < 1000) break;
    }
    console.log(`[contact-backfill] ${missing.size} local jobs missing jn_contact_id`);
    if (missing.size === 0) { lastContactBackfill = { phase: 'done', updated: 0, at: new Date().toISOString() }; return; }

    const rows = [];
    const cur = new Date(Date.UTC(2024, 0, 1));
    while (cur < new Date()) {
      const gte = Math.floor(cur.getTime() / 1000);
      cur.setUTCMonth(cur.getUTCMonth() + 1);
      const lt = Math.floor(cur.getTime() / 1000);
      const filter = encodeURIComponent(JSON.stringify({ must: [{ range: { date_created: { gte, lt } } }] }));
      let count = Infinity, fetched = 0;
      for (let from = 0; from < 10000 && fetched < count; from += 500) {
        const r = await fetch(`${JN_BASE}/jobs?size=500&from=${from}&filter=${filter}&fields=jnid,related`, {
          headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
        });
        if (!r.ok) throw new Error(`JN /jobs ${r.status}`);
        const data = await r.json();
        const page = data?.results ?? data?.data ?? [];
        count = data?.count ?? data?.total ?? page.length;
        for (const j of page) {
          const id = String(j.jnid || j.id || j.recid || '');
          if (!id || !missing.has(id)) continue;
          const rel = Array.isArray(j.related) ? j.related : [];
          const c = rel.find(x => x && x.type === 'contact' && x.id);
          if (c) rows.push({ jn_id: id, jn_contact_id: String(c.id) });
        }
        fetched += page.length;
        if (page.length < 500) break;
      }
    }
    for (let i = 0; i < rows.length; i += 500) await sbBulkUpsert('jobs', rows.slice(i, i + 500));
    console.log(`[contact-backfill] done — set jn_contact_id on ${rows.length} jobs`);
    lastContactBackfill = { phase: 'done', updated: rows.length, missing_before: missing.size, at: new Date().toISOString() };
  } catch (err) {
    console.error('[contact-backfill] failed:', err.message);
    lastContactBackfill = { phase: 'error', error: err.message, at: new Date().toISOString() };
  } finally {
    contactBackfillRunning = false;
  }
}

// Auto-run once after boot while coverage is clearly incomplete (ratio, not
// an absolute count — live webhooks stamp a few rows within seconds of boot).
if (SUPABASE_SERVICE_KEY) {
  setTimeout(async () => {
    try {
      const countOf = async (q) => {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/jobs?select=id${q}&limit=1`, {
          method: 'HEAD', headers: { ...sbHeaders, Prefer: 'count=exact' },
        });
        return Number((r.headers.get('content-range') || '').split('/')[1] || 0);
      };
      const [withContact, total] = await Promise.all([countOf('&jn_contact_id=not.is.null'), countOf('')]);
      if (total > 0 && withContact / total < 0.9) backfillJnContactIds();
      else console.log(`[contact-backfill] boot check: ${withContact}/${total} jobs have jn_contact_id — skipping`);
    } catch (err) { console.error('[contact-backfill] boot check failed:', err.message); }
  }, 60 * 1000);
}

app.post('/admin/jobs/backfill-contact-ids', requireAuth, requireAdmin, (req, res) => {
  if (contactBackfillRunning) return res.status(409).json({ error: 'Backfill already running', last: lastContactBackfill });
  backfillJnContactIds();
  res.status(202).json({ ok: true, started: true });
});
app.get('/admin/jobs/backfill-contact-ids', requireAuth, requireAdmin, (req, res) => {
  res.json({ running: contactBackfillRunning, last: lastContactBackfill });
});

// ── Sales-rep backfill ────────────────────────────────────────────────────────
// One-time: pull every JN job, extract sales_rep_name, and fill jobs.sales_rep
// for rows that don't have one yet. The webhook keeps new jobs current; this
// covers everything created before the sales_rep mapping existed. Updates are
// batched one PATCH per (rep, ≤80 jn_ids) — never an upsert, so it can't create
// skeleton rows for JN jobs we don't track.
let salesRepBackfillRunning = false;
let lastSalesRepBackfill = null;

async function backfillSalesReps() {
  if (salesRepBackfillRunning) return;
  salesRepBackfillRunning = true;
  lastSalesRepBackfill = { phase: 'started', at: new Date().toISOString() };
  try {
    // All local jobs still missing a rep (paged: PostgREST caps a response at max-rows).
    const missing = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await sbSelect('jobs', `select=jn_id&sales_rep=is.null&order=jn_id&limit=1000&offset=${offset}`);
      missing.push(...page);
      if (page.length < 1000) break;
    }
    const missingIds = new Set(missing.map(r => r.jn_id));
    console.log(`[salesrep-backfill] ${missingIds.size} local jobs missing sales_rep`);
    if (missingIds.size === 0) {
      lastSalesRepBackfill = { phase: 'done', updated: 0, at: new Date().toISOString() };
      return;
    }

    // Everything JN has, pulled in month-sized date_created windows. NOT
    // jnFetchUpdatedSince: its moving-cursor pagination assumes results come
    // back ordered by date_updated, but JN returns them unordered — on the
    // first run the cursor leapt past most of the history and left Jan–May
    // at ~0% coverage. Fixed windows have no ordering assumption, and no
    // month is anywhere near the ES 10k from+size cap.
    const jnJobs = [];
    const cur = new Date(Date.UTC(2024, 0, 1));
    while (cur < new Date()) {
      const gte = Math.floor(cur.getTime() / 1000);
      cur.setUTCMonth(cur.getUTCMonth() + 1);
      const lt = Math.floor(cur.getTime() / 1000);
      const filter = encodeURIComponent(JSON.stringify({ must: [{ range: { date_created: { gte, lt } } }] }));
      let count = Infinity;
      for (let from = 0; from < 10000 && from < count; from += 500) {
        const r = await fetch(`${JN_BASE}/jobs?size=500&from=${from}&filter=${filter}`, {
          headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
        });
        if (!r.ok) throw new Error(`JN /jobs ${r.status}`);
        const data = await r.json();
        const page = data?.results ?? data?.data ?? [];
        count = data?.count ?? data?.total ?? page.length;
        jnJobs.push(...page);
        if (page.length < 500) break;
      }
    }
    console.log(`[salesrep-backfill] fetched ${jnJobs.length} JN jobs`);
    const idsByRep = new Map(); // rep name -> [jn_id]
    for (const j of jnJobs) {
      const id = String(j.jnid || j.id || j.recid || '');
      const rep = normalizeRepName(typeof j.sales_rep_name === 'string' ? j.sales_rep_name.trim() : '');
      if (!id || !rep || !missingIds.has(id)) continue;
      if (!idsByRep.has(rep)) idsByRep.set(rep, []);
      idsByRep.get(rep).push(id);
    }

    let updated = 0;
    for (const [rep, ids] of idsByRep) {
      for (let i = 0; i < ids.length; i += 80) {
        const chunk = ids.slice(i, i + 80).map(id => `"${id}"`).join(',');
        const r = await fetch(`${SUPABASE_URL}/rest/v1/jobs?jn_id=in.(${encodeURIComponent(chunk)})`, {
          method: 'PATCH',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({ sales_rep: rep }),
        });
        if (!r.ok) throw new Error(`jobs patch ${r.status} ${(await r.text()).slice(0, 200)}`);
        updated += Math.min(80, ids.length - i);
      }
    }
    console.log(`[salesrep-backfill] done — set sales_rep on ${updated} jobs across ${idsByRep.size} reps`);
    lastSalesRepBackfill = { phase: 'done', updated, reps: idsByRep.size, at: new Date().toISOString() };
  } catch (err) {
    console.error('[salesrep-backfill] failed:', err.message);
    lastSalesRepBackfill = { phase: 'error', error: err.message, at: new Date().toISOString() };
  } finally {
    salesRepBackfillRunning = false;
  }
}

// Auto-run once shortly after boot, but only while coverage is clearly
// incomplete. Ratio, NOT an absolute count: live webhook events stamp reps
// within seconds of boot (an is-empty check raced and skipped run #1), and a
// partial run can leave thousands populated (run #2's pagination bug did).
// A completed backfill covers well over 30% of all jobs; below that, run.
if (SUPABASE_SERVICE_KEY) {
  setTimeout(async () => {
    try {
      const countOf = async (q) => {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/jobs?select=id${q}&limit=1`, {
          method: 'HEAD', headers: { ...sbHeaders, Prefer: 'count=exact' },
        });
        return Number((r.headers.get('content-range') || '').split('/')[1] || 0);
      };
      const [withRep, total] = await Promise.all([countOf('&sales_rep=not.is.null'), countOf('')]);
      if (total > 0 && withRep / total < 0.3) backfillSalesReps();
      else console.log(`[salesrep-backfill] boot check: ${withRep}/${total} jobs have sales_rep — skipping`);
    } catch (err) { console.error('[salesrep-backfill] boot check failed:', err.message); }
  }, 30 * 1000);
}

// Manual re-run (e.g. after JN rep reassignments): fills NULLs only.
app.post('/admin/jobs/backfill-sales-rep', requireAuth, requireAdmin, async (req, res) => {
  if (salesRepBackfillRunning) return res.status(409).json({ error: 'Backfill already running', last: lastSalesRepBackfill });
  backfillSalesReps(); // runs in background
  res.status(202).json({ ok: true, started: true });
});
app.get('/admin/jobs/backfill-sales-rep', requireAuth, requireAdmin, (req, res) => {
  res.json({ running: salesRepBackfillRunning, last: lastSalesRepBackfill });
});

// ── JobNimbus deletion sweep ──────────────────────────────────────────────────
// JN deletions are invisible to the API: GET /jobs/:id returns 404, the record
// vanishes from /jobs search entirely (no is_active:false rows are ever
// returned), and no webhook fires. So deleted jobs linger in Supabase forever.
// This daily sweep removes them, in three stages so a flaky bulk pull can
// never mass-delete:
//   1. Pull every JN job jnid (fixed month windows over date_created — the
//      backfill's proven pattern; a window that comes back incomplete aborts
//      the whole sweep) and every local jobs.jn_id.
//   2. candidates = local − JN. These are only *suspects*: each one is
//      confirmed with a direct GET /jobs/:id, and ONLY a 404 counts as
//      deleted (200 → bulk-pull miss, skip; other errors → skip).
//   3. Confirmed rows are archived to public.deleted_jobs (full row as jsonb;
//      see supabase/add_deleted_jobs_archive.sql in the app repo), then
//      deleted from jobs. Children cascade; invoices/payments keep their rows
//      with job_id nulled; Storage files are untouched.
// Hard cap as a last-resort brake: more than DELETION_SWEEP_MAX confirmed
// deletions in one run aborts before deleting anything.
const DELETION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DELETION_SWEEP_MAX = 300;          // confirmed deletions per run
const DELETION_SWEEP_VERIFY_CAP = 800;   // candidate GETs per run

let deletionSweepRunning = false;
let lastDeletionSweep = null;

// Every JN job jnid, via fixed month windows over date_created (no ordering
// assumption — see the sales-rep backfill note). Throws if any window returns
// fewer records than its reported count, so the caller never diffs against a
// partial id set.
async function jnFetchAllJobIds(startMs) {
  const ids = new Set();
  const cur = new Date(startMs);
  cur.setUTCDate(1); cur.setUTCHours(0, 0, 0, 0);
  while (cur < new Date()) {
    const gte = Math.floor(cur.getTime() / 1000);
    cur.setUTCMonth(cur.getUTCMonth() + 1);
    const lt = Math.floor(cur.getTime() / 1000);
    const filter = encodeURIComponent(JSON.stringify({ must: [{ range: { date_created: { gte, lt } } }] }));
    let count = Infinity, fetched = 0;
    for (let from = 0; from < 10000 && fetched < count; from += 500) {
      const r = await fetch(`${JN_BASE}/jobs?size=500&from=${from}&filter=${filter}&fields=jnid`, {
        headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
      });
      if (!r.ok) throw new Error(`JN /jobs ${r.status}`);
      const data = await r.json();
      const page = data?.results ?? data?.data ?? [];
      count = data?.count ?? data?.total ?? page.length;
      for (const j of page) { const id = j.jnid || j.id || j.recid; if (id) ids.add(String(id)); }
      fetched += page.length;
      if (page.length < 500) break;
    }
    if (fetched < count) throw new Error(`window ${new Date(gte * 1000).toISOString().slice(0, 7)} incomplete: ${fetched}/${count}`);
  }
  return ids;
}

async function sweepDeletedJobs() {
  if (deletionSweepRunning) return;
  deletionSweepRunning = true;
  lastDeletionSweep = { phase: 'started', at: new Date().toISOString() };
  try {
    // All local jobs (paged: PostgREST caps a response at max-rows). jn_created
    // bounds the JN pull window; rows with a NULL jn_created are still safe —
    // the per-id 404 check is what authorizes deletion, not the bulk diff.
    const local = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await sbSelect('jobs', `select=jn_id,jn_created&order=jn_id&limit=1000&offset=${offset}`);
      local.push(...page);
      if (page.length < 1000) break;
    }
    let startMs = Date.UTC(2015, 0, 1);
    for (const r of local) {
      const t = r.jn_created ? new Date(r.jn_created).getTime() : NaN;
      if (!isNaN(t) && t < startMs) startMs = t;
    }
    startMs -= 45 * 24 * 60 * 60 * 1000; // pad: JN date_created can predate ours

    const jnIds = await jnFetchAllJobIds(startMs);
    if (jnIds.size === 0) throw new Error('JN returned zero job ids — refusing to diff');

    const candidates = local.map(r => r.jn_id).filter(id => id && !jnIds.has(id));
    console.log(`[deletion-sweep] ${local.length} local, ${jnIds.size} in JN, ${candidates.length} candidates`);

    // Confirm each candidate individually — ONLY a 404 counts as deleted.
    const confirmed = [];
    let skipped = 0;
    for (const id of candidates.slice(0, DELETION_SWEEP_VERIFY_CAP)) {
      const r = await fetch(`${JN_BASE}/jobs/${encodeURIComponent(id)}`, {
        headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
      });
      if (r.status === 404) confirmed.push(id);
      else { skipped++; if (!r.ok) console.warn(`[deletion-sweep] ${id} verify got ${r.status} — skipped`); }
      await new Promise(t => setTimeout(t, 100)); // gentle on the JN API
    }

    if (confirmed.length > DELETION_SWEEP_MAX) {
      throw new Error(`${confirmed.length} confirmed deletions exceeds cap ${DELETION_SWEEP_MAX} — aborting, investigate before raising the cap`);
    }

    // Archive full rows, then delete. Chunked so URLs stay under length limits.
    let deleted = 0;
    for (let i = 0; i < confirmed.length; i += 50) {
      const chunk = confirmed.slice(i, i + 50);
      const inList = encodeURIComponent(chunk.map(id => `"${id}"`).join(','));
      const rows = await sbSelect('jobs', `select=*&jn_id=in.(${inList})`);
      if (rows.length) {
        const archive = rows.map(r => ({ jn_id: r.jn_id, job: r, deleted_at: new Date().toISOString() }));
        const ar = await fetch(`${SUPABASE_URL}/rest/v1/deleted_jobs?on_conflict=jn_id`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(archive),
        });
        if (!ar.ok) throw new Error(`archive upsert ${ar.status} ${(await ar.text()).slice(0, 200)}`);
      }
      const dr = await fetch(`${SUPABASE_URL}/rest/v1/jobs?jn_id=in.(${inList})`, {
        method: 'DELETE', headers: { ...sbHeaders, Prefer: 'return=minimal' },
      });
      if (!dr.ok) throw new Error(`jobs delete ${dr.status} ${(await dr.text()).slice(0, 200)}`);
      deleted += chunk.length;
    }

    console.log(`[deletion-sweep] done — deleted ${deleted}, skipped ${skipped} unconfirmed`);
    lastDeletionSweep = {
      phase: 'done', local: local.length, jn: jnIds.size,
      candidates: candidates.length, deleted, skipped, at: new Date().toISOString(),
    };
  } catch (err) {
    console.error('[deletion-sweep] failed:', err.message);
    lastDeletionSweep = { phase: 'error', error: err.message, at: new Date().toISOString() };
  } finally {
    deletionSweepRunning = false;
  }
}

if (SUPABASE_SERVICE_KEY) {
  setTimeout(sweepDeletedJobs, 90 * 1000); // first pass shortly after boot
  setInterval(sweepDeletedJobs, DELETION_SWEEP_INTERVAL_MS);
}

app.post('/admin/jobs/deletion-sweep', requireAuth, requireAdmin, (req, res) => {
  if (deletionSweepRunning) return res.status(409).json({ error: 'Sweep already running', last: lastDeletionSweep });
  sweepDeletedJobs(); // runs in background
  res.status(202).json({ ok: true, started: true });
});
app.get('/admin/jobs/deletion-sweep', requireAuth, requireAdmin, (req, res) => {
  res.json({ running: deletionSweepRunning, last: lastDeletionSweep });
});

// ── JobNimbus financial sweeps (invoices + payments) ─────────────────────────
// The financials reconcile is incremental (date_updated ≥ cursor), so it can
// never see two things: records DELETED in JN (they 404 and vanish from every
// list, exactly like jobs) and updates missed during an outage longer than the
// reconcile lookback. Both leave phantom numbers in Supabase — on 2026-09-27
// A1 Dallas carried ~$70k of invoices deleted in JN in May plus ~$13k of
// invoices paid in JN but still Sent/Draft locally, and 3 JN invoices were
// missing entirely. A deleted or reversed payment would likewise keep counting
// as collected. One daily sweep per table, modelled on sweepDeletedJobs:
//   1. Pulls every JN record (fixed month windows over date_created; a window
//      that comes back incomplete aborts the whole sweep).
//   2. Heals drift: any JN record that is missing locally, or whose compared
//      columns differ, is re-upserted from the JN record (same row shape as
//      the reconcile — invoiceRowFromJN / paymentRowFromJN).
//   3. candidates = local − JN. Each is confirmed with a direct GET and ONLY a
//      404 counts as deleted; confirmed rows are copied to
//      public.deleted_financials (supabase_deleted_financials.sql), then
//      deleted, at most maxDelete a run. The rules live in finSweep.js.
const FIN_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Cents (or null) — so 1234.5 vs "1234.50" vs 1234.499999 compare equal.
const cents = v => (v == null || v === '' ? null : Math.round(Number(v) * 100));

const FIN_SWEEPS = {
  invoices: {
    tag: 'invoice-sweep',
    listPath: '/v2/invoices',
    getPath: id => `/v2/invoices/${encodeURIComponent(id)}`,
    fields: 'jnid,number,status_name,total,total_paid,due,date_invoice,date_due,date_paid_in_full,date_created,date_updated,related',
    localSelect: 'jn_id,job_id,status_name,total,total_paid,due,date_paid_in_full,jn_created',
    rowFromJN: invoiceRowFromJN,
    drifted: (local, row) =>
      local.status_name !== row.status_name
      || cents(local.total) !== cents(row.total)
      || cents(local.total_paid) !== cents(row.total_paid)
      || cents(local.due) !== cents(row.due)
      || (local.date_paid_in_full || null) !== (row.date_paid_in_full || null)
      || (!local.job_id && !!row.job_id),
    maxDelete: 500,
    verifyCap: 800,
    firstRunMs: 5 * 60 * 1000,   // after the jobs sweep has had its turn
  },
  payments: {
    tag: 'payment-sweep',
    listPath: '/payments',
    getPath: id => `/payments/${encodeURIComponent(id)}`,
    fields: 'jnid,total,amount,method_id,note,description,date_payment,date_created,date_updated,related',
    localSelect: 'jn_id,job_id,amount,method_id,jn_created',
    rowFromJN: paymentRowFromJN,
    drifted: (local, row) =>
      cents(local.amount) !== cents(row.amount)
      || (local.method_id ?? null) !== (row.method_id ?? null)
      || (!local.job_id && !!row.job_id),
    maxDelete: 500,
    verifyCap: 800,
    firstRunMs: 20 * 60 * 1000,  // staggered behind the invoice sweep
  },
};
for (const cfg of Object.values(FIN_SWEEPS)) { cfg.running = false; cfg.last = null; }

// Every JN record of one endpoint, via fixed month windows over date_created
// (no ordering assumption; each window stays far under the ES 10k from+size
// cap). Throws if any window returns fewer records than its reported count.
// Returns a Map jnid → record (dedupes cursor re-fetches).
async function jnFetchAllByMonth(listPath, fields, startMs) {
  const out = new Map();
  const cur = new Date(startMs);
  cur.setUTCDate(1); cur.setUTCHours(0, 0, 0, 0);
  while (cur < new Date()) {
    const gte = Math.floor(cur.getTime() / 1000);
    cur.setUTCMonth(cur.getUTCMonth() + 1);
    const lt = Math.floor(cur.getTime() / 1000);
    const filter = encodeURIComponent(JSON.stringify({ must: [{ range: { date_created: { gte, lt } } }] }));
    let count = Infinity, fetched = 0;
    for (let from = 0; from + 500 <= 10000 && fetched < count; from += 500) {
      const r = await fetch(`${JN_BASE}${listPath}?size=500&from=${from}&filter=${filter}&fields=${fields}`, {
        headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
      });
      if (!r.ok) throw new Error(`JN ${listPath} ${r.status}`);
      const data = await r.json();
      const page = data?.results ?? data?.data ?? [];
      count = data?.count ?? data?.total ?? page.length;
      for (const rec of page) { const id = rec.jnid ?? rec.id; if (id) out.set(String(id), rec); }
      fetched += page.length;
      if (page.length < 500) break;
    }
    if (fetched < count) throw new Error(`${listPath} window ${new Date(gte * 1000).toISOString().slice(0, 7)} incomplete: ${fetched}/${count}`);
  }
  return out;
}

async function sweepFinancialTable(table) {
  const cfg = FIN_SWEEPS[table];
  if (cfg.running) return;
  cfg.running = true;
  cfg.last = { phase: 'started', at: new Date().toISOString() };
  const nowISO = new Date().toISOString();
  try {
    // All local rows (paged: PostgREST caps a response at max-rows).
    const local = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await sbSelect(table, `select=${cfg.localSelect}&order=jn_id&limit=1000&offset=${offset}`);
      local.push(...page);
      if (page.length < 1000) break;
    }
    let startMs = Date.UTC(2015, 0, 1);
    for (const r of local) {
      const t = r.jn_created ? new Date(r.jn_created).getTime() : NaN;
      if (!isNaN(t) && t < startMs) startMs = t;
    }
    startMs -= 45 * 24 * 60 * 60 * 1000; // pad: JN date_created can predate ours

    const jn = await jnFetchAllByMonth(cfg.listPath, cfg.fields, startMs);
    if (jn.size === 0) throw new Error(`JN returned zero ${table} — refusing to diff`);

    // 2. Heal drift + insert JN records we never ingested.
    const localById = new Map(local.map(r => [r.jn_id, r]));
    const jobMap = await resolveJobRefs([...jn.values()]);
    const healRows = [];
    let inserted = 0;
    for (const [id, rec] of jn) {
      const row = cfg.rowFromJN(rec, jobMap, nowISO);
      const cur = localById.get(id);
      if (!cur) { healRows.push(row); inserted++; }
      else if (cfg.drifted(cur, row)) healRows.push(row);
    }
    for (let i = 0; i < healRows.length; i += 500) await sbBulkUpsert(table, healRows.slice(i, i + 500));

    // 3. Deletions: local − JN, each confirmed by a direct GET (404 only).
    const candidates = local.map(r => r.jn_id).filter(id => id && !jn.has(id));
    console.log(`[${cfg.tag}] ${local.length} local, ${jn.size} in JN, healed ${healRows.length} (${inserted} new), ${candidates.length} delete candidates`);
    const inIds = ids => encodeURIComponent(ids.map(id => `"${id}"`).join(','));
    const { deleted, skipped, remaining, deletedIds } = await clearDeleted({
      candidates, liveIds: [...jn.keys()], localCount: local.length,
      maxDelete: cfg.maxDelete, verifyCap: cfg.verifyCap,
      warn: msg => console.warn(`[${cfg.tag}] ${msg}`),
      getStatus: async id => (await fetch(`${JN_BASE}${cfg.getPath(id)}`, {
        headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
      })).status,
      fetchRows: ids => sbSelect(table, `select=*&jn_id=in.(${inIds(ids)})`),
      archive: async rows => {
        const ar = await fetch(`${SUPABASE_URL}/rest/v1/deleted_financials?on_conflict=kind,jn_id`, {
          method: 'POST',
          headers: { ...sbHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(rows.map(r => ({ kind: table, jn_id: r.jn_id, record: r, deleted_at: new Date().toISOString() }))),
        });
        if (!ar.ok) throw new Error(`${table} archive ${ar.status} ${(await ar.text()).slice(0, 200)}`);
      },
      remove: async ids => {
        const dr = await fetch(`${SUPABASE_URL}/rest/v1/${table}?jn_id=in.(${inIds(ids)})`, {
          method: 'DELETE', headers: { ...sbHeaders, Prefer: 'return=minimal' },
        });
        if (!dr.ok) throw new Error(`${table} delete ${dr.status} ${(await dr.text()).slice(0, 200)}`);
      },
    });
    if (deleted) console.log(`[${cfg.tag}] deleted ${deleted}: ${deletedIds.join(',')}`);

    console.log(`[${cfg.tag}] done — healed ${healRows.length}, deleted ${deleted}, skipped ${skipped} unconfirmed, ${remaining} left for the next run`);
    cfg.last = {
      phase: 'done', local: local.length, jn: jn.size, healed: healRows.length, inserted,
      candidates: candidates.length, deleted, skipped, remaining, at: new Date().toISOString(),
    };
  } catch (err) {
    console.error(`[${cfg.tag}] failed:`, err.message);
    cfg.last = { phase: 'error', error: err.message, at: new Date().toISOString() };
  } finally {
    cfg.running = false;
  }
}

if (SUPABASE_SERVICE_KEY) {
  for (const table of Object.keys(FIN_SWEEPS)) {
    setTimeout(() => sweepFinancialTable(table), FIN_SWEEPS[table].firstRunMs);
    setInterval(() => sweepFinancialTable(table), FIN_SWEEP_INTERVAL_MS);
  }
}

// POST /admin/invoices/sweep · POST /admin/payments/sweep — run now (background).
// GET  same paths — status of the last run.
app.post('/admin/:table(invoices|payments)/sweep', requireAuth, requireAdmin, (req, res) => {
  const cfg = FIN_SWEEPS[req.params.table];
  if (cfg.running) return res.status(409).json({ error: 'Sweep already running', last: cfg.last });
  sweepFinancialTable(req.params.table); // runs in background
  res.status(202).json({ ok: true, started: true });
});
app.get('/admin/:table(invoices|payments)/sweep', requireAuth, requireAdmin, (req, res) => {
  const cfg = FIN_SWEEPS[req.params.table];
  res.json({ running: cfg.running, last: cfg.last });
});

// ── Location self-heal ────────────────────────────────────────────────────────
// The locations table was seeded once (July 2026 CSV); JN's API exposes no
// location names, so a location created in JN afterwards has no local row and
// its jobs sync with location_id NULL — invisible to location-scoped techs
// and missing from every exec ranking. Two-part fix:
//   * the job webhook calls ensureLocationForJnId() so new jobs attach to an
//     auto-created placeholder row the moment they arrive;
//   * this loop backfills placeholder rows for jn_location_ids already present
//     on orphaned jobs and links those jobs, healing anything the webhook
//     missed (downtime, races, pre-existing orphans).
// Admins rename placeholders in Settings → Locations.

// locations.id UUID for a JN numeric location id, creating a placeholder row
// if none exists. ignore-duplicates guards the concurrent-webhook race (the
// unique index on jn_location_id makes one insert win; both then re-read).
async function ensureLocationForJnId(jnLocId) {
  const rows = await sbSelect('locations', `jn_location_id=eq.${jnLocId}&select=id`);
  if (rows[0] && rows[0].id) return rows[0].id;
  const ins = await fetch(`${SUPABASE_URL}/rest/v1/locations?on_conflict=jn_location_id`, {
    method: 'POST',
    headers: { ...sbHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({ name: `New Location #${jnLocId} — needs name`, status: 'active', jn_location_id: jnLocId }),
  });
  if (!ins.ok) throw new Error(`locations insert ${ins.status} ${(await ins.text()).slice(0, 200)}`);
  console.log(`[loc-heal] created placeholder location for JN #${jnLocId}`);
  const again = await sbSelect('locations', `jn_location_id=eq.${jnLocId}&select=id`);
  return again[0] ? again[0].id : null;
}

let locationHealRunning = false;
async function healOrphanLocations() {
  if (locationHealRunning) return;
  locationHealRunning = true;
  try {
    const orphans = await sbSelect('jobs',
      'select=jn_location_id&location_id=is.null&jn_location_id=not.is.null&limit=10000');
    const ids = [...new Set(orphans.map(r => r.jn_location_id))];
    if (!ids.length) return;
    let linked = 0;
    for (const jnLocId of ids) {
      const locUuid = await ensureLocationForJnId(jnLocId);
      if (!locUuid) continue;
      const r = await fetch(`${SUPABASE_URL}/rest/v1/jobs?jn_location_id=eq.${jnLocId}&location_id=is.null`, {
        method: 'PATCH',
        headers: { ...sbHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal,count=exact' },
        body: JSON.stringify({ location_id: locUuid }),
      });
      if (!r.ok) { console.error(`[loc-heal] link failed for JN #${jnLocId}: ${r.status}`); continue; }
      linked += Number((r.headers.get('content-range') || '').split('/')[1] || 0);
    }
    console.log(`[loc-heal] ${ids.length} orphan location ids, linked ${linked} jobs`);
  } catch (err) {
    console.error('[loc-heal] failed:', err.message);
  } finally {
    locationHealRunning = false;
  }
}

if (SUPABASE_SERVICE_KEY) {
  setTimeout(healOrphanLocations, 60 * 1000);
  setInterval(healOrphanLocations, 6 * 60 * 60 * 1000);
}

// ── JobNimbus photo counts (photos-per-job metric) ───────────────────────────
// The exec "Photos" column and rep Docs % (see supabase/add_jn_photo_counts.sql
// in the app repo) count app-uploaded `photos` rows plus JN-native photos.
// JN holds 5.69M files and creates ~85k/week (~78k photos), so mirroring file
// ROWS is off the table (multi-GB, RPC-timeout territory). Instead we cache a
// per-job COUNT in public.jn_photo_counts (~1 row per job):
//   * seeded by one GET /files?related=<job jn_id>&size=200 per job — the
//     exact query files.tsx uses, so counts match the Files tab (including its
//     200-item page cap; irrelevant for Docs %, which asks "≥1 photo");
//   * kept fresh by a 10-min loop that pulls files updated since the cursor
//     and RECOUNTS just the touched jobs. Recounts are absolute, so photo
//     deletions/deactivations self-heal whenever any file on the job changes.
// Each recount stores photo_count (images) AND doc_count (non-image files,
// e.g. the signed work authorization) from the same fetch — Docs % requires
// ≥5 photos and ≥1 document (see add_doc_requirement.sql).
// No JN file webhook exists and automations are unreliable (see financials
// reconcile above) — pull is the only sound mechanism.

// Matches files.tsx: `f.subtype === 'image' || f.content_type?.startsWith('image/')`.
// NOTE: /files listing records have NO subtype field — content_type does the work.
const isJnImage = (f) =>
  (f.jnid || f.id) && (f.subtype === 'image' || (typeof f.content_type === 'string' && f.content_type.startsWith('image/')));

// One JN call per job; splits the job's files into photos (images) and docs
// (everything else with a jnid — e.g. the signed work authorization PDF).
async function jnCountFilesForJob(jobJnId) {
  const r = await fetch(`${JN_BASE}/files?size=200&related=${encodeURIComponent(jobJnId)}`, {
    headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
  });
  if (!r.ok) throw new Error(`JN /files related=${jobJnId} ${r.status}`);
  const files = ((await r.json())?.files ?? []).filter(f => f.jnid || f.id);
  const photos = files.filter(isJnImage).length;
  return { photos, docs: files.length - photos };
}

// rows: [{ job_id, jn_id, photo_count, last_synced }] — sbBulkUpsert conflicts
// on jn_id, which is unique per job here. Dedupe first: duplicate keys within
// one INSERT make ON CONFLICT fail ("cannot affect row a second time").
async function upsertJnPhotoCounts(rows) {
  const uniq = [...new Map(rows.map(r => [r.jn_id, r])).values()];
  for (let i = 0; i < uniq.length; i += 500) await sbBulkUpsert('jn_photo_counts', uniq.slice(i, i + 500));
  return uniq.length;
}

// Recount a batch of jobs [{id, jn_id}] with a small worker pool (JN latency
// dominates; 4 workers keeps well under any rate limit). Per-job errors are
// counted and skipped so one flaky call can't sink a whole batch.
async function recountJobs(jobRows, tag) {
  const nowISO = new Date().toISOString();
  const out = [];
  let failed = 0, idx = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (idx < jobRows.length) {
      const job = jobRows[idx++];
      try {
        const { photos, docs } = await jnCountFilesForJob(job.jn_id);
        out.push({ job_id: job.id, jn_id: job.jn_id, photo_count: photos, doc_count: docs, last_synced: nowISO });
      } catch (err) {
        failed++;
        if (failed <= 3) console.error(`[${tag}] count failed for job ${job.jn_id}:`, err.message);
      }
    }
  }));
  return { rows: out, failed };
}

const JN_PHOTOS_OVERLAP_MS = 2 * 60 * 60 * 1000; // files churn ~85k/week; 24h overlap would be ~12k records/tick

let jnPhotosReconcileRunning = false;
async function reconcileJnPhotoCounts() {
  if (jnPhotosReconcileRunning) return;
  jnPhotosReconcileRunning = true;
  try {
    // Cursor: newest last_synced minus a 2h overlap. An EMPTY table means the
    // backfill hasn't seeded yet — skip rather than pull the 45-day firehose
    // (~500k file records); the backfill counts every job anyway.
    const rows = await sbSelect('jn_photo_counts', 'select=last_synced&order=last_synced.desc.nullslast&limit=1');
    const last = rows?.[0]?.last_synced ? new Date(rows[0].last_synced).getTime() : NaN;
    if (isNaN(last)) { console.log('[jnphotos-reconcile] table empty — waiting for backfill'); return; }
    const since = Math.max(Date.now() - RECONCILE_MAX_LOOKBACK_MS, last - JN_PHOTOS_OVERLAP_MS);

    const files = (await jnFetchUpdatedSince('/files', Math.floor(since / 1000))).filter(isJnImage);
    const touched = new Set();
    for (const f of files) {
      const ref = (Array.isArray(f.related) ? f.related : []).find(x => x && x.type === 'job' && x.id);
      if (ref) touched.add(String(ref.id));
    }
    // Keep only jobs we track.
    const ids = [...touched];
    const jobRows = [];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100).map(id => `"${id}"`).join(',');
      jobRows.push(...await sbSelect('jobs', `jn_id=in.(${encodeURIComponent(chunk)})&select=id,jn_id`));
    }
    const { rows: countRows, failed } = await recountJobs(jobRows, 'jnphotos-reconcile');
    await upsertJnPhotoCounts(countRows);
    console.log(`[jnphotos-reconcile] ${files.length} changed image files → recounted ${countRows.length}/${jobRows.length} jobs${failed ? ` (${failed} failed)` : ''}`);
  } catch (err) {
    console.error('[jnphotos-reconcile] failed:', err.message);
  } finally {
    jnPhotosReconcileRunning = false;
  }
}

// One-time backfill: count JN photos+docs for every job we track (~40k jobs →
// one JN call each, ~30-40 min at 4 workers). Resumable: jobs whose row has a
// non-null doc_count are skipped (doc_count was added after photo_count, so
// null also marks rows seeded before docs existed), and a crash/restart
// continues where it left off. force=true recounts everything WITHOUT
// deleting first — no data gap while it runs.
let jnPhotosBackfillRunning = false;
let lastJnPhotosBackfill = null;

async function backfillJnPhotoCounts(force = false) {
  if (jnPhotosBackfillRunning) return;
  jnPhotosBackfillRunning = true;
  lastJnPhotosBackfill = { phase: 'started', force, at: new Date().toISOString() };
  try {
    const have = new Set();
    if (!force) {
      for (let offset = 0; ; offset += 1000) {
        const page = await sbSelect('jn_photo_counts', `select=jn_id&doc_count=not.is.null&order=jn_id&limit=1000&offset=${offset}`);
        page.forEach(r => have.add(r.jn_id));
        if (page.length < 1000) break;
      }
    }
    const todo = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await sbSelect('jobs', `select=id,jn_id&order=jn_id&limit=1000&offset=${offset}`);
      todo.push(...page.filter(j => j.jn_id && !have.has(j.jn_id)));
      if (page.length < 1000) break;
    }
    console.log(`[jnphotos-backfill] ${todo.length} jobs to count (${have.size} already done)`);
    let done = 0, failedTotal = 0;
    for (let i = 0; i < todo.length; i += 500) {
      const { rows, failed } = await recountJobs(todo.slice(i, i + 500), 'jnphotos-backfill');
      await upsertJnPhotoCounts(rows);
      done += rows.length; failedTotal += failed;
      console.log(`[jnphotos-backfill] progress ${done}/${todo.length}${failedTotal ? ` (${failedTotal} failed)` : ''}`);
      lastJnPhotosBackfill = { phase: 'running', done, total: todo.length, failed: failedTotal, at: new Date().toISOString() };
    }
    console.log(`[jnphotos-backfill] done — counted ${done} jobs${failedTotal ? `, ${failedTotal} failed` : ''}`);
    lastJnPhotosBackfill = { phase: 'done', done, failed: failedTotal, at: new Date().toISOString() };
  } catch (err) {
    console.error('[jnphotos-backfill] failed:', err.message);
    lastJnPhotosBackfill = { phase: 'error', error: err.message, at: new Date().toISOString() };
  } finally {
    jnPhotosBackfillRunning = false;
  }
}

// Boot: backfill auto-runs while coverage is clearly incomplete (count rows vs
// jobs; a completed backfill covers ~all jobs). The reconcile loop no-ops on an
// empty table, so boot order isn't load-bearing here.
if (SUPABASE_SERVICE_KEY) {
  setTimeout(async () => {
    try {
      const countOf = async (table, q = '') => {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=jn_id${q}&limit=1`, {
          method: 'HEAD', headers: { ...sbHeaders, Prefer: 'count=exact' },
        });
        return Number((r.headers.get('content-range') || '').split('/')[1] || 0);
      };
      // doc_count non-null = seeded since docs were added; null rows re-seed.
      const [counted, jobs] = await Promise.all([countOf('jn_photo_counts', '&doc_count=not.is.null'), countOf('jobs')]);
      if (jobs > 0 && counted / jobs < 0.9) backfillJnPhotoCounts();
      else console.log(`[jnphotos-backfill] boot check: ${counted}/${jobs} jobs counted — skipping`);
    } catch (err) { console.error('[jnphotos-backfill] boot check failed:', err.message); }
  }, 20 * 1000);
  setTimeout(reconcileJnPhotoCounts, 60 * 1000);
  setInterval(reconcileJnPhotoCounts, RECONCILE_INTERVAL_MS);
}

// Manual recount (e.g. after bulk JN photo deletions): ?full=1 recounts ALL
// jobs in place (no delete — no data gap), otherwise only unseeded jobs.
app.post('/admin/jn-photos/backfill', requireAuth, requireAdmin, async (req, res) => {
  if (jnPhotosBackfillRunning) return res.status(409).json({ error: 'Backfill already running', last: lastJnPhotosBackfill });
  backfillJnPhotoCounts(req.query.full === '1'); // runs in background
  res.status(202).json({ ok: true, started: true, full: req.query.full === '1' });
});
app.get('/admin/jn-photos/backfill', requireAuth, requireAdmin, (req, res) => {
  res.json({ running: jnPhotosBackfillRunning, last: lastJnPhotosBackfill });
});

// ── JobNimbus work-authorization status ──────────────────────────────────────
// Landed Mitigation/Contents/Rebuild jobs require a signed work authorization.
// JN's "Custom Documents" are `proposal` records: GET /proposals exposes
// signature_status ('Not Requested'|'Requested'|'Partially Signed'|'Fully
// Signed'), date_signed, and template_id — and signing bumps date_updated, so
// the same seed + reconcile machinery as jn_photo_counts applies (~110k
// proposals account-wide, ~500/day; median create→sign is ~2 min).
// `esigned`/`esign` on proposals are dead fields (zero true account-wide) —
// signature_status is the real state.
//
// ANY live custom document counts — no template gating (owner decision
// 2026-08-21). Template-name classification proved unreliable: offices sign
// differently-titled documents for the same purpose ("Work Authorization",
// "Mitigation Services Contract", "Construction/Remediation Contract", …),
// and the public API returns a NULL template_name, so every rule needed
// body-regex sampling and still missed variants. The jn_proposal_templates
// table is retired (kept in the DB, unread).
const WORKAUTH_RANK = { 'Not Requested': 1, 'Requested': 2, 'Partially Signed': 3, 'Fully Signed': 4 };

// One JN call per job: reduce its live proposals to the best signature status.
// "Best" = highest WORKAUTH_RANK — a job can carry several documents
// (re-issues); one fully signed one satisfies the requirement.
async function jnWorkauthForJob(jobJnId) {
  const fields = 'jnid,template_id,signature_status,date_signed,date_sign_requested,is_active,is_archived';
  const r = await fetch(`${JN_BASE}/proposals?size=100&related=${encodeURIComponent(jobJnId)}&fields=${fields}`, {
    headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
  });
  if (!r.ok) throw new Error(`JN /proposals related=${jobJnId} ${r.status}`);
  // Archived docs COUNT: JN bulk-archives documents after signing (verified
  // 2026-08-23 — signed WAs flip is_archived ~a day later, which made whole
  // offices read as 'Missing'). A Fully Signed doc proves the WA regardless.
  const props = ((await r.json())?.results ?? []).filter(p => p.jnid && p.is_active !== false);
  let best = null;
  for (const p of props) {
    if (!best || (WORKAUTH_RANK[p.signature_status] || 0) > (WORKAUTH_RANK[best.signature_status] || 0)) best = p;
  }
  if (!best) return { status: 'Missing', signed_at: null, requested_at: null, proposal_jnid: null };
  return {
    status: WORKAUTH_RANK[best.signature_status] ? best.signature_status : 'Not Requested',
    signed_at: best.date_signed ? new Date(best.date_signed * 1000).toISOString() : null,
    requested_at: best.date_sign_requested ? new Date(best.date_sign_requested * 1000).toISOString() : null,
    proposal_jnid: best.jnid,
  };
}

async function upsertJnWorkauth(rows) {
  const uniq = [...new Map(rows.map(r => [r.jn_id, r])).values()];
  for (let i = 0; i < uniq.length; i += 500) await sbBulkUpsert('jn_workauth', uniq.slice(i, i + 500));
  return uniq.length;
}

// Recheck a batch of jobs [{id, jn_id}] — same worker-pool shape as
// recountJobs; per-job errors are skipped so one flaky call can't sink a batch.
async function recheckWorkauthJobs(jobRows, tag) {
  const nowISO = new Date().toISOString();
  const out = [];
  let failed = 0, idx = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (idx < jobRows.length) {
      const job = jobRows[idx++];
      try {
        const wa = await jnWorkauthForJob(job.jn_id);
        out.push({ job_id: job.id, jn_id: job.jn_id, ...wa, last_synced: nowISO });
      } catch (err) {
        failed++;
        if (failed <= 3) console.error(`[${tag}] recheck failed for job ${job.jn_id}:`, err.message);
      }
    }
  }));
  return { rows: out, failed };
}

const JN_WORKAUTH_OVERLAP_MS = 2 * 60 * 60 * 1000;

let jnWorkauthReconcileRunning = false;
async function reconcileJnWorkauth() {
  if (jnWorkauthReconcileRunning) return;
  jnWorkauthReconcileRunning = true;
  try {
    // Empty table = backfill hasn't seeded yet — skip (the backfill covers all).
    const rows = await sbSelect('jn_workauth', 'select=last_synced&order=last_synced.desc.nullslast&limit=1');
    const last = rows?.[0]?.last_synced ? new Date(rows[0].last_synced).getTime() : NaN;
    if (isNaN(last)) { console.log('[jnworkauth-reconcile] table empty — waiting for backfill'); return; }
    const since = Math.max(Date.now() - RECONCILE_MAX_LOOKBACK_MS, last - JN_WORKAUTH_OVERLAP_MS);

    // fields keeps template_json (5-50KB each) out of the pull; date_updated
    // must stay in the list for jnFetchUpdatedSince's cursor.
    const props = await jnFetchUpdatedSince('/proposals', Math.floor(since / 1000), '&fields=jnid,related,date_updated');
    const touched = new Set();
    for (const p of props) {
      const ref = (Array.isArray(p.related) ? p.related : []).find(x => x && x.type === 'job' && x.id);
      if (ref) touched.add(String(ref.id));
    }
    const ids = [...touched];
    const jobRows = [];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100).map(id => `"${id}"`).join(',');
      jobRows.push(...await sbSelect('jobs', `jn_id=in.(${encodeURIComponent(chunk)})&select=id,jn_id`));
    }
    const { rows: waRows, failed } = await recheckWorkauthJobs(jobRows, 'jnworkauth-reconcile');
    await upsertJnWorkauth(waRows);
    console.log(`[jnworkauth-reconcile] ${props.length} changed proposals → rechecked ${waRows.length}/${jobRows.length} jobs${failed ? ` (${failed} failed)` : ''}`);
  } catch (err) {
    console.error('[jnworkauth-reconcile] failed:', err.message);
  } finally {
    jnWorkauthReconcileRunning = false;
  }
}

const WORKAUTH_RECORD_TYPES = '"Mitigation","Contents","Rebuild"';

// One-time backfill over Mitigation/Contents/Rebuild jobs (the types that
// require a WA). Resumable: jobs that already have a jn_workauth row are
// skipped unless force=true, which rechecks everything in place (no delete —
// no data gap).
let jnWorkauthBackfillRunning = false;
let lastJnWorkauthBackfill = null;

async function backfillJnWorkauth(force = false) {
  if (jnWorkauthBackfillRunning) return;
  jnWorkauthBackfillRunning = true;
  lastJnWorkauthBackfill = { phase: 'started', force, at: new Date().toISOString() };
  try {
    const have = new Set();
    if (!force) {
      for (let offset = 0; ; offset += 1000) {
        const page = await sbSelect('jn_workauth', `select=jn_id&order=jn_id&limit=1000&offset=${offset}`);
        page.forEach(r => have.add(r.jn_id));
        if (page.length < 1000) break;
      }
    }
    const todo = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await sbSelect('jobs', `select=id,jn_id&record_type=in.(${encodeURIComponent(WORKAUTH_RECORD_TYPES)})&order=jn_id&limit=1000&offset=${offset}`);
      todo.push(...page.filter(j => j.jn_id && !have.has(j.jn_id)));
      if (page.length < 1000) break;
    }
    console.log(`[jnworkauth-backfill] ${todo.length} jobs to check (${have.size} already done)`);
    let done = 0, failedTotal = 0;
    for (let i = 0; i < todo.length; i += 500) {
      const { rows, failed } = await recheckWorkauthJobs(todo.slice(i, i + 500), 'jnworkauth-backfill');
      await upsertJnWorkauth(rows);
      done += rows.length; failedTotal += failed;
      console.log(`[jnworkauth-backfill] progress ${done}/${todo.length}${failedTotal ? ` (${failedTotal} failed)` : ''}`);
      lastJnWorkauthBackfill = { phase: 'running', done, total: todo.length, failed: failedTotal, at: new Date().toISOString() };
    }
    console.log(`[jnworkauth-backfill] done — checked ${done} jobs${failedTotal ? `, ${failedTotal} failed` : ''}`);
    lastJnWorkauthBackfill = { phase: 'done', done, failed: failedTotal, at: new Date().toISOString() };
  } catch (err) {
    console.error('[jnworkauth-backfill] failed:', err.message);
    lastJnWorkauthBackfill = { phase: 'error', error: err.message, at: new Date().toISOString() };
  } finally {
    jnWorkauthBackfillRunning = false;
  }
}

// Boot: auto-backfill while coverage is clearly incomplete; reconcile no-ops on
// an empty table, so boot order isn't load-bearing.
if (SUPABASE_SERVICE_KEY) {
  setTimeout(async () => {
    try {
      const countOf = async (table, q = '') => {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=jn_id${q}&limit=1`, {
          method: 'HEAD', headers: { ...sbHeaders, Prefer: 'count=exact' },
        });
        return Number((r.headers.get('content-range') || '').split('/')[1] || 0);
      };
      const [checked, jobs] = await Promise.all([
        countOf('jn_workauth'),
        countOf('jobs', `&record_type=in.(${encodeURIComponent(WORKAUTH_RECORD_TYPES)})`),
      ]);
      if (jobs > 0 && checked / jobs < 0.9) backfillJnWorkauth();
      else console.log(`[jnworkauth-backfill] boot check: ${checked}/${jobs} jobs checked — skipping`);
    } catch (err) { console.error('[jnworkauth-backfill] boot check failed:', err.message); }
  }, 30 * 1000);
  setTimeout(reconcileJnWorkauth, 90 * 1000);
  setInterval(reconcileJnWorkauth, RECONCILE_INTERVAL_MS);
}

// Manual recheck: ?full=1 rechecks ALL M/C/R jobs in place (e.g. after fixing
// a template's is_workauth), otherwise only jobs without a row yet.
app.post('/admin/jn-workauth/backfill', requireAuth, requireAdmin, async (req, res) => {
  if (jnWorkauthBackfillRunning) return res.status(409).json({ error: 'Backfill already running', last: lastJnWorkauthBackfill });
  backfillJnWorkauth(req.query.full === '1'); // runs in background
  res.status(202).json({ ok: true, started: true, full: req.query.full === '1' });
});
app.get('/admin/jn-workauth/backfill', requireAuth, requireAdmin, (req, res) => {
  res.json({ running: jnWorkauthBackfillRunning, last: lastJnWorkauthBackfill });
});

// ── JobNimbus note counts (Pain Points notes metric) ─────────────────────────
// "Avg notes per In-Production job" needs a per-job count of JN notes; nothing
// queryable exists (the app's Activity tab reads JN live, the `notes` table is
// dead). Same seed + reconcile machinery as jn_photo_counts/jn_workauth, but
// SCOPED to active In-Production jobs — the only denominator the metric uses —
// so the backfill is a few hundred jobs, not 40k. Activities are JN's highest-
// volume stream, so the reconcile also restricts rechecks to touched jobs that
// are In Production or already cached, and a per-tick missing-row sweep seeds
// jobs that entered In Production with zero notes (no activity would ever
// touch them). Counting rules MUST mirror the Activity tab's filters in
// app/(app)/jobs/[id]/notes.tsx so numbers match what users see there.

const NOTES_HIDDEN_TYPES = new Set(['Job Modified', 'Attachment deleted', 'Task Created', 'Task Completed']);
const notesHiddenAuthor = (n) => { const s = (n || '').trim(); return !s || s === 'None' || s.startsWith('Automation'); };

// One job's visible activity, paged (busy jobs exceed one page), reduced to
// counts. note_count (record_type_name === 'Note') is the metric's primary;
// activity_count is stored alongside so switching later needs no re-seed.
async function jnNotesForJob(jobJnId) {
  const fields = 'jnid,record_type_name,created_by_name,date_created,is_active,is_archived';
  let noteCount = 0, activityCount = 0, lastNote = 0;
  for (let from = 0; from < 10000; from += 500) {
    const r = await fetch(`${JN_BASE}/activities?size=500&from=${from}&related=${encodeURIComponent(jobJnId)}&fields=${fields}`, {
      headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`JN /activities related=${jobJnId} ${r.status}`);
    const data = await r.json();
    const page = data?.activity ?? data?.results ?? [];
    for (const a of page) {
      if (a.is_active === false) continue; // archived notes count: JN archives a finished job's in bulk
      if (NOTES_HIDDEN_TYPES.has(a.record_type_name) || notesHiddenAuthor(a.created_by_name)) continue;
      activityCount++;
      if (a.record_type_name === 'Note') {
        noteCount++;
        if (typeof a.date_created === 'number' && a.date_created > lastNote) lastNote = a.date_created;
      }
    }
    if (page.length < 500) break;
  }
  return {
    note_count: noteCount,
    activity_count: activityCount,
    last_note_at: lastNote ? new Date(lastNote * 1000).toISOString() : null,
  };
}

async function upsertJnNoteCounts(rows) {
  const uniq = [...new Map(rows.map(r => [r.jn_id, r])).values()];
  for (let i = 0; i < uniq.length; i += 500) await sbBulkUpsert('jn_note_counts', uniq.slice(i, i + 500));
  return uniq.length;
}

// Recount a batch of jobs [{id, jn_id}] — the usual 4-worker pool; per-job
// errors are skipped so one flaky call can't sink a batch.
async function recheckNoteJobs(jobRows, tag) {
  const nowISO = new Date().toISOString();
  const out = [];
  let failed = 0, idx = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (idx < jobRows.length) {
      const job = jobRows[idx++];
      try {
        const counts = await jnNotesForJob(job.jn_id);
        out.push({ job_id: job.id, jn_id: job.jn_id, ...counts, last_synced: nowISO });
      } catch (err) {
        failed++;
        if (failed <= 3) console.error(`[${tag}] recheck failed for job ${job.jn_id}:`, err.message);
      }
    }
  }));
  return { rows: out, failed };
}

// All active In-Production jobs, paged.
async function inProductionJobs() {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await sbSelect('jobs', `select=id,jn_id&stage=eq.${encodeURIComponent('In Production')}&is_active=eq.true&order=jn_id&limit=1000&offset=${offset}`);
    out.push(...page.filter(j => j.jn_id));
    if (page.length < 1000) break;
  }
  return out;
}

const JN_NOTES_OVERLAP_MS = 2 * 60 * 60 * 1000;

let jnNotesReconcileRunning = false;
async function reconcileJnNoteCounts() {
  if (jnNotesReconcileRunning) return;
  jnNotesReconcileRunning = true;
  try {
    // Empty table = backfill hasn't seeded yet — skip (the backfill covers all).
    const rows = await sbSelect('jn_note_counts', 'select=last_synced&order=last_synced.desc.nullslast&limit=1');
    const last = rows?.[0]?.last_synced ? new Date(rows[0].last_synced).getTime() : NaN;
    if (isNaN(last)) { console.log('[jnnotes-reconcile] table empty — waiting for backfill'); return; }
    const since = Math.max(Date.now() - RECONCILE_MAX_LOOKBACK_MS, last - JN_NOTES_OVERLAP_MS);

    const acts = await jnFetchUpdatedSince('/activities', Math.floor(since / 1000), '&fields=jnid,related,date_updated');
    const touched = new Set();
    for (const a of acts) {
      const ref = (Array.isArray(a.related) ? a.related : []).find(x => x && x.type === 'job' && x.id);
      if (ref) touched.add(String(ref.id));
    }

    // Cached jn_ids: bound the recheck set AND drive the missing-row sweep.
    const cached = new Set();
    for (let offset = 0; ; offset += 1000) {
      const page = await sbSelect('jn_note_counts', `select=jn_id&order=jn_id&limit=1000&offset=${offset}`);
      page.forEach(r => cached.add(r.jn_id));
      if (page.length < 1000) break;
    }
    const inProd = await inProductionJobs();
    const inProdByJnId = new Map(inProd.map(j => [j.jn_id, j]));

    // Recheck = (touched ∩ (In Production ∪ cached)) ∪ (In Production \ cached).
    // The last term is the missing-row sweep: zero-note jobs never appear in
    // the activities pull, so they'd otherwise never get their 0-count row.
    const jobRows = [];
    const ids = [...touched].filter(id => !inProdByJnId.has(id) && cached.has(id));
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100).map(id => `"${id}"`).join(',');
      jobRows.push(...await sbSelect('jobs', `jn_id=in.(${encodeURIComponent(chunk)})&select=id,jn_id`));
    }
    for (const j of inProd) {
      if (touched.has(j.jn_id) || !cached.has(j.jn_id)) jobRows.push(j);
    }

    const { rows: countRows, failed } = await recheckNoteJobs(jobRows, 'jnnotes-reconcile');
    await upsertJnNoteCounts(countRows);
    console.log(`[jnnotes-reconcile] ${acts.length} changed activities → rechecked ${countRows.length}/${jobRows.length} jobs${failed ? ` (${failed} failed)` : ''}`);
  } catch (err) {
    console.error('[jnnotes-reconcile] failed:', err.message);
  } finally {
    jnNotesReconcileRunning = false;
  }
}

// Backfill: seed every active In-Production job. Resumable (jobs with a row
// are skipped unless force=true, which rechecks in place — no data gap).
let jnNotesBackfillRunning = false;
let lastJnNotesBackfill = null;

async function backfillJnNoteCounts(force = false) {
  if (jnNotesBackfillRunning) return;
  jnNotesBackfillRunning = true;
  lastJnNotesBackfill = { phase: 'started', force, at: new Date().toISOString() };
  try {
    const have = new Set();
    if (!force) {
      for (let offset = 0; ; offset += 1000) {
        const page = await sbSelect('jn_note_counts', `select=jn_id&order=jn_id&limit=1000&offset=${offset}`);
        page.forEach(r => have.add(r.jn_id));
        if (page.length < 1000) break;
      }
    }
    const todo = (await inProductionJobs()).filter(j => !have.has(j.jn_id));
    console.log(`[jnnotes-backfill] ${todo.length} jobs to count (${have.size} already done)`);
    let done = 0, failedTotal = 0;
    for (let i = 0; i < todo.length; i += 500) {
      const { rows, failed } = await recheckNoteJobs(todo.slice(i, i + 500), 'jnnotes-backfill');
      await upsertJnNoteCounts(rows);
      done += rows.length; failedTotal += failed;
      console.log(`[jnnotes-backfill] progress ${done}/${todo.length}${failedTotal ? ` (${failedTotal} failed)` : ''}`);
      lastJnNotesBackfill = { phase: 'running', done, total: todo.length, failed: failedTotal, at: new Date().toISOString() };
    }
    console.log(`[jnnotes-backfill] done — counted ${done} jobs${failedTotal ? `, ${failedTotal} failed` : ''}`);
    lastJnNotesBackfill = { phase: 'done', done, failed: failedTotal, at: new Date().toISOString() };
  } catch (err) {
    console.error('[jnnotes-backfill] failed:', err.message);
    lastJnNotesBackfill = { phase: 'error', error: err.message, at: new Date().toISOString() };
  } finally {
    jnNotesBackfillRunning = false;
  }
}

// Boot: backfill while coverage of the In-Production set is clearly incomplete.
// Reconcile no-ops on an empty table, so boot order isn't load-bearing. First
// tick staggered to 120s so it doesn't collide with the photos/workauth ticks.
if (SUPABASE_SERVICE_KEY) {
  setTimeout(async () => {
    try {
      const countOf = async (table, q = '') => {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?select=jn_id${q}&limit=1`, {
          method: 'HEAD', headers: { ...sbHeaders, Prefer: 'count=exact' },
        });
        return Number((r.headers.get('content-range') || '').split('/')[1] || 0);
      };
      const [counted, inProd] = await Promise.all([
        countOf('jn_note_counts'),
        countOf('jobs', `&stage=eq.${encodeURIComponent('In Production')}&is_active=eq.true`),
      ]);
      if (inProd > 0 && counted / inProd < 0.9) backfillJnNoteCounts();
      else console.log(`[jnnotes-backfill] boot check: ${counted} counted vs ${inProd} in production — skipping`);
    } catch (err) { console.error('[jnnotes-backfill] boot check failed:', err.message); }
  }, 40 * 1000);
  setTimeout(reconcileJnNoteCounts, 120 * 1000);
  setInterval(reconcileJnNoteCounts, RECONCILE_INTERVAL_MS);
}

// Manual recount: ?full=1 rechecks ALL In-Production jobs in place, otherwise
// only jobs without a row yet.
app.post('/admin/jn-note-counts/backfill', requireAuth, requireAdmin, async (req, res) => {
  if (jnNotesBackfillRunning) return res.status(409).json({ error: 'Backfill already running', last: lastJnNotesBackfill });
  backfillJnNoteCounts(req.query.full === '1'); // runs in background
  res.status(202).json({ ok: true, started: true, full: req.query.full === '1' });
});
app.get('/admin/jn-note-counts/backfill', requireAuth, requireAdmin, (req, res) => {
  res.json({ running: jnNotesBackfillRunning, last: lastJnNotesBackfill });
});

// ── JobNimbus photo download proxy ───────────────────────────────────────────
// GET /jnphoto/:jnid — follows the JN redirect and streams the image binary
// INTENTIONALLY UNAUTHENTICATED: this URL is used directly as an <img> /
// React Native Image source, where custom Authorization headers can't be set.
// jnids are high-entropy identifiers, so URLs are not guessable.
app.get('/jnphoto/:jnid', async (req, res) => {
  const url = `${JN_BASE}/files/${req.params.jnid}`;
  console.log('[JN photo]', url);
  try {
    const upstream = await fetch(url, {
      headers: { 'Authorization': `bearer ${JN_TOKEN}` },
    });
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    const buf = await upstream.arrayBuffer();
    res.set('Content-Type', contentType)
       .set('Cache-Control', 'public, max-age=3600')
       .send(Buffer.from(buf));
  } catch (err) {
    console.error('[JN photo error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── JobNimbus Files API proxy (presigned URL upload) ──────────────────────────
app.use('/jnfiles', requireAuth, jnfilesScope, async (req, res) => {
  const url = `https://api.jobnimbus.com/files/v1${req.path}`;
  console.log('[JN files]', req.method, url);
  try {
    // Upstream headers built fresh — client's Supabase JWT is not forwarded.
    const upstream = await fetch(url, {
      method: req.method,
      headers: {
        'Authorization': `Bearer ${JN_TOKEN}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : undefined,
    });
    const body = await upstream.text();
    res.status(upstream.status)
      .set('Content-Type', upstream.headers.get('content-type') || 'application/json')
      .send(body);
  } catch (err) {
    console.error('[JN files error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Invite user (creates Supabase account via Admin API) ─────────────────────
// Admin/owner only.
app.post('/invite-user', requireAuth, requireAdmin, async (req, res) => {
  const { email, role, location_id, location_name, full_name, app_role_id } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });

  try {
    // Who is inviting? Owners may only add technicians to their own
    // locations; admins may add any non-admin role anywhere.
    const callerRows = await sbGet(`profiles?id=eq.${encodeURIComponent(req.userId)}&select=role,location_id,location_ids`);
    const caller = Array.isArray(callerRows) && callerRows[0] ? callerRows[0] : null;
    const callerRole = caller ? caller.role : null;

    // Custom app role: resolve its base_role (server-authoritative).
    let inviteRole = role;
    let appRoleId = null;
    if (app_role_id) {
      if (callerRole !== 'admin') return res.status(403).json({ error: 'Only admins can assign custom roles' });
      const ar = await sbGet(`app_roles?id=eq.${encodeURIComponent(app_role_id)}&select=base_role`);
      const base = Array.isArray(ar) && ar[0] ? ar[0].base_role : null;
      if (!base) return res.status(400).json({ error: 'app_role_id not found' });
      inviteRole = base;
      appRoleId = app_role_id;
    }
    // 'admin' is never minted through an invite.
    const INVITE_ROLES = ['owner', 'technician', 'technician_2', 'executive', 'expansion_manager'];
    if (!INVITE_ROLES.includes(inviteRole)) {
      return res.status(400).json({ error: `role must be one of ${INVITE_ROLES.join(', ')}` });
    }

    // Locations: arrays win, the single fields are the legacy shape.
    let locIds = Array.isArray(req.body.location_ids)
      ? req.body.location_ids.filter(Boolean).map(String)
      : (location_id ? [String(location_id)] : []);
    locIds = [...new Set(locIds)];
    if (inviteRole === 'executive') locIds = []; // executives see every location
    // Expansion managers may be invited without locations: they pick the
    // locations they oversee in Settings (and admins can set them too).
    if (callerRole === 'owner') {
      if (!['technician', 'technician_2'].includes(inviteRole)) {
        return res.status(403).json({ error: 'Owners can invite technicians only' });
      }
      const mine = new Set([caller.location_id, ...(caller.location_ids || [])].filter(Boolean).map(String));
      if (locIds.some((id) => !mine.has(id))) {
        return res.status(403).json({ error: 'Owners can only invite into their own locations' });
      }
    }
    if (inviteRole !== 'executive' && inviteRole !== 'expansion_manager' && locIds.length === 0) {
      return res.status(400).json({ error: 'Pick at least one location' });
    }
    // Names from the locations table (the client's copy is only a fallback).
    const clientNames = Array.isArray(req.body.location_names) ? req.body.location_names : (location_name ? [location_name] : []);
    let locNames = locIds.map((id, i) => (clientNames[i] == null ? '' : String(clientNames[i])));
    if (locIds.length) {
      const locRows = await sbGet(`locations?id=in.(${locIds.map(encodeURIComponent).join(',')})&select=id,name`);
      const byId = new Map((Array.isArray(locRows) ? locRows : []).map((l) => [String(l.id), l.name || '']));
      if (locIds.some((id) => !byId.has(id))) return res.status(400).json({ error: 'Unknown location' });
      locNames = locIds.map((id) => byId.get(id) || '');
    }

    const r = await fetch(`${SUPABASE_URL}/auth/v1/invite`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email,
        data: { role: inviteRole, location_id: locIds[0] || null, location_name: locNames[0] || null, full_name,
                location_ids: locIds, location_names: locNames },
        redirect_to: WEB_APP_URL,
      }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body || !body.id) {
      const msg = (body && (body.msg || body.message || body.error_description || body.error)) || '';
      if (r.status === 422 || /already/i.test(msg)) {
        return res.status(409).json({ error: `${email} already has a DryOps account. Open them under Settings → Users to change role or locations, or have them use "Forgot password?".` });
      }
      return res.status(r.ok ? 502 : r.status).json({ error: msg || 'invite failed' });
    }

    // Write the real profile. handle_new_user runs BEFORE GoTrue stamps
    // invited_at (the user row is inserted first, the invite flag is a later
    // UPDATE), so the trigger treats every invite as an untrusted self-signup:
    // role clamped to technician, locations emptied. This service-role upsert
    // is the trusted path — role + app_role_id in the same statement (the
    // consistency trigger needs the pair) — and the result is verified.
    const profile = {
      id: body.id,
      role: inviteRole,
      app_role_id: appRoleId,
      location_id: locIds[0] || null, location_name: locNames[0] || null,
      location_ids: locIds, location_names: locNames,
      updated_at: new Date().toISOString(),
      ...(full_name ? { full_name } : {}),
      ...(req.body.jn_user_id ? { jn_user_id: String(req.body.jn_user_id).trim() } : {}),
    };
    const pr = await fetch(`${SUPABASE_URL}/rest/v1/profiles?on_conflict=id`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(profile),
    });
    const prText = await pr.text();
    let landed = null;
    try { const rows = JSON.parse(prText); landed = Array.isArray(rows) ? rows[0] : null; } catch { landed = null; }
    const sameLocs = landed && Array.isArray(landed.location_ids)
      && landed.location_ids.length === locIds.length && locIds.every((id) => landed.location_ids.includes(id));
    if (!pr.ok || !landed || landed.role !== inviteRole || !sameLocs) {
      console.error('[invite-user] profile upsert failed', pr.status, prText.slice(0, 300));
      return res.status(502).json({ error: `Invite emailed to ${email}, but their role/locations could not be saved — open them under Settings → Users and set them by hand.`, detail: prText.slice(0, 200) });
    }
    res.status(200).json({ ok: true, id: body.id, email, role: inviteRole, app_role_id: appRoleId, location_ids: locIds });
  } catch (err) {
    console.error('[invite-user error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Create a user manually (admin ONLY — requireStrictAdmin) ─────────────────
// It takes any role (admin included) and any location, so owners must not reach
// it; they add technicians through /invite-user, which checks both.
// Creates a confirmed Supabase account with an auto-generated temp password and
// sets the profile's role + locations directly (no email round-trip). Returns
// the temp password once so the admin can relay it; the user changes it on first
// login. handle_new_user forces 'technician' for non-invited signups, so we
// upsert the real role/locations here (service role bypasses RLS + the
// profile-privilege trigger).
function genTempPassword() {
  // 16 chars, url-safe, always meets Supabase's min length.
  return crypto.randomBytes(12).toString('base64').replace(/[+/=]/g, '').slice(0, 16) + 'A9';
}

app.post('/admin/create-user', requireAuth, requireStrictAdmin, async (req, res) => {
  const { email, full_name, role, location_id, location_name, location_ids, location_names, app_role_id } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });
  const allowedRoles = ['owner', 'technician', 'technician_2', 'executive', 'expansion_manager', 'admin'];
  let finalRole = allowedRoles.includes(role) ? role : 'technician';
  // Custom app role: server-authoritative — profiles.role is forced to the
  // bundle's base_role (the consistency trigger requires the pair to match).
  let appRoleId = null;
  if (app_role_id) {
    const ar = await sbGet(`app_roles?id=eq.${encodeURIComponent(app_role_id)}&select=base_role`);
    const base = Array.isArray(ar) && ar[0] ? ar[0].base_role : null;
    if (!base) return res.status(400).json({ error: 'app_role_id not found' });
    finalRole = base;
    appRoleId = app_role_id;
  }
  const tempPassword = genTempPassword();

  try {
    // 1) Create the confirmed auth user.
    const cr = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email, password: tempPassword, email_confirm: true,
        user_metadata: { full_name, role: finalRole, location_id, location_name, location_ids, location_names },
      }),
    });
    const created = await cr.json();
    if (!cr.ok || !created.id) {
      return res.status(cr.status === 200 ? 502 : cr.status).json({ error: created.msg || created.message || created.error_description || 'create user failed' });
    }

    // 2) Set the real profile role + locations (handle_new_user made a
    //    technician row; overwrite it via service role).
    const profile = {
      id: created.id, full_name: full_name || null, role: finalRole,
      app_role_id: appRoleId,
      location_id: location_id || null, location_name: location_name || null,
      location_ids: location_ids || [], location_names: location_names || [],
      jn_user_id: req.body.jn_user_id ? String(req.body.jn_user_id).trim() : null,
      updated_at: new Date().toISOString(),
    };
    const pr = await fetch(`${SUPABASE_URL}/rest/v1/profiles?on_conflict=id`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(profile),
    });
    if (!pr.ok) {
      const t = await pr.text();
      console.error('[create-user] profile upsert failed', pr.status, t.slice(0, 300));
      // The auth user exists; report partial success so the admin knows.
      return res.status(502).json({ error: 'user created but profile setup failed', detail: t.slice(0, 200) });
    }
    return res.status(200).json({ ok: true, user_id: created.id, email, temp_password: tempPassword });
  } catch (err) {
    console.error('[create-user error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Admin user management (admin ONLY — requireStrictAdmin) ──────────────────
// GoTrue admin API helper (service key).
async function gotrueAdmin(method, path, body) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/${path}`, {
    method,
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await r.json(); } catch { /* empty body */ }
  return { ok: r.ok, status: r.status, body: json };
}

// Lifecycle endpoints must never act on the caller themselves or on admins.
// Sends the error response and returns false when the target is off-limits.
async function assertActionableTarget(req, res, targetId) {
  if (!targetId) { res.status(400).json({ error: 'user id required' }); return false; }
  if (targetId === req.userId) {
    res.status(400).json({ error: 'You cannot perform this action on your own account' });
    return false;
  }
  const rows = await sbGet(`profiles?id=eq.${encodeURIComponent(targetId)}&select=role`);
  const role = Array.isArray(rows) && rows[0] ? rows[0].role : null;
  if (role === 'admin') {
    res.status(403).json({ error: 'Admin accounts cannot be modified here' });
    return false;
  }
  return true;
}

// Rich user list: auth users (email, last sign-in, ban state) merged with
// profiles (name, role, custom app role, locations). lead_source portal
// accounts are excluded — they're managed from the Referrals screen.
app.get('/admin/users', requireAuth, requireStrictAdmin, async (req, res) => {
  try {
    const users = [];
    for (let page = 1; page <= 10; page++) {
      const { ok, body } = await gotrueAdmin('GET', `users?page=${page}&per_page=100`);
      if (!ok) return res.status(502).json({ error: 'failed to list auth users' });
      const batch = (body && body.users) || [];
      users.push(...batch);
      if (batch.length < 100) break;
    }
    const profiles = (await sbGet('profiles?select=id,full_name,role,app_role_id,location_id,location_name,location_ids,location_names')) || [];
    const byId = new Map(profiles.map(p => [p.id, p]));
    const now = Date.now();
    const out = [];
    for (const u of users) {
      const p = byId.get(u.id) || {};
      if (p.role === 'lead_source') continue;
      const banned = u.banned_until && new Date(u.banned_until).getTime() > now;
      const status = banned ? 'deactivated' : (u.invited_at && !u.last_sign_in_at ? 'invited' : 'active');
      out.push({
        id: u.id,
        email: u.email,
        created_at: u.created_at,
        last_sign_in_at: u.last_sign_in_at || null,
        invited_at: u.invited_at || null,
        banned_until: banned ? u.banned_until : null,
        status,
        full_name: p.full_name || null,
        role: p.role || null,
        app_role_id: p.app_role_id || null,
        location_ids: (p.location_ids && p.location_ids.length)
          ? p.location_ids
          : (p.location_id ? [p.location_id] : []),
        location_names: (p.location_names && p.location_names.length)
          ? p.location_names
          : (p.location_name ? [p.location_name] : []),
      });
    }
    res.json({ users: out });
  } catch (err) {
    console.error('[admin users error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Ban ≈ deactivate. Bans block new token issuance, not tokens already in the
// wild (≤1h) — the best-effort sessions delete closes live sessions where the
// GoTrue version supports it.
app.post('/admin/users/:id/deactivate', requireAuth, requireStrictAdmin, async (req, res) => {
  try {
    if (!(await assertActionableTarget(req, res, req.params.id))) return;
    const { ok, status, body } = await gotrueAdmin('PUT', `users/${req.params.id}`, { ban_duration: '87600h' });
    if (!ok) return res.status(status).json({ error: (body && (body.msg || body.message)) || 'deactivate failed' });
    try { await gotrueAdmin('DELETE', `users/${req.params.id}/sessions`); } catch { /* best effort */ }
    res.json({ ok: true });
  } catch (err) {
    console.error('[deactivate error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post('/admin/users/:id/reactivate', requireAuth, requireStrictAdmin, async (req, res) => {
  try {
    if (!(await assertActionableTarget(req, res, req.params.id))) return;
    const { ok, status, body } = await gotrueAdmin('PUT', `users/${req.params.id}`, { ban_duration: 'none' });
    if (!ok) return res.status(status).json({ error: (body && (body.msg || body.message)) || 'reactivate failed' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[reactivate error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.delete('/admin/users/:id', requireAuth, requireStrictAdmin, async (req, res) => {
  try {
    if (!(await assertActionableTarget(req, res, req.params.id))) return;
    const { ok, status, body } = await gotrueAdmin('DELETE', `users/${req.params.id}`);
    if (!ok) return res.status(status).json({ error: (body && (body.msg || body.message)) || 'delete failed' });
    // profiles.id FK cascades from auth.users; defensive cleanup is idempotent.
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(req.params.id)}`, {
        method: 'DELETE',
        headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
      });
    } catch { /* cascade already handled it */ }
    res.json({ ok: true });
  } catch (err) {
    console.error('[delete user error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Self-service account deletion (App Store guideline 5.1.1(v)) ─────────────
// Any signed-in user may delete their OWN account. Refused for the last admin
// so a company can't lock itself out. Referral partners: their encrypted
// W-9/bank secrets are erased and the lead_source row is unlinked (kept, since
// referrals/payouts are the company's records). profiles cascades from
// auth.users. Live tokens die with the sessions delete + auth-cache purge.
app.delete('/me', requireAuth, async (req, res) => {
  const uid = req.userId;
  try {
    const prof = await sbGet(`profiles?id=eq.${uid}&select=role`);
    const role = prof && prof[0] ? prof[0].role : null;
    if (role === 'admin') {
      const admins = await sbGet(`profiles?role=eq.admin&id=neq.${uid}&select=id&limit=1`);
      if (!Array.isArray(admins) || admins.length === 0) {
        return res.status(409).json({ error: 'You are the only admin. Make someone else an admin before deleting your account.' });
      }
    }
    if (role === 'lead_source') {
      const links = await sbGet(`lead_sources?user_id=eq.${uid}&select=id`);
      for (const ls of Array.isArray(links) ? links : []) {
        await sbAdmin('DELETE', `/rest/v1/lead_source_secure?lead_source_id=eq.${ls.id}`).catch(() => {});
        await sbAdmin('PATCH', `/rest/v1/lead_sources?id=eq.${ls.id}`, { user_id: null, status: 'invited' }, 'return=minimal').catch(() => {});
      }
      leadSourceCache.delete(uid);
    }
    try { await gotrueAdmin('DELETE', `users/${uid}/sessions`); } catch { /* best effort */ }
    const { ok, status, body } = await gotrueAdmin('DELETE', `users/${uid}`);
    if (!ok) return res.status(status).json({ error: (body && (body.msg || body.message)) || 'delete failed' });
    try { await sbAdmin('DELETE', `/rest/v1/profiles?id=eq.${uid}`); } catch { /* cascade already handled it */ }
    for (const [token, entry] of authCache) if (entry.userId === uid) authCache.delete(token);
    console.log('[self-delete]', uid, role);
    res.json({ ok: true });
  } catch (err) {
    console.error('[self-delete error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post('/admin/users/:id/reset-password', requireAuth, requireStrictAdmin, async (req, res) => {
  try {
    if (!(await assertActionableTarget(req, res, req.params.id))) return;
    const tempPassword = genTempPassword();
    const { ok, status, body } = await gotrueAdmin('PUT', `users/${req.params.id}`, { password: tempPassword });
    if (!ok) return res.status(status).json({ error: (body && (body.msg || body.message)) || 'reset failed' });
    try { await gotrueAdmin('DELETE', `users/${req.params.id}/sessions`); } catch { /* best effort */ }
    res.json({ ok: true, temp_password: tempPassword });
  } catch (err) {
    console.error('[reset-password error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post('/admin/users/:id/resend-invite', requireAuth, requireStrictAdmin, async (req, res) => {
  try {
    const { ok, body } = await gotrueAdmin('GET', `users/${req.params.id}`);
    if (!ok || !body || !body.email) return res.status(404).json({ error: 'user not found' });
    if (body.last_sign_in_at) return res.status(400).json({ error: 'User is already active — nothing to resend' });
    const r = await fetch(`${SUPABASE_URL}/auth/v1/invite`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: body.email, data: body.user_metadata || {}, redirect_to: WEB_APP_URL }),
    });
    const inv = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: inv.msg || inv.message || 'resend failed' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[resend-invite error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Create a location (admin/owner only) ─────────────────────────────────────
app.post('/admin/locations', requireAuth, requireAdmin, async (req, res) => {
  const { name, location_type, jn_location_id } = req.body;
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'name is required' });
  let jnLoc = null;
  if (jn_location_id !== undefined && jn_location_id !== null && String(jn_location_id).trim() !== '') {
    if (!/^\d+$/.test(String(jn_location_id))) return res.status(400).json({ error: 'jn_location_id must be a number' });
    jnLoc = Number(jn_location_id);
  }
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/locations`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ name: String(name).trim(), location_type: location_type || null, jn_location_id: jnLoc, status: 'active' }),
    });
    const body = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: (body && (body.message || body.error)) || 'create location failed' });
    return res.status(200).json({ ok: true, location: Array.isArray(body) ? body[0] : body });
  } catch (err) {
    console.error('[create-location error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Company management API ────────────────────────────────────────────────────
// GET is intentionally open (read-only company list, used by public pages).
app.get('/api/companies', async (req, res) => {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/companies?select=id,name,logo_b64&order=created_at.asc`, {
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
      },
    });
    const body = await r.json();
    res.status(r.status).json(body);
  } catch(err) {
    console.error('[companies GET error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/companies', requireAuth, requireAdmin, async (req, res) => {
  const { name, logo_b64 } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/companies`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation',
      },
      body: JSON.stringify({ name, logo_b64: logo_b64 || null }),
    });
    const body = await r.json();
    res.status(r.status).json(body);
  } catch(err) {
    console.error('[companies POST error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.patch('/api/companies/:id', requireAuth, requireAdmin, async (req, res) => {
  // :id is interpolated into a PostgREST filter — reject anything but a UUID.
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid company id' });
  const { logo_b64 } = req.body;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/companies?id=eq.${req.params.id}`, {
      method: 'PATCH',
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation',
      },
      body: JSON.stringify({ logo_b64 }),
    });
    const body = await r.json();
    res.status(r.status).json(body);
  } catch(err) {
    console.error('[companies PATCH error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Referral program: lead source invites (admin/owner only) ─────────────────
// Creates the lead_sources row (service key — token generation and SMS happen
// in one call) and texts the lead source a tokenized signup link. The row is
// kept even when the SMS fails so the owner can fix Twilio config and resend.
function leadSourceStructureError(b) {
  const basisOk = v => v === 'fixed' || v === 'percent';
  const rateOk = v => Number.isFinite(Number(v)) && Number(v) > 0;
  if (b.split_by_payer) {
    if (!basisOk(b.ins_basis) || !rateOk(b.ins_rate)) return 'insurance structure requires a basis (fixed/percent) and a positive rate';
    if (!basisOk(b.oop_basis) || !rateOk(b.oop_rate)) return 'out-of-pocket structure requires a basis (fixed/percent) and a positive rate';
  } else {
    if (!basisOk(b.referral_basis) || !rateOk(b.referral_rate)) return 'referral structure requires a basis (fixed/percent) and a positive rate';
  }
  return null;
}

function inviteSmsBody(name, locName, token) {
  return `Hi ${name}! ${locName} has invited you to join their referral program. Sign up here: ${WEB_APP_URL}/referral?token=${token}`;
}

async function sendEmail(to, subject, html) {
  if (!RESEND_API_KEY || !EMAIL_FROM) {
    return { ok: false, error: 'Email not configured (set RESEND_API_KEY / EMAIL_FROM)' };
  }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: EMAIL_FROM, to: Array.isArray(to) ? to : [to], subject, html }),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) return { ok: false, error: (j && j.message) || `Resend error ${r.status}` };
    return { ok: true, id: j && j.id };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function inviteEmailHtml(name, locName, token) {
  const link = `${WEB_APP_URL}/referral?token=${token}`;
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1e293b">
  <h2 style="margin:0 0 16px">You're invited to a referral program</h2>
  <p style="line-height:1.5">Hi ${escapeHtml(name)},</p>
  <p style="line-height:1.5"><strong>${escapeHtml(locName)}</strong> has invited you to join their referral program. Tap below to sign up and start earning for the leads you send their way.</p>
  <p style="margin:28px 0"><a href="${link}" style="background:#2563eb;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700;display:inline-block">Join the Referral Program</a></p>
  <p style="font-size:13px;color:#64748b;line-height:1.5">Or copy this link into your browser:<br>${link}</p>
</div>`;
}

// Channel pick: SMS whenever Twilio is configured and a phone exists (falls
// back to email if the send fails); email otherwise. Once Twilio's A2P
// campaign is approved and its env vars are set, invites switch back to SMS
// with no code change.
async function deliverInvite({ name, phone, email }, locName, token) {
  const smsReady = !!(TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_FROM_NUMBER);
  if (phone && smsReady) {
    const sms = await sendSms(phone, inviteSmsBody(name, locName, token));
    if (sms.ok) return { ok: true, channel: 'sms' };
    if (!email) return { ok: false, channel: 'sms', error: sms.error };
    console.warn('[lead-source invite] SMS failed, falling back to email:', sms.error);
  }
  if (email) {
    const em = await sendEmail(email,
      `${locName} invited you to their referral program`,
      inviteEmailHtml(name, locName, token));
    return em.ok ? { ok: true, channel: 'email' } : { ok: false, channel: 'email', error: em.error };
  }
  if (phone) {
    const sms = await sendSms(phone, inviteSmsBody(name, locName, token));
    return sms.ok ? { ok: true, channel: 'sms' } : { ok: false, channel: 'sms', error: sms.error };
  }
  return { ok: false, channel: 'none', error: 'Lead source has no phone or email' };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// After an owner links a lead source to a JobNimbus source (Lead Sources tab →
// source → JobNimbus source): the jobs already on that JobNimbus source with no
// lead source get this one (leadSourceSync.backfill). ?dryrun=1 only counts.
app.post('/admin/lead-sources/companies/:id/backfill', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(String(req.params.id))) return res.status(400).json({ error: 'bad id' });
    const out = await leadSourceSync.backfill(req.params.id, { dryrun: /^(1|true)$/i.test(String(req.query.dryrun || '')) });
    res.json(out);
  } catch (err) {
    console.error('[lead source backfill error]', err.message);
    res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/admin/lead-sources/invite', requireAuth, requireAdmin, async (req, res) => {
  const b = req.body || {};
  const { location_id, company_id, source_type, name } = b;
  if (!location_id || !company_id || !source_type || !name || !String(name).trim()) {
    return res.status(400).json({ error: 'location_id, company_id, source_type and name are required' });
  }
  if (!UUID_RE.test(String(company_id))) return res.status(400).json({ error: 'Invalid company id' });
  const rawPhone = String(b.phone || '').trim();
  const phone = rawPhone ? toE164(rawPhone) : null;
  if (rawPhone && !phone) return res.status(400).json({ error: 'Invalid phone number' });
  const email = String(b.email || '').trim().toLowerCase() || null;
  if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Invalid email address' });
  if (!phone && !email) return res.status(400).json({ error: 'A phone number or email is required' });
  const shapeErr = leadSourceStructureError(b);
  if (shapeErr) return res.status(400).json({ error: shapeErr });

  const split = !!b.split_by_payer;
  const inviteToken = crypto.randomBytes(24).toString('hex');
  const now = new Date().toISOString();
  const row = {
    location_id: String(location_id),
    company_id,
    source_type: String(source_type),
    name: String(name).trim(),
    phone,
    email,
    split_by_payer: split,
    referral_basis: split ? null : b.referral_basis,
    referral_rate: split ? null : Number(b.referral_rate),
    ins_basis: split ? b.ins_basis : null,
    ins_rate: split ? Number(b.ins_rate) : null,
    oop_basis: split ? b.oop_basis : null,
    oop_rate: split ? Number(b.oop_rate) : null,
    percent_scope: b.percent_scope === 'first_invoice' ? 'first_invoice' : 'revenue',
    invite_token: inviteToken,
    status: 'invited',
    invited_at: now,
    last_invited_at: now,
    invite_count: 1,
    created_by: req.userId || null,
  };

  try {
    const cr = await fetch(`${SUPABASE_URL}/rest/v1/lead_sources`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(row),
    });
    const body = await cr.json().catch(() => null);
    if (!cr.ok) {
      if (cr.status === 409) return res.status(409).json({ error: 'A lead source with this phone or email already exists for this location' });
      const msg = (body && (body.message || body.error)) || 'create lead source failed';
      return res.status(cr.status).json({ error: msg });
    }
    const leadSource = Array.isArray(body) ? body[0] : body;

    const locs = await sbGet(`locations?id=eq.${encodeURIComponent(String(location_id))}&select=name`);
    const locName = (locs && locs[0] && locs[0].name) || 'A restoration company';
    const d = await deliverInvite(row, locName, inviteToken);
    if (!d.ok) console.warn('[lead-source invite] send failed:', d.error);
    // sms_sent/sms_error kept for older app builds that predate the email channel.
    return res.status(200).json({
      ok: true, lead_source: leadSource,
      invite_sent: d.ok, channel: d.channel,
      sms_sent: d.ok,
      ...(d.ok ? {} : { send_error: d.error, sms_error: d.error }),
    });
  } catch (err) {
    console.error('[lead-source invite error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post('/admin/lead-sources/resend', requireAuth, requireAdmin, async (req, res) => {
  const id = String((req.body || {}).lead_source_id || '');
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid lead source id' });
  try {
    const rows = await sbGet(`lead_sources?id=eq.${id}&select=id,name,phone,email,location_id,status,invite_token,invite_count`);
    const ls = rows && rows[0];
    if (!ls) return res.status(404).json({ error: 'Lead source not found' });
    if (ls.status === 'signed_up') return res.status(400).json({ error: 'This lead source has already signed up' });

    let token = ls.invite_token;
    if (!token) token = crypto.randomBytes(24).toString('hex');
    const locs = await sbGet(`locations?id=eq.${encodeURIComponent(String(ls.location_id))}&select=name`);
    const locName = (locs && locs[0] && locs[0].name) || 'A restoration company';
    const d = await deliverInvite(ls, locName, token);
    if (!d.ok) return res.status(502).json({ error: d.error });

    const pr = await fetch(`${SUPABASE_URL}/rest/v1/lead_sources?id=eq.${id}`, {
      method: 'PATCH',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ invite_token: token, last_invited_at: new Date().toISOString(),
        invite_count: (Number(ls.invite_count) || 0) + 1, updated_at: new Date().toISOString() }),
    });
    if (!pr.ok) console.warn('[lead-source resend] row update failed', pr.status);
    return res.status(200).json({ ok: true, sms_sent: true, invite_sent: true, channel: d.channel });
  } catch (err) {
    console.error('[lead-source resend error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Lead source signup (PUBLIC — the invite token is the credential) ─────────
// The invite email/SMS links to {WEB_APP_URL}/referral?token=..., a public
// page in the web app. These endpoints back it: no Supabase auth, the
// 48-hex-char single-use-ish token scopes everything to one lead_sources row.

const INVITE_TOKEN_RE = /^[a-f0-9]{48}$/;

async function leadSourceByToken(token) {
  if (!INVITE_TOKEN_RE.test(token)) return null;
  const rows = await sbGet(
    `lead_sources?invite_token=eq.${token}&select=id,user_id,name,phone,email,source_type,status,` +
    `split_by_payer,referral_basis,referral_rate,ins_basis,ins_rate,oop_basis,oop_rate,` +
    `percent_scope,location_id,lead_source_companies(name,address)`);
  return (rows && rows[0]) || null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Scheduling: visit completion → JobNimbus note, technician day links
// (see dryops repo supabase/add_visit_scheduling.sql).
//
// Completion is saved to Supabase FIRST, then the JN note is posted; a JN
// failure is recorded on the row (jn_note_error) and can be retried, so a
// technician's report is never lost. Tokens are 32-hex and only ever travel in
// request bodies / URL paths of the public page — never logged here.
// ═══════════════════════════════════════════════════════════════════════════
const SB_JSON_HEADERS = {
  apikey: SUPABASE_SERVICE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
  'Content-Type': 'application/json',
};
async function sbPatch(table, filterQuery, patch) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${filterQuery}`, {
    method: 'PATCH', headers: { ...SB_JSON_HEADERS, Prefer: 'return=representation' }, body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function sbInsert(table, row) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST', headers: { ...SB_JSON_HEADERS, Prefer: 'return=representation' }, body: JSON.stringify(row),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 300)}`);
  let rows = null;
  try { rows = text ? JSON.parse(text) : null; } catch { rows = null; }
  const first = Array.isArray(rows) ? rows[0] : rows;
  if (!first || typeof first !== 'object') {
    // Insert succeeded but no row came back; callers must cope with null.
    console.warn('[sbInsert] no row in response', table, r.status, JSON.stringify(text.slice(0, 200)));
    return null;
  }
  return first;
}

// Testing knobs: JN_NOTES_DRYRUN=1 logs instead of posting; JN_NOTES_REDIRECT_JOB
// posts every note onto one test job instead of the real one.
const JN_NOTES_DRYRUN = process.env.JN_NOTES_DRYRUN === '1';
const JN_NOTES_REDIRECT_JOB = (process.env.JN_NOTES_REDIRECT_JOB || '').trim();

// First server-side JN note creator. Same payload the app sends via /jnapi.
// opts.createdBy = the author's JobNimbus user id (profiles.jn_user_id) so the
// note shows as written by the technician, not the API user; opts.tag = a
// location's default @mention (locations.jn_note_tag, e.g. "@GTA") and
// opts.mentions = extra "@FirstLast" tags. Owner rule (2026-10-09): every tag
// goes at the BOTTOM of the activity — two blank lines, then one tag per line —
// so JobNimbus still notifies the people without burying the note text.
async function jnAddNote(jnJobId, text, opts = {}) {
  const target = JN_NOTES_REDIRECT_JOB || jnJobId;
  if (!target) return { ok: false, error: 'Visit has no JobNimbus job id' };
  const tags = [];
  for (const t of [opts.tag, ...(Array.isArray(opts.mentions) ? opts.mentions : [])]) {
    const s = String(t || '').trim();
    if (s && !tags.includes(s) && !String(text).includes(s)) tags.push(s);
  }
  const noteText = tags.length ? `${String(text).replace(/\s+$/, '')}\n\n\n${tags.join('\n')}` : text;
  const payload = {
    record_type_name: 'Note', note: noteText,
    related: [{ id: target, type: 'job' }],
    primary: { id: target, type: 'job' },
  };
  // JobNimbus scopes activity feeds by location; without this the note lands
  // in location 1 and is invisible to the job's team.
  if (opts.jnLocationId) payload.location = { id: Number(opts.jnLocationId) };
  if (opts.createdBy) payload.created_by = String(opts.createdBy);
  if (JN_NOTES_DRYRUN) {
    console.log('[jn note dryrun]', target, JSON.stringify(noteText.slice(0, 160)), opts.createdBy ? `by ${opts.createdBy}` : '');
    return { ok: true, id: 'dryrun', dryrun: true };
  }
  try {
    const r = await fetch(`${JN_BASE}/activities`, {
      method: 'POST',
      headers: { Authorization: `bearer ${JN_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await r.json().catch(() => null);
    if (!r.ok) {
      console.warn('[jn note] failed', r.status, body && (body.message || body.error) || '');
      return { ok: false, error: `JobNimbus responded ${r.status}` };
    }
    return { ok: true, id: (body && (body.jnid || body.id)) || 'ok' };
  } catch (err) {
    console.error('[jn note] error', err.message);
    return { ok: false, error: err.message };
  }
}

const TECH_TOKEN_RE = /^[a-f0-9]{32}$/;
async function techLinkByToken(token) {
  if (!TECH_TOKEN_RE.test(token)) return null;
  const rows = await sbGet(`tech_links?token=eq.${token}&disabled=eq.false&select=profile_id,profiles(full_name)`);
  const row = rows && rows[0];
  if (!row) return null;
  return { profileId: String(row.profile_id), name: (row.profiles && row.profiles.full_name) || 'Technician' };
}

// Unauthenticated routes get a small per-token budget.
const techRate = new Map();
function techRateOk(token) {
  const now = Date.now();
  const e = techRate.get(token);
  if (!e || now - e.t > 60000) { techRate.set(token, { t: now, n: 1 }); return true; }
  e.n += 1;
  return e.n <= 60;
}

// Twin of lib/slots.ts TASK_TYPES in the app. The last three are plain visits
// (no report); "other" carries a typed name in inspections.task_label
// (supabase/add_visit_types.sql in the app repo).
const VISIT_TYPE_LABEL = {
  inspection: 'Inspection', monitor: 'Monitor', demo: 'Demo', closeout: 'Closeout', testing: 'Testing',
  adjuster_walk: 'Adjuster Walk', check_pickup: 'Check Pick-up', other: 'Other',
  // Contents (packout) locations (DryOps supabase/add_contents_visits.sql).
  initial_walk: 'Initial Walk', pack_out: 'Pack Out', pack_back: 'Pack Back',
  content_manipulation: 'Content Manipulation', item_return: 'Item Return',
};
// "Log a … now" on the Scope tab only makes sense for the kinds that have a report.
const ADHOC_KINDS = ['inspection', 'monitor', 'demo', 'closeout', 'testing'];
function visitTypeName(visit) {
  const custom = visit && visit.task_type === 'other' ? String(visit.task_label || '').trim() : '';
  return custom || VISIT_TYPE_LABEL[visit && visit.task_type] || 'Visit';
}
// Loads an "Other" visit's typed name when the row was read without it. Kept out
// of the shared selects so nothing breaks on a database without the column.
async function withTaskLabel(visit) {
  if (!visit || visit.task_type !== 'other' || visit.task_label !== undefined) return visit;
  try {
    const rows = await sbGet(`inspections?id=eq.${encodeURIComponent(visit.id)}&select=task_label`);
    visit.task_label = (rows && rows[0] && rows[0].task_label) || null;
  } catch (e) { visit.task_label = null; }
  return visit;
}
// "Testing (Asbestos + Lead)" for testing visits with test types; the plain label otherwise.
function visitKindLabel(visit) {
  const label = visitTypeName(visit);
  const types = visit && visit.task_type === 'testing' && Array.isArray(visit.test_types) ? visit.test_types.filter(Boolean) : [];
  return types.length ? `${label} (${types.join(' + ')})` : label;
}
function visitNoteText(visit, pct, actorName, note) {
  const label = visitKindLabel(visit);
  const head = visit.task_type === 'demo' && pct < 100 ? `${label} ${pct}% complete` : `${label} complete`;
  const n = String(note || '').trim();
  return n ? `${head} — ${actorName}: ${n}` : `${head} — ${actorName}`;
}

async function loadVisit(visitId, select) {
  const rows = await sbGet(`inspections?id=eq.${encodeURIComponent(visitId)}&select=${select}`);
  return (rows && rows[0]) || null;
}
function isAssigned(visit, profileId) {
  return (visit.assigned_to_ids || []).map(String).includes(String(profileId));
}

// ── Post-demo report ─────────────────────────────────────────────────────────
// The checklist + per-room demo details a technician submits from the public
// tech page before a demo can be saved at 100% (DryOps lib/demoReport.ts is
// the TypeScript twin; the summary text below must match it byte for byte —
// both repos test the same fixture). Stored on inspections.demo_report.
// Room quantities (LF / sq ft) are entered or derived from room dimensions so
// an Xactimate invoice can be written from the note.
const DEMO_DRYWALL_LABEL = {
  none: 'No drywall removed', flood_cut_2ft: '2 ft flood cut', flood_cut_4ft: '4 ft flood cut',
  full_walls: 'Full walls', full_gut: 'Full gut', ceiling_only: 'Ceiling only',
};
const DEMO_BASEBOARD_LABEL = { none: 'None removed', full_perimeter: 'Full perimeter', partial: 'Partial' };
const DEMO_STAGED_LABEL = { moved: 'moved to a non-demo room', protected: 'protected with plastic', none_running: 'none running' };
const DEMO_PROFILES = ['kitchen', 'bathroom', 'laundry', 'other'];
const DEMO_EQUIPMENT = ['Air Mover', 'Dehumidifier', 'Air Scrubber', 'Drying Mats'];
const DEMO_EQUIPMENT_PLURAL = {
  'Air Mover': ['air mover', 'air movers'], 'Dehumidifier': ['dehumidifier', 'dehumidifiers'],
  'Air Scrubber': ['air scrubber', 'air scrubbers'], 'Drying Mats': ['drying mat', 'drying mats'],
};
const DEMO_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const demoNeedsPerimeter = (k) => k === 'flood_cut_2ft' || k === 'flood_cut_4ft';
const demoNeedsSqft = (k) => k === 'full_walls' || k === 'full_gut' || k === 'ceiling_only';
const demoRemovesDrywall = (k) => k && k !== 'none';
const demoCutHeight = (k) => (k === 'flood_cut_2ft' ? 2 : k === 'flood_cut_4ft' ? 4 : null);
const demoRound1 = (n) => Math.round(n * 10) / 10;
function demoRoomProfile(name) {
  const n = String(name || '').toLowerCase();
  if (/kitchen|kitchenette|butler/.test(n)) return 'kitchen';
  if (/bath|powder|restroom|washroom|\bwc\b|toilet|shower/.test(n)) return 'bathroom';
  if (/laundry|utility|mud ?room|mudroom/.test(n)) return 'laundry';
  return 'other';
}
function demoPerimeterLF(d) { return d && d.length_ft && d.width_ft ? demoRound1(2 * (d.length_ft + d.width_ft)) : null; }
function demoFloorSF(d) { return d && d.length_ft && d.width_ft ? demoRound1(d.length_ft * d.width_ft) : null; }
function demoWallSF(d) { const p = demoPerimeterLF(d); return p != null && d && d.ceiling_ft ? demoRound1(p * d.ceiling_ft) : null; }
function demoFloodCutLF(room) {
  if (!demoNeedsPerimeter(room.drywall.kind)) return null;
  if (room.drywall.lf && room.drywall.lf > 0) return room.drywall.lf;
  if (room.drywall.perimeter) return demoPerimeterLF(room.dims);
  return null;
}
function demoDrywallSF(room) {
  const k = room.drywall.kind;
  if (k === 'none') return null;
  if (room.drywall.sqft && room.drywall.sqft > 0) return room.drywall.sqft;
  const h = demoCutHeight(k);
  if (h) { const lf = demoFloodCutLF(room); return lf ? demoRound1(lf * h) : null; }
  if (k === 'ceiling_only') return demoFloorSF(room.dims);
  if (k === 'full_walls') return demoWallSF(room.dims);
  if (k === 'full_gut') { const w = demoWallSF(room.dims); const c = demoFloorSF(room.dims); return w != null && c != null ? demoRound1(w + c) : null; }
  return null;
}
function demoBaseboardLF(room) {
  if (!room.baseboard.kind || room.baseboard.kind === 'none') return null;
  if (room.baseboard.lf && room.baseboard.lf > 0) return room.baseboard.lf;
  return room.baseboard.kind === 'full_perimeter' ? demoPerimeterLF(room.dims) : null;
}
function demoFlooringSF(room) {
  if (!room.flooring.removed) return null;
  if (room.flooring.sqft && room.flooring.sqft > 0) return room.flooring.sqft;
  return demoFloorSF(room.dims);
}

// Extras (DryOps phase d): per-room quantities and report-level site
// protection / cleaning the scope sheet needs. All optional; absent in older
// reports, and the summary only mentions them when present.
const DEMO_ROOM_EXTRA_KEYS = ['doors', 'doors_removed', 'drill_holes', 'door_jamb_lf', 'trim_lf', 'toe_kick_lf', 'countertop_sf', 'tack_strip_lf', 'shelves_lf', 'insulation_lf', 'dehu_large', 'dehu_xl'];
const DEMO_COVERAGE = ['floor', 'part_floor', 'surface', 'more_than_floor', 'more_than_floor_perimeter', 'walls_ceiling'];
const DEMO_FLOOR_PROTECTION = ['neoprene_runners', 'cardboard_tape', 'plastic_tape', 'none'];
const DEMO_COVERAGE_LABEL = { floor: 'floor', part_floor: 'part of the floor', surface: 'surface area', more_than_floor: 'more than the floor', more_than_floor_perimeter: 'more than the floor perimeter', walls_ceiling: 'walls and ceiling' };
const DEMO_FLOOR_PROTECTION_LABEL = { neoprene_runners: 'neoprene runners', cardboard_tape: 'cardboard & tape', plastic_tape: 'plastic & tape', none: 'none' };
function demoRoomExtrasFrom(raw, numIn, intIn, label) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  let any = false;
  for (const k of DEMO_ROOM_EXTRA_KEYS) {
    const v = /_(lf|sf)$/.test(k) ? numIn(raw[k], `${label} ${k}`, 0, 100000, true) : intIn(raw[k], `${label} ${k}`, 0, 999, true);
    out[k] = v; if (v != null) any = true;
  }
  out.tile_on_slab = typeof raw.tile_on_slab === 'boolean' ? raw.tile_on_slab : null;
  if (out.tile_on_slab != null) any = true;
  return any ? out : null;
}
function demoExtrasFrom(raw, numIn, intIn) {
  if (!raw || typeof raw !== 'object') return null;
  const c = (raw.protection && raw.protection.containment) || {};
  const f = (raw.protection && raw.protection.floor_protection) || {};
  const out = {
    arrival_time: typeof raw.arrival_time === 'string' && DEMO_TIME_RE.test(raw.arrival_time) ? raw.arrival_time : null,
    after_hours: raw.after_hours === true,
    haul_debris_loads: intIn(raw.haul_debris_loads, 'haul_debris_loads', 0, 99, true),
    cleaning: { kind: raw.cleaning && (raw.cleaning.kind === 'light' || raw.cleaning.kind === 'heavy') ? raw.cleaning.kind : null, sf: numIn(raw.cleaning && raw.cleaning.sf, 'cleaning sq ft', 0, 100000, true) },
    antimicrobial: { coverage: raw.antimicrobial && DEMO_COVERAGE.includes(raw.antimicrobial.coverage) ? raw.antimicrobial.coverage : null, sf: numIn(raw.antimicrobial && raw.antimicrobial.sf, 'antimicrobial sq ft', 0, 100000, true) },
    protection: {
      containment: { setup: typeof c.setup === 'boolean' ? c.setup : null, sf: numIn(c.sf, 'containment sq ft', 0, 100000, true), zippers: intIn(c.zippers, 'zippers', 0, 99, true), tension_posts: intIn(c.tension_posts, 'tension posts', 0, 99, true) },
      floor_protection: { type: DEMO_FLOOR_PROTECTION.includes(f.type) ? f.type : null, sf: numIn(f.sf, 'floor protection sq ft', 0, 100000, true), runners: intIn(f.runners, 'runners', 0, 99, true) },
      protective_plastic_sf: numIn(raw.protection && raw.protection.protective_plastic_sf, 'protective plastic sq ft', 0, 100000, true),
    },
  };
  const empty = { arrival_time: null, after_hours: false, haul_debris_loads: null, cleaning: { kind: null, sf: null }, antimicrobial: { coverage: null, sf: null }, protection: { containment: { setup: null, sf: null, zippers: null, tension_posts: null }, floor_protection: { type: null, sf: null, runners: null }, protective_plastic_sf: null } };
  return JSON.stringify(out) === JSON.stringify(empty) ? null : out;
}
function demoRoomExtrasPhrase(x) {
  if (!x) return '';
  const p = [];
  if (x.doors != null) p.push(`${x.doors} door${x.doors === 1 ? '' : 's'}`);
  if (x.doors_removed) p.push(`${x.doors_removed} door${x.doors_removed === 1 ? '' : 's'} removed`);
  if (x.drill_holes) p.push(`${x.drill_holes} drill holes`);
  if (x.door_jamb_lf) p.push(`door jamb ${demoQty(x.door_jamb_lf)} LF`);
  if (x.trim_lf) p.push(`trim ${demoQty(x.trim_lf)} LF`);
  if (x.toe_kick_lf) p.push(`toe kick ${demoQty(x.toe_kick_lf)} LF`);
  if (x.countertop_sf) p.push(`countertop ${demoQty(x.countertop_sf)} sq ft`);
  if (x.tack_strip_lf) p.push(`tack strip ${demoQty(x.tack_strip_lf)} LF`);
  if (x.shelves_lf) p.push(`shelves ${demoQty(x.shelves_lf)} LF`);
  if (x.insulation_lf) p.push(`insulation ${demoQty(x.insulation_lf)} LF`);
  if (x.dehu_large || x.dehu_xl) p.push(`dehu ${[x.dehu_large ? `${x.dehu_large} large` : null, x.dehu_xl ? `${x.dehu_xl} XL` : null].filter(Boolean).join(', ')}`);
  if (x.tile_on_slab) p.push('tile on slab');
  return p.join(', ');
}
function demoProtectionLine(x) {
  if (!x) return '';
  const p = [];
  const c = x.protection.containment;
  if (c.setup === true) p.push(`containment${c.sf ? ` ${demoQty(c.sf)} sq ft` : ''}${c.zippers ? `, ${c.zippers} zipper${c.zippers === 1 ? '' : 's'}` : ''}${c.tension_posts ? `, ${c.tension_posts} tension post${c.tension_posts === 1 ? '' : 's'}` : ''}`);
  else if (c.setup === false) p.push('no containment');
  const f = x.protection.floor_protection;
  if (f.type && f.type !== 'none') p.push(`floor protection ${DEMO_FLOOR_PROTECTION_LABEL[f.type]}${f.type === 'neoprene_runners' && f.runners ? ` ×${f.runners}` : f.sf ? ` ${demoQty(f.sf)} sq ft` : ''}`);
  else if (f.type === 'none') p.push('no floor protection');
  if (x.protection.protective_plastic_sf) p.push(`plastic ${demoQty(x.protection.protective_plastic_sf)} sq ft`);
  return p.length ? `Protection: ${p.join(' · ')}` : '';
}
function demoCleaningLine(x) {
  if (!x) return '';
  const p = [];
  if (x.cleaning.kind) p.push(`${x.cleaning.kind}${x.cleaning.sf ? ` ${demoQty(x.cleaning.sf)} sq ft` : ''}`);
  if (x.antimicrobial.coverage || x.antimicrobial.sf) p.push(`antimicrobial${x.antimicrobial.coverage ? ` ${DEMO_COVERAGE_LABEL[x.antimicrobial.coverage]}` : ''}${x.antimicrobial.sf ? ` ${demoQty(x.antimicrobial.sf)} sq ft` : ''}`);
  if (x.haul_debris_loads) p.push(`${x.haul_debris_loads} debris load${x.haul_debris_loads === 1 ? '' : 's'}`);
  return p.length ? `Cleaning: ${p.join(' · ')}` : '';
}

// Whitelist rebuild: unknown keys dropped, types coerced/validated. Returns
// { ok: true, report } or { ok: false, errors }.
function validateDemoReport(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['report must be an object'] };
  if (Number(raw.v) !== 1) errors.push('unsupported report version');
  const bool = (v, name) => { if (typeof v !== 'boolean') { errors.push(`${name} must be true/false`); return false; } return v; };
  const boolOrNull = (v, name) => (v == null ? null : bool(v, name));
  const text = (v, name, max) => {
    if (v == null || v === '') return null;
    if (typeof v !== 'string') { errors.push(`${name} must be text`); return null; }
    const t = v.trim(); if (t.length > max) errors.push(`${name} is longer than ${max} characters`); return t.slice(0, max) || null;
  };
  const numIn = (v, name, lo, hi, allowNull) => {
    if (v == null || v === '') { if (allowNull) return null; errors.push(`${name} is required`); return null; }
    const n = Number(v); if (!Number.isFinite(n) || n < lo || n > hi) { errors.push(`${name} must be a number ${lo}–${hi}`); return null; } return Math.round(n * 10) / 10;
  };
  const intIn = (v, name, lo, hi, allowNull) => {
    if (v == null || v === '') { if (allowNull) return null; errors.push(`${name} is required`); return null; }
    const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) { errors.push(`${name} must be a whole number ${lo}–${hi}`); return null; } return n;
  };
  const strList = (v, name, maxItems, maxLen) => (Array.isArray(v) ? v : []).filter((t) => typeof t === 'string').map((t) => t.trim().slice(0, maxLen)).filter(Boolean).slice(0, maxItems);
  const rooms = Array.isArray(raw.rooms) ? raw.rooms : (errors.push('rooms must be a list'), []);
  if (rooms.length > 30) errors.push('too many rooms');
  const outRooms = rooms.slice(0, 30).map((r, i) => {
    const label = `room ${i + 1}`;
    if (!r || typeof r !== 'object') { errors.push(`${label} is invalid`); return null; }
    const name = text(r.name, `${label} name`, 60) || '';
    if (!name) errors.push(`${label} needs a name`);
    const profile = DEMO_PROFILES.includes(r.profile) ? r.profile : demoRoomProfile(name);
    let dims = null;
    if (r.dims && typeof r.dims === 'object') {
      const L = numIn(r.dims.length_ft, `${label} length`, 0, 500, true);
      const W = numIn(r.dims.width_ft, `${label} width`, 0, 500, true);
      const H = numIn(r.dims.ceiling_ft, `${label} ceiling`, 0, 40, true);
      if (L || W || H) dims = { length_ft: L, width_ft: W, ceiling_ft: H };
    }
    const fl = r.flooring || {};
    const bb = r.baseboard || {};
    const bbKind = bb.kind == null ? null : (Object.prototype.hasOwnProperty.call(DEMO_BASEBOARD_LABEL, bb.kind) ? bb.kind : (errors.push(`${label} baseboard kind is invalid`), null));
    const dw = r.drywall || {};
    const kind = Object.prototype.hasOwnProperty.call(DEMO_DRYWALL_LABEL, dw.kind) ? dw.kind : (errors.push(`${label} drywall kind is invalid`), 'none');
    const cabSrc = r.cabinets && typeof r.cabinets === 'object' ? r.cabinets : {};
    const cabRemoved = strList(cabSrc.removed, `${label} cabinets`, 10, 40);
    const cabLf = {};
    for (const c of cabRemoved) { const v = cabSrc.lf && cabSrc.lf[c]; cabLf[c] = numIn(v, `${label} ${c} LF`, 0, 1000, true); }
    const appliances = strList(r.appliances, `${label} appliances`, 12, 40);
    const eq = {};
    const src = r.equipment_left && typeof r.equipment_left === 'object' ? r.equipment_left : {};
    for (const t of DEMO_EQUIPMENT) eq[t] = intIn(src[t] == null ? 0 : src[t], `${label} ${t}`, 0, 99, false) || 0;
    return {
      name, profile, dims,
      flooring: { removed: bool(fl.removed === undefined ? false : fl.removed, `${label} flooring removed`), types: strList(fl.types, `${label} flooring types`, 20, 40), sqft: numIn(fl.sqft, `${label} flooring sq ft`, 0, 100000, true) },
      baseboard: { kind: bbKind, lf: numIn(bb.lf, `${label} baseboard LF`, 0, 10000, true) },
      drywall: {
        kind, perimeter: boolOrNull(dw.perimeter, `${label} perimeter`), lf: numIn(dw.lf, `${label} flood cut LF`, 0, 10000, true),
        sqft: numIn(dw.sqft, `${label} drywall sq ft`, 0, 100000, true), insulation_removed: boolOrNull(dw.insulation_removed, `${label} insulation`),
      },
      cabinets: { removed: cabRemoved, lf: cabLf },
      appliances,
      cabinets_removed: cabRemoved.length > 0 || (r.cabinets_removed === true && !cabSrc.removed),
      appliances_detached: appliances.length > 0 || (r.appliances_detached === true && !Array.isArray(r.appliances)),
      special_work: text(r.special_work, `${label} special work`, 500),
      equipment_left: eq,
      ...(demoRoomExtrasFrom(r.extras, numIn, intIn, label) ? { extras: demoRoomExtrasFrom(r.extras, numIn, intIn, label) } : {}),
    };
  }).filter(Boolean);
  const staged = raw.equipment_staged == null ? null
    : (Object.prototype.hasOwnProperty.call(DEMO_STAGED_LABEL, raw.equipment_staged) ? raw.equipment_staged : (errors.push('equipment_staged is invalid'), null));
  const completedTime = typeof raw.completed_time === 'string' && DEMO_TIME_RE.test(raw.completed_time) ? raw.completed_time : (errors.push('completed_time must be HH:MM'), '');
  const report = {
    v: 1,
    ...(raw.eta_texted === undefined ? {} : { eta_texted: bool(raw.eta_texted, 'eta_texted') }),
    pre_docusketch: bool(raw.pre_docusketch, 'pre_docusketch'),
    equipment_staged: staged,
    rooms: outRooms,
    antimicrobial: bool(raw.antimicrobial, 'antimicrobial'),
    cleaned_floors_cavities: bool(raw.cleaned_floors_cavities, 'cleaned_floors_cavities'),
    equipment_reset: bool(raw.equipment_reset, 'equipment_reset'),
    photos_detailed: bool(raw.photos_detailed, 'photos_detailed'),
    photos_wide: bool(raw.photos_wide, 'photos_wide'),
    photo_count: intIn(raw.photo_count, 'photo_count', 0, 999, true),
    post_docusketch: bool(raw.post_docusketch, 'post_docusketch'),
    completed_time: completedTime,
    ...(Number.isInteger(Number(raw.techs)) && Number(raw.techs) >= 1 && Number(raw.techs) <= 30 ? { techs: Number(raw.techs) } : {}),
    notes: text(raw.notes, 'notes', 2000),
    ...(demoExtrasFrom(raw.extras, numIn, intIn) ? { extras: demoExtrasFrom(raw.extras, numIn, intIn) } : {}),
  };
  if (JSON.stringify(report).length > 64 * 1024) errors.push('report is too large');
  return errors.length ? { ok: false, errors } : { ok: true, report };
}

function isDemoRoomComplete(r) {
  if (!r || !r.name || !String(r.name).trim()) return false;
  if (r.flooring && r.flooring.removed && !(r.flooring.types || []).length) return false;
  if (!r.baseboard || r.baseboard.kind == null) return false;
  if (r.baseboard.kind === 'partial' && !(r.baseboard.lf > 0)) return false;
  const k = r.drywall && r.drywall.kind;
  if (demoNeedsPerimeter(k)) {
    if (r.drywall.perimeter == null) return false;
    if (r.drywall.perimeter === false && !(r.drywall.lf > 0)) return false;
  }
  if (demoNeedsSqft(k) && !(demoDrywallSF(r) > 0)) return false;
  if (demoRemovesDrywall(k) && r.drywall.insulation_removed == null) return false;
  return true;
}
function isDemoReportComplete(r) {
  if (!r || Number(r.v) !== 1) return false;
  if (!r.pre_docusketch || !r.post_docusketch) return false;
  if (!Array.isArray(r.rooms) || !r.rooms.length || !r.rooms.every(isDemoRoomComplete)) return false;
  if (!r.antimicrobial || !r.cleaned_floors_cavities || !r.equipment_reset) return false;
  if (!r.photos_detailed || !r.photos_wide) return false;
  if (!DEMO_TIME_RE.test(r.completed_time || '')) return false;
  return true;
}
function demoTotalEquipment(r) {
  const out = {}; for (const t of DEMO_EQUIPMENT) out[t] = 0;
  for (const room of r.rooms || []) for (const t of DEMO_EQUIPMENT) out[t] += Number(room.equipment_left && room.equipment_left[t]) || 0;
  return out;
}
function demoEquipmentPhrase(c) {
  if (!c) return '';
  return DEMO_EQUIPMENT.filter((t) => (Number(c[t]) || 0) > 0)
    .map((t) => `${Number(c[t])} ${DEMO_EQUIPMENT_PLURAL[t][Number(c[t]) === 1 ? 0 : 1]}`).join(', ');
}
function demoFmtClock(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || ''); if (!m) return hhmm || '';
  const h24 = Number(m[1]); const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m[2]} ${h24 < 12 ? 'AM' : 'PM'}`;
}
const demoCheck = (b) => (b ? '✓' : '✗');
const demoQty = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
function demoDimsLabel(d) {
  if (!d || !d.length_ft || !d.width_ft) return null;
  return `${demoQty(d.length_ft)}×${demoQty(d.width_ft)}${d.ceiling_ft ? `, ${demoQty(d.ceiling_ft)} ft ceiling` : ''}`;
}
function demoRoomLine(room) {
  const seg = [];
  const dims = demoDimsLabel(room.dims);
  const head = dims ? `• ${room.name} (${dims}) — ` : `• ${room.name} — `;
  const fl = room.flooring || { removed: false, types: [] };
  if (fl.removed) {
    const sf = demoFlooringSF(room);
    seg.push(`floor removed: ${(fl.types || []).length ? fl.types.join(', ') : 'yes'}${sf ? ` (${demoQty(sf)} sq ft)` : ''}`);
  } else {
    seg.push('floor not removed');
  }
  const bb = room.baseboard || {};
  if (bb.kind && bb.kind !== 'none') {
    const lf = demoBaseboardLF(room);
    seg.push(`baseboard removed: ${DEMO_BASEBOARD_LABEL[bb.kind].toLowerCase()}${lf ? ` (${demoQty(lf)} LF)` : ''}`);
  }
  const dw = room.drywall || { kind: 'none' };
  let walls = `walls: ${(DEMO_DRYWALL_LABEL[dw.kind] || DEMO_DRYWALL_LABEL.none).toLowerCase()}`;
  if (demoNeedsPerimeter(dw.kind)) {
    if (dw.perimeter != null) walls += dw.perimeter ? ', full perimeter' : ', partial';
    const lf = demoFloodCutLF(room); const sf = demoDrywallSF(room);
    const q = [lf ? `${demoQty(lf)} LF` : null, sf ? `~${demoQty(sf)} sq ft` : null].filter(Boolean);
    if (q.length) walls += ` (${q.join(', ')})`;
  } else if (demoNeedsSqft(dw.kind)) {
    const sf = demoDrywallSF(room);
    if (sf) walls += ` (~${demoQty(sf)} sq ft)`;
  }
  if (demoRemovesDrywall(dw.kind) && dw.insulation_removed) walls += ', insulation removed';
  seg.push(walls);
  const cab = room.cabinets || { removed: [], lf: {} };
  if ((cab.removed || []).length) {
    seg.push(`cabinets removed: ${cab.removed.map((c) => { const lf = cab.lf && cab.lf[c]; return `${c.toLowerCase()}${lf > 0 ? ` (${demoQty(lf)} LF)` : ''}`; }).join(', ')}`);
  } else if (room.cabinets_removed) {
    seg.push('cabinets removed');
  }
  if ((room.appliances || []).length) seg.push(`detached: ${room.appliances.map((a) => a.toLowerCase()).join(', ')}`);
  else if (room.appliances_detached) seg.push('appliances detached');
  if (room.special_work && String(room.special_work).trim()) seg.push(`special: ${String(room.special_work).trim()}`);
  const left = demoEquipmentPhrase(room.equipment_left);
  seg.push(left ? `left: ${left}` : 'no equipment left');
  const extras = demoRoomExtrasPhrase(room.extras);
  if (extras) seg.push(`extras: ${extras}`);
  return head + seg.join('; ');
}
function summarizeDemoReport(r) {
  const lines = ['POST-DEMO REPORT', `DocuSketch: pre ${demoCheck(r.pre_docusketch)} · post ${demoCheck(r.post_docusketch)}`];
  if (r.equipment_staged) lines.push(`Equipment on arrival: ${DEMO_STAGED_LABEL[r.equipment_staged]}`);
  const protection = demoProtectionLine(r.extras);
  if (protection) lines.push(protection);
  lines.push(`Rooms (${(r.rooms || []).length}):`);
  for (const room of r.rooms || []) lines.push(demoRoomLine(room));
  lines.push(`After demo: antimicrobial ${demoCheck(r.antimicrobial)} · floors & cavities cleaned ${demoCheck(r.cleaned_floors_cavities)} · equipment reset ${demoCheck(r.equipment_reset)}`);
  const cleaning = demoCleaningLine(r.extras);
  if (cleaning) lines.push(cleaning);
  const total = demoEquipmentPhrase(demoTotalEquipment(r));
  lines.push(`Equipment left on site: ${total || 'none'}`);
  const count = r.photo_count && r.photo_count > 0 ? ` (${r.photo_count})` : '';
  lines.push(`Photos: detailed ${demoCheck(r.photos_detailed)} · wide ${demoCheck(r.photos_wide)}${count}`);
  lines.push(`Completed ${demoFmtClock(r.completed_time)}`);
  if (r.notes && String(r.notes).trim()) lines.push(`Notes: ${String(r.notes).trim()}`);
  return lines.join('\n');
}
function demoReportTaskLine(r) {
  const n = (r.rooms || []).length;
  const total = demoEquipmentPhrase(demoTotalEquipment(r));
  return `Post-demo report: ${n} room${n === 1 ? '' : 's'} · ${total ? `${total} left` : 'no equipment left'} · DocuSketch pre ${demoCheck(r.pre_docusketch)} post ${demoCheck(r.post_docusketch)}`;
}
/** What the demo sheet PDF (demoSheetPdf.js) takes from the report: the quantity rules and labels, so the sheet and the JobNimbus note cannot disagree. */
function demoSheetDeps() {
  return {
    floodCutLF: demoFloodCutLF, drywallSF: demoDrywallSF, baseboardLF: demoBaseboardLF, flooringSF: demoFlooringSF,
    DRYWALL_LABEL: DEMO_DRYWALL_LABEL, BASEBOARD_LABEL: DEMO_BASEBOARD_LABEL, STAGED_LABEL: DEMO_STAGED_LABEL,
    COVERAGE_LABEL: DEMO_COVERAGE_LABEL, FLOOR_PROTECTION_LABEL: DEMO_FLOOR_PROTECTION_LABEL,
    EQUIPMENT: DEMO_EQUIPMENT, EQUIPMENT_PLURAL: DEMO_EQUIPMENT_PLURAL,
  };
}

// The demo sheet PDF (jobPdf.js fileDemoSheet) goes to the job's JobNimbus
// files and Documents once a demo is complete and has its report: on "Mark
// complete" at 100%, or when the report lands on an already completed demo.
// Never blocks or fails the request that triggered it.
let jobPdfApi = null;
function fileDemoSheetSoon(jobId, by) {
  if (!jobId || !jobPdfApi || !jobPdfApi.fileDemoSheet) return;
  jobPdfApi.fileDemoSheet(jobId, { by }).catch((e) => console.warn('[demo sheet] could not file', jobId, e.message));
}

// Shared by the token route and the signed-in route.
async function saveDemoReport(args) { return saveVisitReport({ ...args, kind: 'demo' }); }

// ── Visit reports (any kind) ─────────────────────────────────────────────────
// One save path for every per-visit report: validate by kind (visitReports.js;
// the demo functions above), store it on its own inspections column, then let
// scopeWriter.js turn it into drying-log rows. A seeding failure never fails
// the save — the report is the record; the rows are a projection of it.
const visitReports = require('./visitReports');
const REPORT_KINDS = visitReports.createReportKinds({ validateDemoReport, isDemoReportComplete, summarizeDemoReport, demoReportTaskLine });
const REPORT_COLUMNS = Object.values(REPORT_KINDS).map((k) => k.column);
const scopeWriter = require('./scopeWriter')({ SUPABASE_URL, SB_JSON_HEADERS, sbGet, sbInsert, sbPatch, sbUpsert });

function reportOf(visit) {
  const spec = REPORT_KINDS[visit && visit.task_type];
  return spec ? visit[spec.column] || null : null;
}
function summarizeVisitReport(taskType, report) {
  const spec = REPORT_KINDS[taskType];
  return spec && report ? spec.summarize(report) : '';
}
async function visitTimezone(visit) {
  try {
    if (visit && visit.location_id) {
      const loc = await sbGet(`locations?id=eq.${encodeURIComponent(visit.location_id)}&select=timezone`);
      if (loc && loc[0] && loc[0].timezone) return loc[0].timezone;
    }
    const settings = await loadScheduleSettings();
    if (settings && settings.default_timezone) return settings.default_timezone;
  } catch { /* fall through */ }
  return 'America/Denver';
}
/** ISO timestamp for 'HH:MM' on `dateISO` in `tz`; null when the time is unknown. */
function zonedTimeISO(dateISO, hhmm, tz) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm || '');
  if (!m || !dateISO) return null;
  try { return new Date(zonedToUnix(dateISO, Number(m[1]) * 60 + Number(m[2]), tz) * 1000).toISOString(); } catch { return null; }
}

const reportCollab = require('./reportCollab')({ SUPABASE_URL, SB_JSON_HEADERS, sbGet });

async function saveVisitReport({ visitId, kind, report: raw, actor, source }) {
  const spec = REPORT_KINDS[kind];
  if (!spec) return { status: 400, body: { error: `Unknown report kind: ${kind}`, code: 'KIND_UNKNOWN' } };
  const visit = await loadVisit(visitId, 'id,jn_id,job_id,task_type,status,scheduled_date,location_id');
  if (!visit) return { status: 404, body: { error: 'Visit not found' } };
  if (visit.task_type !== kind) return { status: 409, body: { error: `This is a ${VISIT_TYPE_LABEL[visit.task_type] || 'different'} visit, not a ${kind}`, code: 'KIND_MISMATCH' } };
  if (visit.status === 'cancelled') return { status: 409, body: { error: 'This visit was cancelled' } };
  const v = spec.validate(raw);
  if (!v.ok) return { status: 400, body: { error: 'Report is incomplete or malformed', code: 'INVALID_REPORT', errors: v.errors } };
  const now = new Date().toISOString();
  const patch = kind === 'demo'
    ? { demo_report: v.report, demo_report_submitted_at: now, demo_report_by: actor.id || null, demo_report_by_name: actor.name, jn_task_dirty: true }
    : { [spec.column]: v.report, report_submitted_at: now, report_by: actor.id || null, report_by_name: actor.name, jn_task_dirty: true };
  const patched = await sbPatch('inspections', `id=eq.${encodeURIComponent(visitId)}`, patch);
  let scope = null;
  let scopeWarning = null;
  if (visit.job_id) {
    try {
      if (kind === 'demo') {
        // Seed Scope rooms from the report when the job has none yet (names only).
        const existing = await sbGet(`rooms?job_id=eq.${encodeURIComponent(visit.job_id)}&select=id&limit=1`);
        if (Array.isArray(existing) && existing.length === 0 && v.report.rooms.length) {
          await fetch(`${SUPABASE_URL}/rest/v1/rooms`, {
            method: 'POST', headers: { ...SB_JSON_HEADERS, Prefer: 'return=minimal' },
            body: JSON.stringify(v.report.rooms.map((r, i) => ({ job_id: visit.job_id, name: r.name, sort_order: i }))),
          });
        }
      } else if (kind === 'monitor') {
        const tz = await visitTimezone(visit);
        scope = await scopeWriter.applyMonitorReport({ visit, report: v.report, actor, when: (hhmm) => zonedTimeISO(v.report.session_date, hhmm, tz) });
      } else if (kind === 'inspection') {
        const tz = await visitTimezone(visit);
        scope = await scopeWriter.applyInspectionReport({ visit, report: v.report, actor, when: (hhmm) => zonedTimeISO(visit.scheduled_date, hhmm, tz) });
      } else if (kind === 'closeout') {
        const tz = await visitTimezone(visit);
        scope = await scopeWriter.applyCloseoutReport({ visit, report: v.report, actor, when: (hhmm) => zonedTimeISO(v.report.removed_on, hhmm, tz) });
      }
    } catch (e) {
      console.warn(`[${kind} report] scope write failed`, e.message);
      scopeWarning = 'Report saved, but the drying-log rows could not be written. They will be rebuilt on the next save.';
    }
  }
  // Shared draft (several technicians): remember who did which rooms, then clear it.
  await reportCollab.finish(visitId).catch((e) => console.warn('[report collab] finish failed', e.message));
  syncVisitJnTask(visitId).catch(() => {});
  if (kind === 'demo' && visit.status === 'completed') fileDemoSheetSoon(visit.job_id, actor.name);
  return { status: 200, body: { ok: true, visit: patched && patched[0], complete: spec.isComplete(v.report), summary: spec.summarize(v.report), scope, scope_warning: scopeWarning } };
}

app.post('/tech/visits/:id/demo-report', async (req, res) => {
  try {
    const tech = await techGuard(req, res);
    if (!tech) return;
    const out = await saveDemoReport({ visitId: String(req.params.id), report: req.body && req.body.report, actor: { id: tech.profileId, name: tech.name }, source: 'tech_link' });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[tech demo-report error]', err.message);
    res.status(502).json({ error: 'Could not save the report right now. Please try again.' });
  }
});
app.post('/visits/:id/demo-report', requireAuth, async (req, res) => {
  try {
    const actor = await appActor(req);
    if (!actor) return res.status(403).json({ error: 'Profile not found' });
    const visit = await loadVisit(String(req.params.id), 'id,assigned_to_ids');
    if (!visit) return res.status(404).json({ error: 'Visit not found' });
    if (!['admin', 'owner'].includes(actor.role) && !isAssigned(visit, actor.id)) return res.status(403).json({ error: 'Not allowed' });
    const out = await saveDemoReport({ visitId: String(req.params.id), report: req.body && req.body.report, actor: { id: actor.id, name: actor.name }, source: 'app' });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[demo-report error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Any visit report, by kind ({ kind, report }). Same guards as the demo routes.
app.post('/tech/visits/:id/report', async (req, res) => {
  try {
    const tech = await techGuard(req, res);
    if (!tech) return;
    const out = await saveVisitReport({ visitId: String(req.params.id), kind: String((req.body && req.body.kind) || ''), report: req.body && req.body.report, actor: { id: tech.profileId, name: tech.name }, source: 'tech_link' });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[tech report error]', err.message);
    res.status(502).json({ error: 'Could not save the report right now. Please try again.' });
  }
});
app.post('/visits/:id/report', requireAuth, async (req, res) => {
  try {
    const actor = await appActor(req);
    if (!actor) return res.status(403).json({ error: 'Profile not found' });
    const visit = await loadVisit(String(req.params.id), 'id,assigned_to_ids');
    if (!visit) return res.status(404).json({ error: 'Visit not found' });
    if (!['admin', 'owner'].includes(actor.role) && !isAssigned(visit, actor.id)) return res.status(403).json({ error: 'Not allowed' });
    const out = await saveVisitReport({ visitId: String(req.params.id), kind: String((req.body && req.body.kind) || ''), report: req.body && req.body.report, actor: { id: actor.id, name: actor.name }, source: 'app' });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[report error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Shared report draft + joining a teammate's visit ─────────────────────────
// One sync call per few seconds per phone (reportCollab.js). The lead answers
// the general questions; everyone else works on rooms.
const COLLAB_VISIT_COLS = 'id,task_type,status,assigned_to_ids,report_submitted_at,report_by_name,demo_report_submitted_at,demo_report_by_name';
app.post('/tech/visits/:id/report-draft', async (req, res) => {
  try {
    const tech = await techGuard(req, res);
    if (!tech) return;
    const visit = await loadVisit(String(req.params.id), COLLAB_VISIT_COLS);
    if (!visit) return res.status(404).json({ error: 'Visit not found' });
    const out = await reportCollab.sync({ visit, actor: { id: tech.profileId, name: tech.name }, body: req.body });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[tech report-draft error]', err.message);
    res.status(502).json({ error: 'Could not sync right now.' });
  }
});
app.post('/visits/:id/report-draft', requireAuth, async (req, res) => {
  try {
    const actor = await appActor(req);
    if (!actor) return res.status(403).json({ error: 'Profile not found' });
    const visit = await loadVisit(String(req.params.id), COLLAB_VISIT_COLS);
    if (!visit) return res.status(404).json({ error: 'Visit not found' });
    if (!['admin', 'owner'].includes(actor.role) && !isAssigned(visit, actor.id)) return res.status(403).json({ error: 'Not allowed' });
    const out = await reportCollab.sync({ visit, actor: { id: actor.id, name: actor.name }, body: req.body });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[report-draft error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Any technician can join a teammate's visit: open visits on `date` in the
// technician's locations that they are not on yet.
async function joinableVisits(profileId, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return [];
  const prof = (await sbGet(`profiles?id=eq.${encodeURIComponent(profileId)}&select=location_id,location_ids`)) || [];
  const locs = [...new Set([prof[0] && prof[0].location_id, ...((prof[0] && prof[0].location_ids) || [])].filter(Boolean).map(String))];
  if (!locs.length) return [];
  const rows = (await sbGet(`inspections?scheduled_date=eq.${date}&status=in.(scheduled,in_progress)&location_id=in.(${locs.map(encodeURIComponent).join(',')})&select=id,task_type,scheduled_time,assigned_to_ids,jobs(name,client_name,address)&order=slot_start_min.asc.nullsfirst&limit=60`)) || [];
  const open = rows.filter((v) => !isAssigned(v, profileId) && (v.assigned_to_ids || []).length > 0);
  const ids = [...new Set(open.flatMap((v) => (v.assigned_to_ids || []).map(String)))];
  const names = new Map();
  if (ids.length) for (const p of (await sbGet(`profiles?id=in.(${ids.map(encodeURIComponent).join(',')})&select=id,full_name`)) || []) names.set(String(p.id), p.full_name || 'Technician');
  return open.map((v) => ({
    id: v.id, task_type: v.task_type, scheduled_time: v.scheduled_time || null,
    job_name: (v.jobs && (v.jobs.name || v.jobs.client_name)) || 'Job', address: (v.jobs && v.jobs.address) || null,
    techs: (v.assigned_to_ids || []).map((id) => names.get(String(id)) || 'Technician'),
  }));
}
async function joinVisit(visitId, profileId) {
  const visit = await loadVisit(visitId, 'id,status,assigned_to_ids');
  if (!visit) return { status: 404, body: { error: 'Visit not found' } };
  if (!['scheduled', 'in_progress'].includes(visit.status)) return { status: 409, body: { error: 'This visit is already closed.' } };
  if (isAssigned(visit, profileId)) return { status: 200, body: { ok: true, already: true } };
  try {
    await sbPatch('inspections', `id=eq.${encodeURIComponent(visitId)}`, { assigned_to_ids: [...(visit.assigned_to_ids || []), profileId], jn_task_dirty: true });
  } catch (e) {
    // The schedule's double-booking guard (VS001) still applies to a join.
    const m = /Already booked[^"\\]*/.exec(String(e.message || ''));
    if (/On time off: /.test(String(e.message || ''))) return { status: 409, body: { error: 'You are on time off that day. Cancel it in Schedule › Time off, then join.', code: 'BOOKED' } };
    return { status: 409, body: { error: m ? `${m[0].trim()} — ask dispatch to move that visit, then join.` : 'Could not join this visit.', code: m ? 'BOOKED' : undefined } };
  }
  syncVisitJnTask(visitId, { actorId: profileId }).catch(() => {});
  return { status: 200, body: { ok: true } };
}
app.post('/tech/joinable', async (req, res) => {
  try {
    const token = String((req.body && req.body.token) || '').trim();
    const tech = await techLinkByToken(token);
    if (!tech) return res.status(401).json({ error: 'This link is no longer active. Ask dispatch for a new one.' });
    if (!techRateOk(token)) return res.status(429).json({ error: 'Too many requests — try again in a minute.' });
    res.json({ ok: true, visits: await joinableVisits(tech.profileId, req.body.date) });
  } catch (err) { console.error('[tech joinable error]', err.message); res.status(502).json({ error: 'Could not load visits.' }); }
});
app.post('/tech/visits/:id/join', async (req, res) => {
  try {
    const token = String((req.body && req.body.token) || '').trim();
    const tech = await techLinkByToken(token);
    if (!tech) return res.status(401).json({ error: 'This link is no longer active. Ask dispatch for a new one.' });
    if (!techRateOk(token)) return res.status(429).json({ error: 'Too many requests — try again in a minute.' });
    const out = await joinVisit(String(req.params.id), tech.profileId);
    res.status(out.status).json(out.body);
  } catch (err) { console.error('[tech join error]', err.message); res.status(502).json({ error: 'Could not join right now.' }); }
});
app.post('/visits/joinable', requireAuth, async (req, res) => {
  try { res.json({ ok: true, visits: await joinableVisits(req.userId, req.body && req.body.date) }); }
  catch (err) { console.error('[joinable error]', err.message); res.status(502).json({ error: err.message }); }
});
app.post('/visits/:id/join', requireAuth, async (req, res) => {
  try { const out = await joinVisit(String(req.params.id), req.userId); res.status(out.status).json(out.body); }
  catch (err) { console.error('[join error]', err.message); res.status(502).json({ error: err.message }); }
});

// The estimating bot can fetch the reviewed sheet by its share token (same
// anon-safe RPC the public page uses).
app.get('/scope/:token.json', async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (token.length < 16 || token.length > 64) return res.status(404).json({ error: 'Not found' });
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_scope_sheet`, { method: 'POST', headers: SB_JSON_HEADERS, body: JSON.stringify({ p_token: token }) });
    const body = await r.json().catch(() => null);
    if (!r.ok || !body) return res.status(404).json({ error: 'Not found' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ scope_sheet: body.sheet, drying_log: body.drying_log, version: body.version, status: body.status, job: body.job, location: body.location, catalog_version: body.sheet && body.sheet.catalog_version });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Send a reviewed scope sheet to the job's Files in JobNimbus (JSON + CSV +
// text the app rendered) and post a note with the share link.
app.post('/scope-sheets/:id/jn', requireAuth, async (req, res) => {
  try {
    const actor = await appActor(req);
    if (!actor) return res.status(403).json({ error: 'Profile not found' });
    if (!['admin', 'owner'].includes(actor.role)) return res.status(403).json({ error: 'Not allowed' });
    const rows = await sbGet(`scope_sheets?id=eq.${encodeURIComponent(String(req.params.id))}&select=id,job_id,version,sheet,status`);
    const sheet = rows && rows[0];
    if (!sheet) return res.status(404).json({ error: 'Scope sheet not found' });
    const jobs = await sbGet(`jobs?id=eq.${encodeURIComponent(sheet.job_id)}&select=id,jn_id,name,location_id`);
    const job = jobs && jobs[0];
    if (!job || !job.jn_id) return res.status(409).json({ error: 'Job has no JobNimbus id' });
    const b = req.body || {};
    const cap = (v, max) => (typeof v === 'string' && v.length <= max ? v : null);
    const text = cap(b.text, 2 * 1024 * 1024), csv = cap(b.csv, 2 * 1024 * 1024);
    const json = JSON.stringify({ scope_sheet: sheet.sheet, version: sheet.version, catalog_version: sheet.sheet && sheet.sheet.catalog_version }, null, 2);
    const stem = `Scope Sheet v${sheet.version} - ${String(job.name || job.jn_id).replace(/[^A-Za-z0-9 _-]+/g, '').trim() || job.jn_id}`;
    const files = [];
    const up = async (name, body, desc) => { try { files.push({ name, jnid: await jnUploadFile(job.jn_id, name, Buffer.from(body, 'utf8'), desc) }); } catch (e) { files.push({ name, jnid: null, error: e.message }); } };
    await up(`${stem}.json`, json, 'DryOps scope sheet (bot input)');
    if (csv) await up(`${stem}.csv`, csv, 'DryOps scope sheet (spreadsheet)');
    if (text) await up(`${stem}.txt`, text, 'DryOps scope sheet (Xactimate order)');
    const link = typeof b.link === 'string' && /^https?:\/\//.test(b.link) ? b.link.slice(0, 300) : null;
    const noteText = `Scope sheet v${sheet.version} generated in DryOps${link ? `\n${link}` : ''}\nFiles: ${files.filter((f) => f.jnid).map((f) => f.name).join(', ') || 'upload failed'}`;
    const note = await jnAddNote(job.jn_id, noteText, await visitNoteContext({ location_id: job.location_id, jn_id: job.jn_id }, actor.id));
    await sbPatch('scope_sheets', `id=eq.${encodeURIComponent(sheet.id)}`, { status: 'sent' }).catch(() => {});
    res.json({ ok: true, files, note });
  } catch (err) {
    console.error('[scope-sheet jn error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Scope tab "Log a visit now": a visit for today, assigned to the signed-in
// user, so an unscheduled monitor / inspection still has a visit row for its
// report (and the drying log stays date-keyed). Service role bypasses the
// assignee-eligibility guard on purpose; the report submit completes it.
app.post('/jobs/:id/visits/adhoc', requireAuth, async (req, res) => {
  try {
    const actor = await appActor(req);
    if (!actor) return res.status(403).json({ error: 'Profile not found' });
    const kind = String((req.body && req.body.kind) || '');
    if (!ADHOC_KINDS.includes(kind)) return res.status(400).json({ error: 'kind must be inspection, monitor, demo or closeout' });
    const jobs = await sbGet(`jobs?id=eq.${encodeURIComponent(String(req.params.id))}&select=id,jn_id,location_id`);
    const job = jobs && jobs[0];
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const tz = await visitTimezone({ location_id: job.location_id });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const row = {
      jn_id: job.jn_id, job_id: job.id, location_id: job.location_id || null,
      scheduled_date: today, scheduled_time: null, slot_start_min: null, slot_end_min: null,
      task_type: kind, status: 'in_progress', notes: 'Logged from the Scope tab',
      assigned_to_ids: [actor.id], block_kind: kind === 'demo' ? 'half_day' : 'window', crew_size: null,
      created_by: actor.id, // the Schedule shows "Scheduled by …"
      jn_task_dirty: true,
    };
    if (kind === 'demo') { row.slot_start_min = 480; row.slot_end_min = 720; }
    const visitSelect = '*,jobs(id,name,client_name,address,status,lat,lng,location_id)';
    // A second tap (or a retry after a dropped response) reopens the visit this
    // person already logged today instead of adding another visit + JN task.
    const mine = `inspections?job_id=eq.${encodeURIComponent(job.id)}&task_type=eq.${kind}&scheduled_date=eq.${today}`
      + `&status=eq.in_progress&created_by=eq.${encodeURIComponent(actor.id)}&notes=eq.${encodeURIComponent(row.notes)}`
      + `&order=created_at.asc&limit=1&select=${visitSelect}`;
    const open = await sbGet(mine).catch(() => null);
    if (open && open[0]) return res.json({ ok: true, visit: open[0], reused: true });
    let made = await sbInsert('inspections', row);
    if (!made) { const again = await sbGet(mine).catch(() => null); made = (again && again[0]) || null; }
    const id = made && made.id;
    if (!id) return res.status(502).json({ error: 'Could not create the visit' });
    const full = await sbGet(`inspections?id=eq.${encodeURIComponent(id)}&select=*,jobs(id,name,client_name,address,status,lat,lng,location_id)`);
    syncVisitJnTask(id).catch(() => {});
    res.json({ ok: true, visit: (full && full[0]) || made });
  } catch (err) {
    console.error('[adhoc visit error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Author + location tag for a visit's JobNimbus note.
async function visitNoteContext(visit, actorId) {
  const out = { createdBy: null, tag: null, jnLocationId: null };
  try {
    if (actorId) {
      const rows = await sbGet(`profiles?id=eq.${encodeURIComponent(actorId)}&select=jn_user_id`);
      out.createdBy = (rows && rows[0] && rows[0].jn_user_id) || null;
    }
    if (visit && visit.location_id) {
      const locs = await sbGet(`locations?id=eq.${encodeURIComponent(visit.location_id)}&select=jn_note_tag,jn_location_id`);
      out.tag = (locs && locs[0] && locs[0].jn_note_tag) || null;
      out.jnLocationId = (locs && locs[0] && locs[0].jn_location_id) || null;
    }
    if (!out.jnLocationId && visit && visit.jn_id) {
      // Fall back to the job's own JN location.
      const jobs = await sbGet(`jobs?jn_id=eq.${encodeURIComponent(visit.jn_id)}&select=jn_location_id`);
      out.jnLocationId = (jobs && jobs[0] && jobs[0].jn_location_id) || null;
    }
  } catch (e) { console.warn('[jn note] context lookup failed', e.message); }
  return out;
}

// Shared by the token route and the signed-in route.
async function completeVisit({ visitId, pct, note, actor, source }) {
  const visit = await loadVisit(visitId, `id,jn_id,job_id,task_type,test_types,status,assigned_to_ids,completion_pct,location_id,${REPORT_COLUMNS.join(',')}`);
  if (!visit) return { status: 404, body: { error: 'Visit not found' } };
  if (visit.status === 'cancelled') return { status: 409, body: { error: 'This visit was cancelled' } };
  let p = Number(pct);
  if (visit.task_type !== 'demo') p = 100;
  if (![25, 50, 75, 100].includes(p)) return { status: 400, body: { error: 'pct must be 25, 50, 75 or 100' } };
  // Techs must finish the visit's report before leaving (dispatchers in the
  // app may override — the UI shows an explicit warning).
  const spec = REPORT_KINDS[visit.task_type];
  const report = reportOf(visit);
  // A visit with no job has nowhere to file a report: it completes with a tap.
  if (spec && spec.requiredFromTechLink && p === 100 && source === 'tech_link' && !isJoblessVisit(visit) && !spec.isComplete(report)) {
    return { status: 409, body: { error: `Finish the ${spec.label} first`, code: 'REPORT_REQUIRED' } };
  }
  const cleanNote = String(note || '').trim().slice(0, 2000) || null;

  // Idempotent within 60 s (double taps, retried requests) — no second JN note.
  const last = await sbGet(`visit_updates?visit_id=eq.${encodeURIComponent(visitId)}&order=created_at.desc&limit=1&select=*`);
  const prev = last && last[0];
  if (prev && prev.pct === p && (prev.note || null) === cleanNote
      && String(prev.actor_id || '') === String(actor.id || '')
      && Date.now() - new Date(prev.created_at).getTime() < 60000) {
    return { status: 200, body: { ok: true, idempotent: true, update: prev, jn: { ok: !prev.jn_note_error, id: prev.jn_note_id, error: prev.jn_note_error } } };
  }

  const now = new Date().toISOString();
  const patched = await sbPatch('inspections', `id=eq.${encodeURIComponent(visitId)}`, {
    completion_pct: p, completion_note: cleanNote, completed_by: actor.id || null, completed_by_name: actor.name,
    completed_at: now, status: p === 100 ? 'completed' : 'in_progress', jn_note_error: null,
  });
  let update = await sbInsert('visit_updates', {
    visit_id: visitId, actor_id: actor.id || null, actor_name: actor.name, source, pct: p, note: cleanNote,
    report_snapshot: report || null,
  });
  if (!update) {
    const latest = await sbGet(`visit_updates?visit_id=eq.${encodeURIComponent(visitId)}&order=created_at.desc&limit=1&select=*`);
    update = (latest && latest[0]) || { id: null };
  }
  const crewText = report ? require('./reportCollab').crewLine(await reportCollab.crewFor(visitId).catch(() => [])) : '';
  await withTaskLabel(visit);
  const noteText = visitNoteText(visit, p, actor.name, cleanNote)
    + (report ? '\n\n' + summarizeVisitReport(visit.task_type, report) : '')
    + (crewText ? '\n' + crewText : '');
  // No job = no JobNimbus note to post: not a failure, and nothing to retry.
  const jobless = isJoblessVisit(visit);
  const jn = jobless ? { ok: true, skipped: 'no-job' } : await jnAddNote(visit.jn_id, noteText, await visitNoteContext(visit, actor.id));
  const jnPatch = jobless ? { jn_note_error: null }
    : jn.ok ? { jn_note_id: jn.id, jn_note_error: null } : { jn_note_error: jn.error || 'JobNimbus note failed' };
  await Promise.all([
    sbPatch('inspections', `id=eq.${encodeURIComponent(visitId)}`, jnPatch).catch(() => {}),
    update.id ? sbPatch('visit_updates', `id=eq.${encodeURIComponent(update.id)}`, jnPatch).catch(() => {}) : Promise.resolve(),
  ]);
  // Mirror the status onto the JN task (is_completed). Failures stay on the
  // row (jn_task_error) and the sweep retries; never block the completion.
  const jnTask = await syncVisitJnTask(visitId).catch((e) => ({ ok: false, error: e.message }));
  if (visit.task_type === 'demo' && p === 100 && report) fileDemoSheetSoon(visit.job_id, actor.name);
  return { status: 200, body: { ok: true, visit: { ...(patched && patched[0]), ...jnPatch }, update: { ...update, ...jnPatch }, jn, jnTask } };
}

// Re-post the JN note for the latest failed update.
async function retryVisitJn(visitId) {
  const visit = await loadVisit(visitId, `id,jn_id,job_id,task_type,test_types,status,location_id,${REPORT_COLUMNS.join(',')}`);
  if (!visit) return { status: 404, body: { error: 'Visit not found' } };
  if (isJoblessVisit(visit)) {
    await sbPatch('inspections', `id=eq.${encodeURIComponent(visitId)}`, { jn_note_error: null }).catch(() => {});
    return { status: 200, body: { ok: true, jn: { ok: true, skipped: 'no-job' } } };
  }
  const rows = await sbGet(`visit_updates?visit_id=eq.${encodeURIComponent(visitId)}&order=created_at.desc&limit=1&select=*`);
  const upd = rows && rows[0];
  if (!upd) return { status: 404, body: { error: 'Nothing to retry' } };
  if (!upd.jn_note_error) return { status: 200, body: { ok: true, jn: { ok: true, id: upd.jn_note_id } } };
  const report = upd.report_snapshot || reportOf(visit);
  await withTaskLabel(visit);
  const retryText = visitNoteText(visit, upd.pct, upd.actor_name, upd.note) + (report ? '\n\n' + summarizeVisitReport(visit.task_type, report) : '');
  const jn = await jnAddNote(visit.jn_id, retryText, await visitNoteContext(visit, upd.actor_id));
  const jnPatch = jn.ok ? { jn_note_id: jn.id, jn_note_error: null } : { jn_note_error: jn.error || 'JobNimbus note failed' };
  await Promise.all([
    sbPatch('inspections', `id=eq.${encodeURIComponent(visitId)}`, jnPatch).catch(() => {}),
    sbPatch('visit_updates', `id=eq.${encodeURIComponent(upd.id)}`, jnPatch).catch(() => {}),
  ]);
  return { status: 200, body: { ok: true, jn } };
}

async function techGuard(req, res) {
  const token = String((req.body && req.body.token) || '').trim();
  const tech = await techLinkByToken(token);
  if (!tech) { res.status(401).json({ error: 'This link is no longer active. Ask dispatch for a new one.' }); return null; }
  if (!techRateOk(token)) { res.status(429).json({ error: 'Too many requests — try again in a minute.' }); return null; }
  const visit = await loadVisit(String(req.params.id), 'id,assigned_to_ids');
  if (!visit) { res.status(404).json({ error: 'Visit not found' }); return null; }
  if (!isAssigned(visit, tech.profileId)) { res.status(403).json({ error: 'You are not assigned to this visit.' }); return null; }
  sbPatch('tech_links', `profile_id=eq.${tech.profileId}`, { last_seen_at: new Date().toISOString() }).catch(() => {});
  return tech;
}

// Technician (public link) records progress on a visit.
app.post('/tech/visits/:id/complete', async (req, res) => {
  try {
    const tech = await techGuard(req, res);
    if (!tech) return;
    const out = await completeVisit({
      visitId: String(req.params.id), pct: req.body.pct, note: req.body.note,
      actor: { id: tech.profileId, name: tech.name }, source: 'tech_link',
    });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[tech complete error]', err.message);
    res.status(502).json({ error: 'Could not save right now. Please try again.' });
  }
});

app.post('/tech/visits/:id/retry-jn', async (req, res) => {
  try {
    const tech = await techGuard(req, res);
    if (!tech) return;
    const out = await retryVisitJn(String(req.params.id));
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[tech retry error]', err.message);
    res.status(502).json({ error: 'Could not retry right now.' });
  }
});

// Signed-in app user (dispatcher, or an assigned tech with an account).
async function appActor(req) {
  const rows = await sbGet(`profiles?id=eq.${req.userId}&select=id,role,full_name`);
  const p = rows && rows[0];
  return p ? { id: String(p.id), role: p.role, name: p.full_name || 'Dispatcher' } : null;
}
app.post('/visits/:id/complete', requireAuth, async (req, res) => {
  try {
    const actor = await appActor(req);
    if (!actor) return res.status(403).json({ error: 'Profile not found' });
    const visit = await loadVisit(String(req.params.id), 'id,assigned_to_ids');
    if (!visit) return res.status(404).json({ error: 'Visit not found' });
    if (!['admin', 'owner'].includes(actor.role) && !isAssigned(visit, actor.id)) {
      return res.status(403).json({ error: 'Not allowed to complete this visit' });
    }
    const out = await completeVisit({
      visitId: String(req.params.id), pct: req.body.pct, note: req.body.note,
      actor: { id: actor.id, name: actor.name }, source: 'app',
    });
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error('[visit complete error]', err.message);
    res.status(502).json({ error: err.message });
  }
});
app.post('/visits/:id/retry-jn', requireAuth, async (req, res) => {
  try {
    const actor = await appActor(req);
    if (!actor) return res.status(403).json({ error: 'Profile not found' });
    const visit = await loadVisit(String(req.params.id), 'id,assigned_to_ids');
    if (!visit) return res.status(404).json({ error: 'Visit not found' });
    if (!['admin', 'owner'].includes(actor.role) && !isAssigned(visit, actor.id)) return res.status(403).json({ error: 'Not allowed' });
    const out = await retryVisitJn(String(req.params.id));
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Admin: create / rotate / disable a technician's permanent link.
app.post('/admin/tech-links/:profileId', requireAuth, requireAdmin, async (req, res) => {
  try {
    const profileId = String(req.params.profileId);
    const prof = await sbGet(`profiles?id=eq.${encodeURIComponent(profileId)}&select=id`);
    if (!prof || !prof[0]) return res.status(404).json({ error: 'Profile not found' });
    const rotate = !!(req.body && req.body.rotate);
    const existing = await sbGet(`tech_links?profile_id=eq.${encodeURIComponent(profileId)}&select=token,disabled`);
    let token;
    if (!existing || !existing[0]) {
      await sbInsert('tech_links', { profile_id: profileId });
      // Token is minted by the column default — read it back rather than
      // trusting the insert representation.
      const made = await sbGet(`tech_links?profile_id=eq.${encodeURIComponent(profileId)}&select=token`);
      token = made && made[0] && made[0].token;
      if (!token) throw new Error('Link row was not created');
    } else if (rotate || existing[0].disabled) {
      token = crypto.randomBytes(16).toString('hex');
      await sbPatch('tech_links', `profile_id=eq.${encodeURIComponent(profileId)}`, {
        token, disabled: false, rotated_at: new Date().toISOString(),
      });
    } else {
      token = existing[0].token;
    }
    res.json({ ok: true, token, url: `${WEB_APP_URL}/tech/${token}` });
  } catch (err) {
    console.error('[tech link error]', err.message);
    res.status(502).json({ error: err.message });
  }
});
app.post('/admin/tech-links/:profileId/disable', requireAuth, requireAdmin, async (req, res) => {
  try {
    await sbPatch('tech_links', `profile_id=eq.${encodeURIComponent(String(req.params.profileId))}`, { disabled: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Scheduling: visit ↔ JobNimbus TASK sync (one-way push).
// (see dryops repo supabase/add_schedule_rules.sql)
//
// Every visit becomes one JN task: title "<Type> — <job>", description = the
// visit notes (+ crew / unlinked-assignee lines), date_start/date_end from the
// visit's date + arrival window in the location's timezone, owners = the
// assigned people's JN user ids (profiles.jn_user_id), related = the JN job.
// Editing updates the task, completing sets is_completed, cancelling sets
// is_active=false. Nothing flows back from JN.
//
// Trigger point: the DB guard trigger marks rows `jn_task_dirty`. The app pings
// POST /visits/:id/sync-jn-task right after a write (fast path) and the sweep
// below pushes anything still dirty every minute (crashes, offline saves, JN
// 5xx, dashboard inserts, SQL edits). Both call syncVisitJnTask().
//
// Knobs mirror the note knobs: JN_TASKS_DRYRUN=1 logs instead of posting;
// JN_TASKS_REDIRECT_JOB relates every task to one test job; JN_TASKS_SWEEP=0
// disables the periodic sweep.
// ═══════════════════════════════════════════════════════════════════════════
const JN_TASKS_DRYRUN = process.env.JN_TASKS_DRYRUN === '1';
const JN_TASKS_REDIRECT_JOB = (process.env.JN_TASKS_REDIRECT_JOB || '').trim();
const JN_TASKS_SWEEP = process.env.JN_TASKS_SWEEP !== '0';
const JN_TASK_SWEEP_MS = Number(process.env.JN_TASK_SWEEP_MS || 60000);
const JN_TASK_MAX_ATTEMPTS = 6;

async function jnSendJson(method, pathAndQuery, body) {
  const r = await fetch(`${JN_BASE}/${pathAndQuery}`, {
    method,
    headers: { Authorization: `bearer ${JN_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { ok: r.ok, status: r.status, body: json, text: text.slice(0, 300) };
}

// JN account task types (GET /account/settings → taskTypes). The shape is
// account-dependent (strings or objects) — normalize to names and log the raw
// shape once so it can be checked in Railway logs.
let jnTaskTypesCache = { names: [], types: [], at: 0, raw: null, logged: false };
// Account task types as [{ id, name }] (JobNimbus keys: TaskTypeId / TypeName).
async function jnTaskTypeList(force = false) {
  if (!force && jnTaskTypesCache.at && Date.now() - jnTaskTypesCache.at < 10 * 60 * 1000) return jnTaskTypesCache.types;
  const j = await jnGetJson('account/settings');
  const raw = (j && (j.taskTypes || j.task_types || j.TaskTypes || (j.settings && j.settings.taskTypes))) || [];
  const types = (Array.isArray(raw) ? raw : [])
    .filter((t) => typeof t === 'string' || (t && t.IsActive !== false))
    .map((t) => (typeof t === 'string'
      ? { id: null, name: t.trim() }
      : { id: t.TaskTypeId != null ? Number(t.TaskTypeId) : (t.id != null ? Number(t.id) : null),
          name: String(t.TypeName || t.DefaultName || t.name || t.TaskTypeName || t.label || t.value || t.Name || '').trim() }))
    .filter((t) => t.name);
  if (!jnTaskTypesCache.logged) {
    console.log('[jn tasks] taskTypes shape:', JSON.stringify(Array.isArray(raw) ? raw.slice(0, 3) : raw).slice(0, 300));
    jnTaskTypesCache.logged = true;
  }
  jnTaskTypesCache = { ...jnTaskTypesCache, types, names: types.map((t) => t.name), at: Date.now(), raw: Array.isArray(raw) ? raw.slice(0, 50) : raw };
  return types;
}
async function jnTaskTypes(force = false) { return (await jnTaskTypeList(force)).map((t) => t.name); }

let scheduleSettingsCache = { row: null, at: 0 };
async function loadScheduleSettings() {
  if (scheduleSettingsCache.at && Date.now() - scheduleSettingsCache.at < 60000) return scheduleSettingsCache.row;
  const rows = await sbGet('schedule_settings?id=eq.1&select=*');
  const row = (rows && rows[0]) || null;
  scheduleSettingsCache = { row, at: Date.now() };
  return row;
}

// Visit type → JN record_type_name: explicit map entry, else a JN type whose
// name matches the visit label (case-insensitive), else the default, else omit.
// → { id, name } for the task body (record_type + record_type_name), or null.
function resolveTaskType(taskType, settings, types) {
  const map = (settings && settings.jn_task_type_map) || {};
  const byName = (n) => (n ? types.find((t) => t.name.toLowerCase() === String(n).toLowerCase()) : null);
  return byName(map[taskType]) || byName(VISIT_TYPE_LABEL[taskType]) || byName(settings && settings.jn_default_task_type) || null;
}

// Minutes offset of `tz` from UTC at the given instant (e.g. Denver = -360 / -420).
function tzOffsetMinutes(tz, epochMs) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(new Date(epochMs)).map((x) => [x.type, x.value]));
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return (asUTC - epochMs) / 60000;
}
// Local calendar date (YYYY-MM-DD) + minutes-from-midnight in `tz` → unix seconds.
function zonedToUnix(dateISO, minutes, tz) {
  const [y, m, d] = String(dateISO).split('-').map(Number);
  const h = Math.floor(minutes / 60), mi = minutes % 60;
  const wall = Date.UTC(y, m - 1, d, h, mi, 0);
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    let off;
    try { off = tzOffsetMinutes(tz, guess); } catch { off = tzOffsetMinutes('America/Denver', guess); }
    guess = wall - off * 60000;
  }
  return Math.floor(guess / 1000);
}

function blockLine(v, settings) {
  const ws = (settings && settings.work_start_min) || 480, we = (settings && settings.work_end_min) || 1080;
  if (/^ASAP\b/.test(String(v.scheduled_time || ''))) return String(v.scheduled_time);
  const win = v.slot_start_min == null ? 'Anytime' : `${fmtMin(v.slot_start_min)}–${fmtMin(v.slot_end_min)}`;
  if (v.block_kind === 'full_day') return `Full day (${fmtMin(ws)}–${fmtMin(we)})`;
  if (v.block_kind === 'half_day') return `Half day · arrival window ${win}`;
  return `Arrival window ${win}`;
}
function fmtMin(min) {
  const h24 = Math.floor(min / 60) % 24, m = min % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}${m ? ':' + String(m).padStart(2, '0') : ''}${h24 < 12 ? 'am' : 'pm'}`;
}

function buildJnTaskBody(v, job, techs, settings, taskType, tz) {
  const ws = (settings && settings.work_start_min) || 480, we = (settings && settings.work_end_min) || 1080;
  const anytime = v.slot_start_min == null || v.slot_end_min == null;
  const start = anytime ? ws : v.slot_start_min;
  const end = anytime ? we : v.slot_end_min;
  const linked = techs.filter((t) => t.jn_user_id);
  const unlinked = techs.filter((t) => !t.jn_user_id).map((t) => t.full_name || 'Unnamed');
  const label = visitTypeName(v);
  const jobName = (job && (job.name || job.client_name)) || v.jn_id;
  const crew = v.crew_size || (v.assigned_to_ids || []).length || null;
  const testTypes = v.task_type === 'testing' && Array.isArray(v.test_types) ? v.test_types.filter(Boolean) : [];
  const lines = [
    String(v.notes || '').trim() || null,
    testTypes.length ? `Testing: ${testTypes.join(' + ')}${v.service_min ? ` · ~${v.service_min} min on site` : ''}` : null,
    `${blockLine(v, settings)}${crew ? ` · crew of ${crew}` : ''}`,
    unlinked.length ? `Assigned (no JobNimbus user): ${unlinked.join(', ')}` : null,
    REPORT_KINDS[v.task_type] && reportOf(v) ? REPORT_KINDS[v.task_type].taskLine(reportOf(v)) : null,
    'Scheduled in DryOps',
  ].filter(Boolean);
  const body = {
    // Just the type, like tasks made in the JobNimbus UI — the task already
    // sits on the job. (jobName is kept for logs.)
    title: label,
    description: lines.join('\n'),
    date_start: zonedToUnix(v.scheduled_date, start, tz),
    date_end: zonedToUnix(v.scheduled_date, end, tz),
    all_day: anytime || v.block_kind === 'full_day',
    owners: linked.map((t) => ({ id: t.jn_user_id })),
    // related (not primary): a task whose PRIMARY record is the job makes
    // JobNimbus overwrite the job's Start/End Date with the task's dates
    // (seen 2026-10-08). UI-created tasks only relate to the job.
    related: [{ id: JN_TASKS_REDIRECT_JOB || v.jn_id, type: 'job' }],
    is_completed: v.status === 'completed',
    is_active: v.status !== 'cancelled',
  };
  // Same visibility rule as notes: JobNimbus scopes by location.
  if (job && job.jn_location_id) body.location = { id: Number(job.jn_location_id) };
  if (taskType) {
    body.record_type_name = taskType.name;
    if (taskType.id != null) body.record_type = taskType.id;   // PUT requires the numeric id
  }
  return body;
}

// Everything JN would notice. Used to decide whether the row is still what we
// pushed before clearing the dirty flag (edits racing the push stay dirty).
function visitFingerprint(v) {
  return JSON.stringify([v.scheduled_date, v.slot_start_min, v.slot_end_min, v.block_kind, v.crew_size,
    v.task_type, v.status, v.notes, v.jn_id, [...(v.assigned_to_ids || [])].sort(), v.test_types || null, v.service_min || null, v.task_label || null]);
}

const VISIT_TASK_SELECT = 'id,jn_id,job_id,scheduled_date,scheduled_time,slot_start_min,slot_end_min,block_kind,crew_size,task_type,test_types,service_min,status,notes,' +
  'assigned_to_ids,jn_task_id,jn_task_error,jn_task_attempts,jn_task_dirty,updated_at,demo_report,monitor_report,inspection_report,jobs(name,client_name,location_id,jn_location_id)';

/** A visit linked to no job at all (the app's "Schedule without a job"). */
function isJoblessVisit(v) { return !!v && !v.jn_id && !v.job_id; }

const visitSyncLocks = new Set();
// The one entry point for routes, completeVisit and the sweep.
async function syncVisitJnTask(visitId, { force = false, actorId = null } = {}) {
  const id = String(visitId);
  if (visitSyncLocks.has(id)) return { ok: false, error: 'sync already in progress' };
  visitSyncLocks.add(id);
  try {
    const rows = await sbGet(`inspections?id=eq.${encodeURIComponent(id)}&select=${VISIT_TASK_SELECT}`);
    const v = rows && rows[0];
    if (!v) return { ok: false, error: 'Visit not found' };
    await withTaskLabel(v);
    if (!v.jn_task_dirty && !force) return { ok: true, skipped: 'clean', id: v.jn_task_id };
    // Tell the people put on / taken off / cancelled (visitPush.js). Before the
    // JobNimbus work so a JN outage or the sync switch never holds a push back.
    await visitPush.onVisitSynced(v, { actorId });
    const settings = await loadScheduleSettings();
    const clear = async (extra) => {
      // Only clear if the row is still what we pushed.
      const again = await sbGet(`inspections?id=eq.${encodeURIComponent(id)}&select=${VISIT_TASK_SELECT}`);
      const cur = again && again[0];
      await withTaskLabel(cur);
      if (!cur || visitFingerprint(cur) !== visitFingerprint(v)) return false;
      const done = await sbPatch('inspections', `id=eq.${encodeURIComponent(id)}&updated_at=eq.${encodeURIComponent(cur.updated_at)}`,
        { jn_task_dirty: false, jn_task_synced_at: new Date().toISOString(), jn_task_error: null, jn_task_attempts: 0, ...(extra || {}) });
      return Array.isArray(done) && done.length > 0;
    };
    if (settings && settings.jn_sync_enabled === false) { await clear(); return { ok: true, skipped: 'disabled' }; }
    if (v.status === 'cancelled' && !v.jn_task_id) { await clear(); return { ok: true, skipped: 'cancelled-unsynced' }; }
    // A visit with no job (app: lib/schedule/noJob.ts, job_id AND jn_id null) has
    // nothing to mirror in JobNimbus: a clean skip, never an error the sweep
    // retries. One that HAD a job and lost it keeps no task either.
    if (isJoblessVisit(v)) {
      const old = v.jn_task_id && !String(v.jn_task_id).startsWith('dryrun') ? v.jn_task_id : null;
      if (old && !JN_TASKS_DRYRUN) await jnSendJson('PUT', `tasks/${encodeURIComponent(old)}`, { is_active: false }).catch(() => {});
      await clear(v.jn_task_id ? { jn_task_id: null } : {});
      return { ok: true, skipped: 'no-job' };
    }
    if (!v.jn_id) {
      await sbPatch('inspections', `id=eq.${encodeURIComponent(id)}`, { jn_task_error: 'Visit has no JobNimbus job id', jn_task_attempts: (v.jn_task_attempts || 0) + 1 }).catch(() => {});
      return { ok: false, error: 'Visit has no JobNimbus job id' };
    }

    const techIds = (v.assigned_to_ids || []).map(String);
    const techs = techIds.length
      ? (await sbGet(`profiles?id=in.(${techIds.map(encodeURIComponent).join(',')})&select=id,full_name,jn_user_id`)) || []
      : [];
    let tz = (settings && settings.default_timezone) || 'America/Denver';
    const locId = v.jobs && v.jobs.location_id;
    if (locId) {
      const loc = await sbGet(`locations?id=eq.${encodeURIComponent(locId)}&select=timezone`);
      if (loc && loc[0] && loc[0].timezone) tz = loc[0].timezone;
    }
    let types = [];
    try { types = await jnTaskTypeList(); } catch (e) { console.warn('[jn tasks] taskTypes lookup failed:', e.message); }
    const taskType = resolveTaskType(v.task_type, settings, types);
    const body = buildJnTaskBody(v, v.jobs, techs, settings, taskType, tz);

    if (JN_TASKS_DRYRUN) {
      console.log('[jn task dryrun]', v.jn_task_id ? `PUT tasks/${v.jn_task_id}` : 'POST tasks', JSON.stringify(body).slice(0, 400));
      await clear(v.jn_task_id ? {} : { jn_task_id: `dryrun-${id.slice(0, 8)}` });
      return { ok: true, dryrun: true, body };
    }

    const existing = v.jn_task_id && !String(v.jn_task_id).startsWith('dryrun') ? v.jn_task_id : null;
    let r, taskId = existing;
    if (existing) {
      r = await jnSendJson('PUT', `tasks/${encodeURIComponent(existing)}`, body);
      if (r.status === 404) { // task deleted in JN
        // A cancelled visit needs no task: forget the dead id and stop.
        if (v.status === 'cancelled') { await clear({ jn_task_id: null }); return { ok: true, skipped: 'cancelled-task-gone' }; }
        r = await jnSendJson('POST', 'tasks', body); taskId = null; // recreate
      }
    } else {
      r = await jnSendJson('POST', 'tasks', body);
    }
    if (!r.ok) {
      const msg = `JobNimbus responded ${r.status}${r.body && (r.body.message || r.body.error) ? ': ' + (r.body.message || r.body.error) : ''}`;
      console.warn('[jn task] failed', id, msg, r.text);
      await sbPatch('inspections', `id=eq.${encodeURIComponent(id)}`, { jn_task_error: msg.slice(0, 500), jn_task_attempts: (v.jn_task_attempts || 0) + 1 }).catch(() => {});
      return { ok: false, error: msg };
    }
    if (!taskId) {
      taskId = (r.body && (r.body.jnid || r.body.id)) || null;
      if (!taskId) {
        await sbPatch('inspections', `id=eq.${encodeURIComponent(id)}`, { jn_task_error: 'JobNimbus created the task but returned no id', jn_task_attempts: (v.jn_task_attempts || 0) + 1 }).catch(() => {});
        return { ok: false, error: 'no task id in JobNimbus response' };
      }
      // Claim the id; if another push won the race, deactivate our extra task.
      // A recreated task replaces the dead id it was read with. Claiming only
      // on `is.null` there never matched, so the visit stayed dirty and the
      // sweep made (and deactivated) a new JobNimbus task every minute.
      const was = existing ? `eq.${encodeURIComponent(existing)}` : 'is.null';
      const claimed = await sbPatch('inspections', `id=eq.${encodeURIComponent(id)}&jn_task_id=${was}`, { jn_task_id: taskId });
      if (!Array.isArray(claimed) || !claimed.length) {
        await jnSendJson('PUT', `tasks/${encodeURIComponent(taskId)}`, { is_active: false }).catch(() => {});
        return { ok: true, id: null, note: 'duplicate push discarded' };
      }
    }
    const cleared = await clear();
    return { ok: true, id: taskId, cleared };
  } catch (err) {
    console.error('[jn task] error', visitId, err.message);
    await sbPatch('inspections', `id=eq.${encodeURIComponent(id)}`, { jn_task_error: err.message.slice(0, 500) }).catch(() => {});
    return { ok: false, error: err.message };
  } finally {
    visitSyncLocks.delete(id);
  }
}

let jnTaskSweepRunning = false;
let lastJnTaskSweep = null;
async function sweepDirtyVisitTasks() {
  if (jnTaskSweepRunning) return lastJnTaskSweep;
  jnTaskSweepRunning = true;
  const out = { at: new Date().toISOString(), pushed: 0, failed: 0, skipped: 0 };
  try {
    const rows = await sbGet(`inspections?jn_task_dirty=eq.true&jn_task_attempts=lt.${JN_TASK_MAX_ATTEMPTS}&order=updated_at.asc&limit=25&select=id`);
    for (const row of rows || []) {
      const r = await syncVisitJnTask(row.id);
      if (r.ok && (r.id || r.dryrun)) out.pushed += 1;
      else if (r.ok) out.skipped += 1;
      else out.failed += 1;
    }
  } catch (err) {
    console.error('[jn task sweep] error', err.message);
    out.error = err.message;
  } finally {
    jnTaskSweepRunning = false;
    lastJnTaskSweep = out;
    if (out.pushed || out.failed) console.log('[jn task sweep]', JSON.stringify(out));
  }
  return out;
}
if (JN_TASKS_SWEEP && SUPABASE_SERVICE_KEY) {
  setTimeout(() => { sweepDirtyVisitTasks(); setInterval(sweepDirtyVisitTasks, JN_TASK_SWEEP_MS); }, 30 * 1000);
}

// Dispatcher (or an assigned tech) asks for an immediate push after a write.
async function visitSyncGuard(req, res) {
  const actor = await appActor(req);
  if (!actor) { res.status(403).json({ error: 'Profile not found' }); return null; }
  const visit = await loadVisit(String(req.params.id), 'id,assigned_to_ids');
  if (!visit) { res.status(404).json({ error: 'Visit not found' }); return null; }
  if (!['admin', 'owner'].includes(actor.role) && !isAssigned(visit, actor.id)) { res.status(403).json({ error: 'Not allowed' }); return null; }
  return actor;
}
app.post('/visits/:id/sync-jn-task', requireAuth, async (req, res) => {
  try {
    const actor = await visitSyncGuard(req, res);
    if (!actor) return;
    const out = await syncVisitJnTask(String(req.params.id), { actorId: actor.id });
    res.json({ ok: !!out.ok, jn: out });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});
app.post('/visits/:id/retry-jn-task', requireAuth, async (req, res) => {
  try {
    if (!(await visitSyncGuard(req, res))) return;
    const id = String(req.params.id);
    await sbPatch('inspections', `id=eq.${encodeURIComponent(id)}`, { jn_task_attempts: 0, jn_task_dirty: true }).catch(() => {});
    const out = await syncVisitJnTask(id, { force: true });
    res.json({ ok: !!out.ok, jn: out, error: out.ok ? undefined : out.error });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Admin: JN task types for the Settings → Scheduling mapping dropdowns.
app.get('/admin/schedule/jn-task-types', requireAuth, requireAdmin, async (req, res) => {
  try {
    const names = await jnTaskTypes(req.query.force === '1');
    res.json({ names, cached_at: new Date(jnTaskTypesCache.at).toISOString(), sample: jnTaskTypesCache.raw });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});
app.post('/admin/schedule/sync-now', requireAuth, requireStrictAdmin, async (req, res) => {
  try { res.json(await sweepDirtyVisitTasks()); } catch (err) { res.status(502).json({ error: err.message }); }
});
app.get('/admin/schedule/sync-status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const dirty = await sbGet('inspections?jn_task_dirty=eq.true&select=id,jn_task_attempts,jn_task_error,scheduled_date&order=updated_at.asc&limit=50');
    res.json({ dryrun: JN_TASKS_DRYRUN, redirect_job: JN_TASKS_REDIRECT_JOB || null, sweep: JN_TASKS_SWEEP, last_sweep: lastJnTaskSweep, dirty: dirty || [] });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Admin: link DryOps profiles to JobNimbus users by email (auth.users.email ↔
// /account/users). Body { force: true } re-links already-linked profiles.
app.post('/admin/profiles/backfill-jn-users', requireAuth, requireStrictAdmin, async (req, res) => {
  try {
    const force = !!(req.body && req.body.force);
    const authByEmail = new Map(); const emailById = new Map();
    for (let page = 1; page <= 20; page++) {
      const r = await gotrueAdmin('GET', `users?page=${page}&per_page=1000`);
      const list = (r.body && (r.body.users || r.body)) || [];
      if (!Array.isArray(list) || !list.length) break;
      for (const u of list) {
        const e = String(u.email || '').trim().toLowerCase();
        if (e) { authByEmail.set(e, u.id); emailById.set(String(u.id), e); }
      }
      if (list.length < 1000) break;
    }
    const jnUsers = await jnFetchAccountUsers();
    const jnByEmail = new Map();
    for (const [id, u] of jnUsers) {
      const e = String(u.email || '').trim().toLowerCase();
      if (!e || !u.active) continue;
      if (!jnByEmail.has(e)) jnByEmail.set(e, []);
      jnByEmail.get(e).push({ id, name: u.name });
    }
    const profiles = (await sbGet(`profiles?select=id,full_name,role,jn_user_id${force ? '' : '&jn_user_id=is.null'}`)) || [];
    const matched = [], unmatched = [], ambiguous = [];
    for (const p of profiles) {
      const email = emailById.get(String(p.id));
      const hits = email ? jnByEmail.get(email) || [] : [];
      if (hits.length === 1) {
        try {
          await sbPatch('profiles', `id=eq.${encodeURIComponent(p.id)}`, { jn_user_id: hits[0].id });
          matched.push({ id: p.id, name: p.full_name, email, jn_user_id: hits[0].id, jn_name: hits[0].name });
        } catch (e) { unmatched.push({ id: p.id, name: p.full_name, email, error: e.message }); }
      } else if (hits.length > 1) ambiguous.push({ id: p.id, name: p.full_name, email, candidates: hits });
      else unmatched.push({ id: p.id, name: p.full_name, email: email || null });
    }
    res.json({ ok: true, matched, unmatched, ambiguous, jn_users: jnUsers.size });
  } catch (err) {
    console.error('[backfill-jn-users]', err.message);
    res.status(502).json({ error: err.message });
  }
});
// Admin: manual link / unlink. Body { jn_user_id: "<id>" | null }.
app.post('/admin/profiles/:id/jn-user', requireAuth, requireStrictAdmin, async (req, res) => {
  try {
    const jnUserId = req.body && req.body.jn_user_id ? String(req.body.jn_user_id).trim() : null;
    if (jnUserId) {
      const users = await jnFetchAccountUsers();
      if (!users.has(jnUserId)) return res.status(400).json({ error: 'That JobNimbus user id does not exist on the account' });
    }
    const rows = await sbPatch('profiles', `id=eq.${encodeURIComponent(String(req.params.id))}`, { jn_user_id: jnUserId });
    if (!Array.isArray(rows) || !rows.length) return res.status(404).json({ error: 'Profile not found' });
    res.json({ ok: true, profile: { id: rows[0].id, jn_user_id: rows[0].jn_user_id } });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/referral/info', async (req, res) => {
  try {
    const ls = await leadSourceByToken(String(req.query.token || '').trim());
    if (!ls) return res.status(404).json({ error: 'This invite link is invalid or has expired.' });
    const locs = await sbGet(`locations?id=eq.${encodeURIComponent(String(ls.location_id))}&select=name`);
    return res.json({
      name: ls.name,
      phone: ls.phone,
      email: ls.email,
      source_type: ls.source_type,
      status: ls.status,
      has_account: !!ls.user_id,
      split_by_payer: ls.split_by_payer,
      referral_basis: ls.referral_basis, referral_rate: ls.referral_rate,
      ins_basis: ls.ins_basis, ins_rate: ls.ins_rate,
      oop_basis: ls.oop_basis, oop_rate: ls.oop_rate,
      percent_scope: ls.percent_scope,
      company_name: (ls.lead_source_companies && ls.lead_source_companies.name) || null,
      company_address: (ls.lead_source_companies && ls.lead_source_companies.address) || null,
      location_name: (locs && locs[0] && locs[0].name) || 'A restoration company',
    });
  } catch (err) {
    console.error('[referral info error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Lead source PORTAL ───────────────────────────────────────────────────────
// Partners get Supabase auth accounts with profiles.role='lead_source' — a
// role in NO RLS allow-list (plus a blanket restrictive deny policy), so they
// can read nothing via PostgREST. Everything below serves them via the service
// key, strictly scoped to their own lead_sources row.

function encField(plain, aad) {
  const key = LEAD_ENC_KEYS[LEAD_ENC_CURRENT];
  if (!key) throw new Error('encryption key not configured');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [LEAD_ENC_CURRENT, iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}
function decField(stored, aad) {
  const [v, iv, tag, ct] = String(stored).split(':');
  const key = LEAD_ENC_KEYS[v];
  if (!key) throw new Error(`unknown encryption key version ${v}`);
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

// ABA routing checksum: 3(d1+d4+d7) + 7(d2+d5+d8) + (d3+d6+d9) ≡ 0 (mod 10).
function isValidRouting(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length !== 9) return false;
  const n = d.split('').map(Number);
  return (3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) + (n[2] + n[5] + n[8])) % 10 === 0;
}

const W9_TAX_CLASSES = [
  'Individual/sole proprietor', 'C corporation', 'S corporation',
  'Partnership', 'Trust/estate', 'LLC', 'Other',
];

// requireAuth must run first. Positive-only 60s cache keyed by userId.
const LS_CACHE_TTL_MS = 60 * 1000;
const LS_CACHE_MAX = 500;
const leadSourceCache = new Map();
async function requireLeadSource(req, res, next) {
  const cached = leadSourceCache.get(req.userId);
  if (cached && cached.expiresAt > Date.now()) { req.leadSource = cached.row; return next(); }
  leadSourceCache.delete(req.userId);
  try {
    const rows = await sbGet(
      `lead_sources?user_id=eq.${req.userId}&status=eq.signed_up` +
      `&select=id,name,email,phone,location_id,company_id,source_type,split_by_payer,` +
      `referral_basis,referral_rate,ins_basis,ins_rate,oop_basis,oop_rate,percent_scope,` +
      `w9_legal_name,w9_business_name,w9_tax_class,w9_tin_type,w9_tin_last4,w9_certified_at`);
    const ls = rows && rows[0];
    if (!ls) return res.status(403).json({ error: 'Portal access required' });
    // Belt-and-braces: the profile must actually carry the portal role.
    const prof = await sbGet(`profiles?id=eq.${req.userId}&select=role`);
    if (!prof || !prof[0] || prof[0].role !== 'lead_source') {
      return res.status(403).json({ error: 'Portal access required' });
    }
    if (leadSourceCache.size >= LS_CACHE_MAX) {
      leadSourceCache.delete(leadSourceCache.keys().next().value);
    }
    leadSourceCache.set(req.userId, { row: ls, expiresAt: Date.now() + LS_CACHE_TTL_MS });
    req.leadSource = ls;
    next();
  } catch (err) {
    console.error('[lead-source auth error]', err.message);
    res.status(502).json({ error: 'Verification failed' });
  }
}

async function sbAdmin(method, path, body, prefer) {
  const r = await fetch(`${SUPABASE_URL}${path}`, {
    method,
    headers: {
      apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const j = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, body: j };
}

// Full signup: contact + W-9 + bank + password → provisions the account.
// Public, invite-token-gated. Old signed-up rows without an account can also
// complete this (their token was never nulled).
app.post('/portal/signup', async (req, res) => {
  const b = req.body || {};
  if (!LEAD_ENC_KEYS[LEAD_ENC_CURRENT]) {
    return res.status(503).json({ error: 'Portal signup is not configured yet (encryption key missing).' });
  }
  try {
    const ls = await leadSourceByToken(String(b.token || '').trim());
    if (!ls) return res.status(404).json({ error: 'This invite link is invalid or has expired.' });
    const linked = await sbGet(`lead_sources?id=eq.${ls.id}&select=user_id`);
    if (linked && linked[0] && linked[0].user_id) {
      return res.status(409).json({ error: 'This invite already has an account — log in instead.' });
    }

    // Contact
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const email = String(b.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'A valid email is required (it becomes your login).' });
    const rawPhone = String(b.phone || '').trim();
    const phone = rawPhone ? toE164(rawPhone) : null;
    if (rawPhone && !phone) return res.status(400).json({ error: 'Invalid phone number' });

    // W-9
    const w9 = b.w9 || {};
    const legalName = String(w9.legal_name || '').trim();
    const taxClass = String(w9.tax_class || '').trim();
    const w9Address = String(w9.address || '').trim();
    const tinType = w9.tin_type === 'ein' ? 'ein' : 'ssn';
    const tin = String(w9.tin || '').replace(/\D/g, '');
    const signature = String(w9.signature || '').trim();
    if (!legalName) return res.status(400).json({ error: 'W-9: legal name is required' });
    if (!W9_TAX_CLASSES.includes(taxClass)) return res.status(400).json({ error: 'W-9: pick a federal tax classification' });
    if (!w9Address) return res.status(400).json({ error: 'W-9: address is required' });
    if (tin.length !== 9) return res.status(400).json({ error: `W-9: ${tinType === 'ein' ? 'EIN' : 'SSN'} must be 9 digits` });
    if (!signature) return res.status(400).json({ error: 'W-9: type your name to sign' });
    if (!w9.certified) return res.status(400).json({ error: 'W-9: the certification must be accepted' });

    // Bank
    const bank = b.bank || {};
    const routing = String(bank.routing || '').replace(/\D/g, '');
    const account = String(bank.account || '').replace(/\D/g, '');
    const acctType = bank.account_type === 'savings' ? 'savings' : 'checking';
    const bankName = String(bank.bank_name || '').trim() || null;
    // Bank details are optional (owner 2026-12-02): the signup no longer asks for
    // them while partners are paid through Airbase. Sent ones are still checked.
    const hasBank = !!(routing || account);
    if (hasBank && !isValidRouting(routing)) return res.status(400).json({ error: 'Bank: routing number is not a valid 9-digit ABA number' });
    if (hasBank && (account.length < 4 || account.length > 17)) return res.status(400).json({ error: 'Bank: account number must be 4–17 digits' });

    // Password
    const password = String(b.password || '');
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

    // 1) Create the auth user (handle_new_user auto-creates a technician profile).
    const created = await sbAdmin('POST', '/auth/v1/admin/users', {
      email, password, email_confirm: true, user_metadata: { full_name: name },
    });
    if (!created.ok) {
      const msg = (created.body && (created.body.msg || created.body.message || created.body.error_description)) || '';
      if (created.status === 422 || /already/i.test(msg)) {
        return res.status(409).json({ error: 'An account with this email already exists — log in instead.' });
      }
      return res.status(502).json({ error: msg || 'Account creation failed' });
    }
    const uid = created.body && created.body.id;
    const rollback = async () => {
      await sbAdmin('DELETE', `/auth/v1/admin/users/${uid}`).catch(() => {});
      await sbAdmin('DELETE', `/rest/v1/lead_source_secure?lead_source_id=eq.${ls.id}`).catch(() => {});
      leadSourceCache.delete(uid);
    };

    // 2) Force the portal role + zero locations, then VERIFY it landed.
    const prof = await sbAdmin('POST', '/rest/v1/profiles?on_conflict=id', {
      id: uid, full_name: name, role: 'lead_source',
      location_id: null, location_name: null, location_ids: [], location_names: [],
    }, 'resolution=merge-duplicates,return=representation');
    const landedRole = prof.ok && Array.isArray(prof.body) && prof.body[0] && prof.body[0].role;
    if (landedRole !== 'lead_source') {
      console.error('[portal signup] role verification failed', prof.status, JSON.stringify(prof.body || {}).slice(0, 200));
      await rollback();
      return res.status(502).json({ error: 'Account provisioning failed — nothing was created, please try again.' });
    }

    // 3) Encrypted secrets.
    const sec = await sbAdmin('POST', '/rest/v1/lead_source_secure?on_conflict=lead_source_id', {
      lead_source_id: ls.id,
      tin_enc: encField(tin, `${ls.id}:tin`),
      ...(hasBank ? {
        bank_routing_enc: encField(routing, `${ls.id}:bank_routing`),
        bank_account_enc: encField(account, `${ls.id}:bank_account`),
        bank_account_last4: account.slice(-4),
        bank_account_type: acctType,
        bank_name: bankName,
      } : {}),
      updated_at: new Date().toISOString(),
    }, 'resolution=merge-duplicates,return=minimal');
    if (!sec.ok) {
      console.error('[portal signup] secure upsert failed', sec.status);
      await rollback();
      return res.status(502).json({ error: 'Account provisioning failed — nothing was created, please try again.' });
    }

    // 4) Commit: link the account, store W-9 metadata, spend the token.
    const now = new Date().toISOString();
    const fin = await sbAdmin('PATCH', `/rest/v1/lead_sources?id=eq.${ls.id}`, {
      name, phone, email,
      user_id: uid, invite_token: null,
      status: 'signed_up', signed_up_at: ls.status === 'signed_up' ? undefined : now,
      w9_legal_name: legalName,
      w9_business_name: String(w9.business_name || '').trim() || null,
      w9_tax_class: taxClass,
      w9_address: w9Address,
      w9_tin_type: tinType,
      w9_tin_last4: tin.slice(-4),
      w9_signature: signature,
      w9_certified_at: now,
      updated_at: now,
    }, 'return=minimal');
    if (!fin.ok) {
      console.error('[portal signup] lead_sources link failed', fin.status);
      await rollback();
      return res.status(502).json({ error: 'Account provisioning failed — nothing was created, please try again.' });
    }

    return res.status(200).json({ ok: true, email });
  } catch (err) {
    console.error('[portal signup error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Simplified job status for partners — no internal stage taxonomy leaks.
function partnerJobStatus(stage) {
  if (stage === 'Lost') return 'Lost';
  if (stage === 'Completed') return 'Complete';
  return 'In progress';
}

app.get('/portal/me', requireAuth, requireLeadSource, async (req, res) => {
  try {
    const ls = req.leadSource;
    const [locs, cos, secs] = await Promise.all([
      sbGet(`locations?id=eq.${encodeURIComponent(String(ls.location_id))}&select=name`),
      ls.company_id ? sbGet(`lead_source_companies?id=eq.${ls.company_id}&select=name`) : Promise.resolve([]),
      sbGet(`lead_source_secure?lead_source_id=eq.${ls.id}&select=bank_name,bank_account_type,bank_account_last4`),
    ]);
    const sec = (secs && secs[0]) || null;
    res.json({
      name: ls.name, email: ls.email, phone: ls.phone,
      source_type: ls.source_type,
      company_name: (cos && cos[0] && cos[0].name) || null,
      location_name: (locs && locs[0] && locs[0].name) || 'A restoration company',
      split_by_payer: ls.split_by_payer,
      referral_basis: ls.referral_basis, referral_rate: ls.referral_rate,
      ins_basis: ls.ins_basis, ins_rate: ls.ins_rate,
      oop_basis: ls.oop_basis, oop_rate: ls.oop_rate,
      percent_scope: ls.percent_scope,
      w9: ls.w9_certified_at ? {
        legal_name: ls.w9_legal_name, tax_class: ls.w9_tax_class,
        tin_type: ls.w9_tin_type, tin_last4: ls.w9_tin_last4,
        certified_at: ls.w9_certified_at,
      } : null,
      bank: sec && sec.bank_account_last4 ? {
        bank_name: sec.bank_name, account_type: sec.bank_account_type,
        account_last4: sec.bank_account_last4,
      } : null,
    });
  } catch (err) {
    console.error('[portal me error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.get('/portal/leads', requireAuth, requireLeadSource, async (req, res) => {
  try {
    const ls = req.leadSource;
    const [picked, payouts, partners] = await Promise.all([
      sbGet(`jobs?lead_source_id=eq.${ls.id}&select=id,client_name,created_at,date_start,stage&order=created_at.desc&limit=200`),
      sbGet(`lead_source_payouts?lead_source_id=eq.${ls.id}&select=job_id,amount,status,paid_at`),
      ls.company_id ? sbGet(`lead_sources?company_id=eq.${ls.company_id}&select=id,company_id`) : Promise.resolve([]),
    ]);
    // The source's only partner also gets the source's jobs nobody pinned to a
    // partner (leadSourceModel.solePartnerId), at the partner's own location.
    let jobs = picked || [];
    if (ls.company_id && ls.location_id && solePartnerId(partners, ls.company_id) === ls.id) {
      const onSource = await sbGet(
        `jobs?lead_source_company_id=eq.${ls.company_id}&lead_source_id=is.null&location_id=eq.${encodeURIComponent(ls.location_id)}` +
        `&select=id,client_name,created_at,date_start,stage&order=created_at.desc&limit=200`);
      const seen = new Set(jobs.map(j => j.id));
      jobs = jobs.concat((onSource || []).filter(j => !seen.has(j.id)))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 200);
    }
    const payoutByJob = new Map();
    for (const p of payouts || []) if (p.job_id) payoutByJob.set(p.job_id, p);
    res.json({
      leads: (jobs || []).map(j => {
        const p = payoutByJob.get(j.id);
        return {
          id: j.id,
          client_name: j.client_name,
          date: j.date_start || j.created_at,
          status: partnerJobStatus(j.stage),
          payout: p ? { amount: Number(p.amount), status: p.status, paid_at: p.paid_at } : null,
        };
      }),
    });
  } catch (err) {
    console.error('[portal leads error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.get('/portal/payouts', requireAuth, requireLeadSource, async (req, res) => {
  try {
    const rows = await sbGet(
      `lead_source_payouts?lead_source_id=eq.${req.leadSource.id}` +
      `&select=id,amount,status,paid_at,note,created_at,jobs(client_name)&order=created_at.desc&limit=500`);
    res.json({
      payouts: (rows || []).map(p => ({
        id: p.id, amount: Number(p.amount), status: p.status, paid_at: p.paid_at,
        note: p.note, created_at: p.created_at,
        client_name: (p.jobs && p.jobs.client_name) || null,
      })),
    });
  } catch (err) {
    console.error('[portal payouts error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.post('/portal/bank', requireAuth, requireLeadSource, async (req, res) => {
  if (!LEAD_ENC_KEYS[LEAD_ENC_CURRENT]) return res.status(503).json({ error: 'Not configured' });
  const b = req.body || {};
  const routing = String(b.routing || '').replace(/\D/g, '');
  const account = String(b.account || '').replace(/\D/g, '');
  const acctType = b.account_type === 'savings' ? 'savings' : 'checking';
  const bankName = String(b.bank_name || '').trim() || null;
  if (!isValidRouting(routing)) return res.status(400).json({ error: 'Routing number is not a valid 9-digit ABA number' });
  if (account.length < 4 || account.length > 17) return res.status(400).json({ error: 'Account number must be 4–17 digits' });
  try {
    const lsId = req.leadSource.id;
    const r = await sbAdmin('POST', '/rest/v1/lead_source_secure?on_conflict=lead_source_id', {
      lead_source_id: lsId,
      bank_routing_enc: encField(routing, `${lsId}:bank_routing`),
      bank_account_enc: encField(account, `${lsId}:bank_account`),
      bank_account_last4: account.slice(-4),
      bank_account_type: acctType,
      bank_name: bankName,
      updated_at: new Date().toISOString(),
    }, 'resolution=merge-duplicates,return=minimal');
    if (!r.ok) return res.status(502).json({ error: 'Could not save bank details' });
    res.json({ ok: true, bank: { bank_name: bankName, account_type: acctType, account_last4: account.slice(-4) } });
  } catch (err) {
    console.error('[portal bank error]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Owner-side reveal for manual ACH entry. Admin: any; owner: own locations only.
// Every reveal is audited. Values are returned once and never logged.
app.post('/admin/lead-sources/bank-reveal', requireAuth, requireAdmin, async (req, res) => {
  const id = String((req.body || {}).lead_source_id || '');
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid lead source id' });
  try {
    const lsRows = await sbGet(`lead_sources?id=eq.${id}&select=id,location_id`);
    const ls = lsRows && lsRows[0];
    if (!ls) return res.status(404).json({ error: 'Lead source not found' });
    const prof = await sbGet(`profiles?id=eq.${req.userId}&select=role,location_id,location_ids`);
    const p = prof && prof[0];
    if (p && p.role === 'owner') {
      const mine = (p.location_ids && p.location_ids.length ? p.location_ids : [p.location_id]).filter(Boolean);
      if (!mine.includes(ls.location_id)) return res.status(403).json({ error: 'Not your location' });
    }
    const secs = await sbGet(`lead_source_secure?lead_source_id=eq.${id}&select=bank_routing_enc,bank_account_enc,bank_name,bank_account_type`);
    const sec = secs && secs[0];
    if (!sec || !sec.bank_routing_enc || !sec.bank_account_enc) {
      return res.status(404).json({ error: 'No bank details on file' });
    }
    await sbAdmin('POST', '/rest/v1/bank_reveal_audit', {
      lead_source_id: id, revealed_by: req.userId,
    }, 'return=minimal');
    res.json({
      routing_number: decField(sec.bank_routing_enc, `${id}:bank_routing`),
      account_number: decField(sec.bank_account_enc, `${id}:bank_account`),
      bank_name: sec.bank_name, account_type: sec.bank_account_type,
    });
  } catch (err) {
    console.error('[bank reveal error]', err.message);
    res.status(502).json({ error: 'Reveal failed' });
  }
});

// Address autocomplete, proxied so the Maps credentials stay server-side.
// Used by the app's address fields (e.g. new lead-source company). Same
// admin/owner gating as the rest of /admin. Apple Maps first when configured
// (place_id "geo:<lat>,<lng>" when Apple already knows the coordinates, else
// "apple:<b64 completionUrl>" resolved by /places/details); then Google
// (requires the "Places API" on the GOOGLE_MAPS_KEY project); then Photon.
async function placesAutocomplete(req, res) {
  const q = String(req.query.q || '').trim();
  if (q.length < 3) return res.json({ predictions: [] });
  if (!GOOGLE_MAPS_KEY && !apple.configured()) return res.json({ predictions: [], error: 'Maps key not configured' });
  if (apple.configured()) {
    const predictions = await apple.autocomplete(q, { bias: biasFromQuery(req.query), limit: 5 });
    if (predictions.length < 3) {
      // Thin result: top up from the keyless chain (Photon + Census) so partial
      // text still gets suggestions. Same synthetic geo: ids as the fallback path.
      const seen = new Set(predictions.map(p => p.description.toLowerCase()));
      const alt = await freeSuggest(q, 5, biasFromQuery(req.query)).catch(() => []);
      for (const a of alt) {
        if (predictions.length >= 5 || seen.has(a.formatted.toLowerCase())) continue;
        seen.add(a.formatted.toLowerCase());
        geoCacheSet(`details:geo:${a.lat},${a.lng}`, a);
        predictions.push({ description: a.formatted, place_id: `geo:${a.lat},${a.lng}` });
      }
    }
    if (predictions.length) return res.json({ predictions });
    if (!GOOGLE_MAPS_KEY) return res.json({ predictions: [] });
  }
  try {
    const params = new URLSearchParams({
      input: q.slice(0, 200),
      key: GOOGLE_MAPS_KEY,
      types: String(req.query.types || '') === 'geocode' ? 'geocode' : 'address',
      components: 'country:us',
    });
    // Session token groups the keystrokes of one lookup for Google's billing.
    const session = String(req.query.session || '').slice(0, 64);
    if (session) params.set('sessiontoken', session);
    const r = await fetch(`https://maps.googleapis.com/maps/api/place/autocomplete/json?${params}`);
    const d = await r.json().catch(() => null);
    if (d && d.status === 'OK' && d.predictions && d.predictions.length) {
      return res.json({
        predictions: d.predictions.slice(0, 5).map(p => ({
          description: p.description,
          place_id: p.place_id,
        })),
      });
    }
    if (d && d.status !== 'ZERO_RESULTS') console.warn('[places autocomplete] status', d && d.status, (d && d.error_message) || '');
    // Photon fallback. The synthetic "geo:<lat>,<lng>" place_id carries the
    // coordinates so the app needs no details round-trip.
    const alt = await freeSuggest(q, 5, biasFromQuery(req.query));
    for (const a of alt) geoCacheSet(`details:geo:${a.lat},${a.lng}`, a);
    return res.json({
      predictions: alt.map(a => ({ description: a.formatted, place_id: `geo:${a.lat},${a.lng}` })),
    });
  } catch (err) {
    console.error('[places autocomplete error]', err.message);
    return res.json({ predictions: [] });
  }
}

// Apple first (its geocode has the postcode its autocomplete leaves out), then the keyless chain.
async function zipLookup(q) {
  const hits = apple.configured() ? await apple.geocode(q) : [];
  return hits.some((h) => h.zip) ? hits : freeSuggest(q, 3);
}

// Place Details for a picked autocomplete suggestion — returns the address
// broken into components so the app can fill street/city/state/zip fields.
// Passing the same session token as the autocomplete calls closes the billing
// session (Google charges per session, not per keystroke, when tokens match).
async function placesDetails(req, res) {
  const placeId = String(req.query.place_id || '').trim();
  const geo = /^geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(placeId);
  if (geo) {
    const seeded = geoCacheGet(`details:${placeId}`) || {};
    const cached = await fillZip(seeded, zipLookup);
    if (cached !== seeded) geoCacheSet(`details:${placeId}`, cached);
    return res.json({ street: cached.street || '', city: cached.city || '', state: cached.state || '', zip: cached.zip || '',
      formatted: cached.formatted || '', lat: Number(geo[1]), lng: Number(geo[2]) });
  }
  if (placeId.startsWith('apple:')) {
    // Apple autocomplete row without coordinates → follow its completionUrl.
    const p = await fillZip(await apple.resolveCompletion(placeId), zipLookup);
    if (!p) return res.json({});
    return res.json({ street: p.street || '', city: p.city || '', state: p.state || '', zip: p.zip || '',
      formatted: p.formatted || '', lat: p.lat, lng: p.lng });
  }
  if (!placeId || !GOOGLE_MAPS_KEY) return res.json({});
  try {
    const params = new URLSearchParams({
      place_id: placeId,
      key: GOOGLE_MAPS_KEY,
      fields: 'address_component,formatted_address,geometry',
    });
    const session = String(req.query.session || '').slice(0, 64);
    if (session) params.set('sessiontoken', session);
    const r = await fetch(`https://maps.googleapis.com/maps/api/place/details/json?${params}`);
    const d = await r.json().catch(() => null);
    if (!d || d.status !== 'OK') {
      console.warn('[places details] status', d && d.status, (d && d.error_message) || '');
      return res.json({});
    }
    const comps = (d.result && d.result.address_components) || [];
    const comp = (type, short) => {
      const c = comps.find(c => c.types.includes(type));
      return c ? (short ? c.short_name : c.long_name) : '';
    };
    return res.json({
      street: [comp('street_number'), comp('route')].filter(Boolean).join(' '),
      city: comp('locality') || comp('sublocality') || comp('postal_town'),
      state: comp('administrative_area_level_1', true),
      zip: comp('postal_code'),
      formatted: d.result.formatted_address || '',
      lat: d.result.geometry && d.result.geometry.location ? d.result.geometry.location.lat : null,
      lng: d.result.geometry && d.result.geometry.location ? d.result.geometry.location.lng : null,
    });
  } catch (err) {
    console.error('[places details error]', err.message);
    return res.json({});
  }
}

// Forward geocode for any signed-in user — the Route Planner needs coordinates
// for technician start addresses and for jobs that were never geocoded.
//
// Returns the best match as top-level lat/lng/formatted plus up to five
// candidate `results`, so the app can offer them as suggestions when the
// Places API is unavailable on this key.
async function geocodeRoute(req, res) {
  const address = String(req.query.address || '').trim();
  if (address.length < 3) return res.json({ results: [] });
  if (!GOOGLE_MAPS_KEY && !apple.configured()) return res.json({ results: [], error: 'Maps key not configured' });
  try {
    let results = [];
    if (apple.configured()) {
      results = (await apple.geocode(address)).map(x => ({ formatted: x.formatted, lat: x.lat, lng: x.lng }));
    }
    if (!results.length && GOOGLE_MAPS_KEY) {
      const params = new URLSearchParams({ address: address.slice(0, 300), key: GOOGLE_MAPS_KEY, components: 'country:US' });
      const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?${params}`);
      const d = await r.json().catch(() => null);
      if (d && d.status === 'OK') {
        results = (d.results || []).slice(0, 5).map(x => ({
          formatted: x.formatted_address || '',
          lat: x.geometry && x.geometry.location ? x.geometry.location.lat : null,
          lng: x.geometry && x.geometry.location ? x.geometry.location.lng : null,
        })).filter(x => typeof x.lat === 'number' && typeof x.lng === 'number');
      } else if (d && d.status !== 'ZERO_RESULTS') {
        console.warn('[geocode] status', d && d.status, (d && d.error_message) || '');
      }
    }
    if (!results.length) {
      const best = await freeGeocode(address);
      results = dedupeGeo([best ? [best] : [], await photonSearch(address, 5)], 5);
    }
    const best = results[0];
    return res.json(best ? { lat: best.lat, lng: best.lng, formatted: best.formatted, results } : { results });
  } catch (err) {
    console.error('[geocode error]', err.message);
    return res.json({ results: [] });
  }
}

// Admin/owner routes (kept for the existing lead-source address fields).
app.get('/admin/places/autocomplete', requireAuth, requireAdmin, placesAutocomplete);
app.get('/admin/places/details', requireAuth, requireAdmin, placesDetails);

// Any signed-in user: technicians and dispatchers plan routes too. Same
// handlers, same server-side key — only the role gate differs.
app.get('/places/autocomplete', requireAuth, placesAutocomplete);
app.get('/places/details', requireAuth, placesDetails);
app.get('/geocode', requireAuth, geocodeRoute);

// ── Apple Maps extras: drive times, static map snapshots, provider status ────
// Which map providers this deployment can use (app decides whether to ask for
// ETAs / snapshots or stick to its own heuristics and Street View).
app.get('/maps/status', requireAuth, (req, res) => {
  res.json({ apple: apple.configured(), google: !!GOOGLE_MAPS_KEY });
});

// Chained drive-time legs for a planned route (Route Planner / tech day page).
//   ?origin=lat,lng&stops=lat,lng|lat,lng|…(≤25)[&depart=ISO][&service=25]
// Leg i runs from stop i-1 (or the origin) to stop i. With `depart`, each leg's
// departureDate is advanced by the previous legs' drive seconds plus `service`
// minutes on site (so the legs run sequentially — traffic depends on when you
// leave); without it legs are independent and run 4 at a time. Responds
//   { provider: 'apple', legs: [{ seconds, staticSeconds, meters } | null] }
// or { provider: null, legs: [] } when Apple Maps is not configured, so the
// app falls back to its speed heuristic.
app.get('/routes/etas', requireAuth, async (req, res) => {
  const origin = parseLatLng(req.query.origin);
  const stops = String(req.query.stops || '').split('|').map(parseLatLng).filter(Boolean).slice(0, 25);
  if (!origin || !stops.length) return res.status(400).json({ error: 'origin=lat,lng and stops=lat,lng|… required' });
  if (!apple.configured()) return res.json({ provider: null, legs: [] });
  const serviceMin = Math.max(0, Math.min(240, Number(req.query.service) || 25));
  const departMs = req.query.depart ? new Date(String(req.query.depart)).getTime() : NaN;
  const chained = Number.isFinite(departMs);
  const points = [origin, ...stops];
  const legs = new Array(stops.length).fill(null);
  try {
    if (chained) {
      let clock = departMs;
      for (let i = 0; i < stops.length; i++) {
        const [eta] = await apple.etas({ origin: points[i], destinations: [points[i + 1]], departureDate: new Date(clock).toISOString() });
        legs[i] = eta ? { seconds: eta.seconds, staticSeconds: eta.staticSeconds, meters: eta.meters } : null;
        clock += ((eta ? eta.seconds : 0) + serviceMin * 60) * 1000;
      }
    } else {
      const CONCURRENCY = 4;
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, stops.length) }, async () => {
        while (next < stops.length) {
          const i = next++;
          const [eta] = await apple.etas({ origin: points[i], destinations: [points[i + 1]] });
          legs[i] = eta ? { seconds: eta.seconds, staticSeconds: eta.staticSeconds, meters: eta.meters } : null;
        }
      }));
    }
  } catch (err) {
    console.error('[routes/etas]', err.message);
  }
  res.json({ provider: 'apple', legs });
});

// Road geometry for a route: one Apple /v1/directions leg per hop.
//   ?origin=lat,lng&stops=lat,lng|…(≤25)[&depart=ISO]
//   → { provider: 'apple', legs: [{ seconds, meters, hasTolls, path: [[lat, lng], …] } | null] }
// Leg i is origin/stop i-1 → stop i. Legs are independent (no ETA chaining —
// geometry barely changes with departure), fetched 4 at a time; `depart` is
// passed through as given. Each path is capped at PATH_MAX_POINTS points.
// { provider: null, legs: [] } when Apple is not configured.
app.get('/routes/path', requireAuth, async (req, res) => {
  const origin = parseLatLng(req.query.origin);
  const stops = String(req.query.stops || '').split('|').map(parseLatLng).filter(Boolean).slice(0, 25);
  if (!origin || !stops.length) return res.status(400).json({ error: 'origin=lat,lng and stops=lat,lng|… required' });
  if (!apple.configured()) return res.json({ provider: null, legs: [] });
  const departMs = req.query.depart ? new Date(String(req.query.depart)).getTime() : NaN;
  const departureDate = Number.isFinite(departMs) ? String(req.query.depart) : undefined;
  const points = [origin, ...stops];
  const legs = new Array(stops.length).fill(null);
  try {
    const CONCURRENCY = 4;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, stops.length) }, async () => {
      while (next < stops.length) {
        const i = next++;
        const leg = await apple.directions({ origin: points[i], destination: points[i + 1], departureDate });
        if (!leg) continue;
        const path = Array.isArray(leg.path) && leg.path.length > PATH_MAX_POINTS
          ? simplifyPath(leg.path, { tolerance: 0, maxPoints: PATH_MAX_POINTS })
          : (leg.path || []);
        legs[i] = { seconds: leg.seconds, meters: leg.meters, hasTolls: !!leg.hasTolls, path };
      }
    }));
  } catch (err) {
    console.error('[routes/path]', err.message);
  }
  res.json({ provider: 'apple', legs });
});

// Signed Apple Web Snapshot URL for a job pin (static map image, 1 h expiry).
//   ?lat=&lng=[&w=600&h=300&zoom=16] → { url } or { url: null } when not configured.
app.get('/maps/snapshot-url', requireAuth, (req, res) => {
  const p = parseLatLng({ lat: req.query.lat, lng: req.query.lng });
  if (!p) return res.status(400).json({ error: 'lat and lng required' });
  if (!apple.configured()) return res.json({ url: null });
  res.json({ url: apple.snapshotUrl({ lat: p.lat, lng: p.lng, w: req.query.w, h: req.query.h, zoom: req.query.zoom }) });
});

// MapKit JS token for the app's web map (My Day route preview). Bound to the
// caller's Origin; { configured:false } lets the client fall back to Leaflet.
app.get('/maps/mapkit-token', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!apple.configured()) return res.json({ configured: false, token: null });
  const origin = req.get('origin') || '';
  const token = apple.mapkitToken(origin);
  if (!token) return res.status(403).json({ configured: true, token: null, error: 'Origin not allowed' });
  res.json({ configured: true, token, expiresIn: 1800 });
});

// Diagnostic: fetch the snapshot server-side for each signing variant so we
// can read Apple's status/message (browsers hide it behind CORS / <img>).
app.get('/maps/snapshot-check', requireAuth, requireAdmin, async (req, res) => {
  if (!apple.configured()) return res.json({ configured: false, variants: [] });
  const lat = Number(req.query.lat) || 33.0670151;
  const lng = Number(req.query.lng) || -96.8723196;
  const variants = [];
  for (const sig of ['ieee-p1363', 'der']) {
    for (const noExpires of [false, true]) {
      for (const noAnnotations of [false, true]) {
        for (const noScale of [false, true]) {
          variants.push({ sig, noExpires, noAnnotations, noScale });
        }
      }
    }
  }
  const out = [];
  for (const v of variants) {
    const url = apple.snapshotUrl({ lat, lng, ...v });
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
      const ct = r.headers.get('content-type') || '';
      const body = ct.includes('image') ? `(image ${r.headers.get('content-length') || '?'} bytes)` : (await r.text()).slice(0, 300);
      out.push({ ...v, status: r.status, contentType: ct, body });
    } catch (err) {
      out.push({ ...v, error: err.message });
    }
  }
  res.json({ configured: true, envSig: process.env.APPLE_MAPS_SNAPSHOT_SIG || null, variants: out });
});

// ── JobNimbus photo report (Work Complete → PDF → job Files) ─────────────────
// A JobNimbus automation fires POST /webhooks/jobnimbus/photo-report?token=…
// whenever a job's status changes to Work Complete. We then:
//   1. pull the job, its primary contact, and every image file on the job;
//   2. render a "<Record Type> Photo Report" PDF — brand logo + claim/contact
//      header (matches the manual report layout), photos oldest-first, two
//      per row (no captions, per owner);
//   3. upload the PDF(s) back onto the job's JN Files (related=[job jnid] —
//      JN's /files POST wants related as an ARRAY OF JNID STRINGS, not
//      {id,type} objects; the object form errors "invalid document").
// Reports must be small: the owner wants every PDF under 10MB and ideally
// under 5MB (2026-10-07), while burned-in camera timestamps stay readable.
// Photos are recompressed with sharp (mozjpeg) down a quality ladder — the
// first rung that fits the whole report in PHOTO_REPORT_TARGET_PDF_BYTES
// wins; if even the floor rung can't, the report splits into "Part N of M"
// documents at PHOTO_REPORT_MAX_PDF_BYTES. The floor (900px, q50) was
// verified by eye: a typical camera-app timestamp (~2.5% of frame height)
// is still crisp at 3× zoom; 800px starts to ring.
// Re-fires are deliberate: every Work Complete transition uploads a fresh
// report (owner decision 2026-08-25) — date-stamped filenames disambiguate.
const PDFDocument = require('pdfkit');
const sharp = require('sharp');

const PHOTO_REPORT_TARGET_PDF_BYTES = 5 * 1024 * 1024;   // ideal: whole report in one ≤5MB file
const PHOTO_REPORT_MAX_PDF_BYTES = 9.85 * 1024 * 1024;  // hard cap per part on the calibrated estimate (~1% conservative) → real PDFs ≤9.8MB
// Safety cap on photos per report. JN /files pages at ≤500 per request, so
// jnListJobImages walks `from=` pages until short; this only bounds memory
// (masters ≈200KB each → ~200MB at the cap). A 617-photo job (2026-10-13)
// used to be silently truncated to the first page of 200.
const PHOTO_REPORT_MAX_PHOTOS = 1000;
const PHOTO_REPORT_PAGE = 500;
// Longest-side px + JPEG quality, best first. Each rung is ~15–25% smaller
// than the one above (measured on real 12MP photos: ~85 / 70 / 55 / 49 KB).
// Walked until the whole report fits PHOTO_REPORT_TARGET_PDF_BYTES.
const PHOTO_REPORT_LADDER = [
  { px: 1100, quality: 62 },
  { px: 1000, quality: 58 },
  { px: 900, quality: 54 },
  { px: 900, quality: 50 }, // quality floor — timestamps crisp at 3× zoom
];
// Squeeze rungs (owner 2026-10-13: keep every photo in ONE document, even
// for 600-photo jobs). Only walked when the quality floor still exceeds the
// per-file cap. Full chroma (4:4:4) is what keeps a yellow/orange camera
// timestamp readable this small — 4:2:0 turns it to mush below ~700px — and
// costs only ~15% bytes. Measured: ~44 / 34 / 26 / 21 / 19 / 16 KB per photo.
// 450px q52 is the legibility floor; past it the report splits instead.
const PHOTO_REPORT_SQUEEZE = [
  { px: 800, quality: 50, chroma: '4:4:4' },
  { px: 700, quality: 48, chroma: '4:4:4' },
  { px: 600, quality: 48, chroma: '4:4:4' },
  { px: 500, quality: 55, chroma: '4:4:4' },
  { px: 500, quality: 48, chroma: '4:4:4' },
  { px: 450, quality: 52, chroma: '4:4:4' }, // last resort (~16KB): stamp still readable, just
];
// Masters are decoded once at the top rung's size and kept as high-quality
// JPEGs (~250KB each, ≤50MB for a 200-photo job) so lower rungs re-encode
// from memory instead of re-downloading from JobNimbus.
const PHOTO_REPORT_MASTER = { px: PHOTO_REPORT_LADDER[0].px, quality: 90 };

// Franchise name before the territory suffix — port of the app's
// lib/logos.ts brandOf(); keep the two in sync.
function brandOfLocationName(name) {
  let n = String(name || '').trim();
  const cutters = [' of ', ' - ', ' – ', ' ('];
  let idx = -1;
  for (const c of cutters) {
    const i = n.indexOf(c);
    if (i > 0 && (idx === -1 || i < idx)) idx = i;
  }
  if (idx > 0) n = n.slice(0, idx);
  return n.replace(/,?\s+(LLC\.?|Inc\.?)$/i, '').replace(/[,.]+$/, '').trim();
}

// Logo bytes for the job's location: per-location logo_url wins, then the
// brand pack's full → light → icon variants (mirrors lib/logos.ts
// resolveLogo). Normalized to PNG so pdfkit can embed any source format.
async function photoReportLogoForJob(jobJnId) {
  try {
    if (!SUPABASE_SERVICE_KEY) return null;
    const jobs = await sbSelect('jobs', `jn_id=eq.${encodeURIComponent(jobJnId)}&select=location_id&limit=1`);
    const locId = jobs && jobs[0] && jobs[0].location_id;
    if (!locId) return null;
    const locs = await sbSelect('locations', `id=eq.${locId}&select=name,logo_url&limit=1`);
    const loc = locs && locs[0];
    if (!loc) return null;
    const url = await locationLogoUrl(loc);
    if (!url) return null;
    return await logoPngFromUrl(url);
  } catch (err) {
    console.warn('[photo-report] logo unavailable:', err.message);
    return null;
  }
}
// Public logo URL for a {name, logo_url} location: per-location logo first,
// then the brand pack's full → light → icon variant. Shared with the WIP pages.
async function locationLogoUrl(loc) {
  if (!loc) return null;
  if (loc.logo_url) return loc.logo_url;
  const rows = await sbSelect('brand_logos', `brand=eq.${encodeURIComponent(brandOfLocationName(loc.name || ''))}&select=variant,url`);
  const by = Object.fromEntries((rows || []).map(r => [r.variant, r.url]));
  return by.full || by.light || by.icon || null;
}
// Logo bytes normalized to PNG so pdfkit can embed any source format.
async function logoPngFromUrl(url) {
  const r = await fetch(url);
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  return await sharp(buf).resize({ width: 400, withoutEnlargement: true }).png().toBuffer();
}

async function jnGetJobFull(jnid) {
  const r = await fetch(`${JN_BASE}/jobs/${encodeURIComponent(jnid)}`, {
    headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
  });
  if (!r.ok) throw new Error(`JN /jobs/${jnid} ${r.status}`);
  return r.json();
}

async function jnGetContactFull(contactId) {
  const r = await fetch(`${JN_BASE}/contacts/${encodeURIComponent(contactId)}`, {
    headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
  });
  if (!r.ok) return null;
  return r.json();
}

// Every file on the job, oldest first, each with an `is_image` flag — the same
// listing files.tsx and jnCountFilesForJob use. `imagesOnly` keeps just the
// photos (the photo report); jobFiles.js lists everything for the Files tab.
async function jnListJobFiles(jobJnId, { imagesOnly = false } = {}) {
  const seen = new Set();
  const files = [];
  let total = 0;
  for (let from = 0; from < PHOTO_REPORT_MAX_PHOTOS * 4; from += PHOTO_REPORT_PAGE) {
    const r = await fetch(`${JN_BASE}/files?size=${PHOTO_REPORT_PAGE}&from=${from}&related=${encodeURIComponent(jobJnId)}`, {
      headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`JN /files related=${jobJnId} from=${from} ${r.status}`);
    const page = (((await r.json()) || {}).files || []);
    total += page.length;
    let fresh = 0;
    for (const f of page) {
      const id = f.jnid || f.id;
      if (!id || seen.has(id)) continue; // dedupe: JN pages can overlap when files land mid-walk
      seen.add(id);
      fresh++;
      const img = !!isJnImage(f);
      if (img || !imagesOnly) files.push(Object.assign(f, { is_image: img }));
    }
    // Short page = done. A page with nothing new = `from` not honored; stop
    // rather than re-reading the same page to the bound.
    if (page.length < PHOTO_REPORT_PAGE || !fresh) break;
  }
  files.sort((a, b) => (a.date_created || 0) - (b.date_created || 0));
  return Object.assign(files, { total });
}

// Every image file on the job, oldest first (the photo report; capped).
async function jnListJobImages(jobJnId) {
  const files = await jnListJobFiles(jobJnId, { imagesOnly: true });
  const total = files.total;
  console.log('[photo-report]', jobJnId, `${files.length} images of ${total} files`);
  if (files.length > PHOTO_REPORT_MAX_PHOTOS) {
    console.warn('[photo-report]', jobJnId, `truncating ${files.length} images to the ${PHOTO_REPORT_MAX_PHOTOS} oldest`);
    files.length = PHOTO_REPORT_MAX_PHOTOS;
  }
  return files;
}

async function jnDownloadFile(fileJnId) {
  const r = await fetch(`${JN_BASE}/files/${encodeURIComponent(fileJnId)}`, {
    headers: { Authorization: `bearer ${JN_TOKEN}` },
  });
  if (!r.ok) throw new Error(`JN file ${fileJnId} ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

async function jnUploadFile(jobJnId, filename, buf, description) {
  const r = await fetch(`${JN_BASE}/files`, {
    method: 'POST',
    headers: { Authorization: `bearer ${JN_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ data: buf.toString('base64'), filename, description, related: [jobJnId] }),
  });
  if (!r.ok) throw new Error(`JN files upload ${r.status} ${(await r.text()).slice(0, 200)}`);
  return ((await r.json()) || {}).jnid || null;
}

// "6/12/2026 3:02 PM CST" — Central time like the manual report template.
function fmtCentral(unixSecs) {
  if (!unixSecs) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', month: 'numeric', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short',
  }).format(new Date(unixSecs * 1000)).replace(',', '');
}

// One report document. Header (logo | claim/date/rep | name+address), centered
// title, then a 3-column photo grid: 4 rows on the title page, 5 per page
// after (owner 2026-10-13: more photos per page; was 2-up, 4 per page). No
// captions under photos (owner request 2026-08-25).
function renderPhotoReportPdf(header, photos) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 36, autoFirstPage: false });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const M = 36, PAGE_W = 612, PAGE_H = 792, W = PAGE_W - 2 * M;
    const COLS = 3, GAP = 15, COL_W = (W - GAP * (COLS - 1)) / COLS; // 170pt
    const IMG_H = 128, ROW_H = IMG_H + 10; // 4:3 cell; no captions (owner request 2026-08-25)

    const INK = '#1a1a1a', MUTED = '#6b7076', RULE = '#d8dadd';

    doc.addPage();
    // Top band: logo left, customer identity right-aligned.
    if (header.logoBuf) { try { doc.image(header.logoBuf, M, 40, { fit: [150, 58] }); } catch (e) { /* bad logo bytes — render without */ } }
    doc.font('Helvetica-Bold').fontSize(12).fillColor(INK)
      .text(header.name || '', 306, 44, { width: 270, align: 'right' });
    doc.font('Helvetica').fontSize(9).fillColor(MUTED);
    let ry = 60;
    if (header.addr1) { doc.text(header.addr1, 306, ry, { width: 270, align: 'right' }); ry += 13; }
    if (header.addr2) doc.text(header.addr2, 306, ry, { width: 270, align: 'right' });

    // Info band: label/value columns between two hairline rules.
    doc.moveTo(M, 114).lineTo(PAGE_W - M, 114).lineWidth(0.7).strokeColor(RULE).stroke();
    const fields = [
      ['CLAIM NUMBER', header.claim],
      ['INSURANCE', header.insurer],
      ['DATE CONTACTED', header.dateContacted],
      ['SALES REP', header.salesRep],
    ].filter(([, v]) => v);
    if (fields.length) {
      const colW = W / fields.length;
      fields.forEach(([label, value], i) => {
        const x = M + i * colW;
        doc.font('Helvetica-Bold').fontSize(6.5).fillColor(MUTED)
          .text(label, x, 124, { width: colW - 10, characterSpacing: 0.8 });
        doc.font('Helvetica').fontSize(9.5).fillColor(INK)
          .text(String(value), x, 135, { width: colW - 10 });
      });
    }
    doc.moveTo(M, 156).lineTo(PAGE_W - M, 156).lineWidth(0.7).strokeColor(RULE).stroke();

    doc.font('Helvetica-Bold').fontSize(14).fillColor(INK)
      .text(header.title, M, 174, { width: W, align: 'center', characterSpacing: 0.3 });

    let y = 200;
    for (let i = 0; i < photos.length; i += COLS) {
      if (y + IMG_H > PAGE_H - M) { doc.addPage(); y = 40; }
      photos.slice(i, i + COLS).forEach((p, k) => {
        const x = M + k * (COL_W + GAP);
        try {
          doc.image(p.buf, x, y, { fit: [COL_W, IMG_H], align: 'center', valign: 'center' });
        } catch (e) {
          doc.font('Helvetica').fontSize(8).text(`[photo failed to embed: ${p.caption}]`, x, y, { width: COL_W });
        }
      });
      y += ROW_H;
    }
    doc.end();
  });
}

// Re-encode every master at one ladder rung (mozjpeg, 4:2:0). Bounded
// concurrency so a 200-photo job doesn't fan out 200 libvips jobs at once.
async function encodePhotosAtRung(masters, { px, quality, chroma = '4:2:0' }) {
  const out = new Array(masters.length);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (;;) {
      const i = next++;
      if (i >= masters.length) break;
      const buf = await sharp(masters[i].buf)
        .resize({ width: px, height: px, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality, mozjpeg: true, chromaSubsampling: chroma }).toBuffer();
      out[i] = { buf, caption: masters[i].caption };
    }
  }));
  return out;
}

// Full pipeline for one job. dryrun writes PDFs to os.tmpdir() instead of
// uploading (hit the webhook with ?dryrun=1&force=1 to preview a job).
async function generatePhotoReport(jobJnId, { dryrun = false } = {}) {
  // DryOps photos not in JobNimbus yet go up first, so the report has them (photoSync.js).
  // Never blocks the report: a failure here is logged and the report is built from what is there.
  if (PHOTO_JN_SYNC && !dryrun) {
    try {
      const sent = await photoSync.flushJobByJnId(jobJnId);
      if (sent && (sent.uploaded || sent.failed)) console.log('[photo-report]', jobJnId, `sent ${sent.uploaded} DryOps photos to JobNimbus first${sent.failed ? `, ${sent.failed} failed` : ''}`);
    } catch (e) { console.warn('[photo-report]', jobJnId, 'DryOps photo flush failed:', e.message); }
  }
  const job = await jnGetJobFull(jobJnId);
  const contact = job && job.primary && job.primary.id ? await jnGetContactFull(job.primary.id) : null;
  const name = [contact && contact.first_name, contact && contact.last_name].filter(Boolean).join(' ')
    || (contact && contact.display_name) || (job && job.display_name) || 'Unknown';

  const files = await jnListJobImages(jobJnId);
  if (!files.length) { console.log('[photo-report]', jobJnId, 'has no photos — skipping'); return { photos: 0, uploaded: [] }; }

  const logoBuf = await photoReportLogoForJob(jobJnId);

  // Download + decode to an in-memory master with a small worker pool; slot
  // by index so the oldest-first order survives concurrency.
  const masters = new Array(files.length).fill(null);
  let next = 0, failed = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (;;) {
      const i = next++;
      if (i >= files.length) break;
      const f = files[i];
      try {
        const raw = await jnDownloadFile(f.jnid || f.id);
        const buf = await sharp(raw).rotate()
          .resize({ width: PHOTO_REPORT_MASTER.px, height: PHOTO_REPORT_MASTER.px, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: PHOTO_REPORT_MASTER.quality, mozjpeg: true }).toBuffer();
        masters[i] = { buf, caption: f.filename || f.name || `photo-${i + 1}.jpg` };
      } catch (err) {
        failed++;
        if (failed <= 3) console.warn('[photo-report] photo skipped', f.jnid || f.id, err.message);
      }
    }
  }));
  const kept = masters.filter(Boolean);
  if (!kept.length) throw new Error(`all ${files.length} photo downloads failed`);

  // Size estimate = compressed bytes + per-image object overhead + fixed
  // header allowance. Calibrated 2026-10-13 by regressing real pdfkit output
  // (JPEGs embed byte-for-byte): ~240B of objects per image, ~2KB base +
  // logo; the constants below keep a margin so the estimate stays ABOVE the
  // real size. (The old 1.5KB/image + 90KB wasted ~1MB on a 600-photo job.)
  const baseBytes = 20 * 1024 + (logoBuf ? logoBuf.length : 0);
  const PER_IMAGE = 400;
  const estimate = list => baseBytes + list.reduce((n, p) => n + p.buf.length + PER_IMAGE, 0);

  // Walk the quality ladder: stop at the first rung whose whole report fits
  // the ideal single-file target. If even the quality floor exceeds the
  // per-file cap, keep squeezing (smaller, full-chroma rungs) until the
  // whole report fits ONE file; only past the legibility floor does the
  // report split into parts.
  let photos = null, rung = null;
  for (const r of PHOTO_REPORT_LADDER) {
    rung = r;
    photos = await encodePhotosAtRung(kept, r);
    if (estimate(photos) <= PHOTO_REPORT_TARGET_PDF_BYTES) break;
  }
  if (estimate(photos) > PHOTO_REPORT_MAX_PDF_BYTES) {
    for (const r of PHOTO_REPORT_SQUEEZE) {
      rung = r;
      photos = await encodePhotosAtRung(kept, r);
      if (estimate(photos) <= PHOTO_REPORT_MAX_PDF_BYTES) break;
    }
  }

  // Split into parts, each filled right up to the hard cap (owner 2026-10-07:
  // on a split, max out each file at 10MB rather than balancing parts).
  const total = estimate(photos);
  const groups = [];
  let cur = [], bytes = baseBytes;
  for (const p of photos) {
    const add = p.buf.length + PER_IMAGE;
    if (cur.length && bytes + add > PHOTO_REPORT_MAX_PDF_BYTES) { groups.push(cur); cur = []; bytes = baseBytes; }
    cur.push(p);
    bytes += add;
  }
  if (cur.length) groups.push(cur);
  console.log('[photo-report]', jobJnId, `${photos.length} photos @ ${rung.px}px q${rung.quality} → est ${(total / 1048576).toFixed(1)}MB in ${groups.length} part(s)`);

  const rt = (job && job.record_type_name) || 'Job';
  const header = {
    logoBuf,
    claim: (job && job.cf_string_2) || '',
    insurer: ((job && job.cf_string_9) || '').trim(), // insurance provider (JN_FIELD_MAP: insurer → cf_string_9)
    dateContacted: fmtCentral((contact && contact.date_created) || (job && job.date_created)),
    salesRep: (job && job.sales_rep_name) || '',
    name,
    addr1: (job && job.address_line1) || '',
    addr2: [job && job.city, job && job.state_text].filter(Boolean).join(', '),
  };
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const safeName = name.replace(/[\\/:*?"<>|]+/g, ' ').trim();

  const uploaded = [];
  for (let g = 0; g < groups.length; g++) {
    const part = groups.length > 1 ? ` - Part ${g + 1} of ${groups.length}` : '';
    const pdf = await renderPhotoReportPdf({ ...header, title: `${rt} Photo Report${part.replace(' - ', ' — ')}` }, groups[g]);
    const filename = `Photo Report - ${safeName} - ${today}${part}.pdf`;
    if (dryrun) {
      const p = path.join(require('os').tmpdir(), filename);
      require('fs').writeFileSync(p, pdf);
      uploaded.push({ file: p, bytes: pdf.length });
    } else {
      const jnid = await jnUploadFile(jobJnId, filename, pdf, `Auto-generated ${rt.toLowerCase()} photo report (${groups[g].length} photos)`);
      uploaded.push({ jnid, filename, bytes: pdf.length });
    }
  }
  return { photos: photos.length, failed, parts: groups.length, rung: `${rung.px}px q${rung.quality}`, uploaded };
}

// Work Complete → the owner reviews the scope sheet before it goes to the
// estimator: flag the job (Dashboard "Scope sheet to review") and alert the
// location's Telegram / Slack channels subscribed to `scope_review`.
async function flagScopeReview(jobJnId) {
  const rows = await sbGet(`jobs?jn_id=eq.${encodeURIComponent(jobJnId)}&select=id,name,client_name,address,location_id,record_type`);
  const job = rows && rows[0];
  if (!job || job.record_type !== 'Mitigation') return;
  await sbPatch('jobs', `id=eq.${encodeURIComponent(job.id)}`, { scope_review_requested_at: new Date().toISOString() });
  const { notifyChannels } = require('./notify');
  const appUrl = (process.env.WEB_APP_URL || 'https://dryops.app').replace(/\/$/, '');
  await notifyChannels({
    sbGet, events: ['scope_review'], locationId: job.location_id,
    msg: { lines: [{ b: `📐 Scope sheet to review · ${job.name || job.client_name || jobJnId}` }, job.address ? { label: 'Address', value: job.address, prefix: '📍 ' } : '', 'Work Complete — generate and review the Xactimate scope sheet before it goes to the estimator.'].filter((l) => l !== ''), buttons: [{ text: 'Open in DryOps', url: `${appUrl}/jobs/${job.id}` }, { text: 'Open in JobNimbus', url: `https://app.jobnimbus.com/job/${encodeURIComponent(jobJnId)}` }] },
    log: (...a) => console.warn('[scope-review notify]', ...a),
  });
}

// The URL for the JobNimbus automation (status = Work Complete → webhook):
//   https://dryops-server-production.up.railway.app/webhooks/jobnimbus/photo-report?token=<JN_WEBHOOK_TOKEN>
// Extras for manual runs: &force=1 skips the status guard, &dryrun=1 writes
// the PDFs to the server's tmp dir (and responds synchronously) instead of
// uploading to JobNimbus.
app.post('/webhooks/jobnimbus/photo-report', async (req, res) => {
  if (!webhookTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const rec = unwrapRecord(req.body) || {};
  const jnid = rec.jnid || rec.id || req.query.jnid;
  if (!jnid) {
    console.warn('[photo-report] webhook without jnid; keys=', Object.keys(rec).slice(0, 30).join(','));
    return res.status(400).json({ error: 'no job jnid in payload' });
  }
  const status = String(rec.status_name || '');
  if (req.query.force !== '1' && !/work\s*complete/i.test(status)) {
    console.log('[photo-report] ignoring status', JSON.stringify(status), 'for', jnid);
    return res.json({ ok: true, skipped: `status ${status || '(none)'}` });
  }
  console.log('[photo-report] queued for', jnid, 'status=', status || '(forced)');
  flagScopeReview(String(jnid)).catch((e) => console.warn('[scope-review] flag failed', e.message));
  if (req.query.dryrun === '1') {
    try { return res.json({ ok: true, dryrun: true, ...(await generatePhotoReport(String(jnid), { dryrun: true })) }); }
    catch (err) { console.error('[photo-report] dryrun failed:', err.message); return res.status(500).json({ error: err.message }); }
  }
  res.status(202).json({ ok: true, queued: true });
  generatePhotoReport(String(jnid)).then(
    r => console.log('[photo-report]', jnid, 'done —', r.photos, 'photos →', r.parts, 'part(s)', r.uploaded.map(u => `${(u.bytes / 1048576).toFixed(1)}MB`).join(', ')),
    err => console.error('[photo-report]', jnid, 'failed:', err.message),
  );
});

// ── Supplemental storage billing ─────────────────────────────────────────────
// Replaces the Zapier/JN-automation flow that billed each in-storage Contents
// job on its own rolling anniversary ("1 month after most recent invoice").
// Instead, on the 1st of every month (America/Denver) this creates one DRAFT
// supplemental storage invoice per eligible job, billing that calendar month.
// Office staff review/send the drafts in JobNimbus as before.
//
// Eligible = record type in SUPP_RECORD_TYPES (default Contents), AND
// ("In Storage?" cf_boolean_1 is true OR status is "In storage"), AND status
// not in SUPP_EXCLUDED_STATUSES. Jobs missing "Supplemental Price"
// (cf_double_1) still get a draft — a $0 PLACEHOLDER marked for the office to
// price before sending. NOTE (measured 2026-08): ~1,185 jobs carried a stale In-Storage flag
// while only ~150/month were actually billed under the anniversary system —
// review the dryrun report and clean up flags BEFORE setting SUPP_BILLING_LIVE.
//
// Dedupe (both directions, so reruns/restarts are safe and manual invoices are
// respected): a job is skipped for a month if it already has EITHER an invoice
// with our external_id (supp-<jobJnid>-<YYYY-MM>) OR any single-line invoice
// whose one item is the offsite-storage product with date_invoice inside that
// month. Runs are logged to supplemental_billing_runs in Supabase.
//
// Env: SUPP_BILLING_LIVE=true enables real invoice creation (otherwise the
// monthly run is a dryrun that only logs+records what it WOULD create);
// SUPP_BILLING_DAY (default 1), SUPP_RECORD_TYPES / SUPP_EXCLUDED_STATUSES
// (comma-separated overrides).
const SUPP_BILLING_LIVE = process.env.SUPP_BILLING_LIVE === 'true';
const SUPP_BILLING_DAY = Math.max(1, Math.min(28, parseInt(process.env.SUPP_BILLING_DAY || '1', 10) || 1));
// The per-job rule (record types, excluded statuses, ignored status dates and
// the decision itself) lives in suppEligibility.js so the job page's Storage
// billing section (storage.js) gives the same answer as the monthly run.
const {
  suppEligibility, SUPP_RECORD_TYPES, SUPP_EXCLUDED_STATUSES,
} = require('./suppEligibility');
// The JN catalog product used by every existing storage invoice (verified
// 2026-08-25: all supplemental invoices since July use this item + template).
const SUPP_STORAGE_ITEM_JNID = 'mestzfhuma6y3nosvqj9ctt';
const SUPP_STORAGE_ITEM_NAME = 'Contents - Offsite Content Storage';
const SUPP_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

function denverNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Denver', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parseInt(parts.find(p => p.type === t)?.value, 10);
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour') };
}

// Paginated JN pull with an ES filter (fields-slimmed). Caps at the ES
// from+size window (10k) — far above the in-storage population (~1.2k).
async function jnFetchFiltered(path, filterObj, fields) {
  const filter = encodeURIComponent(JSON.stringify(filterObj));
  const out = [];
  for (let from = 0; from + 500 <= 10000; from += 500) {
    const r = await fetch(`${JN_BASE}${path}?size=500&from=${from}&filter=${filter}&fields=${fields}`, {
      headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`JN ${path} ${r.status}`);
    const data = await r.json();
    const page = data?.results ?? [];
    out.push(...page);
    if (page.length < 500 || out.length >= (data?.count ?? 0)) break;
  }
  return out;
}

async function suppFetchEligible() {
  const fields = 'jnid,name,number,status_name,record_type_name,cf_boolean_1,cf_double_1,cf_long_1,is_active,is_archived,date_status_change,sales_rep,sales_rep_name,location';
  const [flagged, inStatus] = await Promise.all([
    jnFetchFiltered('/jobs', { must: [{ term: { cf_boolean_1: true } }] }, fields),
    jnFetchFiltered('/jobs', { must: [{ term: { status_name: 'In storage' } }] }, fields),
  ]);
  const byId = new Map();
  for (const j of [...flagged, ...inStatus]) if (j && j.jnid) byId.set(j.jnid, j);
  const eligible = [], noPrice = [];
  for (const j of byId.values()) {
    // suppEligibility.js holds the rule (active, record type, In Storage flag
    // or status, excluded statuses, ignored status-change dates).
    const verdict = suppEligibility(j);
    if (!verdict.eligible) continue;
    // No price set → still billed, as a $0 PLACEHOLDER draft (owner decision
    // 2026-08-26): the empty draft lands in the office's invoice queue where
    // they set the real amount before sending, instead of the job silently
    // storing for free.
    if (verdict.placeholder) noPrice.push({ ...j, placeholder: true });
    else eligible.push(j);
  }
  return { eligible, noPrice };
}

function suppItemHasStorage(items) {
  return (items || []).some(it => it && (it.jnid === SUPP_STORAGE_ITEM_JNID || /offsite content storage/i.test(it.name || '')));
}

// Does this invoice look like a monthly supplemental? Offices now bill via
// Xactimate (owner, 2026-08-26), so a manual supplemental is a ONE-LINE invoice
// that either carries the storage catalog item or simply totals the job's
// Supplemental Price. Matching only the storage item would miss Xactimate-style
// one-liners and double-bill a month an office already invoiced by hand.
// (A price change between months can still evade the total-match — the office
// sees both drafts and deletes one; acceptable residual risk.)
function suppLooksLikeSupplemental(inv, suppPrice) {
  const items = inv.items || [];
  if (items.length !== 1) return false;
  if (suppItemHasStorage(items)) return true;
  return suppPrice > 0 && Math.abs((Number(inv.total) || 0) - suppPrice) < 0.01;
}

// Build the draft-invoice payload, mirroring the shape of the invoices offices
// create today. quantity×price shows per-vault pricing when it divides cleanly.
function suppInvoicePayload(job, fullJob, monthKey, monthLabel, monthStartSecs) {
  const placeholder = !(Number(job.cf_double_1) > 0);
  const total = placeholder ? 0 : Math.round(Number(job.cf_double_1) * 100) / 100;
  const vaults = Number(job.cf_long_1) || 0;
  let quantity = 1, price = total;
  if (!placeholder && vaults >= 1) {
    const per = Math.round((total / vaults) * 100) / 100;
    if (Math.round(per * vaults * 100) / 100 === total) { quantity = vaults; price = per; }
  }
  const related = [];
  const contact = (Array.isArray(fullJob?.related) ? fullJob.related : []).find(r => r && r.type === 'contact' && r.id);
  if (contact) related.push({ id: contact.id });
  related.push({ id: job.jnid });
  const payload = {
    related,
    status: 1, // Draft — office reviews and sends, as with the old flow
    date_invoice: monthStartSecs,
    date_due: monthStartSecs,
    external_id: `supp-${job.jnid}-${monthKey}`,
    internal_note: placeholder
      ? `${monthLabel} Storage — $0 PLACEHOLDER: set Supplemental Price on the job, then update this invoice (auto-created by DryOps)`
      : `${monthLabel} Storage${vaults ? ` x ${vaults} vault${vaults === 1 ? '' : 's'}` : ''} (auto-created by DryOps)`,
    sections: [{ index: 0, name: 'CONTENTS', description: '', showGroupTotal: true, group: 0 }],
    items: [{
      jnid: SUPP_STORAGE_ITEM_JNID,
      name: SUPP_STORAGE_ITEM_NAME,
      uom: 'Items',
      item_type: 'material',
      description: `Storage of Insured Contents:\n\nRelocate and store contents in climate-controlled, secure facility.\n\nMonth of: ${monthLabel}`
        + (placeholder ? '\n\n** PLACEHOLDER — Supplemental Price is not set on this job. Enter the storage amount before sending. **' : ''),
      quantity,
      price,
      cost: 0,
      amount: total,
    }],
  };
  if (fullJob?.location?.id !== undefined) payload.location = { id: fullJob.location.id };
  return payload;
}

// Inserts here go through the one sbInsert above (returns the inserted row).
// A second `function sbInsert` used to live here with Prefer: return=minimal;
// being later in the file it replaced the first, so every caller got
// undefined back and "Log an inspection now" failed after creating the visit.

// After a live run, email each sales rep the list of their jobs that just got
// supplemental drafts (via the existing DryOps outbound email — sendEmail /
// EMAIL_FROM). Set SUPP_NOTIFY_REPS=false to disable.
const SUPP_NOTIFY_REPS = process.env.SUPP_NOTIFY_REPS !== 'false';
// Per-location recipient overrides — for locations whose jobs only carry
// deactivated sales reps, so the tally can't route (owner 2026-08-26):
// American Packout of Seattle → Antonio Salazar's new (Prime) account; the
// other three orphaned locations → Ethan. Format "jnLocationId:email,…";
// setting the env var REPLACES these defaults.
const SUPP_NOTIFY_OVERRIDES = new Map(
  (process.env.SUPP_NOTIFY_OVERRIDES ||
    '33:antonio@primepackouts.com,273:ethan@americanpackout.com,114:ethan@americanpackout.com,233:ethan@americanpackout.com')
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(pair => { const i = pair.indexOf(':'); return [pair.slice(0, i).trim(), pair.slice(i + 1).trim()]; })
    .filter(([k, v]) => k && v));
const SUPP_JOB_INVOICES_URL = (jnid) => `https://app.jobnimbus.com/job/${jnid}/payments-and-invoices`;

// Per-location recipient overrides from Supabase (edited on the admin
// dashboard). A DB row REPLACES the auto-resolved reps for that location and
// takes precedence over the SUPP_NOTIFY_OVERRIDES env fallback. On a Supabase
// failure a notify run degrades to env-only instead of dying.
async function loadSuppEmailOverrides() {
  try {
    const rows = await sbGet('supp_email_overrides?select=jn_location_id,email') || [];
    return new Map(rows.map(r => [String(r.jn_location_id), String(r.email || '').trim()]).filter(([, e]) => e));
  } catch (err) {
    console.error('[supp-billing] override load failed, using env map:', err.message);
    return new Map();
  }
}

// Per-location rep tally over a pool of jobs (locId → Map(repId → count)).
function suppRepTally(pool) {
  const tally = new Map();
  for (const j of pool || []) {
    const locId = (j.location && j.location.id != null) ? j.location.id : null;
    if (locId == null || !j.sales_rep) continue;
    if (!tally.has(locId)) tally.set(locId, new Map());
    const t = tally.get(locId);
    t.set(j.sales_rep, (t.get(j.sales_rep) || 0) + 1);
  }
  return tally;
}

// Recipients for a location (owner 2026-08-26: ALL assigned reps, not just the
// dominant one): every ACTIVE rep with an email who appears as sales_rep on
// the location's in-storage jobs, plus the env override address if configured.
// A DB override (dashboard-edited, passed as `dbOverrides`) REPLACES all of
// that — owner decision 2026-09-22: what you set on the dashboard is exactly
// who gets the email. Fallback when nothing matches: the most common rep of
// any kind, so the email at least goes to whatever address is on file.
function suppResolveRecipients(locId, jobs, repTally, users, dbOverrides) {
  const dbEmail = dbOverrides && locId != null ? dbOverrides.get(String(locId)) : null;
  if (dbEmail) return [{ name: 'location override', email: dbEmail }];
  const ids = new Set();
  const t = locId != null ? repTally.get(locId) : null;
  if (t) for (const id of t.keys()) ids.add(id);
  for (const j of jobs) if (j.sales_rep) ids.add(j.sales_rep);
  const seen = new Set();
  const recipients = [];
  for (const id of ids) {
    const u = users.get(id);
    if (u && u.active && u.email && !seen.has(u.email.toLowerCase())) {
      seen.add(u.email.toLowerCase());
      recipients.push({ name: u.name, email: u.email });
    }
  }
  const override = locId != null ? SUPP_NOTIFY_OVERRIDES.get(String(locId)) : null;
  if (override && !seen.has(override.toLowerCase())) {
    seen.add(override.toLowerCase());
    recipients.push({ name: 'location override', email: override });
  }
  if (!recipients.length) {
    const ranked = t ? [...t.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id) : [];
    const anyId = ranked[0] || jobs.map(j => j.sales_rep).filter(Boolean)[0] || null;
    const u = anyId ? users.get(anyId) : null;
    if (u && u.email) recipients.push({ name: u.name, email: u.email });
  }
  return recipients;
}

// jn_location_id → display name from the DryOps locations table (best-effort).
async function suppLocationNames(locIds) {
  const names = new Map();
  try {
    const ids = [...new Set((locIds || []).filter(id => id != null))];
    if (ids.length) {
      const rows = await sbGet(`locations?jn_location_id=in.(${ids.join(',')})&select=jn_location_id,name`) || [];
      for (const r of rows) if (!names.has(r.jn_location_id)) names.set(r.jn_location_id, r.name);
    }
  } catch (err) { console.warn('[supp-billing] location name lookup failed:', err.message); }
  return names;
}

async function jnFetchAccountUsers() {
  // /account/users ignores size/from and always returns the full user list
  // (verified 2026-08-26: every query shape returns all ~1,700 users) — one
  // call, no pagination loop.
  const users = new Map();
  const r = await fetch(`${JN_BASE}/account/users`, {
    headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
  });
  if (!r.ok) throw new Error(`JN /account/users ${r.status}`);
  for (const u of (await r.json())?.users ?? []) {
    users.set(u.id, { email: (u.email || '').trim(), name: `${u.first_name || ''} ${u.last_name || ''}`.trim(), active: u.is_active !== false });
  }
  return users;
}

// One review email per LOCATION (owner 2026-08-26): all of a location's
// drafted jobs go to the location's dominant sales rep — the rep most often
// assigned across the location's in-storage jobs (tallied over the whole
// eligible pool for a stable majority, not just this run's drafts).
// Returns a summary array that goes into the run report.
async function suppNotifyReps(created, monthLabel, eligiblePool) {
  const results = [];
  let users;
  try { users = await jnFetchAccountUsers(); }
  catch (err) { console.error('[supp-billing] user lookup for notifications failed:', err.message); return [{ ok: false, error: err.message }]; }
  // dashboard-edited per-location recipients — replace semantics
  const dbOverrides = await loadSuppEmailOverrides();

  const repTally = suppRepTally(eligiblePool);
  const locNames = await suppLocationNames(created.map(c => c.location_id));

  const byLoc = new Map();
  for (const c of created) {
    const key = c.location_id != null ? c.location_id : 'none';
    if (!byLoc.has(key)) byLoc.set(key, []);
    byLoc.get(key).push(c);
  }
  for (const [locId, jobs] of byLoc) {
    const locName = locId !== 'none' ? (locNames.get(locId) || `location ${locId}`) : 'unassigned location';
    const recipients = suppResolveRecipients(locId === 'none' ? null : locId, jobs, repTally, users, dbOverrides);
    if (!recipients.length) {
      results.push({ location: locName, recipients: [], jobs: jobs.length, ok: false, error: 'no rep email on file' });
      console.warn(`[supp-billing] no rep email for ${locName} — ${jobs.length} job(s) unnotified`);
      continue;
    }
    const rows = jobs.map(j => `<tr>
      <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0"><a href="${SUPP_JOB_INVOICES_URL(j.jnid)}" style="color:#12617D;font-weight:600">${escapeHtml(j.name)}</a> <span style="color:#64748b">#${escapeHtml(String(j.number || ''))}</span></td>
      <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;text-align:right;white-space:nowrap">${j.placeholder ? '<strong style="color:#9A6210">$0 — set price</strong>' : '$' + Number(j.total).toLocaleString('en-US')}</td>
    </tr>`).join('');
    const locTotal = jobs.reduce((s, j) => s + (Number(j.total) || 0), 0);
    const totalRow = `<tr>
      <td style="padding:8px 10px;border-top:2px solid #cbd5e1;font-weight:700">Total (${jobs.length} draft${jobs.length === 1 ? '' : 's'})</td>
      <td style="padding:8px 10px;border-top:2px solid #cbd5e1;text-align:right;white-space:nowrap;font-weight:700">$${Math.round(locTotal).toLocaleString('en-US')}</td>
    </tr>`;
    const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1e293b">
  <h2 style="margin:0 0 8px">Supplemental storage drafts — ${escapeHtml(monthLabel)}</h2>
  <p style="line-height:1.5;color:#64748b;margin:0 0 12px">${escapeHtml(locName)}</p>
  <p style="line-height:1.5">Draft supplemental storage invoices were created for ${jobs.length} job${jobs.length === 1 ? '' : 's'} at this location. Review each draft and send it to insurance. If a job is no longer in storage, turn its In&nbsp;Storage? flag off and tag <strong>@contentscollections</strong> in a note on the job to have the draft deleted (most users can't delete drafts).</p>
  <table style="border-collapse:collapse;width:100%">${rows}${totalRow}</table>
  <p style="line-height:1.5;color:#64748b;font-size:13px;margin-top:16px">Sent automatically by DryOps supplemental billing.</p>
</div>`;
    // subject is plain text — no HTML escaping
    const sent = await sendEmail(recipients.map(r => r.email), `Supplemental storage drafts to review — ${locName} — ${monthLabel} (${jobs.length} job${jobs.length === 1 ? '' : 's'})`, html);
    results.push({ location: locName, recipients: recipients.map(r => `${r.name} <${r.email}>`), jobs: jobs.length, ok: sent.ok, ...(sent.ok ? {} : { error: sent.error }) });
    console.log(`[supp-billing] notify ${locName} → ${recipients.map(r => r.email).join(', ')} — ${jobs.length} job(s): ${sent.ok ? 'sent' : sent.error}`);
  }
  return results;
}

// ── Pre-billing reminder emails ──────────────────────────────────────────────
// Owner 2026-08-26: SUPP_REMINDER_DAYS days before each month's 1st (default 7
// and 2), every location's rep gets a prep email — what makes a job bill, what
// to fix, and the location's in-storage jobs with NO Supplemental Price. Only
// sent while SUPP_BILLING_LIVE (no point prepping for a run that won't
// happen). One send per (month, stage), tracked in supplemental_billing_runs
// with mode 'reminder-7d' / 'reminder-2d' so restarts can't double-send.
const SUPP_REMINDER_DAYS = (process.env.SUPP_REMINDER_DAYS || '7,2').split(',')
  .map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n) && n >= 1 && n <= 27);

// Next month's key/label and how many days until its 1st (Denver).
function denverNextFirst() {
  const { y, m, d } = denverNow();
  const nextY = m === 12 ? y + 1 : y, nextM = m === 12 ? 1 : m + 1;
  const daysInCurrentMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    monthKey: `${nextY}-${String(nextM).padStart(2, '0')}`,
    monthLabel: `${MONTH_NAMES[nextM - 1]} ${nextY}`,
    daysUntil: daysInCurrentMonth - d + 1,
  };
}

// Owner 2026-08-26: the prep email lists EVERY job that will bill (with its
// amount), not just the ones needing review — priced jobs sorted largest
// first, unpriced ones highlighted at the bottom of the same table.
function suppPrepEmailHtml(locName, monthLabel, billableJobs, npJobs) {
  const billableTotal = billableJobs.reduce((s, j) => s + (Number(j.cf_double_1) || 0), 0);
  const totalStr = '$' + Math.round(billableTotal).toLocaleString('en-US');
  // needs-review (unpriced) rows sit on TOP with an amber highlight, priced
  // rows follow, largest first
  const row = (j, amountCell, bg) => `<tr>
    <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0${bg}"><a href="${SUPP_JOB_INVOICES_URL(j.jnid)}" style="color:#12617D;font-weight:600">${escapeHtml(j.name)}</a> <span style="color:#64748b">#${escapeHtml(String(j.number || ''))}</span></td>
    <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;white-space:nowrap${bg}">${escapeHtml(j.status_name || '')}</td>
    <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;text-align:right;white-space:nowrap${bg}">${amountCell}</td>
  </tr>`;
  const AMBER = ';background:#FBF2DD';
  const rows = npJobs.map(j => row(j, '<strong style="color:#9A6210">$0 — set price</strong>', AMBER))
    .concat([...billableJobs].sort((a, b) => (Number(b.cf_double_1) || 0) - (Number(a.cf_double_1) || 0))
      .map(j => row(j, '$' + Number(j.cf_double_1).toLocaleString('en-US'), '')))
    .join('');
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1e293b">
  <h2 style="margin:0 0 8px">Supplemental storage bills automatically on ${escapeHtml(monthLabel)} 1</h2>
  <p style="line-height:1.5;color:#64748b;margin:0 0 12px">${escapeHtml(locName)}</p>
  <p style="line-height:1.5">On the 1st, DryOps creates a <strong>Draft</strong> supplemental storage invoice for every job in storage at your location, and emails you the list. A job bills when it's a Contents job with <strong>In&nbsp;Storage? = Yes</strong> (or in the In storage status) and a <strong>Supplemental Price</strong> set.</p>
  <p style="line-height:1.5;margin-bottom:6px"><strong>Before the 1st:</strong></p>
  <ol style="line-height:1.6;margin:0 0 14px;padding-left:22px">
    <li>Review the full list below — every job on it gets billed on the 1st.</li>
    <li>Turn <strong>In Storage? off</strong> on any job that's been packed back or closed — otherwise it gets billed.</li>
    <li>Set a price on the highlighted jobs at the top of the list — until priced they get a $0 placeholder draft each month.</li>
  </ol>
  <p style="line-height:1.5">Months already billed manually are skipped automatically. If a draft shouldn't be billed, turn the In&nbsp;Storage? flag off and tag <strong>@contentscollections</strong> in a note on the job to have it deleted — most users can't delete drafts themselves.</p>
  <p style="line-height:1.5"><strong>${billableJobs.length} job${billableJobs.length === 1 ? '' : 's'}</strong> set to bill (~${totalStr}/month)${npJobs.length ? `, plus <strong style="color:#9A6210">${npJobs.length} highlighted</strong> missing a price` : ''}:</p>
  ${(billableJobs.length || npJobs.length) ? `<table style="border-collapse:collapse;width:100%">${rows}<tr>
    <td colspan="2" style="padding:8px 10px;border-top:2px solid #cbd5e1;font-weight:700">Total (${billableJobs.length} priced job${billableJobs.length === 1 ? '' : 's'}${npJobs.length ? ` + ${npJobs.length} unpriced` : ''})</td>
    <td style="padding:8px 10px;border-top:2px solid #cbd5e1;text-align:right;white-space:nowrap;font-weight:700">${totalStr}/mo</td>
  </tr></table>` : ''}
  <p style="line-height:1.5;color:#64748b;font-size:13px;margin-top:16px">Sent automatically by DryOps supplemental billing.</p>
</div>`;
}

// Send one prep reminder per location for the upcoming month. Returns the
// per-location results array for the run log.
async function suppSendPrepReminders(monthLabel) {
  const users = await jnFetchAccountUsers();
  // dashboard-edited per-location recipients — replace semantics
  const dbOverrides = await loadSuppEmailOverrides();
  const { eligible, noPrice } = await suppFetchEligible();
  const pool = eligible.concat(noPrice);
  const repTally = suppRepTally(pool);
  const byLoc = new Map();
  for (const j of pool) {
    const id = (j.location && j.location.id != null) ? j.location.id : null;
    if (id == null) continue;
    if (!byLoc.has(id)) byLoc.set(id, []);
    byLoc.get(id).push(j);
  }
  const locNames = await suppLocationNames([...byLoc.keys()]);
  const results = [];
  for (const [locId, jobs] of byLoc) {
    const locName = locNames.get(locId) || `location ${locId}`;
    const billable = jobs.filter(j => Number(j.cf_double_1) > 0);
    const npJobs = jobs.filter(j => !(Number(j.cf_double_1) > 0))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const recipients = suppResolveRecipients(locId, jobs, repTally, users, dbOverrides);
    if (!recipients.length) {
      results.push({ location: locName, recipients: [], jobs: jobs.length, ok: false, error: 'no rep email on file' });
      continue;
    }
    const html = suppPrepEmailHtml(locName, monthLabel, billable, npJobs);
    const sent = await sendEmail(recipients.map(r => r.email),
      `Reminder: supplemental storage bills on ${monthLabel} 1 — ${locName}${npJobs.length ? ` (${npJobs.length} job${npJobs.length === 1 ? '' : 's'} missing a price)` : ''}`, html);
    results.push({ location: locName, recipients: recipients.map(r => `${r.name} <${r.email}>`), billable: billable.length, unpriced: npJobs.length, ok: sent.ok, ...(sent.ok ? {} : { error: sent.error }) });
    console.log(`[supp-billing] reminder ${locName} → ${recipients.map(r => r.email).join(', ')}: ${sent.ok ? 'sent' : sent.error}`);
  }
  return results;
}

async function suppRunReminderStage(daysUntil, monthKey, monthLabel, trigger) {
  const mode = `reminder-${daysUntil}d`;
  const results = await suppSendPrepReminders(monthLabel);
  try {
    await sbInsert('supplemental_billing_runs', {
      month: monthKey, mode, trigger,
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
      eligible_count: results.length,
      created_count: results.filter(r => r.ok).length,
      error_count: results.filter(r => !r.ok).length,
      report: { notifications: results },
    });
  } catch (err) { console.error('[supp-billing] reminder log insert failed:', err.message); }
  return results;
}

async function suppCheckReminderDue() {
  try {
    if (!SUPP_BILLING_LIVE || !SUPP_NOTIFY_REPS) return;
    const { h } = denverNow();
    if (h < 7) return;
    const { monthKey, monthLabel, daysUntil } = denverNextFirst();
    if (!SUPP_REMINDER_DAYS.includes(daysUntil)) return;
    const mode = `reminder-${daysUntil}d`;
    const prior = await sbGet(`supplemental_billing_runs?month=eq.${monthKey}&mode=eq.${mode}&select=id&limit=1`);
    if (Array.isArray(prior) && prior.length) return;
    console.log(`[supp-billing] ${mode} prep reminders for ${monthLabel}`);
    await suppRunReminderStage(daysUntil, monthKey, monthLabel, 'schedule');
  } catch (err) {
    console.error('[supp-billing] reminder check failed:', err.message);
  }
}
setTimeout(suppCheckReminderDue, 4 * 60 * 1000);
setInterval(suppCheckReminderDue, SUPP_CHECK_INTERVAL_MS);

let suppRunActive = false;
let lastSuppRun = null;

// One billing pass for the month containing "now" (Denver). Idempotent: safe
// to rerun any number of times within a month.
async function suppRunBilling({ dryrun = true, trigger = 'schedule' } = {}) {
  if (suppRunActive) throw new Error('supplemental billing run already in progress');
  suppRunActive = true;
  const startedAt = new Date().toISOString();
  const { y, m } = denverNow();
  const monthKey = `${y}-${String(m).padStart(2, '0')}`;
  const monthLabel = `${MONTH_NAMES[m - 1]} ${y}`;
  // 17:00 UTC = 10/11am Denver — unambiguously "the 1st" in every US zone
  const monthStartSecs = Math.floor(Date.UTC(y, m - 1, 1, 17, 0, 0) / 1000);
  const monthEndSecs = Math.floor(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, 0, 0, 0) / 1000);
  console.log(`[supp-billing] ${dryrun ? 'DRYRUN' : 'LIVE'} run for ${monthLabel} (${trigger})`);
  const report = { month: monthKey, mode: dryrun ? 'dryrun' : 'live', trigger, created: [], skipped: [], errors: [], no_price: [] };
  try {
    const { eligible, noPrice } = await suppFetchEligible();
    report.no_price = noPrice.map(j => ({ jnid: j.jnid, name: j.name, status: j.status_name }));
    const toBill = eligible.concat(noPrice); // unpriced jobs get $0 placeholder drafts
    console.log(`[supp-billing] ${eligible.length} priced + ${noPrice.length} placeholder ($0) jobs to bill`);
    // JN's search index lags writes by ~a minute (verified 2026-08-26), so a
    // freshly created invoice may not show in the per-job lookup of an
    // immediately following run. Also skip anything a prior LIVE run this
    // month already logged as created — closes that double-billing window.
    const priorBilled = new Set();
    try {
      const priorRuns = await sbGet(`supplemental_billing_runs?month=eq.${monthKey}&mode=eq.live&select=report`) || [];
      for (const run of priorRuns) for (const c of run.report?.created || []) if (c.jnid && !c.dryrun) priorBilled.add(c.jnid);
    } catch (err) { console.error('[supp-billing] prior-run lookup failed:', err.message); }
    let idx = 0;
    const daySecs = 24 * 60 * 60;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (idx < toBill.length) {
        const job = toBill[idx++];
        try {
          const r = await fetch(`${JN_BASE}/v2/invoices?size=100&related=${encodeURIComponent(job.jnid)}`, {
            headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' },
          });
          if (!r.ok) throw new Error(`invoices lookup ${r.status}`);
          const invoices = ((await r.json())?.results ?? []).filter(i => i && i.is_active !== false);
          const extId = `supp-${job.jnid}-${monthKey}`;
          const autoDup = invoices.find(i => i.external_id === extId);
          const suppPrice = Number(job.cf_double_1) || 0;
          const manualDup = invoices.find(i => suppLooksLikeSupplemental(i, suppPrice)
            && i.date_invoice >= monthStartSecs - daySecs && i.date_invoice < monthEndSecs);
          // staleness signal for the report: newest invoice that billed storage
          // (storage line anywhere, or a supplemental-shaped one-liner)
          let lastStorage = 0;
          for (const i of invoices) {
            if ((suppItemHasStorage(i.items) || suppLooksLikeSupplemental(i, suppPrice)) && (i.date_invoice || 0) > lastStorage) lastStorage = i.date_invoice;
          }
          const base = {
            jnid: job.jnid, name: job.name, number: job.number, status: job.status_name,
            total: Number(job.cf_double_1) || 0, vaults: Number(job.cf_long_1) || 0,
            last_storage_invoice: lastStorage ? new Date(lastStorage * 1000).toISOString().slice(0, 10) : null,
            sales_rep: job.sales_rep || null, sales_rep_name: job.sales_rep_name || null,
            location_id: (job.location && job.location.id != null) ? job.location.id : null,
            ...(job.placeholder ? { placeholder: true } : {}),
          };
          if (autoDup || manualDup || priorBilled.has(job.jnid)) {
            report.skipped.push({ ...base, reason: autoDup ? 'already billed this month (auto)'
              : manualDup ? 'already billed this month (manual)' : 'already billed this month (prior run log)' });
            continue;
          }
          if (dryrun) { report.created.push({ ...base, dryrun: true }); continue; }
          const fullR = await fetch(`${JN_BASE}/jobs/${job.jnid}`, { headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' } });
          const fullJob = fullR.ok ? await fullR.json() : null;
          const payload = suppInvoicePayload(job, fullJob, monthKey, monthLabel, monthStartSecs);
          const create = await fetch(`${JN_BASE}/v2/invoices`, {
            method: 'POST',
            headers: { Authorization: `bearer ${JN_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(payload),
          });
          const body = await create.text();
          if (!create.ok) throw new Error(`invoice create ${create.status} ${body.slice(0, 200)}`);
          let created; try { created = JSON.parse(body); } catch { created = {}; }
          report.created.push({ ...base, invoice_jnid: created.jnid || null, invoice_number: created.number || null });
          console.log(`[supp-billing] created #${created.number || '?'} $${base.total} for ${job.name}`);
        } catch (err) {
          report.errors.push({ jnid: job.jnid, name: job.name, error: err.message });
          console.error(`[supp-billing] ${job.name}: ${err.message}`);
        }
      }
    }));
    console.log(`[supp-billing] done — ${report.created.length} ${dryrun ? 'would be created' : 'created'}, ${report.skipped.length} skipped, ${report.errors.length} errors`);
    if (!dryrun && report.created.length && SUPP_NOTIFY_REPS) {
      report.notifications = await suppNotifyReps(report.created, monthLabel, toBill);
    }
    lastSuppRun = { month: monthKey, mode: report.mode, trigger, at: startedAt,
      created: report.created.length, skipped: report.skipped.length, errors: report.errors.length };
    try {
      await sbInsert('supplemental_billing_runs', {
        month: monthKey, mode: report.mode, trigger, started_at: startedAt, finished_at: new Date().toISOString(),
        eligible_count: toBill.length, created_count: report.created.length,
        skipped_count: report.skipped.length, error_count: report.errors.length, report,
      });
    } catch (err) { console.error('[supp-billing] run log insert failed:', err.message); }
    return report;
  } finally {
    suppRunActive = false;
  }
}

// Scheduler: every 30 min, if it's the billing day (Denver) at/after 7am and
// this month hasn't run in the current mode yet, run. State lives in Supabase
// so Railway restarts can't double-bill or skip a month that hasn't run.
async function suppCheckDue() {
  try {
    const { d, h, y, m } = denverNow();
    if (d !== SUPP_BILLING_DAY || h < 7) return;
    const monthKey = `${y}-${String(m).padStart(2, '0')}`;
    const mode = SUPP_BILLING_LIVE ? 'live' : 'dryrun';
    const prior = await sbGet(`supplemental_billing_runs?month=eq.${monthKey}&mode=eq.${mode}&select=id&limit=1`);
    if (Array.isArray(prior) && prior.length) return;
    await suppRunBilling({ dryrun: !SUPP_BILLING_LIVE, trigger: 'schedule' });
  } catch (err) {
    console.error('[supp-billing] scheduled check failed:', err.message);
  }
}
setTimeout(suppCheckDue, 3 * 60 * 1000); // catch up shortly after boot
setInterval(suppCheckDue, SUPP_CHECK_INTERVAL_MS);

// Manual/preview runs. Body: { "dryrun": false } to create real invoices now
// (dedupe makes that safe to combine with the schedule). Default is dryrun.
app.post('/admin/supplemental-billing/run', requireAuth, requireAdmin, async (req, res) => {
  const dryrun = req.body && req.body.dryrun === false ? false : true;
  try {
    const report = await suppRunBilling({ dryrun, trigger: 'manual' });
    res.json(report);
  } catch (err) {
    res.status(err.message.includes('in progress') ? 409 : 500).json({ error: err.message });
  }
});

// Fire the prep reminders for the upcoming month right now (e.g. when a
// scheduled stage was missed). Logged like a scheduled stage, so the
// scheduler won't re-send the same (month, stage).
app.post('/admin/supplemental-billing/send-reminders', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { monthKey, monthLabel, daysUntil } = denverNextFirst();
    const results = await suppRunReminderStage(daysUntil, monthKey, monthLabel, 'manual');
    res.json({ month: monthKey, stage: `reminder-${daysUntil}d`, sent: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Send a sample rep-notification email to an arbitrary address, so the layout
// and Resend config can be verified without a live billing run.
app.post('/admin/supplemental-billing/test-notification', requireAuth, requireAdmin, async (req, res) => {
  const email = String(req.body && req.body.email || '').trim();
  if (!email) return res.status(400).json({ error: 'body.email required' });
  const sample = [
    { jnid: 'sample-jnid-1', name: 'Jane Sample (TST-CON)', number: '00001', total: 1280, sales_rep: 'x', sales_rep_name: 'Test Rep' },
    { jnid: 'sample-jnid-2', name: 'John Sample (TST-CON)', number: '00002', total: 0, placeholder: true, sales_rep: 'x', sales_rep_name: 'Test Rep' },
  ];
  const rows = sample.map(j => `<tr>
      <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0"><a href="${SUPP_JOB_INVOICES_URL(j.jnid)}" style="color:#12617D;font-weight:600">${escapeHtml(j.name)}</a> <span style="color:#64748b">#${j.number}</span></td>
      <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;text-align:right;white-space:nowrap">${j.placeholder ? '<strong style="color:#9A6210">$0 — set price</strong>' : '$' + Number(j.total).toLocaleString('en-US')}</td>
    </tr>`).join('');
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1e293b">
  <h2 style="margin:0 0 8px">Supplemental storage drafts — TEST</h2>
  <p style="line-height:1.5">This is a test of the DryOps supplemental billing notification. Draft supplemental storage invoices were created for 2 of your jobs. Review each draft and send it to insurance.</p>
  <table style="border-collapse:collapse;width:100%">${rows}</table>
  <p style="line-height:1.5;color:#64748b;font-size:13px;margin-top:16px">Sent automatically by DryOps supplemental billing.</p>
</div>`;
  const sent = await sendEmail(email, 'TEST — Supplemental storage drafts to review', html);
  res.status(sent.ok ? 200 : 502).json(sent);
});

app.get('/admin/supplemental-billing/status', requireAuth, requireAdmin, async (req, res) => {
  const runs = await sbGet('supplemental_billing_runs?select=month,mode,trigger,started_at,finished_at,eligible_count,created_count,skipped_count,error_count&order=started_at.desc&limit=12');
  res.json({
    live: SUPP_BILLING_LIVE,
    billing_day: SUPP_BILLING_DAY,
    record_types: SUPP_RECORD_TYPES,
    excluded_statuses: SUPP_EXCLUDED_STATUSES,
    running: suppRunActive,
    last_run: lastSuppRun,
    recent_runs: runs || [],
  });
});

// ── WIP report pages (owner forms + master link; see wip.js) ─────────────────
// The AR-notes review calls Claude; the SDK reads ANTHROPIC_API_KEY itself.
// Left null when unset so the pages still work and the button explains why.
const wipAnthropic = process.env.ANTHROPIC_API_KEY ? new (require('@anthropic-ai/sdk'))() : null;
async function jnGetJson(pathAndQuery) {
  const r = await fetch(`${JN_BASE}/${pathAndQuery}`, { headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`JobNimbus ${r.status} on ${pathAndQuery.split('?')[0]}`);
  return r.json();
}
require('./wip')(app, { SUPABASE_URL, SUPABASE_SERVICE_KEY, jnGet: jnGetJson, anthropic: wipAnthropic, locationLogoUrl, logoPngFromUrl });

// ── Collections classifier (owner Collections tab; see collections.js) ───────
// Reads Open AR jobs' JobNimbus notes with a cheap LLM (COLLECTIONS_MODEL:
// gemini:<model> needs GEMINI_API_KEY, anthropic:<model> reuses wipAnthropic)
// and writes collections_reviews / collections_runs. Never writes to JobNimbus.
require('./collections')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY,
  jnGet: jnGetJson, jnFetchUpdatedSince, AR_STATUSES,
  sbSelect, sbBulkUpsert, sbInsert, sbPatch,
  requireAuth, requireAdmin, anthropic: wipAnthropic, denverNow,
});

// ── Monitor note reviewer (Schedule → monitor planner; see monitor.js) ───────
// Reads in-progress Mitigation jobs' JobNimbus notes with the same cheap LLM
// (MONITOR_MODEL) and writes monitor_reviews / monitor_review_runs: last
// monitored date, equipment on site, dry status, HO availability, blockers.
require('./monitor')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY,
  jnGet: jnGetJson, jnFetchUpdatedSince,
  sbSelect, sbBulkUpsert, sbInsert, sbPatch,
  requireAuth, requireAdmin, anthropic: wipAnthropic, denverNow,
});

// Commission statements: the PDF link a manager shares with a location's owners
// (see commissions.js). Prints the frozen statement the app saved.
require('./commissions')(app, { sbGet });
// Commission payroll reminder: the Tuesday before each month's second payroll,
// email + push the amount to add to everyone who manages commissions.
require('./commissionReminder')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY, sbGet, sendEmail, push: pushSender, jnGetJson,
  requireAuth, requireAdmin, appUrl: WEB_APP_URL,
});

// SMS readiness for the app (Schedule tab shows whether ETA texts / inbound
// replies are wired up). Same env names sendSms() reads.
app.get('/admin/sms/status', requireAuth, requireAdmin, (req, res) => {
  const inboundEnv = (process.env.TWILIO_INBOUND_ENABLED || '').trim();
  res.json({
    inbound: !!inboundEnv && inboundEnv !== '0',
    configured: !!(TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_FROM_NUMBER),
    from: TWILIO_FROM_NUMBER || null,
  });
});

// Supplemental-billing admin dashboard (master-link gated, see supp-admin.js).
// lastSuppRun/suppRunActive are mutating lets — passed as getters.
require('./supp-admin')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY,
  suppFetchEligible, jnFetchAccountUsers, suppRepTally,
  suppResolveRecipients, suppLocationNames, loadSuppEmailOverrides,
  denverNextFirst,
  config: {
    SUPP_BILLING_LIVE, SUPP_BILLING_DAY, SUPP_REMINDER_DAYS,
    SUPP_EXCLUDED_STATUSES, envOverrides: SUPP_NOTIFY_OVERRIDES,
  },
  getLastSuppRun: () => lastSuppRun,
  getSuppRunActive: () => suppRunActive,
});

// New Job intake (app → JobNimbus contact → job → note → visit; see intake.js).
// Testing / Abatements jobs go through the same path with the work-order
// automation's naming + owner rules (intakeTesting.js).
const intake = require('./intake')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY, WEB_APP_URL: process.env.WEB_APP_URL || 'https://dryops.app',
  requireAuth, requireAdmin,
  sbGet, sbInsert, sbPatch, sbUpsert,
  jnSendJson, jnGetJson, jnAddNote, jnFetchAccountUsers,
  geocode, normPhone, toE164, UUID_RE, EMAIL_RE,
  callrailApi, callrailAccountsFor, CALLRAIL_ACCOUNT_IDS, CALLRAIL_API_KEY, mapCallRow,
  syncVisitJnTask, loadScheduleSettings, fmtMin,
});

// Job sales rep: the job page's row (GET/PUT /jobs/:id/sales-rep) and the
// JN user id → profile resolution the webhook + reconcile merge in (salesRep.js).
const salesRep = require('./salesRep')(app, {
  sbGet, sbPatch, jnSendJson, jnGetJobFull, requireAuth, loadActor: intake.loadActor, normalizeRepName,
});

// Wash Your Hands: the checklist → "WYH - First Last" JobNimbus note (wyh.js).
require('./wyh')(app, {
  requireAuth, sbGet, sbPatch, sbInsert, jnGetJson, jnAddNote, jnFetchAccountUsers, UUID_RE,
  loadActor: intake.loadActor,
  callrailApi, callrailAccountsFor, callrailKeyFor, CALLRAIL_ACCOUNT_IDS, CALLRAIL_API_KEY,
  // Emails the call taker when feedback is saved or a note is posted (Resend).
  sendEmail, escapeHtml, WEB_APP_URL,
  // Signs the short-lived recording links the app's inline player streams from.
  RECORDING_SECRET: (process.env.WYH_RECORDING_SECRET || JN_WEBHOOK_TOKEN || '').trim(),
});

// ── Two-way texting through CallRail (see sms.js) ───────────────────────────
// Inbound webhook, replies / new conversations from the app, per-thread sync,
// backfill + 15-minute reconcile, Expo push, and a secondary contact on an
// existing job (POST /jobs/:id/contacts).
require('./sms')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY, PUBLIC_BASE_URL,
  requireAuth, requireCallAccess, callrailWebhookOk, loadActor: intake.loadActor,
  sbGet, sbPatch, sbUpsert, jnSendJson, UUID_RE,
  callrailApi, callrailApiWrite, callrailBudget, CALLRAIL_ACCOUNT_IDS, CALLRAIL_API_KEY, anthropic: wipAnthropic,
  push: pushSender,
});

// ── Owner call backs through CallRail (see callbacks.js) ────────────────────
// POST /calls/:id/callback: CallRail rings the owner's phone, then the caller.
require('./callbacks')(app, { requireAuth, sbGet, sbUpsert, callrailApi, callrailApiWrite, callrailAccountsFor, CALLRAIL_ACCOUNT_IDS });

// ── Time off requests: tell the owners / the person (see timeOff.js) ────────
// POST /time-off/:id/notify, called by the app after its RPC.
require('./timeOff')(app, { requireAuth, sbGet, sbPatch, push: pushSender, sendEmail, escapeHtml, UUID_RE, WEB_APP_URL, SUPABASE_URL, SUPABASE_SERVICE_KEY });

// ── @Mentions → DryOps notifications (see mentions.js) ──────────────────────
// Reads every new JobNimbus activity once a minute, matches "@FirstLast" to
// DryOps profiles (profiles.jn_user_id), records `mentions` and pushes.
require('./mentions')(app, { SUPABASE_URL, SUPABASE_SERVICE_KEY, requireAdmin, sbGet, sbInsert, jnGetJson, jnFetchAccountUsers, push: pushSender });

// ── WYH AI reviewer (Wash Your Hands suggestions; see wyhAi.js) ──────────────
// Mounted after intake: it borrows intake.loadActor like the WYH module.
// Reads each Ready-for-WYH call's JobNimbus notes, fields and photos plus the
// CallRail summary / transcript with the same cheap LLM and writes
// wyh_ai_suggestions / wyh_ai_runs; managers' corrections (wyh_ai_feedback)
// and the owner's house rules (wyh_ai_settings) shape every run.
// ── JobNimbus job pull (see jobSync.js) ──────────────────────────────────────
// The webhook misses custom-field edits (claim #, carrier…); this reconciles
// changed jobs every 30 min and refreshes one job on demand
// (POST /jobs/:id/refresh — the WYH panel calls it on open).
const jobSync = require('./jobSync')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY, jnGetJobFull, jnFetchUpdatedSince, jnJobFields,
  sbSelect, requireAuth, requireAdmin, loadActor: intake.loadActor, salesRepProfileCol: salesRep.profileCol,
  leadSourceSync,
});

// Job record type: the job page's "Job type" row (GET/POST /jobs/:id/record-type;
// recordType.js). JN first, status remapped into the target workflow, then a note.
require('./recordType')(app, {
  sbGet, sbPatch, jnSendJson, jnGetJobFull, jnAddNote, requireAuth,
  loadActor: intake.loadActor, jnAccountSettings: intake.jnAccountSettings,
});

// Storage billing per job (Contents): the job page's Storage billing section
// (GET/PUT /jobs/:id/storage; storage.js) — the three JN storage fields, the
// same eligibility verdict the monthly run uses, the job's storage invoices
// and its recent run outcomes. Writes go to JobNimbus first, like the sales rep.
require('./storage')(app, {
  sbGet, sbPatch, jnSendJson, jnGetJobFull, jnAddNote, requireAuth, loadActor: intake.loadActor,
  suppEligibility, suppLooksLikeSupplemental, suppItemHasStorage, denverNextFirst,
  config: { SUPP_BILLING_LIVE, SUPP_BILLING_DAY, SUPP_STORAGE_ITEM_JNID },
  jnInvoicesUrl: (jnid) => `v2/invoices?size=100&related=${encodeURIComponent(jnid)}`,
  jobInvoicesPageUrl: SUPP_JOB_INVOICES_URL,
});

// DryOps photos → JobNimbus (photoSync.js): each photo taken in DryOps is
// uploaded to its job's JobNimbus files once, so JobNimbus and the Work
// Complete photo report have it. Off unless PHOTO_JN_SYNC=1;
// PHOTO_JN_SYNC_DRYRUN=1 logs what would be sent and uploads nothing.
const PHOTO_JN_SYNC = process.env.PHOTO_JN_SYNC === '1';
const PHOTO_JN_SYNC_DRYRUN = process.env.PHOTO_JN_SYNC_DRYRUN === '1';
const PHOTO_JN_SYNC_MS = 2 * 60 * 1000;
const photoSync = createPhotoSync({
  sbGet, sbPatch: (...a) => sbPatch(...a), jnUploadFile: (...a) => jnUploadFile(...a), sharp, dryrun: PHOTO_JN_SYNC_DRYRUN,
});
registerPhotoSyncRoutes(app, {
  photoSync, requireAuth, requireAdmin, enabled: PHOTO_JN_SYNC, dryrun: PHOTO_JN_SYNC_DRYRUN,
  sbCount: async (pathAndQuery) => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}&select=id&limit=1`, { method: 'HEAD', headers: { ...sbHeaders, Prefer: 'count=exact' } });
    return Number((r.headers.get('content-range') || '').split('/')[1] || 0);
  },
});
if (SUPABASE_SERVICE_KEY && PHOTO_JN_SYNC) {
  setTimeout(() => { photoSync.tick(); setInterval(() => photoSync.tick(), PHOTO_JN_SYNC_MS); }, 60 * 1000);
}

// Job files: every JobNimbus file on a job with signed download links
// (GET /jobs/:id/files, GET /jnfile/:jnid; jobFiles.js). /jnphoto stays as is.
require('./jobFiles')(app, {
  sbGet, jnListJobFiles, requireAuth, loadActor: intake.loadActor, loadJnScopeProfile,
  JN_BASE, JN_TOKEN,
  FILE_LINK_SECRET: (process.env.FILE_LINK_SECRET || JN_WEBHOOK_TOKEN || '').trim(),
});

// Job PDFs: drying log, mitigation report, estimate, invoice (GET / POST
// /jobs/:id/pdf/:kind; jobPdf.js). Renders with pdfkit from the drying log
// the page sends (drylogPdf.js), scope_sheets, rooms / materials / equipment,
// photos and estimate_docs; can save to the
// documents bucket, upload to the job's JobNimbus files and post a note.
jobPdfApi = jobPdf(app, {
  requireAuth, loadActor: intake.loadActor, sbGet, sbInsert, jnUploadFile, jnAddNote, locationLogoUrl, logoPngFromUrl, jnDownloadFile,
  SUPABASE_URL, SUPABASE_SERVICE_KEY, sharp, demo: demoSheetDeps(),
  FILE_LINK_SECRET: (process.env.FILE_LINK_SECRET || JN_WEBHOOK_TOKEN || '').trim(),
});

// Work authorizations signed in DryOps (workAuth.js): the location's agreement filled in with the job,
// signed on the phone, filed as a PDF in DryOps and JobNimbus.
require('./workAuth')(app, {
  requireAuth, loadActor: intake.loadActor, sbGet, sbInsert, sbPatch, jnUploadFile, PDFDocument,
  SUPABASE_URL, SUPABASE_SERVICE_KEY, RESEND_API_KEY, EMAIL_FROM,
  FILE_LINK_SECRET: (process.env.FILE_LINK_SECRET || JN_WEBHOOK_TOKEN || '').trim(),
  jnGetContact: (id) => jnGetJson(`contacts/${encodeURIComponent(id)}`),
});

// Documents made from a template (templateDocs.js): On Site › Documents › + › New from template. The location's
// templates filled in with the job, signed on the phone when the template calls for it, filed like the work authorization.
require('./templateDocs')(app, {
  requireAuth, loadActor: intake.loadActor, sbGet, sbInsert, sbPatch, jnUploadFile, PDFDocument,
  SUPABASE_URL, SUPABASE_SERVICE_KEY, RESEND_API_KEY, EMAIL_FROM,
  FILE_LINK_SECRET: (process.env.FILE_LINK_SECRET || JN_WEBHOOK_TOKEN || '').trim(),
  jnGetContact: (id) => jnGetJson(`contacts/${encodeURIComponent(id)}`),
});

require('./wyhAi')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY,
  jnGet: jnGetJson, jnFetchUpdatedSince, jnListJobImages, jnDownloadFile, refreshJobByJnId: jobSync.refreshJobByJnId,
  sbSelect, sbInsert, sbPatch,
  requireAuth, requireAdmin, loadActor: intake.loadActor, anthropic: wipAnthropic, denverNow,
  callrailApi, callrailAccountsFor, callrailBudget, CALLRAIL_ACCOUNT_IDS,
});

// Lead-source links (dryops.app/lead/<token>): an external referrer's one-screen
// testing request → Testing job + photos on the JN job (see leadLinks.js).
require('./leadLinks')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY, requireAuth,
  sbGet, sbInsert, sbPatch, jnUploadFile,
  createIntakeJob: intake.createIntakeJob, loadActor: intake.loadActor,
  makeRateLimiter: require('./homeowner').makeRateLimiter, clientIp: require('./homeowner').clientIp,
});

// Estimate approval from the customer's private link (DryOps /e/<token>; see estimates.js).
require('./estimates')(app, {
  sbGet, sbInsert, sbPatch, WEB_APP_URL,
  makeRateLimiter: require('./homeowner').makeRateLimiter, clientIp: require('./homeowner').clientIp,
});

// Testing job from a testing work order (JN automation webhook → Testing job
// on the ATS location with the standing owners; see testingJobs.js).
require('./testingJobs')(app, {
  webhookTokenOk, unwrapRecord, sbGet,
  jnSendJson, jnGetJson, jnAddNote, jnFetchAccountUsers,
});

// Wash Your Hands for Contents jobs: the WYH note for a referred packout job
// (no call behind it; see wyhContents.js).
require('./wyhContents')(app, {
  requireAuth, loadActor: intake.loadActor, sbGet, sbPatch, jnGetJson, jnAddNote, jnFetchAccountUsers,
});

// Contents visit reports (initial walk, pack-out, pack-back): submitting the
// report completes the visit and writes the job (see contentsVisits.js).
require('./contentsVisits')(app, {
  requireAuth, appActor, techGuard, loadVisit, isAssigned,
  sbGet, sbPatch, sbInsert, jnSendJson, jnAddNote, visitNoteContext, syncVisitJnTask,
});

// Work orders from a job (app → job at the partner location; see workOrders.js).
require('./workOrders')(app, {
  requireAuth, loadActor: intake.loadActor, createIntakeJob: intake.createIntakeJob,
  jnAccountSettings: intake.jnAccountSettings, sbGet, sbInsert, jnAddNote,
});

// Homeowner portal API (dryops.app/h/<token>; see homeowner.js) — links,
// window choice, prefs, claim info, photo uploads, requests → staff; stage
// texts via hooks.jobStatusChanged. Then the window-offer flow (hoWindows.js):
// POST /visits/:id/offer-windows, the Twilio inbound webhook, reminder sweep.
const homeowner = require('./homeowner')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY, WEB_APP_URL,
  requireAuth, sbGet, sbInsert, sbPatch, sbUpsert,
  jnSendJson, jnAddNote, sendSms, normPhone, toE164, UUID_RE, EMAIL_RE,
  loadScheduleSettings, syncVisitJnTask, hooks,
});
require('./hoWindows')(app, {
  requireAuth, appActor, loadVisit, isAssigned,
  sbGet, sbPatch, sbUpsert, sendSms, normPhone, toE164,
  syncVisitJnTask, loadScheduleSettings,
  ensureHomeownerLink: homeowner.ensureHomeownerLink, portalEnabledFor: homeowner.portalEnabledFor,
  tzFor: homeowner.tzFor, todayIn: homeowner.todayIn, hourIn: homeowner.hourIn,
});

// One-time NetSuite credential drop (see netsuiteIntake.js). Off until its env is set.
const mountNetsuiteIntake = require('./netsuiteIntake');
mountNetsuiteIntake(app, {
  store: mountNetsuiteIntake.supabaseStore({ url: SUPABASE_URL, serviceKey: SUPABASE_SERVICE_KEY }),
  onSubmitted: async ({ method, account_id, expense_tagging }) => {
    const to = (process.env.NETSUITE_NOTIFY_EMAIL || '').trim();
    if (!to) return;
    const sent = await sendEmail(to, 'NetSuite credentials received', `<p>NetSuite credentials were submitted for account ${escapeHtml(account_id)} (${escapeHtml(method)}). Expenses tagged by: ${escapeHtml(expense_tagging)}.</p>`);
    if (!sent.ok) throw new Error(sent.error || 'email failed');
  },
});

// NetSuite → Financials tab sync (see netsuiteSync.js): subsidiary map, monthly P&L,
// statement-verified bank balances and PEX card charges. Hourly + nightly full run
// only when NETSUITE_SYNC=on; `POST /admin/financials/sync` runs one by hand.
require('./netsuiteSync')(app, { SUPABASE_URL, SUPABASE_SERVICE_KEY, requireAuth, requireAdmin, denverNow });

// Google LSA leads: the export bot (lsa-bot/) posts each manager's Detailed Lead Report here.
require('./lsaImport')(app, {
  express, SUPABASE_URL, SUPABASE_SERVICE_KEY,
  LSA_IMPORT_KEY: (process.env.LSA_IMPORT_KEY || '').trim(),
});
// The same leads straight from the Google Ads API (lsaApiSync.js): daily from 06:00 Denver
// when GOOGLE_ADS_SA_JSON is set; `POST /lsa/api-sync` runs one by hand.
const lsaLeadSync = require('./lsaApiSync')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY,
  LSA_IMPORT_KEY: (process.env.LSA_IMPORT_KEY || '').trim(),
  GOOGLE_ADS_SA_JSON: (process.env.GOOGLE_ADS_SA_JSON || '').trim(),
});
// Each Google profile's reviews, rating and last 30 days from the Local Services API
// (lsaProfileSync.js): one row per account per day, daily from 05:00 Denver (before the lead sync, which reads it) and again at 14:00;
// `POST /lsa/profiles-sync` runs one by hand.
require('./lsaProfileSync')(app, {
  SUPABASE_URL, SUPABASE_SERVICE_KEY,
  LSA_IMPORT_KEY: (process.env.LSA_IMPORT_KEY || '').trim(),
  GOOGLE_ADS_SA_JSON: (process.env.GOOGLE_ADS_SA_JSON || '').trim(),
  leadSync: lsaLeadSync,
});

// ── TV wall-board (board.js): GET /board/<token> for an office TV, read-only ──
const board = require('./board').createBoard({
  sbGet,
  sbRpcJson: async (fn, body) => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: SB_JSON_HEADERS, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`${fn} ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.json();
  },
  jnFetch: async (pathAndQuery) => {
    const r = await fetch(`${JN_BASE}/${pathAndQuery}`, { headers: { Authorization: `bearer ${JN_TOKEN}`, Accept: 'application/json' } });
    if (!r.ok) throw new Error(`JobNimbus ${r.status}`);
    return r.json();
  },
  fetchBytes: async (kind, ref) => {
    const r = kind === 'jn'
      ? await fetch(`${JN_BASE}/${ref}`, { headers: { Authorization: `bearer ${JN_TOKEN}` } })
      : await fetch(ref);
    return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  },
  sharp: require('sharp'),
  log: (...a) => console.log(...a),
});
board.mount(app);

// ── JobNimbus activity + attachment webhooks ──────────────────────────────────
// POST /webhooks/jobnimbus/activities and /attachments (automations "When an Activity / Attachment is Created or
// Modified", same secret gate as the jobs webhook). A note, an invoice or estimate being created, or a photo tells
// the wall boards to reload that section now instead of on their timer. Every activity is also kept in
// jn_activities (supabase_jn_activities.sql): the answer goes back first and the row is written after it, so a slow
// or failed write never makes JobNimbus retry. The first deliveries after a boot log their field names.
const { jnActivityRow } = require('./jnActivities');
let jnActivityErrors = 0;
const jnNudgeSeen = { activity: 0, attachment: 0 };
const jnNudge = (kind) => (req, res) => {
  if (!webhookTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const rec = unwrapRecord(req.body);
  if (!rec || typeof rec !== 'object') return res.status(200).json({ ok: true, skipped: 'empty body' });
  if (jnNudgeSeen[kind] < 5) { jnNudgeSeen[kind] += 1; console.log(`[jn-webhook:${kind}] shape`, rec.record_type_name || rec.type || '', 'keys=', Object.keys(rec).slice(0, 50).join(',')); }
  const { boardCares } = require('./board');
  const cares = boardCares(kind, rec);
  res.status(200).json({ ok: true, refreshed: cares ? board.nudge(kind) : 0 });
  if (kind !== 'activity') return undefined;
  const row = jnActivityRow(rec);
  if (!row) return undefined;
  return upsertRow('jn_activities', row).catch((err) => {
    jnActivityErrors += 1;
    if (jnActivityErrors <= 5 || jnActivityErrors % 500 === 0) console.error('[jn-webhook:activity] store failed', jnActivityErrors, err.message);
  });
};
app.post('/webhooks/jobnimbus/activities', jnNudge('activity'));
app.post('/webhooks/jobnimbus/attachments', jnNudge('attachment'));

// Dory, the in-app assistant (dory/index.js): answers as the asker through
// typed, permission-gated tools; history, rules and usage live in Postgres so
// the model (DORY_MODEL_FAST / DORY_MODEL_STRONG = provider:model) is swappable.
// Arrive / leave at job sites: phones report crossing the fences of the day's
// scheduled jobs, even with the app closed (arrivals.js).
require('./arrivals')(app, { SUPABASE_URL, SUPABASE_SERVICE_KEY, requireAuth, sbGet, sbInsert, sbPatch });

require('./dory')(app, { SUPABASE_URL, SUPABASE_SERVICE_KEY, requireAuth, sbGet, sbInsert, sbPatch, push: pushSender, jnGet: jnGetJson, callrailApi, callrailAccountsFor, CALLRAIL_ACCOUNT_IDS });

app.listen(PORT, () => {
  console.log(`\n✓ A1 Drying Log running at http://localhost:${PORT}\n`);
});
