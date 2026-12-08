'use strict';
// ── Dory: speech adapters ────────────────────────────────────────────────────
// Like the chat model (models.js), the speech models sit behind two calls so
// they can be swapped by config:
//
//   transcriber.transcribe({ audio: Buffer, mime, vocabulary }) → { text, usage, cost }
//   speaker.speak({ text })                                     → { audio: Buffer, mime, usage, cost }
//
//   DORY_STT = provider:model            default gemini:gemini-3.5-transcribe
//   DORY_TTS = provider:model[:voice]    default gemini:gemini-3.8-flash-lite-tts:Fola (a library voice, looked up by name)
//
// Gemini shapes follow the Interactions API as documented 2026-12-02
// (aistudio.google.com/docs/transcribe, /docs/speech-generation): snake_case
// keys, `store: false` so Google keeps neither the clip nor the transcript, the
// vocabulary as transcription_config.custom_vocabulary, and TTS returning a
// complete 24 kHz mono WAV.

const { withRetry } = require('../noteReader');

// $ per 1M tokens. TTS uses the rate that applies from 2027-01-01 so the budget errs high.
const RATES = {
  'gemini-3.5-transcribe': { audioIn: 2, textOut: 12 },
  'gemini-3.8-flash-lite-tts': { textIn: 1, audioOut: 12 },
  'gemini-3.8-flash-tts': { textIn: 1.5, audioOut: 18 },
};
const AUDIO_TOKENS_PER_SECOND = 25;

// What browsers and phones record → the MIME type the model lists.
const MIME = {
  'audio/webm': 'audio/webm', 'audio/ogg': 'audio/ogg', 'audio/opus': 'audio/opus',
  'audio/mp4': 'audio/m4a', 'audio/m4a': 'audio/m4a', 'audio/x-m4a': 'audio/m4a', 'audio/aac': 'audio/aac',
  'audio/wav': 'audio/wav', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'audio/mpeg': 'audio/mpeg', 'audio/mp3': 'audio/mp3',
};
// "audio/webm;codecs=opus" → "audio/webm"; null when it is not audio we take.
function cleanMime(mime) {
  return MIME[String(mime || '').split(';')[0].trim().toLowerCase()] || null;
}

function tokensOf(usage, key, modality) {
  const list = usage && usage[key];
  const hit = Array.isArray(list) ? list.find(m => m && m.modality === modality) : null;
  return hit ? Number(hit.tokens) || 0 : null;
}

function sttCost(model, usage, seconds) {
  const r = RATES[model] || RATES['gemini-3.5-transcribe'];
  const audio = tokensOf(usage, 'input_tokens_by_modality', 'audio') ?? (usage && Number(usage.total_input_tokens)) ?? null;
  const text = (usage && Number(usage.total_output_tokens)) || 0;
  // No usage in the reply: price the clip by its length.
  const audioTokens = audio != null && audio > 0 ? audio : Math.ceil((seconds || 0) * AUDIO_TOKENS_PER_SECOND);
  return (audioTokens * r.audioIn + text * r.textOut) / 1e6;
}
function ttsCost(model, usage, seconds) {
  const r = RATES[model] || RATES['gemini-3.8-flash-lite-tts'];
  const text = (usage && Number(usage.total_input_tokens)) || 0;
  const audio = tokensOf(usage, 'output_tokens_by_modality', 'audio') ?? (usage && Number(usage.total_output_tokens)) ?? null;
  const audioTokens = audio != null && audio > 0 ? audio : Math.ceil((seconds || 0) * AUDIO_TOKENS_PER_SECOND);
  return (text * r.textIn + audioTokens * r.audioOut) / 1e6;
}

// Seconds of sound in a 16-bit mono WAV (44-byte header).
function wavSeconds(buf, sampleRate = 24000) {
  return buf && buf.length > 44 ? (buf.length - 44) / (sampleRate * 2) : 0;
}

