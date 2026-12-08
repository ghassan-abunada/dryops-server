'use strict';
// ── Dory: speaking and listening (routes) ────────────────────────────────────
// Mounted from dory/index.js.
//
//   POST /dory/transcribe            { audio_b64, mime, seconds } → { text }
//   POST /dory/messages/:id/speak    → { url, spoken }   a short spoken version of one of MY answers
//   GET  /dory/speech/:token.wav     the clip (no login: the token is the key, 10 minutes)
//
// The question is then asked through POST /dory/messages like a typed one, so
// access, caps and the answer are exactly the same. Clips are never stored:
// the recording is transcribed and dropped, the spoken answer lives in memory
// for ten minutes. Cost goes to dory_audio_usage and counts in the monthly budget.

const crypto = require('crypto');
const { makeTranscriber, makeSpeaker, cleanMime, spokenVersion, vocabularyFor } = require('./speech');
const { costUsd } = require('./models');
const { checkBudget } = require('./budget');

const MAX_AUDIO_BYTES = 1.4 * 1024 * 1024;
const MAX_SECONDS = 60;
const CLIP_TTL_MS = 10 * 60 * 1000;
const MAX_CLIPS = 300;
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

module.exports = function mountDoryVoice(app, h) {
  const { withActor, loadSettings, usageFor, denverBounds, modelFor, fastSpec, sbGet, sbInsert, sbPatch, makeRateLimiter, fail } = h;
  // A person may dictate a few takes per question: three recordings per question allowed, per 10 minutes.
  const sttLimiter = makeRateLimiter({ limit: 40, windowMs: 10 * 60 * 1000 });
  const ttsLimiter = makeRateLimiter({ limit: 40, windowMs: 10 * 60 * 1000 });
  const clips = new Map(); // token → { audio, mime, exp }
  let stt, tts;
  const transcriber = () => (stt === undefined ? (stt = safe(() => makeTranscriber(process.env.DORY_STT))) : stt);
  const speaker = () => (tts === undefined ? (tts = safe(() => makeSpeaker(process.env.DORY_TTS))) : tts);
  function safe(fn) { try { return fn(); } catch (err) { console.error('[dory voice]', err.message); return null; } }

  const logAudio = (row) => sbInsert('dory_audio_usage', row).catch(err => console.error('[dory voice] usage', err.message));

  async function gate(req, res) {
    const bounds = denverBounds();
    const [settings, usage] = await Promise.all([loadSettings(), usageFor(req.actor.id, bounds)]);
    const g = checkBudget(settings, req.actor.role, usage);
    if (!g.allowed) { res.status(429).json({ error: g.message, reason: g.reason }); return null; }
    return { settings, usage };
  }

  app.post('/dory/transcribe', withActor(), async (req, res) => {
    try {
      const b = req.body || {};
      const mime = cleanMime(b.mime);
      if (!mime) return res.status(415).json({ error: 'That recording format is not supported.' });
      const audio = Buffer.from(String(b.audio_b64 || ''), 'base64');
      if (audio.length < 800) return res.status(422).json({ error: "I didn't catch that. Try again." });
      if (audio.length > MAX_AUDIO_BYTES) return res.status(413).json({ error: 'That recording is too long. Keep it under a minute.' });
      if (!sttLimiter.hit(req.actor.id)) return res.status(429).json({ error: 'Too many recordings in a row. Give it a few minutes, or type the question.' });
      if (!(await gate(req, res))) return;
      const t = transcriber();
      if (!t) return res.status(503).json({ error: 'Voice is not set up on the server yet.' });

      // Names this person is likely to say: their locations and teammates.
      const scopeLocs = req.actor.companyWide ? '' : `&id=in.(${req.actor.locs.map(id => `"${String(id).replace(/"/g, '')}"`).join(',') || '"00000000-0000-0000-0000-000000000000"'})`;
      const [locs, people] = await Promise.all([
        sbGet(`locations?select=name&status=eq.active${scopeLocs}&order=name&limit=40`),
        sbGet(`profiles?select=full_name,location_ids&role=neq.lead_source&full_name=not.is.null&limit=300`),
      ]);
      const mates = (people || []).filter(p => req.actor.companyWide || (p.location_ids || []).some(id => req.actor.locs.includes(String(id)))).map(p => p.full_name).slice(0, 45);
      const seconds = Math.min(MAX_SECONDS, Math.max(0, Number(b.seconds) || 0));
      const out = await t.transcribe({ audio, mime, seconds, vocabulary: vocabularyFor({ locations: (locs || []).map(l => l.name), people: mates }) });
      logAudio({ user_id: req.actor.id, kind: 'stt', seconds: seconds || null, chars: out.text.length, model: t.name, cost_usd: out.cost });
      if (!out.text) return res.status(422).json({ error: "I didn't catch that. Try again." });
      res.json({ text: out.text.slice(0, 2000) });
    } catch (err) {
      if (err.status === 415) return res.status(415).json({ error: 'That recording format is not supported.' });
      fail(res, err, 'transcribe');
    }
  });

  app.post('/dory/messages/:id/speak', withActor(), async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Not found' });
      const rows = await sbGet(`dory_messages?id=eq.${req.params.id}&user_id=eq.${req.actor.id}&role=eq.assistant&select=id,text,spoken`);
      const m = rows && rows[0];
      if (!m || !m.text) return res.status(404).json({ error: 'Not found' });
      if (!ttsLimiter.hit(req.actor.id)) return res.status(429).json({ error: 'Too many read-alouds in a row. Give it a few minutes.' });
      const g = await gate(req, res);
      if (!g) return;
      const s = speaker();
      if (!s) return res.status(503).json({ error: 'Voice is not set up on the server yet.' });

      let spoken = m.spoken, rewriteCost = 0;
      if (!spoken) {
        const spec = fastSpec(g.settings);
        const v = await spokenVersion(modelFor(spec), m.text);
        spoken = v.text;
        rewriteCost = v.usage ? costUsd(spec.split(':').slice(1).join(':'), v.usage) : 0;
        sbPatch('dory_messages', `id=eq.${m.id}`, { spoken }).catch(() => {});
      }
      const out = await s.speak({ text: spoken });
      logAudio({ user_id: req.actor.id, kind: 'tts', seconds: out.seconds || null, chars: spoken.length, model: s.name, cost_usd: out.cost + rewriteCost });

      const now = Date.now();
      for (const [k, c] of clips) if (c.exp < now) clips.delete(k);
      while (clips.size >= MAX_CLIPS) clips.delete(clips.keys().next().value);
      const token = crypto.randomBytes(24).toString('base64url');
      clips.set(token, { audio: out.audio, mime: out.mime, exp: now + CLIP_TTL_MS });
      res.json({ url: `https://${req.get('host')}/dory/speech/${token}.wav`, spoken });
    } catch (err) { fail(res, err, 'speak'); }
  });

  app.get('/dory/speech/:token.wav', (req, res) => {
    const c = clips.get(String(req.params.token || ''));
    if (!c || c.exp < Date.now()) return res.status(404).end();
    const total = c.audio.length;
    const base = { 'Content-Type': c.mime || 'audio/wav', 'Cache-Control': 'private, max-age=600', 'Accept-Ranges': 'bytes' };
    // iOS's player asks for byte ranges and will not play a clip served without them.
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
      let end = m[1] && m[2] ? Number(m[2]) : total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) return res.status(416).set({ 'Content-Range': `bytes */${total}` }).end();
      end = Math.min(end, total - 1);
      res.status(206).set({ ...base, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': String(end - start + 1) });
      return res.end(c.audio.subarray(start, end + 1));
    }
    res.set({ ...base, 'Content-Length': String(total) });
    res.end(c.audio);
  });
};

module.exports.MAX_SECONDS = MAX_SECONDS;
