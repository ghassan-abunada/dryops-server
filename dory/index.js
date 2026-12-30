'use strict';
// ── Dory: the DryOps assistant (routes) ──────────────────────────────────────
// Mounted from server.js: require('./dory')(app, deps).
//
//   POST /dory/messages                 ask a question (creates the thread when none is given)
//   GET  /dory/me                       switched on? questions left today, first-use notice
//   POST /dory/me/notice                the person has seen "conversations may be reviewed"
//   GET  /dory/threads                  my conversations
//   GET  /dory/threads/:id              one of my conversations
//   DELETE /dory/threads/:id            archive it
//   POST /dory/messages/:id/feedback    thumbs up / down (+ a correction)
//   GET  /dory/admin/overview           settings, month spend, usage per person   (manage_dory)
//   PUT  /dory/admin/settings
//   GET/POST/PATCH /dory/admin/knowledge   house rules and the glossary
//   GET  /dory/admin/threads[/:id]      conversation review (owner decision 2026-12-01)
//
// How a question is answered (see actor.js, tools.js, engine.js):
//   the asker is resolved to role + RESOLVED permissions + locations; the
//   budget is checked; the prompt is built from the brain tables; the model
//   may only call typed tools, each gated by the asker's permission and read
//   through the asker's own token. Everything is written back to Postgres in
//   a neutral shape, so the model (DORY_MODEL_FAST / DORY_MODEL_STRONG, or
//   Settings → Dory) can be swapped without losing history or memory.
//
// Tables: supabase/add_dory.sql in the app repo. They are service-key only.

const { buildActor, can, inScope } = require('./actor');
const { mergeSettings, checkBudget } = require('./budget');
const { buildSystem, PROMPT_VERSION } = require('./prompt');
const { makeModel, costUsd } = require('./models');
const { answer, historyFromRows } = require('./engine');
const { buildFlagged, questionsForAnswers } = require('./review');

const DEFAULT_FAST = 'anthropic:claude-haiku-5-5';
const DEFAULT_STRONG = 'anthropic:claude-sonnet-5-5';
const HISTORY_ROWS = 40;
const MAX_QUESTION_CHARS = 2000;
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
const enc = encodeURIComponent;

// The UTC instant of the most recent midnight (or 1st of the month) in Denver.
function denverBounds(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'long' }).formatToParts(now);
  const get = (t) => parts.find(p => p.type === t).value;
  const today = `${get('year')}-${get('month')}-${get('day')}`;
  // Offset = Denver wall clock minus UTC, in hours (-7 or -6).
  const utcHour = now.getUTCHours();
  let off = Number(get('hour')) - utcHour;
  if (off > 12) off -= 24; if (off < -12) off += 24;
  const at = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - off * 3600e3).toISOString();
  return { today, weekday: get('weekday'), dayStart: at(today), monthStart: at(`${today.slice(0, 7)}-01`), month: `${today.slice(0, 7)}-01` };
}

// PostgREST as the ASKER: their token decides what comes back (RLS).
function userDb({ SUPABASE_URL, SUPABASE_SERVICE_KEY }, token, fetchImpl = fetch) {
  const headers = { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` };
  async function req(path, init = {}) {
    const r = await fetchImpl(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (!r.ok) { const e = new Error(`db ${r.status}: ${(await r.text()).slice(0, 200)}`); e.status = r.status; throw e; }
    return r;
  }
  return {
    async get(path) { return (await req(path)).json(); },
    async getAll(path, maxPages = 10) {
      const out = [];
      for (let p = 0; p < maxPages; p++) {
        const rows = await (await req(path, { headers: { Range: `${p * 1000}-${p * 1000 + 999}`, 'Range-Unit': 'items' } })).json();
        out.push(...rows);
        if (rows.length < 1000) break;
      }
      return out;
    },
    async count(path) {
      const r = await req(path + (path.includes('select=') ? '' : '&select=id'), { headers: { Prefer: 'count=exact', Range: '0-0', 'Range-Unit': 'items' } });
      const total = Number(String(r.headers.get('content-range') || '').split('/')[1]);
      return Number.isFinite(total) ? total : 0;
    },
    // A function that returns rows is cut at PostgREST's 1,000-row limit
    // without a word: conversion_by_month over 450 locations × 10 months
    // stopped in July (2026-12-28). A full page means there may be more, so
    // the next pages are read too (up to 30,000 rows).
    async rpc(fn, args, maxPages = 30) {
      const body = JSON.stringify(args || {});
      const page = async (p) => (await req(`rpc/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(p ? { Range: `${p * 1000}-${p * 1000 + 999}`, 'Range-Unit': 'items' } : {}) }, body })).json();
      const first = await page(0);
      if (!Array.isArray(first) || first.length < 1000) return first;
      const out = first.slice();
      for (let p = 1; p < maxPages; p++) {
        const rows = await page(p);
        if (!Array.isArray(rows)) break;
        out.push(...rows);
        if (rows.length < 1000) break;
      }
      return out;
    },
  };
}