function geminiClient(opts) {
  if (opts && opts.client) return opts.client;
  if (!process.env.GEMINI_API_KEY) return null;
  const { GoogleGenAI } = require('@google/genai');
  return new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { apiVersion: 'v1beta' } });
}

function geminiTranscriber(model, opts) {
  const ai = geminiClient(opts);
  if (!ai) return null;
  return {
    name: `gemini:${model}`, model,
    async transcribe({ audio, mime, vocabulary = [], seconds = 0 }) {
      const type = cleanMime(mime);
      if (!type) throw Object.assign(new Error(`unsupported audio type ${mime}`), { status: 415 });
      const terms = [...new Set(vocabulary.map(v => String(v || '').trim()).filter(v => v.length > 1 && v.length <= 60))].slice(0, 100);
      const r = await withRetry(() => ai.interactions.create({
        model,
        input: [{ type: 'audio', data: audio.toString('base64'), mime_type: type }],
        // No language hint: the model detects it and follows English / Spanish switching.
        generation_config: { transcription_config: { mode: 'smart', ...(terms.length ? { custom_vocabulary: terms } : {}) } },
        store: false,
      }), 2);
      const text = String(r.output_text || '').replace(/\s+/g, ' ').trim();
      return { text, usage: r.usage || null, cost: sttCost(model, r.usage, seconds) };
    },
  };
}

// The 30 studio voices are named directly. Any other name (say "Fola") is a
// voice from Google's extended library: it is looked up once by its display
// name and tried by id, then by name. If none of that speaks, the fallback
// voice does, so an answer is never left silent over a voice name.
const PREBUILT_VOICES = new Set(['Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat']);
const FALLBACK_VOICE = 'Sulafat';
const DEFAULT_VOICE = 'Fola';

function isDirectVoice(voice) {
  return PREBUILT_VOICES.has(voice) || /^voice(key)?_/.test(voice);
}

