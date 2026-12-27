'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { decodeEntities } = require('../entities');
const { plain, handlesIn } = require('../mentions');
const { createPush } = require('../push');

test('decodes once, leaves plain text alone', () => {
  assert.strictEqual(decodeEntities('Bob&#39;s&nbsp;&quot;A&amp;B&quot; &lt;12'), 'Bob\'s "A&B" <12');
  assert.strictEqual(decodeEntities('&amp;gt;'), '&gt;');
  assert.strictEqual(decodeEntities('R&D; &#9999999;'), 'R&D; &#9999999;');
});

test('a mention is plain text before it is stored or pushed', () => {
  assert.strictEqual(plain('<p>Drywall &amp; studs &gt; 20, RH &lt; 40</p>'), 'Drywall & studs > 20, RH < 40');
  assert.deepStrictEqual([...handlesIn('see &lt;@AliZayyad&gt; &quot;@EthanAmon&quot;')], ['alizayyad', 'ethanamon']);
});

test('no push leaves with a raw entity', async () => {
  const sent = [];
  const push = createPush({
    env: {}, sbGet: async () => [{ token: 'ExponentPushToken[a]', profile_id: 'p' }],
    fetchImpl: async (_u, o) => { sent.push(...JSON.parse(o.body)); return { ok: true, json: async () => ({ data: [{ status: 'ok' }] }) }; },
  });
  await push.toProfiles(['p'], { title: 'Smith &amp; Sons', body: 'Lead =&gt; In Progress', data: { url: '/x?a=1&amp;b=2' } }, 't');
  assert.strictEqual(sent[0].title, 'Smith & Sons');
  assert.strictEqual(sent[0].body, 'Lead => In Progress');
  assert.strictEqual(sent[0].data.url, '/x?a=1&amp;b=2');
});
