'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mount = require('../timeOff');
const { whenText, notifyPlan, message } = mount;

const ID = '11111111-1111-4111-8111-111111111111';
const row = (o = {}) => ({ id: ID, profile_id: 'tech', start_date: '2026-12-28', end_date: '2026-12-28', start_min: null, end_min: null, status: 'pending', reason: null, ...o });

test('whenText reads one day, a span and hours', () => {
  assert.equal(whenText(row()), 'Mon, Dec 28');
  assert.equal(whenText(row({ end_date: '2027-01-01' })), 'Mon, Dec 28 – Fri, Jan 1');
  assert.equal(whenText(row({ start_min: 780, end_min: 1050 })), 'Mon, Dec 28, 1pm–5:30pm');
  assert.equal(whenText(row({ start_min: 0, end_min: 1440 })), 'Mon, Dec 28, 12am–12am');
});

test('only the person sends the request, only the decider the answer', () => {
  assert.equal(notifyPlan(row(), 'tech').to, 'approvers');
  assert.equal(notifyPlan(row(), 'other').send, false);
  assert.equal(notifyPlan(row({ request_notified_at: 'x' }), 'tech').reason, 'already_sent');
  const yes = row({ status: 'approved', decided_by: 'own', decided_at: 'x' });
  assert.equal(notifyPlan(yes, 'own').to, 'tech');
  assert.equal(notifyPlan(yes, 'tech').reason, 'not_decider');
  assert.equal(notifyPlan(row({ status: 'approved', profile_id: 'own', decided_by: 'own' }), 'own').reason, 'self');
});

test('a cancellation tells the other side, unless nobody was counting on it', () => {
  const c = (o) => row({ status: 'cancelled', decided_by: 'own', decided_at: 'x', ...o });
  assert.equal(notifyPlan(c({ cancelled_by: 'tech' }), 'tech').to, 'approvers');
  assert.equal(notifyPlan(c({ cancelled_by: 'own' }), 'own').to, 'tech');
  assert.equal(notifyPlan(c({ cancelled_by: 'tech', decided_at: null, decided_by: null }), 'tech').reason, 'nobody_to_tell');
  assert.equal(notifyPlan(null, 'x').reason, 'not_found');
});

test('messages open the request in the app', () => {
  const r = row({ reason: 'Family trip' });
  const m = message(r, notifyPlan(r, 'tech'), { person: 'Ali Ahmed' });
  assert.equal(m.title, 'Ali asks for time off');
  assert.equal(m.body, 'Mon, Dec 28\nReason: Family trip');
  assert.equal(m.data.url, `/schedule?timeoff=${ID}`);
  const no = row({ status: 'denied', decided_by: 'own', decision_note: 'Two others are off' });
  assert.match(message(no, notifyPlan(no, 'own'), { actor: 'Sam Owner' }).body, /Sam: “Two others are off”/);
});

test('the route claims once and falls back to email per person', async () => {
  let handler; const mails = []; const pushes = []; let stored = row();
  const realFetch = global.fetch;
  global.fetch = async (url) => ({ ok: true, json: async () => (String(url).includes('/rpc/') ? ['own1', 'own2'] : { email: 'x@example.com' }) });
  try {
    mount({ post: (_p, _a, h) => { handler = h; } }, {
      requireAuth: null, UUID_RE: /^[0-9a-f-]{36}$/i, escapeHtml: (s) => s, WEB_APP_URL: 'https://app.test/', SUPABASE_URL: 'http://sb', SUPABASE_SERVICE_KEY: 'k',
      sbGet: async (q) => (q.startsWith('time_off') ? [stored] : [{ full_name: 'Ali Ahmed' }]),
      sbPatch: async (_t, _q, body) => { if (stored.request_notified_at) return []; stored = { ...stored, ...body }; return [stored]; },
      push: { toProfiles: async ([id]) => { pushes.push(id); return id === 'own1' ? 1 : 0; } },
      sendEmail: async (to, subject, html) => { mails.push(html); return { ok: true }; },
    });
    const call = async () => { let out; await handler({ params: { id: ID }, userId: 'tech' }, { json: (b) => { out = b; }, status() { return this; } }); return out; };
    assert.deepEqual(await call(), { sent: true, push: 1, email: 1 });
    assert.deepEqual(pushes, ['own1', 'own2']);
    assert.match(mails[0], /https:\/\/app\.test\/schedule\?timeoff=/);
    assert.equal((await call()).reason, 'already_sent');
  } finally { global.fetch = realFetch; }
});
