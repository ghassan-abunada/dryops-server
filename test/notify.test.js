// Channel selection (notify.js loadChannels). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { loadChannels } = require('../notify');

const channels = [
  { id: 'all', kind: 'telegram', name: 'Company', location_id: null },
  { id: 'loc', kind: 'slack', name: 'Local', location_id: 'L1' },
];
const fakeSb = (type) => async (q) => (q.startsWith('locations?') ? [{ location_type: type }] : channels);

test('a normal location gets its own and company-wide channels', async () => {
  const rows = await loadChannels(fakeSb('Mitigation'), ['job_created'], 'L1');
  assert.deepStrictEqual(rows.map((r) => r.id), ['all', 'loc']);
});

test('a Demo location never reaches company-wide channels', async () => {
  const rows = await loadChannels(fakeSb('Demo'), ['job_created'], 'L1');
  assert.deepStrictEqual(rows.map((r) => r.id), ['loc']);
});

test('no location → company-wide only, no location lookup', async () => {
  let looked = false;
  const sb = async (q) => { if (q.startsWith('locations?')) looked = true; return channels.filter((c) => c.location_id == null); };
  const rows = await loadChannels(sb, ['job_created'], null);
  assert.deepStrictEqual(rows.map((r) => r.id), ['all']);
  assert.strictEqual(looked, false);
});

test('one channel can list several locations', async () => {
  const rows = [
    { id: 'multi', kind: 'telegram', name: 'Two markets', location_id: 'L1', location_ids: ['L1', 'L2'] },
    { id: 'other', kind: 'telegram', name: 'Elsewhere', location_id: 'L3', location_ids: ['L3'] },
    { id: 'all', kind: 'telegram', name: 'Company', location_id: null, location_ids: [] },
  ];
  const sb = async (q) => (q.startsWith('locations?') ? [{ location_type: 'Mitigation' }] : rows);
  assert.deepStrictEqual((await loadChannels(sb, ['job_created'], 'L2')).map((r) => r.id), ['multi', 'all']);
  assert.deepStrictEqual((await loadChannels(sb, ['job_created'], 'L1')).map((r) => r.id), ['multi', 'all']);
  assert.deepStrictEqual((await loadChannels(sb, ['job_created'], null)).map((r) => r.id), ['all']);
});

test('before the location_ids column exists the lookup falls back to location_id', async () => {
  const asked = [];
  const sb = async (q) => {
    if (q.startsWith('locations?')) return [{ location_type: 'Mitigation' }];
    asked.push(q);
    return q.includes('location_ids') ? null : channels;
  };
  const rows = await loadChannels(sb, ['job_created'], 'L1');
  assert.deepStrictEqual(rows.map((r) => r.id), ['all', 'loc']);
  assert.strictEqual(asked.length, 2);
});

// ── Retries (notify.js postJson / sendTelegram) ──────────────────────────────
const { sendTelegram, netError } = require('../notify');
const tgMsg = { lines: ['New job'], buttons: [] };
const tgCfg = { bot_token: '123:abc', chat_id: '-1' };
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fetchFailed = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNRESET' }) });

test('a dropped connection is tried again and the alert goes out', async () => {
  let n = 0;
  const fetchImpl = async () => { n += 1; if (n === 1) throw fetchFailed(); return reply(200, { ok: true }); };
  const r = await sendTelegram(tgCfg, tgMsg, { fetchImpl, waits: [0, 0] });
  assert.deepStrictEqual(r, { ok: true, attempts: 2 });
});

test('three network failures give up with the real error code', async () => {
  let n = 0;
  const fetchImpl = async () => { n += 1; throw fetchFailed(); };
  const r = await sendTelegram(tgCfg, tgMsg, { fetchImpl, waits: [0, 0] });
  assert.strictEqual(n, 3);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'fetch failed · ECONNRESET (after 3 tries)');
});

test('a 400 from Telegram is final (no retry)', async () => {
  let n = 0;
  const fetchImpl = async () => { n += 1; return reply(400, { ok: false, description: 'Bad Request: chat not found' }); };
  const r = await sendTelegram(tgCfg, tgMsg, { fetchImpl, waits: [0, 0] });
  assert.strictEqual(n, 1);
  assert.strictEqual(r.error, 'Bad Request: chat not found');
});

test('a 5xx is retried', async () => {
  let n = 0;
  const fetchImpl = async () => { n += 1; return n < 3 ? reply(502, {}) : reply(200, { ok: true }); };
  const r = await sendTelegram(tgCfg, tgMsg, { fetchImpl, waits: [0, 0] });
  assert.deepStrictEqual(r, { ok: true, attempts: 3 });
});

test('netError reads an AggregateError cause (happy eyeballs)', () => {
  const e = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([Object.assign(new Error('x'), { code: 'ETIMEDOUT' })]), {}) });
  assert.strictEqual(netError(e), 'fetch failed · ETIMEDOUT');
});
