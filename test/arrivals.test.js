// Arrive / leave at job sites (arrivals.js): what the server believes. Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { judgeEvent, mergeArrival, hashToken } = require('../arrivals');

const NOW = Date.parse('2026-12-02T16:00:00Z'); // 9am Denver
const visit = { status: 'scheduled', scheduled_date: '2026-12-02', assigned_to_ids: ['tech-1', 'tech-2'], job_id: 'job' };
const judge = (over = {}) => judgeEvent({ event: 'enter', at: '2026-12-02T15:58:00Z', visit, profileId: 'tech-1', now: NOW, ...over });

test('a fresh arrival by an assigned technician is recorded and counts as live', () => {
  assert.deepStrictEqual(judge(), { ok: true, at: '2026-12-02T15:58:00.000Z', late: false, live: true });
});

test('an arrival sent late keeps its own time, is marked late and is not live', () => {
  const r = judge({ at: '2026-12-02T13:00:00Z' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.at, '2026-12-02T13:00:00.000Z');
  assert.strictEqual(r.late, true);
  assert.strictEqual(r.live, false);
});

test('what is refused', () => {
  assert.strictEqual(judge({ profileId: 'someone-else' }).reason, 'not_assigned');
  assert.strictEqual(judge({ visit: { ...visit, status: 'cancelled' } }).reason, 'cancelled');
  assert.strictEqual(judge({ visit: null }).reason, 'no_visit');
  assert.strictEqual(judge({ at: '2026-12-02T17:00:00Z' }).reason, 'future');
  assert.strictEqual(judge({ at: '2026-12-01T12:00:00Z' }).reason, 'too_old');
  assert.strictEqual(judge({ at: 'yesterday' }).reason, 'bad_time');
  assert.strictEqual(judge({ event: 'teleport' }).reason, 'bad_event');
  assert.strictEqual(judge({ visit: { ...visit, scheduled_date: '2026-12-05' } }).reason, 'wrong_day');
});

test('a clock a minute fast is tolerated and pinned to the server\'s now', () => {
  const r = judge({ at: new Date(NOW + 60e3).toISOString() });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.at, new Date(NOW).toISOString());
});

test('the first arrival and the last leave are kept', () => {
  let row = mergeArrival(null, 'enter', '2026-12-02T15:00:00Z');
  assert.deepStrictEqual(row, { arrived_at: '2026-12-02T15:00:00Z', left_at: null });
  row = mergeArrival(row, 'enter', '2026-12-02T15:30:00Z');           // came back from the truck
  assert.strictEqual(row.arrived_at, '2026-12-02T15:00:00Z');
  row = mergeArrival(row, 'exit', '2026-12-02T15:20:00Z');
  row = mergeArrival(row, 'exit', '2026-12-02T16:45:00Z');
  assert.strictEqual(row.left_at, '2026-12-02T16:45:00Z');
  row = mergeArrival(row, 'exit', '2026-12-02T16:00:00Z');            // an older leave arriving late
  assert.strictEqual(row.left_at, '2026-12-02T16:45:00Z');
  assert.strictEqual(mergeArrival({ arrived_at: '2026-12-02T15:00:00Z', left_at: null }, 'exit', '2026-12-02T14:00:00Z').left_at, null);
  assert.strictEqual(mergeArrival(null, 'exit', '2026-12-02T14:00:00Z').left_at, '2026-12-02T14:00:00Z');
});

test('the phone\'s key is stored only as a hash', () => {
  assert.match(hashToken('abc'), /^[0-9a-f]{64}$/);
  assert.notStrictEqual(hashToken('abc'), hashToken('abd'));
});
