// JobNimbus task completion → visit (jnTaskSync.js). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { createJnTaskSync, planCompletion, taskCompleted, unwrap, toISO } = require('../jnTaskSync');

const visit = (over = {}) => ({ id: 'v1', status: 'scheduled', task_type: 'monitor', scheduled_date: '2026-11-30', completion_note: null, jn_task_id: 't1', ...over });
const task = (over = {}) => ({ jnid: 't1', type: 'task', is_completed: true, date_updated: 1795824252, ...over });

test('unwrap accepts the record, {data}, or an array of one', () => {
  assert.strictEqual(unwrap(task()).jnid, 't1');
  assert.strictEqual(unwrap({ data: task() }).jnid, 't1');
  assert.strictEqual(unwrap([task()]).jnid, 't1');
  assert.strictEqual(unwrap(null), null);
  assert.strictEqual(unwrap('x'), null);
});

test('taskCompleted reads booleans and string forms, null when absent', () => {
  assert.strictEqual(taskCompleted({ is_completed: true }), true);
  assert.strictEqual(taskCompleted({ is_completed: 'true' }), true);
  assert.strictEqual(taskCompleted({ is_completed: false }), false);
  assert.strictEqual(taskCompleted({ is_completed: 0 }), false);
  assert.strictEqual(taskCompleted({ title: 'Monitor' }), null);
});

test('a completed task completes an open visit, stamped with the task update time', () => {
  const plan = planCompletion(task(), visit());
  assert.strictEqual(plan.action, 'complete');
  assert.deepStrictEqual(plan.patch, {
    status: 'completed', completion_pct: 100, completed_at: toISO(1795824252),
    completed_by: null, completed_by_name: 'JobNimbus', completion_note: 'Completed in JobNimbus',
  });
  assert.strictEqual(planCompletion(task(), visit({ status: 'in_progress' })).action, 'complete');
});

test('an existing completion note is kept', () => {
  assert.strictEqual(planCompletion(task(), visit({ status: 'in_progress', completion_note: 'Half done' })).patch.completion_note, 'Half done');
});

test('nothing else flows back', () => {
  assert.strictEqual(planCompletion(task({ is_completed: false }), visit()).reason, 'task-open');
  assert.strictEqual(planCompletion(task(), visit({ status: 'completed' })).reason, 'visit-completed');
  assert.strictEqual(planCompletion(task(), visit({ status: 'cancelled' })).reason, 'visit-cancelled');
  assert.strictEqual(planCompletion(task({ is_completed: false }), visit({ status: 'completed' })).action, 'skip');
  assert.strictEqual(planCompletion(task(), null).reason, 'not-a-visit');
  assert.strictEqual(planCompletion({ jnid: 't1' }, visit()).reason, 'unknown-state');
});

function harness({ visits = [], tasks = [] } = {}) {
  const patches = [];
  const sync = createJnTaskSync({
    sbGet: async (q) => {
      const m = /jn_task_id=eq\.([^&]+)/.exec(q);
      return m ? visits.filter((v) => v.jn_task_id === decodeURIComponent(m[1])) : visits.filter((v) => ['scheduled', 'in_progress'].includes(v.status));
    },
    sbPatch: async (table, filter, patch) => { patches.push({ table, filter, patch }); return [{ id: 'v1' }]; },
    jnGetTask: async (id) => tasks.find((t) => t.jnid === id) || null,
    jnListTasks: async (ids) => tasks.filter((t) => ids.includes(t.jnid)),
  });
  return { sync, patches };
}

test('webhook: completes the matching open visit, guarded on its status', async () => {
  const { sync, patches } = harness({ visits: [visit()] });
  const out = await sync.handleWebhook({ data: task() });
  assert.strictEqual(out.completed, true);
  assert.strictEqual(patches.length, 1);
  assert.match(patches[0].filter, /status=in\.\(scheduled,in_progress\)/);
  assert.strictEqual(patches[0].patch.status, 'completed');
});

test('webhook: ignores tasks that are not visits, open tasks and finished visits', async () => {
  assert.strictEqual((await harness().sync.handleWebhook(task())).skipped, 'not-a-visit');
  assert.strictEqual((await harness({ visits: [visit()] }).sync.handleWebhook(task({ is_completed: false }))).skipped, 'task-open');
  const done = harness({ visits: [visit({ status: 'completed' })] });
  assert.strictEqual((await done.sync.handleWebhook(task())).skipped, 'visit-completed');
  assert.strictEqual(done.patches.length, 0);
  assert.strictEqual((await harness().sync.handleWebhook({})).skipped, 'no-jnid');
});

test('webhook: a thin payload is filled in from the tasks API', async () => {
  const { sync, patches } = harness({ visits: [visit()], tasks: [task()] });
  const out = await sync.handleWebhook({ jnid: 't1' });
  assert.strictEqual(out.completed, true);
  assert.strictEqual(patches.length, 1);
});

test('pull: dry run reports without writing; apply writes', async () => {
  const world = { visits: [visit(), visit({ id: 'v2', jn_task_id: 't2' }), visit({ id: 'v3', jn_task_id: 't3' })], tasks: [task(), task({ jnid: 't2', is_completed: false })] };
  const dry = harness(world);
  const a = await dry.sync.pull({ dryrun: true, today: '2026-11-30' });
  assert.deepStrictEqual([a.checked, a.completed, a.stillOpen, a.missing], [3, 1, 1, 1]);
  assert.strictEqual(dry.patches.length, 0);
  const real = harness(world);
  const b = await real.sync.pull({ dryrun: false, today: '2026-11-30' });
  assert.strictEqual(b.completed, 1);
  assert.strictEqual(real.patches.length, 1);
});