/** The values worth trying for a library voice: its id first, then its name, then the fallback. */
async function voiceCandidates(ai, voice) {
  if (isDirectVoice(voice)) return [voice];
  const out = [];
  try {
    const r = await ai.voices.list({ search: voice, page_size: 50 });
    let rows = (r && (r.voices || r.page)) || [];
    if (!Array.isArray(rows) && r && typeof r[Symbol.asyncIterator] === 'function') {
      rows = [];
      for await (const v of r) { rows.push(v); if (rows.length >= 50) break; }
    }
    const want = voice.toLowerCase();
    const name = v => String(v.display_name || v.displayName || '').toLowerCase();
    const hit = rows.find(v => name(v) === want) || rows.find(v => name(v).split(/[\s(,-]/)[0] === want);
    if (hit && hit.id) out.push(String(hit.id));
  } catch (err) {
    console.error('[dory voice] voice lookup', err.message);
  }
  out.push(voice);
  if (!out.includes(FALLBACK_VOICE)) out.push(FALLBACK_VOICE);
  return out;
}

function geminiSpeaker(model, voice, opts) {
  const ai = geminiClient(opts);
  if (!ai) return null;
  let used = null;       // the value that spoke last time
  let candidates = null; // resolved once
  return {
    // What actually spoke goes in the usage log, so a fallback is visible there.
    get name() { return `gemini:${model}:${used && used !== voice ? `${voice}=${used}` : voice}`; },
    model, voice,
    async speak({ text }) {
      if (!candidates) candidates = await voiceCandidates(ai, voice);
      const order = used ? [used] : candidates;
      let r = null, lastErr = null;
      for (const v of order) {
        try {
          r = await withRetry(() => ai.interactions.create({
            model,
            input: [{ type: 'user_input', content: [{ type: 'text', text }] }],
            response_format: { type: 'audio' },
            generation_config: { speech_config: [{ voice: v }] },
            store: false,
          }), order.length > 1 ? 0 : 2);
          if (used !== v) { used = v; if (v !== candidates[0]) console.error(`[dory voice] "${voice}" did not speak; using "${v}"`); }
          break;
        } catch (err) { lastErr = err; r = null; }
      }
      if (!r) throw lastErr || new Error('the speech model did not answer');
      const out = r.output_audio;
      if (!out || !out.data) throw new Error('the speech model returned no audio');
      const audio = Buffer.from(out.data, 'base64');
      return { audio, mime: String(out.mime_type || 'audio/wav').split(';')[0], usage: r.usage || null, cost: ttsCost(model, r.usage, wavSeconds(audio)), seconds: wavSeconds(audio) };
    },
  };
}

function makeTranscriber(spec, opts) {
  const [kind, ...rest] = String(spec || 'gemini:gemini-3.5-transcribe').split(':');
  const model = rest.join(':');
  if (kind === 'gemini' && model) return geminiTranscriber(model, opts);
  throw new Error(`DORY_STT "${spec}": use gemini:<model>`);
}
function makeSpeaker(spec, opts) {
  const [kind, model, voice] = String(spec || `gemini:gemini-3.8-flash-lite-tts:${DEFAULT_VOICE}`).split(':');
  if (kind === 'gemini' && model) return geminiSpeaker(model, voice || DEFAULT_VOICE, opts);
  throw new Error(`DORY_TTS "${spec}": use gemini:<model>[:voice]`);
}

// ── What gets spoken ─────────────────────────────────────────────────────────
// An answer is written to be read; lists of figures are tiring to hear. The
// spoken version is a short rewrite: the point, the one or two figures that
// matter, numbers and dates as words. The full answer stays on screen.
const SPOKEN_SYSTEM = `You turn a written answer into what a calm colleague would say out loud.
- One to three short sentences, at most 320 characters. Lead with the answer.
- Keep only the one or two figures that matter most. If there is a longer list, say how many items and that the rest is on screen.
- Write numbers, money, dates and times the way they are spoken: "twelve thousand four hundred dollars", "March third", "eight to ten a.m.", "twenty-seven percent".
- No lists, no symbols, no abbreviations that are not said aloud. Spell out "WYH" as "Wash Your Hands".
- Same language as the answer. Do not add anything that is not in the answer.
Reply with the spoken text only.`;

// Text safe to hand a speech model when the rewrite is unavailable.
function plainForSpeech(text, max = 320) {
  const s = String(text || '').replace(/\r/g, '').split('\n').map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').replace(/\*\*|__|`|#+\s/g, '').trim()).filter(Boolean).join('. ').replace(/\.\.+/g, '.').replace(/\s+/g, ' ');
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '));
  return (stop > 80 ? cut.slice(0, stop + 1) : cut.replace(/\s+\S*$/, '')) + (stop > 80 ? ' The rest is on screen.' : '…');
}

async function spokenVersion(model, answer) {
  const fallback = plainForSpeech(answer);
  if (!model) return { text: fallback, usage: null };
  try {
    const r = await model.chat({ system: SPOKEN_SYSTEM, messages: [{ role: 'user', text: String(answer || '').slice(0, 4000) }], tools: [], maxTokens: 200 });
    const text = String(r.text || '').replace(/\s+/g, ' ').trim();
    return { text: text && text.length <= 480 ? text : fallback, usage: r.usage || null };
  } catch {
    return { text: fallback, usage: null };
  }
}

// Terms to bias the transcript toward: names the person is likely to say.
function vocabularyFor({ locations = [], people = [], extra = [] }) {
  const out = ['DryOps', 'Dory', 'JobNimbus', 'Xactimate', 'DocuSketch', 'CallRail', 'NetSuite', 'Pex', 'Wash Your Hands', 'pack-out', 'mitigation', 'demo', 'closeout', ...extra];
  for (const l of locations) if (l) out.push(String(l));
  for (const p of people) if (p) out.push(String(p));
  return [...new Set(out.map(s => s.trim()).filter(Boolean))].slice(0, 100);
}

module.exports = { makeTranscriber, makeSpeaker, cleanMime, sttCost, ttsCost, wavSeconds, spokenVersion, plainForSpeech, vocabularyFor, SPOKEN_SYSTEM };
