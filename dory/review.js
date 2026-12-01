'use strict';
// ── Dory: what needs a look ──────────────────────────────────────────────────
// Settings → Dory lists the questions an admin should look at:
//   gap           Dory said it could not answer and named what was missing
//   marked_wrong  the person gave the answer a thumbs-down (maybe with a correction)
//   no_access     a lookup was refused for this person
//   failed        a lookup errored, or Dory gave up
// One item per question. Pure: the routes in index.js fetch the rows.

const REASON_ORDER = ['gap', 'marked_wrong', 'failed', 'no_access'];

function reasonsFor(usage, feedback) {
  const r = [];
  if (usage && usage.gap) r.push('gap');
  if (feedback) r.push('marked_wrong');
  if (usage && Number(usage.failed) > 0) r.push('failed');
  if (usage && Number(usage.denied) > 0) r.push('no_access');
  return r;
}

// usageRows: open flagged dory_usage rows + the usage rows behind open thumbs-downs.
// feedbackRows: open thumbs-downs. questionOf: Map(message_id → question text) for
// rows saved before `question` was stored. names: Map(user_id → name).
function buildFlagged({ usageRows = [], feedbackRows = [], questionOf = new Map(), names = new Map() }) {
  const fbByMessage = new Map(feedbackRows.map(f => [f.message_id, f]));
  const seen = new Set();
  const items = [];
  for (const u of usageRows) {
    if (!u || seen.has(u.id)) continue;
    seen.add(u.id);
    const fb = u.message_id ? fbByMessage.get(u.message_id) : null;
    if (fb) fbByMessage.delete(u.message_id);
    const open = !u.reviewed_at && (u.gap || Number(u.denied) > 0 || Number(u.failed) > 0);
    const reasons = reasonsFor(open ? u : null, fb);
    if (!reasons.length) continue;
    items.push({
      usage_id: u.id, message_id: u.message_id || null, thread_id: u.thread_id || null,
      user_id: u.user_id, user_name: names.get(u.user_id) || 'Unknown',
      reasons, question: u.question || questionOf.get(u.message_id) || null,
      missing: open ? (u.gap || null) : null, correction: (fb && fb.correction) || null,
      created_at: u.created_at,
    });
  }
  // A thumbs-down whose usage row could not be found still shows.
  for (const fb of fbByMessage.values()) {
    items.push({
      usage_id: null, message_id: fb.message_id, thread_id: fb.thread_id || null,
      user_id: fb.user_id, user_name: names.get(fb.user_id) || 'Unknown',
      reasons: ['marked_wrong'], question: questionOf.get(fb.message_id) || null, missing: null, correction: fb.correction || null,
      created_at: fb.created_at,
    });
  }
  const rank = (it) => Math.min(...it.reasons.map(r => REASON_ORDER.indexOf(r)));
  return items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || rank(a) - rank(b));
}

// The question an answer belongs to: the latest user message before it in its thread.
// answers: [{ id, thread_id, seq }], userMessages: [{ thread_id, seq, text }] → Map(answer id → text)
function questionsForAnswers(answers, userMessages) {
  const byThread = new Map();
  for (const m of userMessages || []) {
    if (!byThread.has(m.thread_id)) byThread.set(m.thread_id, []);
    byThread.get(m.thread_id).push(m);
  }
  const out = new Map();
  for (const a of answers || []) {
    let best = null;
    for (const m of byThread.get(a.thread_id) || []) if (Number(m.seq) < Number(a.seq) && (!best || Number(m.seq) > Number(best.seq))) best = m;
    if (best) out.set(a.id, String(best.text || '').slice(0, 300));
  }
  return out;
}

module.exports = { REASON_ORDER, reasonsFor, buildFlagged, questionsForAnswers };
