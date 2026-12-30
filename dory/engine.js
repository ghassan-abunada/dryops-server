'use strict';
// ── Dory: one question, start to finish ──────────────────────────────────────
// answer() runs the tool loop for a single user message. It is pure with
// respect to I/O: the caller hands it the model adapter and the tool context,
// so tests drive it with a scripted model and a fake database.
//
//   answer({ model, system, history, ctx, maxRounds }) →
//     { text, sources, usage, steps: [neutral messages to persist], toolCalls, denied }

const { toolsFor, runTool, isDeepTool } = require('./tools');
const { stepsLine } = require('./progress');

const MAX_ROUNDS = 12;
const DEEP_EXTRA_ROUNDS = 8; // a deep analysis may need more lookups before it can answer
const LAST_ROUND_NOTE = '\n\nYou have used all your lookups for this question. Answer now from what you already have: give the figures you found, and say plainly what you could not check.';
const EMPTY_REPLY_NOTE = '\n\nYour last reply was empty. Write the answer for the person now, in plain words, from the lookups above. If something could not be read, say so.';
const MAX_PARALLEL_CALLS = 8;
const FALLBACK = "I couldn't finish that one. Try asking it a little more narrowly.";

function addUsage(total, u) {
  for (const k of ['input', 'cached', 'cacheWrite', 'output']) total[k] += (u && u[k]) || 0;
}

function dedupeSources(list) {
  const seen = new Set(), out = [];
  for (const s of list) {
    if (!s || !s.label) continue;
    const key = `${s.kind}|${s.id || ''}|${s.label}`;
    if (seen.has(key)) continue;
    seen.add(key); out.push({ kind: s.kind, id: s.id || null, label: String(s.label).slice(0, 240) });
  }
  return out.slice(0, 8);
}

