const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const c = require('../netsuiteClient');

const secrets = { consumer_key: 'ck', consumer_secret: 'c s&', token_id: 'tid', token_secret: 't/s', };

test('realm and host forms handle production and sandbox accounts', () => {
  assert.equal(c.realmFor('6554817'), '6554817');
  assert.equal(c.hostFor('6554817'), '6554817.suitetalk.api.netsuite.com');
  assert.equal(c.realmFor('1234567-sb1'), '1234567_SB1');
  assert.equal(c.hostFor('1234567_SB1'), '1234567-sb1.suitetalk.api.netsuite.com');
});

test('base string sorts encoded params and encodes RFC 3986 reserved characters', () => {
  assert.equal(c.pct("a b!*'()"), 'a%20b%21%2A%27%28%29');
  assert.equal(
    c.signatureBaseString('post', 'https://x.test/q', { offset: '0', limit: '1', oauth_nonce: 'n n' }),
    'POST&https%3A%2F%2Fx.test%2Fq&limit%3D1%26oauth_nonce%3Dn%2520n%26offset%3D0',
  );
});

test('auth header signs query params and encoded secrets, and leaves realm unsigned', () => {
  const header = c.authHeader({ method: 'POST', baseUrl: 'https://x.test/q', query: { limit: '1' }, accountId: '1234567_sb1', secrets, nonce: 'abc', timestamp: 1700000000 });
  const expectedBase = 'POST&https%3A%2F%2Fx.test%2Fq&limit%3D1%26oauth_consumer_key%3Dck%26oauth_nonce%3Dabc%26oauth_signature_method%3DHMAC-SHA256%26oauth_timestamp%3D1700000000%26oauth_token%3Dtid%26oauth_version%3D1.0';
  const expected = crypto.createHmac('sha256', 'c%20s%26&t%2Fs').update(expectedBase).digest('base64');
  assert.ok(header.startsWith('OAuth realm="1234567_SB1", '));
  assert.ok(header.includes(`oauth_signature="${encodeURIComponent(expected)}"`));
  assert.ok(!header.includes('c%20s') && !header.includes('t%2Fs'), 'secrets stay out of the header');
});

test('suiteql posts transient JSON and raises only the NetSuite detail', async () => {
  const orig = global.fetch;
  const calls = [];
  let reply = { ok: true, status: 200, json: async () => ({ items: [{ n: '3' }] }) };
  global.fetch = async (url, opts) => { calls.push({ url, opts }); return reply; };
  try {
    const out = await c.suiteql({ accountId: '6554817', secrets, q: 'SELECT 1', limit: 5 });
    assert.deepEqual(out.items, [{ n: '3' }]);
    assert.equal(calls[0].url, 'https://6554817.suitetalk.api.netsuite.com/services/rest/query/v1/suiteql?limit=5&offset=0');
    assert.equal(calls[0].opts.headers.Prefer, 'transient');
    assert.deepEqual(JSON.parse(calls[0].opts.body), { q: 'SELECT 1' });
    reply = { ok: false, status: 401, json: async () => ({ 'o:errorDetails': [{ detail: 'Invalid login attempt.' }] }) };
    await assert.rejects(c.suiteql({ accountId: '6554817', secrets, q: 'SELECT 1' }), /NetSuite 401: Invalid login attempt\./);
  } finally { global.fetch = orig; }
});

test('suiteql tries a 429 again and never runs more than MAX_CONCURRENT at once', async () => {
  const orig = global.fetch;
  let live = 0, peak = 0, n = 0;
  global.fetch = async () => {
    live += 1; peak = Math.max(peak, live); n += 1;
    const mine = n;
    await new Promise((r) => setTimeout(r, 5));
    live -= 1;
    if (mine === 1) return { ok: false, status: 429, json: async () => ({ 'o:errorDetails': [{ detail: 'Concurrent request limit exceeded.' }] }) };
    return { ok: true, status: 200, json: async () => ({ items: [{ n }] }) };
  };
  try {
    const outs = await Promise.all([1, 2, 3, 4, 5].map(() => c.suiteql({ accountId: '6554817', secrets, q: 'SELECT 1', retryWaits: [0, 0] })));
    assert.equal(outs.length, 5);
    assert.ok(peak <= c.MAX_CONCURRENT, `peak ${peak}`);
    assert.equal(n, 6, `the refused one was asked again (n=${n})`);
  } finally { global.fetch = orig; }
});

test('suiteql gives up after the retries and other errors are not retried', async () => {
  const orig = global.fetch;
  let n = 0;
  global.fetch = async () => { n += 1; return { ok: false, status: 400, json: async () => ({ 'o:errorDetails': [{ detail: 'Invalid search query.' }] }) }; };
  try {
    await assert.rejects(c.suiteql({ accountId: '6554817', secrets, q: 'SELECT 1', retryWaits: [0, 0] }), /NetSuite 400/);
    assert.equal(n, 1);
  } finally { global.fetch = orig; }
});

test('suiteqlAll reads every page', async () => {
  const orig = global.fetch;
  global.fetch = async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    const left = 2300 - offset;
    return { ok: true, status: 200, json: async () => ({ items: Array.from({ length: Math.min(1000, left) }, (_, i) => ({ i: offset + i })), hasMore: left > 1000 }) };
  };
  try {
    const out = await c.suiteqlAll({ accountId: '6554817', secrets, q: 'SELECT 1' });
    assert.equal(out.items.length, 2300); assert.equal(out.truncated, false);
    const cut = await c.suiteqlAll({ accountId: '6554817', secrets, q: 'SELECT 1', maxRows: 2000 });
    assert.equal(cut.items.length, 2000); assert.equal(cut.truncated, true);
  } finally { global.fetch = orig; }
});
