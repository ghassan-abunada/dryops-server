'use strict';
// ── Dory: model adapters ─────────────────────────────────────────────────────
// Dory's memory, history and rules live in Postgres in a neutral shape; the
// model is a replaceable part behind ONE call:
//
//   chat({ system, messages, tools, maxTokens }) → { text, toolCalls, usage }
//
//   messages  { role: 'user', text }
//             { role: 'assistant', text, toolCalls: [{ id, name, args, meta? }] }
//             { role: 'tool', toolCallId, name, result }        (result = string)
//   tools     { name, description, parameters }                  (JSON Schema)
//   usage     { input, cached, cacheWrite, output }              (tokens)
//
// A model is named "provider:model" in DORY_MODEL_FAST / DORY_MODEL_STRONG, the
// same convention as COLLECTIONS_MODEL. Switching vendors is an env change.
// The converters are pure and exported so the tests can pin each wire shape.

const { withRetry } = require('../noteReader');

// $ per 1M tokens: [fresh input, cached input read, output]. List prices read
// 2026-12-01. DORY_PRICES (JSON, same shape) overrides or adds entries.
const PRICES = {
  'claude-haiku-5-5': [0.10, 0.01, 0.50],
  'claude-sonnet-5-5': [2, 0.10, 10],
  'claude-opus-5-5': [4, 0.20, 20],
  'gpt-6-luna': [0.10, 0.01, 0.50],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6.2-sol': [2, 0.10, 10],
  'gemini-3.5-flash-lite': [0.30, 0.03, 2.5],
  'gemini-3.8-flash': [1.5, 0.15, 7.5], // the 2027-01-01 rate, so budgets do not jump
  'gemini-4-hydrogen': [1.5, 0.075, 7.5],
  'deepseek-v4.1-flash': [0.30, 0.006, 1.2],
};
// A model missing from the table is costed at the mid tier so the budget errs high.
const UNKNOWN_PRICE = [2, 0.10, 10];

function priceTable() {
  try { return { ...PRICES, ...JSON.parse(process.env.DORY_PRICES || '{}') }; } catch { return PRICES; }
}
function costUsd(model, usage) {
  const key = String(model || '').split('/').pop();
  const p = priceTable()[key] || UNKNOWN_PRICE;
  const u = usage || {};
  // Cache writes are billed at or above the fresh rate; count them as fresh.
  const fresh = (u.input || 0) + (u.cacheWrite || 0);
  return (fresh * p[0] + (u.cached || 0) * p[1] + (u.output || 0) * p[2]) / 1e6;
}

const asText = (v) => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

// ── Anthropic ────────────────────────────────────────────────────────────────
function toAnthropic({ system, systemPrefixChars = 0, messages, tools }) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: [{ type: 'text', text: m.text || '' }] });
    } else if (m.role === 'assistant') {
      const content = [];
      if (m.text) content.push({ type: 'text', text: m.text });
      for (const tc of m.toolCalls || []) content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args || {} });
      if (content.length) out.push({ role: 'assistant', content });
    } else if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: asText(m.result) };
      const last = out[out.length - 1];
      // Results of one assistant turn must share a single user message.
      if (last && last.role === 'user' && last.content[0] && last.content[0].type === 'tool_result') last.content.push(block);
      else out.push({ role: 'user', content: [block] });
    }
  }
  const t = (tools || []).map(x => ({ name: x.name, description: x.description, input_schema: x.parameters }));
  // The tools and the first `systemPrefixChars` of the system prompt (rules +
  // glossary) are the same for everyone, so that prefix is marked cacheable;
  // the per-person tail follows it uncached.
  const full = system || '';
  const cut = systemPrefixChars > 0 && systemPrefixChars < full.length ? systemPrefixChars : full.length;
  const sys = [{ type: 'text', text: full.slice(0, cut), cache_control: { type: 'ephemeral' } }];
  if (cut < full.length) sys.push({ type: 'text', text: full.slice(cut) });
  return {
    system: sys,
    messages: out,
    ...(t.length ? { tools: t } : {}),
  };
}
function fromAnthropic(r) {
  const text = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  const toolCalls = (r.content || []).filter(b => b.type === 'tool_use').map(b => ({ id: b.id, name: b.name, args: b.input || {} }));
  const u = r.usage || {};
  return {
    text, toolCalls,
    usage: { input: u.input_tokens || 0, cached: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, output: u.output_tokens || 0 },
    stop: r.stop_reason || null,
  };
}
function anthropicAdapter(model, { client } = {}) {
  const anthropic = client || (process.env.ANTHROPIC_API_KEY ? new (require('@anthropic-ai/sdk'))() : null);
  if (!anthropic) return null;
  return {
    name: `anthropic:${model}`, model,
    async chat(req) {
      const r = await withRetry(() => anthropic.messages.create({ model, max_tokens: req.maxTokens || 1500, ...toAnthropic(req) }));
      return fromAnthropic(r);
    },
  };
}