// Deep analysis: the first time the model reaches for a deep tool (datasets,
// live notes, NetSuite detail) `deepGate` is asked once. Allowed → the rest of
// the question runs on `strongModel` and counts as one deep analysis. Refused
// → those calls answer with the reason and the question stays a normal one.
// `onStep(text)` is told, in plain words, what is happening (dory/progress.js); the app shows it.
async function answer({ model, strongModel, deepGate, system, systemPrefixChars = 0, history, ctx, maxRounds = MAX_ROUNDS, maxTokens = 2500, onStep }) {
  const say = (text) => { if (onStep && text) { try { onStep(text); } catch { /* showing progress must never break an answer */ } } };
  const names = new Map(); // job id → name, from what earlier lookups found
  const tools = toolsFor(ctx.actor, { deep: ctx.deepAllowed !== false });
  const messages = history.slice();
  const steps = [];
  const usageBy = { fast: { input: 0, cached: 0, cacheWrite: 0, output: 0 }, strong: { input: 0, cached: 0, cacheWrite: 0, output: 0 } };
  const usage = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
  const sources = [];
  let toolCalls = 0, denied = 0, failed = 0, deep = false, deepRefused = null;
  let active = model, tier = 'fast';
  // note_gap (dory/tools.js) writes here: what Dory could not answer, for Settings → Dory.
  if (!Array.isArray(ctx.gaps)) ctx.gaps = [];
  const gap = () => (ctx.gaps.length ? ctx.gaps.join(' | ').slice(0, 500) : null);
  const done = (text) => ({ text, sources: dedupeSources(sources), usage, usageBy, steps, toolCalls, denied, failed, gap: gap(), deep });

  const rounds = () => maxRounds + (deep ? DEEP_EXTRA_ROUNDS : 0);
  for (let round = 0; round < rounds(); round++) {
    // On the last round the tools are withheld so the model must answer.
    const last = round === rounds() - 1;
    say(round === 0 ? 'Reading your question' : 'Working out the answer');
    const ask = (m, extra) => m.chat({ system: system + (last ? LAST_ROUND_NOTE : '') + (extra || ''), systemPrefixChars, messages, tools: last ? [] : tools, maxTokens: deep ? Math.max(maxTokens, 4000) : maxTokens });
    let r = await ask(active);
    addUsage(usage, r.usage); addUsage(usageBy[tier], r.usage);
    // An empty reply (no words, no lookups) is asked for once more, on the stronger model when there is one.
    if (!(r.toolCalls || []).length && !(r.text || '').trim()) {
      console.error(`[dory] empty reply from ${active.name || 'model'} (stop: ${r.stop || 'unknown'}), round ${round + 1}; asking again`);
      if (strongModel && active !== strongModel) { active = strongModel; tier = 'strong'; }
      r = await ask(active, EMPTY_REPLY_NOTE);
      addUsage(usage, r.usage); addUsage(usageBy[tier], r.usage);
    }
    const calls = last ? [] : (r.toolCalls || []).slice(0, MAX_PARALLEL_CALLS);
    if (!calls.length) {
      const said = (r.text || '').trim();
      if (!said) failed += 1; // shows under Needs a look
      const text = said || FALLBACK;
      steps.push({ role: 'assistant', text });
      return done(text);
    }
    const turn = { role: 'assistant', text: r.text || '', toolCalls: calls };
    messages.push(turn); steps.push(turn);
    if (!deep && deepRefused === null && calls.some(c => isDeepTool(c.name))) {
      const gate = deepGate ? await deepGate() : { ok: true };
      if (gate && gate.ok) { deep = true; say('Starting a deeper analysis'); if (strongModel) { active = strongModel; tier = 'strong'; } }
      else deepRefused = (gate && gate.message) || 'Deep analysis is not available right now.';
    }
    say(stepsLine(calls, names));
    const results = await Promise.all(calls.map(c => (
      isDeepTool(c.name) && !deep
        ? { ok: false, result: JSON.stringify({ error: 'not_available', message: `${deepRefused} Tell the person that plainly and answer with the quick lookups if they cover it.` }), sources: [] }
        : runTool(ctx, c.name, c.args)
    )));
    calls.forEach((c, i) => {
      const res = results[i];
      if (c.name !== 'note_gap') toolCalls++;
      if (res.denied) denied++;
      if (res.failed) failed++;
      if (res.ok) { sources.push(...res.sources); for (const s of res.sources) if (s && s.kind === 'job' && s.id && s.label) names.set(String(s.id), s.label); }
      const msg = { role: 'tool', toolCallId: c.id, name: c.name, result: res.result };
      messages.push(msg); steps.push(msg);
    });
  }
  steps.push({ role: 'assistant', text: FALLBACK });
  failed += 1;
  return done(FALLBACK);
}

// Stored rows → the neutral history a model adapter replays. Keeps tool calls
// paired with their results and always starts on a user message.
function historyFromRows(rows) {
  const out = [];
  for (const r of rows || []) {
    if (r.role === 'user') out.push({ role: 'user', text: r.text || '' });
    else if (r.role === 'assistant') out.push({ role: 'assistant', text: r.text || '', ...(Array.isArray(r.tool_calls) && r.tool_calls.length ? { toolCalls: r.tool_calls } : {}) });
    else if (r.role === 'tool') out.push({ role: 'tool', toolCallId: r.tool_call_id, name: r.tool_name, result: r.text || '' });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  // Drop a trailing assistant turn whose tool results never got stored (a crash mid-question).
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (m.role !== 'assistant' || !m.toolCalls) continue;
    const ids = new Set(m.toolCalls.map(c => c.id));
    let j = i + 1;
    while (j < out.length && out[j].role === 'tool' && ids.has(out[j].toolCallId)) { ids.delete(out[j].toolCallId); j++; }
    if (ids.size) { out.splice(i, j - i); }
  }
  return out;
}

module.exports = { answer, historyFromRows, dedupeSources, MAX_ROUNDS, FALLBACK };
