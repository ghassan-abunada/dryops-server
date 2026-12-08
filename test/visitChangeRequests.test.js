// Visit change requests (visitChangeRequests.js): who is told what, once.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { requestMessage, decisionMessage, notifyPlan } = require('../visitChangeRequests');

const base = {
  id: 'r1', visit_id: 'v1', requested_by: 'jane', owner_id: 'gus', kind: 'change', status: 'pending',
  reason: 'Homeowner can only do Thursday', summary: 'When: Wed 12/9 8am–10am → Thu 12/10 10am–12pm\nWho: Ali → Kim',
  decided_by: null, decision_note: null, request_notified_at: null, decision_notified_at: null,
};

test('notifyPlan: the requester tells the scheduler once', () => {
  assert.deepStrictEqual(notifyPlan(base, 'jane'), { send: true, side: 'request', to: 'gus', claim: 'request_notified_at' });
  assert.strictEqual(notifyPlan(base, 'kim').send, false, 'only the requester triggers it');
  assert.strictEqual(notifyPlan({ ...base, request_notified_at: '2026-12-08T10:00:00Z' }, 'jane').reason, 'already_sent');
  assert.strictEqual(notifyPlan(null, 'jane').reason, 'not_found');
});

test('notifyPlan: the answer goes back to the requester', () => {
  const answered = { ...base, status: 'denied', decided_by: 'gus' };
  assert.deepStrictEqual(notifyPlan(answered, 'gus'), { send: true, side: 'decision', to: 'jane', claim: 'decision_notified_at' });
  assert.strictEqual(notifyPlan(answered, 'jane').send, false);
  assert.strictEqual(notifyPlan({ ...base, status: 'withdrawn', decided_by: 'jane' }, 'jane').send, false);
});

test('requestMessage: who, what, the change and the reason; opens the request', () => {
  const m = requestMessage(base, { requesterName: 'Jane Doe', jobName: 'Smith Residence' });
  assert.strictEqual(m.title, 'Jane asks to change Smith Residence');
  assert.strictEqual(m.body, 'When: Wed 12/9 8am–10am → Thu 12/10 10am–12pm\nWho: Ali → Kim\nReason: Homeowner can only do Thursday');
  assert.deepStrictEqual(m.data, { kind: 'visit_change_request', url: '/schedule?request=r1', request_id: 'r1' });
  assert.strictEqual(requestMessage({ ...base, kind: 'cancel' }, { requesterName: 'Jane', jobName: '' }).title, 'Jane asks to cancel a visit');
});

test('decisionMessage: accepted or denied, with the note', () => {
  const ok = decisionMessage({ ...base, status: 'accepted', decided_by: 'gus' }, { deciderName: 'Gus A', jobName: 'Smith Residence' });
  assert.strictEqual(ok.title, 'Gus accepted your request for Smith Residence');
  assert.match(ok.body, /^The visit is updated\./);
  const no = decisionMessage({ ...base, status: 'denied', decided_by: 'gus', decision_note: 'Kim is off Thursday' }, { deciderName: 'Gus', jobName: 'Smith Residence' });
  assert.strictEqual(no.title, 'Gus denied your request for Smith Residence');
  assert.match(no.body, /The visit stays as it was\./);
  assert.match(no.body, /Gus: “Kim is off Thursday”$/);
});