module.exports = function mountDory(app, deps) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY, requireAuth, sbGet, sbInsert, sbPatch, push, jnGet } = deps;
  // One call's summary + transcript, read from CallRail on demand (the same
  // read as GET /wyh/calls/:id/details). The tool checks the asker may see the call.
  const { callrailApi, callrailAccountsFor, CALLRAIL_ACCOUNT_IDS } = deps;
  async function callDetails(callrailId) {
    const { normalizeTranscript, summaryText } = require('../callTranscript');
    const accounts = callrailAccountsFor ? await callrailAccountsFor(callrailId) : (CALLRAIL_ACCOUNT_IDS || []);
    for (const fields of ['call_summary,transcription,conversational_transcript', 'call_summary,transcription']) {
      for (const acct of accounts) {
        const r = await callrailApi(acct, `calls/${enc(callrailId)}.json?fields=${fields}`);
        if (r && r.ok && r.json) {
          return { summary: summaryText(r.json.call_summary), transcript: normalizeTranscript(r.json.conversational_transcript) || normalizeTranscript(r.json.transcription) };
        }
      }
    }
    return { unavailable: true };
  }
  const busy = new Set(); // one question at a time per person
  const progress = require('./progress').makeProgress(); // what the question in flight is doing
  const modelCache = new Map();

  // Read-only SuiteQL against NetSuite with the credentials the Financials sync
  // uses (netsuiteSync.js). Null when NetSuite is not connected.
  let nsCred = null, nsAt = 0;
  async function nsCredentials() {
    if (!nsCred || Date.now() - nsAt > 10 * 60e3) {
      const { supabaseStore, parseKey, decryptSecrets } = require('../netsuiteIntake');
      const key = parseKey(process.env.NETSUITE_ENC_KEY);
      const row = key ? await supabaseStore({ url: SUPABASE_URL, serviceKey: SUPABASE_SERVICE_KEY }).get() : null;
      if (!row) throw new Error('NetSuite credentials are not available');
      nsCred = { accountId: row.account_id, secrets: decryptSecrets(row.secrets, key) };
      nsAt = Date.now();
    }
    return nsCred;
  }
  async function netsuiteQuery(q) {
    const { suiteql } = require('../netsuiteClient');
    const res = await suiteql({ ...(await nsCredentials()), q, limit: 1000 });
    return res.items || [];
  }
  // Every page, for the bank reconciliation. → { lines, truncated }
  async function netsuiteAll(q, maxRows) {
    const { suiteqlAll } = require('../netsuiteClient');
    const { items, truncated } = await suiteqlAll({ ...(await nsCredentials()), q, maxRows });
    return { lines: items, truncated };
  }

  // A job's notes, live from JobNimbus: people's notes of the last 12 months, newest first.
  async function jnNotes(jnId) {
    const { fetchActivities, isHuman, plainNote } = require('../noteReader');
    const since = Math.floor(Date.now() / 1000) - 365 * 86400;
    const acts = await fetchActivities({ jnGet, tag: 'dory' }, [jnId], since, { jn_requests: 0 });
    return acts.filter(isHuman)
      .sort((a, b) => (b.date_created || 0) - (a.date_created || 0))
      .map(a => ({ date: new Date((a.date_created || 0) * 1000).toISOString().slice(0, 10), by: a.created_by_name || null, kind: a.record_type_name || null, text: plainNote(a.note).slice(0, 700) }));
  }

  function modelFor(spec) {
    if (!modelCache.has(spec)) {
      let m = null;
      try { m = makeModel(spec); } catch (err) { console.error('[dory]', err.message); }
      modelCache.set(spec, m);
    }
    return modelCache.get(spec);
  }

  async function serviceRpc(fn, args) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args || {}),
    });
    if (!r.ok) throw new Error(`rpc ${fn} ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }

  async function loadActor(req) {
    const sel = 'id,role,full_name,location_id,location_ids,jn_user_id,is_demo,app_roles(permissions)';
    const rows = await sbGet(`profiles?id=eq.${enc(req.userId)}&select=${sel}`);
    const me = rows && rows[0];
    if (!me || !me.is_demo) return buildActor(me);
    // Presentation logins (owner 2026-12-03): a demo login listed in
    // dory_settings.demo_profile_ids may use Dory; every other demo login
    // (the App Review account) still may not. When the presenting demo ADMIN
    // is "viewing as" another listed login, Dory answers AS that login, so
    // the Owner view is held to the owner's locations like everything else on
    // screen. Nobody else can ask as someone else: the header is ignored
    // unless both sides are listed demo logins and the caller is the admin.
    let allowed = new Set();
    try {
      const s = await sbGet('dory_settings?select=demo_profile_ids&limit=1');
      allowed = new Set(((s && s[0] && s[0].demo_profile_ids) || []).map(String));
    } catch (_) { /* column not there yet: demo logins stay off */ }
    if (!allowed.has(String(me.id))) return null;
    const as = String(req.headers['x-dory-view-as'] || '');
    if (as && as !== String(me.id) && me.role === 'admin' && isUuid(as) && allowed.has(as)) {
      const t = await sbGet(`profiles?id=eq.${enc(as)}&is_demo=is.true&select=${sel}`);
      if (t && t[0]) return buildActor(t[0], { demoAllowed: true });
    }
    return buildActor(me, { demoAllowed: true });
  }
  async function loadSettings() {
    const rows = await sbGet('dory_settings?select=*&limit=1');
    return mergeSettings(rows && rows[0]);
  }
  async function usageFor(userId, bounds) {
    const rows = await serviceRpc('dory_usage_totals', { p_user: userId, p_day_start: bounds.dayStart, p_month_start: bounds.monthStart });
    const r = (Array.isArray(rows) ? rows[0] : rows) || {};
    return { questionsToday: Number(r.questions_today) || 0, heavyToday: Number(r.heavy_today) || 0, monthSpendUsd: Number(r.month_spend) || 0 };
  }

  // Everything under /dory needs a signed-in person who may use Dory.
  function withActor(perm) {
    return (req, res, next) => requireAuth(req, res, async () => {
      try {
        const actor = await loadActor(req);
        if (!actor || !can(actor, 'use_dory')) return res.status(403).json({ error: 'Dory is not available on this account.' });
        if (perm && !can(actor, perm)) return res.status(403).json({ error: 'Access required' });
        req.actor = actor;
        req.userToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        next();
      } catch (err) {
        console.error('[dory] actor', err.message);
        res.status(502).json({ error: 'Could not verify access' });
      }
    });
  }
  const fail = (res, err, what) => { console.error(`[dory] ${what}:`, err.message); res.status(500).json({ error: 'Something went wrong. Try again.' }); };

  // ── Ask ────────────────────────────────────────────────────────────────────
  // What the question in flight is doing, for the "Looking that up" line. Mine only.
  app.get('/dory/progress', withActor(), (req, res) => {
    res.json(progress.get(req.actor.id) || { current: null, done: [] });
  });

  app.post('/dory/messages', withActor(), async (req, res) => {
    const actor = req.actor;
    const text = String((req.body && req.body.text) || '').trim().slice(0, MAX_QUESTION_CHARS);
    if (!text) return res.status(400).json({ error: 'Type a question first.' });
    if (busy.has(actor.id)) return res.status(429).json({ error: 'Dory is still answering your last question.' });
    busy.add(actor.id);
    progress.start(actor.id);
    const onStep = (t) => progress.step(actor.id, t);
    try {
      const bounds = denverBounds();
      const [settings, usage] = await Promise.all([loadSettings(), usageFor(actor.id, bounds)]);
      const gate = checkBudget(settings, actor.role, usage);
      if (!gate.allowed) return res.status(429).json({ error: gate.message, reason: gate.reason, limits: { remaining_today: gate.remainingToday } });

      // Thread: mine, or a new one.
      let threadId = isUuid(req.body.thread_id) ? req.body.thread_id : null;
      let context = null;
      if (threadId) {
        const t = await sbGet(`dory_threads?id=eq.${threadId}&user_id=eq.${actor.id}&archived_at=is.null&select=id,context`);
        if (!t || !t[0]) return res.status(404).json({ error: 'That conversation was not found.' });
        context = t[0].context || null;
      }
      const db = userDb({ SUPABASE_URL, SUPABASE_SERVICE_KEY }, req.userToken);
      if (!threadId) {
        // "Ask Dory" from a job page: the job must be one the asker can see.
        const jobId = req.body.context && req.body.context.job_id;
        if (isUuid(jobId)) {
          const j = await db.get(`jobs?id=eq.${jobId}&select=id,name,client_name,location_id`).catch(() => []);
          if (j && j[0] && inScope(actor, j[0].location_id)) context = { job: { id: j[0].id, name: j[0].name || j[0].client_name || 'this job' } };
        }
        const t = await sbInsert('dory_threads', { user_id: actor.id, title: text.slice(0, 80), context });
        if (!t) throw new Error('thread insert returned nothing');
        threadId = t.id;
      }
      const userRow = await sbInsert('dory_messages', { thread_id: threadId, user_id: actor.id, role: 'user', text });

      const [prior, knowledge, memory, prefs, locs] = await Promise.all([
        sbGet(`dory_messages?thread_id=eq.${threadId}&select=role,text,tool_calls,tool_call_id,tool_name&order=seq.desc&limit=${HISTORY_ROWS}`),
        sbGet('dory_knowledge?is_active=eq.true&select=kind,title,body&order=kind,created_at&limit=200'),
        sbGet(`dory_user_memory?user_id=eq.${actor.id}&is_active=eq.true&select=fact&order=updated_at.desc&limit=40`),
        sbGet(`dory_user_prefs?user_id=eq.${actor.id}&select=learning_enabled`),
        actor.companyWide ? Promise.resolve([]) : db.get('locations?select=id,name&order=name').catch(() => []),
      ]);
      const learning = !(prefs && prefs[0] && prefs[0].learning_enabled === false);
      const { system, prefixChars } = buildSystem({
        actor, knowledge: knowledge || [], today: bounds.today, weekday: bounds.weekday,
        locationNames: (locs || []).filter(l => inScope(actor, l.id)).map(l => l.name),
        memory: learning ? (memory || []) : [], context,
      });
      const history = historyFromRows((prior || []).slice().reverse());

      const fastSpec = settings.model_fast || process.env.DORY_MODEL_FAST || DEFAULT_FAST;
      const strongSpec = settings.model_strong || process.env.DORY_MODEL_STRONG || DEFAULT_STRONG;
      const ctx = { actor, db, svc: userDb({ SUPABASE_URL, SUPABASE_SERVICE_KEY }, SUPABASE_SERVICE_KEY), netsuite: process.env.NETSUITE_ENC_KEY ? netsuiteQuery : null, netsuiteAll: process.env.NETSUITE_ENC_KEY ? netsuiteAll : null, jnNotes: jnGet ? jnNotes : null, callDetails: callrailApi ? callDetails : null, deepAllowed: settings.heavy_roles.includes(actor.role), today: bounds.today };
      // One deep analysis per question: checked when Dory first reaches for a deep tool.
      const deepGate = async () => { const g = checkBudget(settings, actor.role, usage, { heavy: true }); return { ok: g.allowed, message: g.message }; };
      const strongForDeep = strongSpec !== fastSpec ? modelFor(strongSpec) : null;
      let spec = fastSpec, tier = 'fast', out;
      const fast = modelFor(fastSpec);
      if (!fast) return res.status(503).json({ error: 'Dory is not set up yet: the model key is missing on the server.' });
      try {
        out = await answer({ model: fast, strongModel: strongForDeep, deepGate, system, systemPrefixChars: prefixChars, history, ctx, onStep });
      } catch (err) {
        // The cheap model failed outright: one retry on the strong one, unless the budget is spent.
        const strong = gate.tier === 'normal' && strongSpec !== fastSpec ? modelFor(strongSpec) : null;
        if (!strong) throw err;
        console.warn('[dory] fast model failed, retrying on strong:', err.message);
        spec = strongSpec; tier = 'strong';
        ctx.gaps = [];
        out = await answer({ model: strong, deepGate, system, systemPrefixChars: prefixChars, history, ctx, onStep });
        out.usageBy = { fast: { input: 0, cached: 0, cacheWrite: 0, output: 0 }, strong: out.usage };
      }
      // A deep analysis ran its later rounds on the strong model.
      if (out.deep && strongForDeep && tier === 'fast') { spec = strongSpec; tier = 'deep'; }

      // Persist the turn in the neutral shape. Tool rows keep the model's replay
      // intact; the last assistant row is what the person sees.
      let finalRow = null;
      for (const s of out.steps) {
        const isFinal = s === out.steps[out.steps.length - 1];
        const row = await sbInsert('dory_messages', {
          thread_id: threadId, user_id: actor.id, role: s.role,
          text: s.role === 'tool' ? String(s.result || '') : (s.text || ''),
          tool_calls: s.toolCalls || null, tool_call_id: s.toolCallId || null, tool_name: s.name || null,
          sources: isFinal ? out.sources : null, model: s.role === 'assistant' ? spec : null,
        });
        if (isFinal) finalRow = row;
      }
      const modelName = (s) => s.split(':').slice(1).join(':');
      const cost = costUsd(modelName(fastSpec), out.usageBy.fast) + costUsd(modelName(strongSpec), out.usageBy.strong);
      await sbInsert('dory_usage', {
        user_id: actor.id, thread_id: threadId, message_id: finalRow && finalRow.id, model: spec, tier,
        input_tokens: out.usage.input + out.usage.cacheWrite, cached_tokens: out.usage.cached, output_tokens: out.usage.output,
        cost_usd: cost, heavy: !!out.deep, tool_calls: out.toolCalls, denied: out.denied, prompt_version: PROMPT_VERSION,
        question: text.slice(0, 300), gap: out.gap || null, failed: out.failed || 0,
      }).catch(err => console.error('[dory] usage insert', err.message));
      sbPatch('dory_threads', `id=eq.${threadId}`, { updated_at: new Date().toISOString() }).catch(() => {});
      maybeAlert(settings, usage.monthSpendUsd + cost, bounds).catch(() => {});

      res.json({
        thread_id: threadId,
        question_id: userRow && userRow.id,
        message: { id: finalRow && finalRow.id, role: 'assistant', text: out.text, sources: out.sources, created_at: (finalRow && finalRow.created_at) || new Date().toISOString() },
        limits: { remaining_today: Math.max(0, gate.remainingToday - 1) },
      });
    } catch (err) {
      fail(res, err, 'ask');
    } finally {
      busy.delete(actor.id);
      progress.end(actor.id);
    }
  });

  // One push to the admins the first time a month crosses the alert line.
  async function maybeAlert(settings, spend, bounds) {
    const budget = settings.monthly_budget_usd;
    if (!(budget > 0) || spend < (budget * settings.alert_pct) / 100) return;
    const claimed = await sbPatch('dory_settings', `id=eq.true&or=(budget_alert_month.is.null,budget_alert_month.lt.${bounds.month})`, { budget_alert_month: bounds.month });
    if (!claimed || !claimed.length || !push) return;
    const admins = await sbGet('profiles?role=eq.admin&select=id');
    const over = spend >= budget;
    await push.toProfiles((admins || []).map(a => a.id), {
      title: over ? 'Dory reached its monthly budget' : `Dory is at ${settings.alert_pct}% of its monthly budget`,
      body: over ? `$${spend.toFixed(0)} of $${budget}. Dory now answers on the cheap model only until next month.` : `$${spend.toFixed(0)} of $${budget} used so far this month.`,
      data: { type: 'dory_budget' },
    }, 'dory');
  }

  // ── Me ─────────────────────────────────────────────────────────────────────
  app.get('/dory/me', withActor(), async (req, res) => {
    try {
      const bounds = denverBounds();
      const [settings, usage, prefs] = await Promise.all([
        loadSettings(), usageFor(req.actor.id, bounds),
        sbGet(`dory_user_prefs?user_id=eq.${req.actor.id}&select=learning_enabled,notice_seen_at`),
      ]);
      const gate = checkBudget(settings, req.actor.role, usage);
      const p = (prefs && prefs[0]) || {};
      res.json({
        enabled: settings.enabled, remaining_today: gate.remainingToday, blocked: gate.allowed ? null : gate.message,
        deep_remaining_today: settings.heavy_roles.includes(req.actor.role) ? Math.max(0, settings.heavy_daily_quota - usage.heavyToday) : 0,
        notice_seen: !!p.notice_seen_at, learning_enabled: p.learning_enabled !== false, can_manage: can(req.actor, 'manage_dory'),
      });
    } catch (err) { fail(res, err, 'me'); }
  });
  app.post('/dory/me/notice', withActor(), async (req, res) => {
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/dory_user_prefs?on_conflict=user_id`, {
        method: 'POST',
        headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ user_id: req.actor.id, notice_seen_at: new Date().toISOString() }),
      });
      res.json({ ok: true });
    } catch (err) { fail(res, err, 'notice'); }
  });

  // ── My conversations ───────────────────────────────────────────────────────
  const shown = (rows) => (rows || []).filter(m => m.role === 'user' || (m.role === 'assistant' && !(Array.isArray(m.tool_calls) && m.tool_calls.length)))
    .map(m => ({ id: m.id, role: m.role, text: m.text, sources: m.sources || [], created_at: m.created_at, rating: m.rating ?? null }));

  app.get('/dory/threads', withActor(), async (req, res) => {
    try {
      const rows = await sbGet(`dory_threads?user_id=eq.${req.actor.id}&archived_at=is.null&select=id,title,updated_at&order=updated_at.desc&limit=50`);
      res.json({ threads: rows || [] });
    } catch (err) { fail(res, err, 'threads'); }
  });
  app.get('/dory/threads/:id', withActor(), async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Not found' });
      const t = await sbGet(`dory_threads?id=eq.${req.params.id}&user_id=eq.${req.actor.id}&archived_at=is.null&select=id,title,context`);
      if (!t || !t[0]) return res.status(404).json({ error: 'Not found' });
      const [rows, fb] = await Promise.all([
        sbGet(`dory_messages?thread_id=eq.${req.params.id}&select=id,role,text,tool_calls,sources,created_at&order=seq&limit=400`),
        sbGet(`dory_feedback?user_id=eq.${req.actor.id}&select=message_id,rating&limit=400`),
      ]);
      const rating = new Map((fb || []).map(f => [f.message_id, f.rating]));
      res.json({ thread: t[0], messages: shown((rows || []).map(m => ({ ...m, rating: rating.get(m.id) }))) });
    } catch (err) { fail(res, err, 'thread'); }
  });
  app.delete('/dory/threads/:id', withActor(), async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Not found' });
      await sbPatch('dory_threads', `id=eq.${req.params.id}&user_id=eq.${req.actor.id}`, { archived_at: new Date().toISOString() });
      res.json({ ok: true });
    } catch (err) { fail(res, err, 'archive'); }
  });
  app.post('/dory/messages/:id/feedback', withActor(), async (req, res) => {
    try {
      const rating = Number(req.body && req.body.rating);
      if (!isUuid(req.params.id) || ![1, -1].includes(rating)) return res.status(400).json({ error: 'Bad feedback' });
      const m = await sbGet(`dory_messages?id=eq.${req.params.id}&user_id=eq.${req.actor.id}&role=eq.assistant&select=id`);
      if (!m || !m[0]) return res.status(404).json({ error: 'Not found' });
      const r = await fetch(`${SUPABASE_URL}/rest/v1/dory_feedback?on_conflict=message_id,user_id`, {
        method: 'POST',
        headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ message_id: req.params.id, user_id: req.actor.id, rating, correction: String((req.body && req.body.correction) || '').trim().slice(0, 1000) || null }),
      });
      if (!r.ok) throw new Error(`feedback ${r.status}`);
      res.json({ ok: true });
    } catch (err) { fail(res, err, 'feedback'); }
  });

  // Open items for "Needs a look" (dory/review.js): flagged questions not yet
  // marked looked at, newest first, capped at 200.
  async function loadFlagged() {
    const cols = 'id,user_id,thread_id,message_id,question,gap,denied,failed,reviewed_at,created_at';
    const [usage, feedback] = await Promise.all([
      sbGet(`dory_usage?reviewed_at=is.null&or=(gap.not.is.null,denied.gt.0,failed.gt.0)&select=${cols}&order=created_at.desc&limit=200`),
      sbGet('dory_feedback?rating=eq.-1&reviewed_at=is.null&select=message_id,user_id,correction,created_at&order=created_at.desc&limit=200'),
    ]);
    const usageRows = (usage || []).slice();
    const have = new Set(usageRows.map(u => u.message_id));
    const fbIds = (feedback || []).map(f => f.message_id).filter(id => isUuid(id) && !have.has(id));
    if (fbIds.length) usageRows.push(...((await sbGet(`dory_usage?message_id=in.(${fbIds.join(',')})&select=${cols}`)) || []));
    // Rows saved before `question` was stored: find the question in the thread.
    const need = [...new Set([...usageRows.filter(u => !u.question).map(u => u.message_id), ...fbIds].filter(isUuid))];
    let questionOf = new Map();
    if (need.length) {
      const answers = (await sbGet(`dory_messages?id=in.(${need.join(',')})&select=id,thread_id,seq`)) || [];
      const threads = [...new Set(answers.map(a => a.thread_id))];
      const asked = threads.length ? (await sbGet(`dory_messages?thread_id=in.(${threads.join(',')})&role=eq.user&select=thread_id,seq,text&order=seq&limit=1000`)) || [] : [];
      questionOf = questionsForAnswers(answers, asked);
      const threadOf = new Map(answers.map(a => [a.id, a.thread_id]));
      for (const f of feedback || []) f.thread_id = threadOf.get(f.message_id) || null;
    }
    const people = [...new Set([...usageRows.map(u => u.user_id), ...(feedback || []).map(f => f.user_id)].filter(isUuid))];
    const names = people.length ? await sbGet(`profiles?select=id,full_name&id=in.(${people.join(',')})`) : [];
    return buildFlagged({ usageRows, feedbackRows: feedback || [], questionOf, names: new Map((names || []).map(n => [n.id, n.full_name])) });
  }

  app.get('/dory/admin/flagged', withActor('manage_dory'), async (req, res) => {
    try { res.json({ items: await loadFlagged() }); } catch (err) { fail(res, err, 'flagged'); }
  });
  // "Mark looked at": clears the question from the list.
  app.post('/dory/admin/flagged/reviewed', withActor('manage_dory'), async (req, res) => {
    try {
      const { usage_id, message_id } = req.body || {};
      if (!isUuid(usage_id) && !isUuid(message_id)) return res.status(400).json({ error: 'Nothing to mark' });
      const now = new Date().toISOString();
      if (isUuid(usage_id)) await sbPatch('dory_usage', `id=eq.${usage_id}`, { reviewed_at: now, reviewed_by: req.actor.id });
      if (isUuid(message_id)) await sbPatch('dory_feedback', `message_id=eq.${message_id}&rating=eq.-1`, { reviewed_at: now });
      res.json({ ok: true });
    } catch (err) { fail(res, err, 'mark reviewed'); }
  });

  // ── Admin (manage_dory) ────────────────────────────────────────────────────
  app.get('/dory/admin/overview', withActor('manage_dory'), async (req, res) => {
    try {
      const bounds = denverBounds();
      const [rows, people, flagged] = await Promise.all([
        sbGet('dory_settings?select=*&limit=1'),
        serviceRpc('dory_usage_by_user', { p_month_start: bounds.monthStart }),
        loadFlagged().catch(() => []),
      ]);
      const settings = mergeSettings(rows && rows[0]);
      const list = Array.isArray(people) ? people : [];
      res.json({
        settings: { ...settings, model_fast: settings.model_fast || process.env.DORY_MODEL_FAST || DEFAULT_FAST, model_strong: settings.model_strong || process.env.DORY_MODEL_STRONG || DEFAULT_STRONG },
        month: bounds.month,
        month_spend_usd: list.reduce((s, r) => s + (Number(r.cost_usd) || 0), 0),
        month_questions: list.reduce((s, r) => s + (Number(r.questions) || 0), 0),
        month_people: list.length,
        flagged_open: flagged.length,
        people: list.slice(0, 100),
      });
    } catch (err) { fail(res, err, 'overview'); }
  });
  app.put('/dory/admin/settings', withActor('manage_dory'), async (req, res) => {
    try {
      const b = req.body || {};
      const patch = { updated_at: new Date().toISOString(), updated_by: req.actor.id };
      if (typeof b.enabled === 'boolean') patch.enabled = b.enabled;
      if (b.daily_caps && typeof b.daily_caps === 'object') {
        patch.daily_caps = {};
        for (const [k, v] of Object.entries(b.daily_caps)) if (Number.isFinite(Number(v)) && Number(v) >= 0) patch.daily_caps[k] = Math.floor(Number(v));
      }
      for (const k of ['monthly_budget_usd', 'alert_pct', 'heavy_daily_quota']) if (Number.isFinite(Number(b[k])) && Number(b[k]) >= 0 && b[k] !== null && b[k] !== '') patch[k] = Number(b[k]);
      for (const k of ['model_fast', 'model_strong']) {
        if (b[k] === null || b[k] === '') patch[k] = null;
        else if (typeof b[k] === 'string') {
          try { makeModel(b[k]); } catch (err) { return res.status(400).json({ error: err.message }); }
          patch[k] = b[k].trim();
        }
      }
      const r = await fetch(`${SUPABASE_URL}/rest/v1/dory_settings?on_conflict=id`, {
        method: 'POST',
        headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ id: true, ...patch }),
      });
      if (!r.ok) throw new Error(`settings ${r.status}: ${(await r.text()).slice(0, 200)}`);
      modelCache.clear();
      res.json({ settings: mergeSettings((await r.json())[0]) });
    } catch (err) { fail(res, err, 'settings'); }
  });
  app.get('/dory/admin/knowledge', withActor('manage_dory'), async (req, res) => {
    try { res.json({ items: (await sbGet('dory_knowledge?select=id,kind,title,body,is_active,updated_at&order=kind,created_at&limit=300')) || [] }); } catch (err) { fail(res, err, 'knowledge'); }
  });
  app.post('/dory/admin/knowledge', withActor('manage_dory'), async (req, res) => {
    try {
      const b = req.body || {};
      const body = String(b.body || '').trim().slice(0, 600);
      if (!body) return res.status(400).json({ error: 'Write the rule first.' });
      const row = await sbInsert('dory_knowledge', { kind: b.kind === 'term' ? 'term' : 'rule', title: String(b.title || '').trim().slice(0, 80) || null, body, created_by: req.actor.id });
      res.json({ item: row });
    } catch (err) { fail(res, err, 'knowledge add'); }
  });
  app.patch('/dory/admin/knowledge/:id', withActor('manage_dory'), async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Not found' });
      const b = req.body || {}, patch = { updated_at: new Date().toISOString() };
      if (typeof b.is_active === 'boolean') patch.is_active = b.is_active;
      if (typeof b.body === 'string' && b.body.trim()) patch.body = b.body.trim().slice(0, 600);
      if (typeof b.title === 'string') patch.title = b.title.trim().slice(0, 80) || null;
      const rows = await sbPatch('dory_knowledge', `id=eq.${req.params.id}`, patch);
      res.json({ item: rows && rows[0] });
    } catch (err) { fail(res, err, 'knowledge edit'); }
  });
  // Conversation review. Users are told on first use that an admin may read these.
  app.get('/dory/admin/threads', withActor('manage_dory'), async (req, res) => {
    try {
      const who = isUuid(req.query.user_id) ? `&user_id=eq.${req.query.user_id}` : '';
      const rows = await sbGet(`dory_threads?select=id,title,user_id,updated_at${who}&order=updated_at.desc&limit=100`);
      const ids = [...new Set((rows || []).map(r => r.user_id))];
      const names = ids.length ? await sbGet(`profiles?select=id,full_name&id=in.(${ids.join(',')})`) : [];
      const by = new Map((names || []).map(n => [n.id, n.full_name]));
      const open = new Set((await loadFlagged().catch(() => [])).map(f => f.thread_id));
      res.json({ threads: (rows || []).map(r => ({ ...r, user_name: by.get(r.user_id) || 'Unknown', flagged: open.has(r.id) })) });
    } catch (err) { fail(res, err, 'admin threads'); }
  });
  app.get('/dory/admin/threads/:id', withActor('manage_dory'), async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Not found' });
      const rows = await sbGet(`dory_messages?thread_id=eq.${req.params.id}&select=id,role,text,tool_calls,tool_name,sources,created_at&order=seq&limit=400`);
      const ids = (rows || []).filter(m => m.role === 'assistant').map(m => m.id);
      const fb = ids.length ? await sbGet(`dory_feedback?message_id=in.(${ids.join(',')})&select=message_id,rating,correction`) : [];
      const rated = new Map((fb || []).map(f => [f.message_id, f]));
      console.log(`[dory] review: ${req.actor.name} opened thread ${req.params.id}`);
      res.json({
        messages: shown((rows || []).map(m => ({ ...m, rating: rated.has(m.id) ? rated.get(m.id).rating : null }))).map(m => ({ ...m, correction: (rated.get(m.id) || {}).correction || null })),
        lookups: (rows || []).filter(m => m.role === 'tool').map(m => m.tool_name),
      });
    } catch (err) { fail(res, err, 'admin thread'); }
  });

  // Speaking and listening (dory/voice.js).
  require('./voice')(app, {
    withActor, loadSettings, usageFor, denverBounds, modelFor, sbGet, sbInsert, sbPatch, fail,
    makeRateLimiter: require('../homeowner').makeRateLimiter,
    fastSpec: (settings) => settings.model_fast || process.env.DORY_MODEL_FAST || DEFAULT_FAST,
  });
};

module.exports.denverBounds = denverBounds;
module.exports.userDb = userDb;
