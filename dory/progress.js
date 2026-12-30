'use strict';
// ── Dory: saying what it is doing ────────────────────────────────────────────
// While a question is being answered the app shows the step Dory is on, in
// plain words ("Adding up cash in and out, Nov 2026"), instead of a bare
// "Looking that up". stepLabel() words one lookup from its name and arguments;
// the route keeps the steps of the question in flight per person (one question
// at a time each) and GET /dory/progress hands them to the app.
// Pure: no I/O. Never puts an id or a raw filter in front of the person.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// '2026-11-23' → 'Nov 23'; '2026-11' → 'Nov 2026'; anything else → ''.
function day(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m && MONTHS[+m[2] - 1] ? `${MONTHS[+m[2] - 1]} ${+m[3]}` : '';
}
function month(v) {
  const m = /^(\d{4})-(\d{2})/.exec(String(v || ''));
  return m && MONTHS[+m[2] - 1] ? `${MONTHS[+m[2] - 1]} ${m[1]}` : '';
}
function range(from, to, fmt = day) {
  const a = fmt(from), b = fmt(to);
  if (a && b) return a === b ? `, ${a}` : `, ${a} to ${b}`;
  return a ? `, from ${a}` : b ? `, to ${b}` : '';
}
const quote = (v) => { const s = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 40); return s ? ` "${s}"` : ''; };
const words = (v) => String(v || '').replace(/_/g, ' ').trim();
// "3 locations" when the lookup names several; nothing for one or all.
const places = (a) => (Array.isArray(a.location_ids) && a.location_ids.length > 1 ? ` across ${a.location_ids.length} locations` : '');

const DATASET = {
  jobs: 'jobs', status_changes: 'job status changes', invoices: 'invoices', payments: 'payments', collections: 'collections',
  calls: 'calls', text_threads: 'text threads', text_messages: 'text messages', google_leads: 'Google leads',
  google_ad_cost: 'Google ad cost', wyh_reviews: 'Wash Your Hands reviews', coaching: 'coaching',
  visits: 'visits', team: 'the team', equipment: 'equipment',
};

// One lookup in plain words. `names` maps a job id to its name when an earlier step found it.
function stepLabel(name, args, names) {
  const a = args && typeof args === 'object' ? args : {};
  const job = (names && a.job_id && names.get(String(a.job_id))) || '';
  const forJob = job ? ` for ${String(job).slice(0, 40)}` : '';
  switch (name) {
    case 'note_gap': return null; // housekeeping, not something to show
    case 'find_locations': return `Finding the location${quote(a.query)}`;
    case 'find_people': return `Finding${quote(a.query) || ' the person'} on the team`;
    case 'find_jobs': return `Finding the job${quote(a.query)}`;
    case 'count_jobs': return `Counting ${a.stage ? `${words(a.stage)} ` : ''}jobs${places(a)}`;
    case 'get_job': return job ? `Opening ${String(job).slice(0, 40)}` : 'Opening the job';
    case 'list_visits': return `Reading the schedule${range(a.from, a.to)}`;
    case 'count_photos': return `Counting photos${range(a.from, a.to)}`;
    case 'conversion_by_month': return `Working out conversion${a.months ? `, last ${a.months} months` : ''}${places(a)}`;
    case 'conversion': return `Working out conversion${range(a.from, a.to, day)}${places(a)}`;
    case 'profit_and_loss': return `Reading the profit and loss${range(a.from_month, a.to_month, month)}${places(a)}`;
    case 'cash_flow': return `Adding up cash in and out${range(a.from_month, a.to_month, month)}${places(a)}`;
    case 'card_spend': return `Reading card charges${a.cardholder ? ` for ${String(a.cardholder).slice(0, 30)}` : ''}${month(a.month) ? `, ${month(a.month)}` : ''}`;
    case 'count_calls': return `Counting calls${range(a.from, a.to)}${places(a)}`;
    case 'find_calls': return `Finding calls${a.caller ? ` from ${String(a.caller).slice(0, 40)}` : ''}${range(a.from, a.to)}${places(a)}`;
    case 'call_transcript': return 'Reading the call transcript from CallRail';
    case 'google_paid_leads': return `Adding up paid Google leads and what they cost${range(a.from, a.to)}`;
    case 'google_jobs_landed': return `Counting jobs landed from Google${a.period ? `, by ${words(a.period)}` : ''}`;
    case 'google_profiles': return `Reading Google profiles: reviews, rating and top of page${range(a.from, a.to)}${places(a)}`;
    case 'job_payments': return `Reading invoices and payments${forJob}`;
    case 'check_payment_in_bank': return `Checking NetSuite for the payment${forJob}`;
    case 'bank_reconciliation': return `Matching payments to bank deposits in NetSuite${a.month ? `, ${month(a.month) || a.month}` : range(a.from, a.to)}${places(a)}`;
    case 'describe_data': return 'Checking which records can answer this';
    case 'query_data': return `Studying ${DATASET[a.dataset] || 'the records'}${Array.isArray(a.group_by) && a.group_by.length ? `, grouped by ${a.group_by.slice(0, 2).map(g => words(typeof g === 'string' ? g : (g && (g.column || g.field)) || '')).filter(Boolean).join(' and ') || 'group'}` : ''}`;
    case 'job_notes': return `Reading the JobNimbus notes${forJob}`;
    case 'netsuite_transactions': return `Reading NetSuite transactions${range(a.from, a.to)}`;
    default: return 'Looking that up';
  }
}

// Several lookups run at once: name the first two and count the rest.
function stepsLine(calls, names) {
  const labels = [...new Set((calls || []).map(c => stepLabel(c.name, c.args, names)).filter(Boolean))];
  if (!labels.length) return null;
  if (labels.length <= 2) return labels.join(' · ');
  return `${labels.slice(0, 2).join(' · ')} · ${labels.length - 2} more`;
}

// The steps of the question in flight, per person. Bounded: one entry each, a short trail.
function makeProgress(now = () => Date.now()) {
  const map = new Map();
  return {
    start(userId) { map.set(userId, { steps: [], at: now() }); },
    step(userId, text) {
      const p = map.get(userId);
      if (!p || !text || p.steps[p.steps.length - 1] === text) return;
      p.steps.push(String(text).slice(0, 160));
      if (p.steps.length > 12) p.steps.shift();
      p.at = now();
    },
    end(userId) { map.delete(userId); },
    // { current, done[] } or null when nothing is being answered.
    get(userId) {
      const p = map.get(userId);
      if (!p) return null;
      return { current: p.steps[p.steps.length - 1] || null, done: p.steps.slice(0, -1).slice(-3) };
    },
  };
}

module.exports = { stepLabel, stepsLine, makeProgress };
