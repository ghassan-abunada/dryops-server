'use strict';
// ── Dory: one question, start to finish ──────────────────────────────────────
// answer() runs the tool loop for a single user message. It is pure with
// respect to I/O: the caller hands it the model adapter and the tool context,
// so tests drive it with a scripted model and a fake database.
//
//   answer({ model, system, history, ctx, maxRounds }) →
//     { text, sources, usage, steps: [neutral messages to persist], toolCalls, denied }

const { toolsFor, runTool } = require('./tools');

const MAX_ROUNDS = 6;
const MAX_PARALLEL_CALLS = 6;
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

async function answer({ model, system, systemPrefixChars = 0, history, ctx, maxRounds = MAX_ROUNDS, maxTokens = 1500 }) {
  const tools = toolsFor(ctx.actor);
  const messages = history.slice();
  const steps = [];
  const usage = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
  const sources = [];
  let toolCalls = 0, denied = 0, failed = 0;
  // note_gap (dory/tools.js) writes here: what Dory could not answer, for Settings → Dory.
  if (!Array.isArray(ctx.gaps)) ctx.gaps = [];
  const gap = () => (ctx.gaps.length ? ctx.gaps.join(' | ').slice(0, 500) : null);

  for (let round = 0; round < maxRounds; round++) {
    // On the last round the tools are withheld so the model must answer.
    const last = round === maxRounds - 1;
    const r = await model.chat({ system, systemPrefixChars, messages, tools: last ? [] : tools, maxTokens });
    addUsage(usage, r.usage);
    const calls = last ? [] : (r.toolCalls || []).slice(0, MAX_PARALLEL_CALLS);
    if (!calls.length) {
      const text = (r.text || '').trim() || FALLBACK;
      steps.push({ role: 'assistant', text });
      return { text, sources: dedupeSources(sources), usage, steps, toolCalls, denied, failed, gap: gap() };
    }
    const turn = { role: 'assistant', text: r.text || '', toolCalls: calls };
    messages.push(turn); steps.push(turn);
    const results = await Promise.all(calls.map(c => runTool(ctx, c.name, c.args)));
    calls.forEach((c, i) => {
      const res = results[i];
      if (c.name !== 'note_gap') toolCalls++;
      if (res.denied) denied++;
      if (res.failed) failed++;
      if (res.ok) sources.push(...res.sources);
      const msg = { role: 'tool', toolCallId: c.id, name: c.name, result: res.result };
      messages.push(msg); steps.push(msg);
    });
  }
  steps.push({ role: 'assistant', text: FALLBACK });
  return { text: FALLBACK, sources: dedupeSources(sources), usage, steps, toolCalls, denied, failed: failed + 1, gap: gap() };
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
