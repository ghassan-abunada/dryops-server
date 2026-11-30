// JobNimbus → DryOps: a task completed in JobNimbus completes its visit.
//
// Visits push to JobNimbus as tasks (server.js syncVisitJnTask). Crews often
// tick the task off in JobNimbus instead of DryOps, which left the visit open
// here. A JobNimbus automation ("task created or modified") posts the task to
// POST /webhooks/jobnimbus/tasks; pull() does the same from the tasks API for
// a catch-up or as a safety net.
//
// Rules (deliberately narrow):
//   - only a task that is one of our visits (inspections.jn_task_id) counts;
//   - only completion flows back: an open visit whose task is completed
//     becomes completed. Reopening, deleting or editing the task in JobNimbus
//     changes nothing here;
//   - no JobNimbus note is posted and no report is required: the person
//     finished the work in JobNimbus, the visit just records that.

const OPEN = ['scheduled', 'in_progress'];

// The webhook body is the record, or {data: record}, or an array of one.
function unwrap(body) {
  let t = body;
  if (t && typeof t === 'object' && !Array.isArray(t) && t.data && typeof t.data === 'object') t = t.data;
  if (Array.isArray(t)) t = t[0];
  return t && typeof t === 'object' ? t : null;
}

function taskId(task) {
  const id = task && (task.jnid || task.id);
  return id ? String(id) : null;
}

// true / false, or null when the payload does not say.
function taskCompleted(task) {
  if (!task || !('is_completed' in task)) return null;
  const v = task.is_completed;
  if (v === true || v === 1 || v === 'true' || v === '1') return true;
  if (v === false || v === 0 || v === 'false' || v === '0' || v === '' || v == null) return false;
  return null;
}

// JobNimbus timestamps are unix seconds; tolerate ISO strings.
function toISO(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  const d = Number.isFinite(n) && n > 0 ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// What a task means for its visit. Pure: no I/O.
function planCompletion(task, visit, nowIso) {
  if (!visit) return { action: 'skip', reason: 'not-a-visit' };
  if (!OPEN.includes(visit.status)) return { action: 'skip', reason: `visit-${visit.status}` };
  const done = taskCompleted(task);
  if (done === null) return { action: 'skip', reason: 'unknown-state' };
  if (!done) return { action: 'skip', reason: 'task-open' };
  // JobNimbus keeps no "completed at / by": the last update is the closest.
  const at = toISO(task.date_updated) || nowIso || new Date().toISOString();
  return {
    action: 'complete',
    patch: {
      status: 'completed',
      completion_pct: 100,
      completed_at: at,
      completed_by: null,
      completed_by_name: 'JobNimbus',
      completion_note: visit.completion_note || 'Completed in JobNimbus',
    },
  };
}

const VISIT_SELECT = 'id,status,task_type,scheduled_date,completion_note,jn_task_id';

function createJnTaskSync({ sbGet, sbPatch, jnGetTask, jnListTasks, log }) {
  const say = log || (() => {});

  // The guard in the filter keeps a visit completed in DryOps a moment ago
  // (with its report and note) from being overwritten.
  async function apply(visit, plan) {
    const rows = await sbPatch('inspections', `id=eq.${encodeURIComponent(visit.id)}&status=in.(${OPEN.join(',')})`, plan.patch);
    return Array.isArray(rows) ? rows.length > 0 : !!rows;
  }

  async function handleWebhook(body) {
    let task = unwrap(body);
    const id = taskId(task);
    if (!id) return { ok: true, skipped: 'no-jnid' };
    const visits = await sbGet(`inspections?jn_task_id=eq.${encodeURIComponent(id)}&select=${VISIT_SELECT}&limit=1`);
    const visit = visits && visits[0];
    if (!visit) return { ok: true, skipped: 'not-a-visit', task: id };
    if (!OPEN.includes(visit.status)) return { ok: true, skipped: `visit-${visit.status}`, task: id, visit: visit.id };
    // Some automations send a thin payload: read the task itself.
    if (taskCompleted(task) === null && jnGetTask) task = (await jnGetTask(id)) || task;
    const plan = planCompletion(task, visit);
    if (plan.action !== 'complete') return { ok: true, skipped: plan.reason, task: id, visit: visit.id };
    const changed = await apply(visit, plan);
    say('[jn-task] completed from JobNimbus', visit.id, visit.task_type, visit.scheduled_date);
    return { ok: true, completed: changed, task: id, visit: visit.id };
  }

  // Compare open visits of the last `days` days with their tasks.
  async function pull({ days = 14, dryrun = true, today } = {}) {
    const end = today || new Date().toISOString().slice(0, 10);
    const start = new Date(new Date(end + 'T00:00:00Z').getTime() - Math.max(1, Math.min(90, Number(days) || 14)) * 864e5).toISOString().slice(0, 10);
    const visits = ((await sbGet(`inspections?status=in.(${OPEN.join(',')})&jn_task_id=not.is.null&scheduled_date=gte.${start}&scheduled_date=lte.${end}&select=${VISIT_SELECT}&order=scheduled_date.asc&limit=1000`)) || [])
      .filter((v) => !String(v.jn_task_id).startsWith('dryrun'));
    const out = { dryrun: !!dryrun, from: start, to: end, checked: visits.length, completed: 0, stillOpen: 0, missing: 0, visits: [] };
    for (let i = 0; i < visits.length; i += 40) {
      const chunk = visits.slice(i, i + 40);
      const tasks = (await jnListTasks(chunk.map((v) => v.jn_task_id))) || [];
      const byId = new Map(tasks.map((t) => [taskId(t), t]));
      for (const v of chunk) {
        const task = byId.get(String(v.jn_task_id));
        if (!task) { out.missing += 1; continue; }
        const plan = planCompletion(task, v);
        if (plan.action !== 'complete') { out.stillOpen += 1; continue; }
        if (!dryrun && !(await apply(v, plan))) { out.stillOpen += 1; continue; }
        out.completed += 1;
        out.visits.push({ id: v.id, type: v.task_type, date: v.scheduled_date });
      }
    }
    if (out.completed && !dryrun) say('[jn-task pull]', JSON.stringify({ completed: out.completed, checked: out.checked }));
    return out;
  }

  return { handleWebhook, pull };
}

module.exports = { createJnTaskSync, planCompletion, taskCompleted, unwrap, taskId, toISO };
