'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { clearDeleted, assertPlausible, pickControls } = require('../finSweep');

const ids = (p, n) => Array.from({ length: n }, (_, i) => `${p}${i}`);
function run(over = {}) {
  const log = [];
  const opts = {
    candidates: ids('gone', 3), liveIds: ids('live', 20), localCount: 100000,
    maxDelete: 500, verifyCap: 800,
    getStatus: async id => (id.startsWith('live') ? 200 : 404),
    fetchRows: async list => list.map(jn_id => ({ jn_id, total: 1 })),
    archive: async rows => { log.push(['archive', rows.map(r => r.jn_id)]); },
    remove: async list => { log.push(['remove', list]); },
    pause: async () => {}, ...over,
  };
  return { log, done: clearDeleted(opts) };
}

test('archives each batch before removing it', async () => {
  const { log, done } = run();
  const r = await done;
  assert.deepStrictEqual(log, [['archive', ids('gone', 3)], ['remove', ids('gone', 3)]]);
  assert.strictEqual(r.deleted, 3);
  assert.strictEqual(r.remaining, 0);
});

test('a backlog over the limit is cleared up to the limit, not refused', async () => {
  const r = await run({ candidates: ids('gone', 2426) }).done;
  assert.strictEqual(r.deleted, 500);
  assert.strictEqual(r.remaining, 1926);
});

test('only a 404 deletes', async () => {
  const status = { a: 404, b: 200, c: 500, d: 401 };
  const { log, done } = run({ candidates: ['a', 'b', 'c', 'd'], getStatus: async id => status[id] ?? 200 });
  const r = await done;
  assert.deepStrictEqual(r.deletedIds, ['a']);
  assert.strictEqual(r.skipped, 3);
  assert.strictEqual(log.length, 2);
});

test('nothing is deleted when live records also 404', async () => {
  const { log, done } = run({ getStatus: async () => 404 });
  await assert.rejects(done, /nothing deleted/);
  assert.deepStrictEqual(log, []);
});

test('a fault that starts part-way stops the run', async () => {
  let calls = 0;
  const { log, done } = run({ getStatus: async id => (++calls > 5 ? 404 : id.startsWith('live') ? 200 : 404) });
  await assert.rejects(done, /nothing deleted/);
  assert.deepStrictEqual(log, []);
});

test('a failed archive stops before the delete', async () => {
  const { log, done } = run({ archive: async () => { throw new Error('no table'); } });
  await assert.rejects(done, /no table/);
  assert.deepStrictEqual(log, []);
});

test('a row that was not read back is not deleted', async () => {
  const r = await run({ fetchRows: async l => l.slice(1).map(jn_id => ({ jn_id })) }).done;
  assert.deepStrictEqual(r.deletedIds, ['gone1', 'gone2']);
  assert.strictEqual(r.remaining, 1);
});

test('too many missing rows aborts; today\'s backlog does not', () => {
  assert.throws(() => assertPlausible(6000, 107780), /aborting/);
  assert.doesNotThrow(() => assertPlausible(2426, 107780));
  assert.doesNotThrow(() => assertPlausible(40, 100));
});

test('controls are spread over the live ids', () => {
  assert.deepStrictEqual(pickControls(ids('l', 10), 5), ['l0', 'l2', 'l4', 'l6', 'l8']);
  assert.deepStrictEqual(pickControls(['x'], 5), ['x']);
});