// ── OpenAI-compatible (OpenAI, xAI, US hosts of open models, gateways) ───────
const COMPAT = {
  openai: { base: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY', maxKey: 'max_completion_tokens' },
  xai: { base: 'https://api.x.ai/v1', key: 'XAI_API_KEY' },
  together: { base: 'https://api.together.xyz/v1', key: 'TOGETHER_API_KEY' },
  fireworks: { base: 'https://api.fireworks.ai/inference/v1', key: 'FIREWORKS_API_KEY' },
  openrouter: { base: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY' },
};
function toOpenAI({ system, messages, tools }) {
  const out = [{ role: 'system', content: system || '' }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text || '' });
    else if (m.role === 'assistant') {
      const tc = (m.toolCalls || []).map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } }));
      out.push({ role: 'assistant', content: m.text || null, ...(tc.length ? { tool_calls: tc } : {}) });
    } else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.toolCallId, content: asText(m.result) });
  }
  const t = (tools || []).map(x => ({ type: 'function', function: { name: x.name, description: x.description, parameters: x.parameters } }));
  return { messages: out, ...(t.length ? { tools: t } : {}) };
}
function fromOpenAI(j) {
  const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
  const toolCalls = (msg.tool_calls || []).map(c => {
    let args = {};
    try { args = JSON.parse((c.function && c.function.arguments) || '{}'); } catch { args = {}; }
    return { id: c.id, name: c.function && c.function.name, args };
  });
  const u = j.usage || {};
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  return {
    text: String(msg.content || '').trim(), toolCalls,
    usage: { input: Math.max(0, (u.prompt_tokens || 0) - cached), cached, cacheWrite: 0, output: u.completion_tokens || 0 },
    stop: (j.choices && j.choices[0] && j.choices[0].finish_reason) || null,
  };
}
function openaiAdapter(kind, model, { fetchImpl } = {}) {
  const cfg = COMPAT[kind];
  const key = cfg && process.env[cfg.key];
  if (!cfg || !key) return null;
  const doFetch = fetchImpl || fetch;
  return {
    name: `${kind}:${model}`, model,
    async chat(req) {
      const body = { model, ...toOpenAI(req), [cfg.maxKey || 'max_tokens']: req.maxTokens || 1500 };
      const j = await withRetry(async () => {
        const r = await doFetch(`${cfg.base}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!r.ok) { const e = new Error(`${kind} ${r.status}: ${(await r.text()).slice(0, 200)}`); e.status = r.status; throw e; }
        return r.json();
      });
      return fromOpenAI(j);
    },
  };
}

// ── Gemini ───────────────────────────────────────────────────────────────────
function toGemini({ messages, tools }) {
  const contents = [];
  for (const m of messages) {
    if (m.role === 'user') contents.push({ role: 'user', parts: [{ text: m.text || '' }] });
    else if (m.role === 'assistant') {
      const parts = [];
      if (m.text) parts.push({ text: m.text });
      for (const tc of m.toolCalls || []) {
        // Gemini 3+ returns a thought signature with a function call and
        // expects it back unchanged; it rides along in `meta`.
        const sig = tc.meta && tc.meta.thoughtSignature;
        parts.push({ functionCall: { name: tc.name, args: tc.args || {} }, ...(sig ? { thoughtSignature: sig } : {}) });
      }
      if (parts.length) contents.push({ role: 'model', parts });
    } else if (m.role === 'tool') {
      const part = { functionResponse: { name: m.name, response: { result: asText(m.result) } } };
      const last = contents[contents.length - 1];
      if (last && last.role === 'user' && last.parts[0] && last.parts[0].functionResponse) last.parts.push(part);
      else contents.push({ role: 'user', parts: [part] });
    }
  }
  const decl = (tools || []).map(x => ({ name: x.name, description: x.description, parametersJsonSchema: x.parameters }));
  return { contents, tools: decl.length ? [{ functionDeclarations: decl }] : undefined };
}
function fromGemini(res) {
  const parts = (res.candidates && res.candidates[0] && res.candidates[0].content && res.candidates[0].content.parts) || [];
  const toolCalls = [];
  let text = '';
  parts.forEach((p, i) => {
    if (p.functionCall) {
      toolCalls.push({
        id: p.functionCall.id || `call_${i}_${p.functionCall.name}`, name: p.functionCall.name, args: p.functionCall.args || {},
        ...(p.thoughtSignature ? { meta: { thoughtSignature: p.thoughtSignature } } : {}),
      });
    } else if (p.text && !p.thought) text += p.text;
  });
  const u = res.usageMetadata || {};
  const cached = u.cachedContentTokenCount || 0;
  return {
    text: text.trim(), toolCalls,
    usage: { input: Math.max(0, (u.promptTokenCount || 0) - cached), cached, cacheWrite: 0, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) },
    stop: (res.candidates && res.candidates[0] && res.candidates[0].finishReason) || null,
  };
}
function geminiAdapter(model, { client } = {}) {
  let ai = client;
  if (!ai) {
    if (!process.env.GEMINI_API_KEY) return null;
    const { GoogleGenAI } = require('@google/genai');
    ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return {
    name: `gemini:${model}`, model,
    async chat(req) {
      const { contents, tools } = toGemini(req);
      const res = await withRetry(() => ai.models.generateContent({
        model, contents,
        config: { systemInstruction: req.system || '', maxOutputTokens: req.maxTokens || 1500, ...(tools ? { tools } : {}) },
      }));
      const block = res.promptFeedback && res.promptFeedback.blockReason;
      if (block) throw new Error(`gemini blocked: ${block}`);
      return fromGemini(res);
    },
  };
}

// spec = "anthropic:<model>" | "gemini:<model>" | "<openai|xai|together|fireworks|openrouter>:<model>".
// Returns null when the provider's key is not configured.
function makeModel(spec, opts) {
  const [kind, ...rest] = String(spec || '').split(':');
  const model = rest.join(':');
  if (!kind || !model) throw new Error(`Dory model "${spec}" must be provider:model`);
  if (kind === 'anthropic') return anthropicAdapter(model, opts);
  if (kind === 'gemini') return geminiAdapter(model, opts);
  if (COMPAT[kind]) return openaiAdapter(kind, model, opts);
  throw new Error(`Dory model "${spec}": unknown provider "${kind}"`);
}

module.exports = {
  PRICES, costUsd, makeModel, COMPAT,
  toAnthropic, fromAnthropic, toOpenAI, fromOpenAI, toGemini, fromGemini,
};
