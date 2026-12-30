'use strict';
// ── Dory: the datasets it may analyse ────────────────────────────────────────
// Each dataset is a read-only view in the `dory` schema (app repo
// supabase/add_dory_datasets.sql). This file is the catalog the model sees and
// the list every query is checked against (dory/query.js): a dataset or column
// that is not here cannot be queried.
//
//   perm    who may use the dataset (a key, or any of several)
//   scope   the column the asker's locations are applied to, on every query
//   columns [name, type, meaning, perm?]   type: text | num | bool | date | ts
//           ts = a moment (shown and bucketed in Mountain time); date = a day
//           a column with its own perm is hidden from people without it
//
// Left out on purpose: customer phone numbers and emails, commissions and
// payroll, bank balances, home addresses.
// Owner 2026-12-30 ("as much access as safely possible"): calls carry their
// CallRail id and recording, jobs their city / zip / map point, Google leads
// the job each became, and visits, team and equipment are new
// (app repo supabase/add_dory_wider.sql).

const MONEY = ['view_estimates', 'view_collections', 'view_financials'];
const GOOGLE = ['view_stats', 'view_executive', 'view_call_tracking'];
const CALLS = ['view_call_tracking', 'view_wash_hands'];
const VISITS = ['view_jobs', 'manage_schedule', 'view_my_day'];

const LOC = [['location_id', 'text', 'Location id (use location_name to read it)'], ['location_name', 'text', 'Location']];

const DATASETS = [
  {
    name: 'jobs',
    perm: 'view_jobs',
    scope: 'location_id',
    about: 'One row per job, with its current status. Use for counts, mixes and comparisons of jobs by location, type, lead type, rep, insurer or month created.',
    columns: [
      ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_name', 'text', 'Job name'], ['customer', 'text', 'Customer name'], ['address', 'text', 'Job address'],
      ...LOC,
      ['job_type', 'text', 'Mitigation, Contents, Testing, Rebuild…'], ['status', 'text', 'Current JobNimbus status'], ['stage', 'text', 'Workflow stage: Lead, In Production, Account Receivable, Completed, Lost…'],
      ['is_active', 'bool', 'Not archived in JobNimbus'], ['landed', 'bool', 'Stage is In Production, Account Receivable or Completed'],
      ['lead_type', 'text', 'Google, Plumber, Other…'], ['lead_source', 'text', 'JobNimbus lead source name'], ['sales_rep', 'text', 'Sales rep'],
      ['insurance_type', 'text', 'Insurance or Not Insurance'], ['insurer', 'text', 'Insurance carrier'], ['has_claim_number', 'bool', 'A claim number is on file'], ['adjuster_name', 'text', 'Adjuster'],
      ['loss_type', 'text', 'water, fire…'], ['water_category', 'num', 'Water category 1–3'], ['tested', 'bool', 'Testing was done'], ['in_storage', 'bool', 'Contents in storage'], ['storage_vaults', 'num', '# of vaults in storage (the job\'s "# of Vaults" field)'], ['contents_service', 'text', 'Contents service sold: offsite, manipulation or both'], ['storage_unit_info', 'text', 'Where the contents are stored'],
      ['created_at', 'ts', 'When the job was created in JobNimbus'], ['date_loss', 'date', 'Date of loss'], ['date_start', 'date', 'Work start'], ['date_end', 'date', 'Work end'],
      ['status_changed_at', 'ts', 'When it entered the current status'], ['days_in_status', 'num', 'Days in the current status'],
      ['invoice_total', 'num', 'Approved invoice total, dollars', MONEY], ['invoice_due', 'num', 'Still due on approved invoices, dollars', MONEY], ['last_invoice_date', 'date', 'Latest invoice date', MONEY], ['storage_monthly_price', 'num', 'Supplemental price: monthly storage charge, dollars', MONEY],
      ['city', 'text', 'City of the job address'], ['state', 'text', 'State of the job address'], ['zip', 'text', 'ZIP code of the job address'],
      ['latitude', 'num', 'Job latitude (north is larger)'], ['longitude', 'num', 'Job longitude (east is larger)'],
    ],
  },
  {
    name: 'status_changes',
    perm: 'view_jobs',
    scope: 'location_id',
    about: 'One row per status change of a job. Use for how long jobs sit in a status and when they moved (cycle times, bottlenecks).',
    columns: [
      ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_name', 'text', 'Job name'], ...LOC,
      ['job_type', 'text', 'Job type'], ['lead_type', 'text', 'Lead type'], ['sales_rep', 'text', 'Sales rep'],
      ['old_status', 'text', 'Status before'], ['new_status', 'text', 'Status after'], ['changed_at', 'ts', 'When it changed'],
      ['days_in_new_status', 'num', 'Days it stayed in the new status (to now if it is still there)'], ['is_current_status', 'bool', 'The job is still in this status'],
    ],
  },
  {
    name: 'invoices',
    perm: MONEY,
    scope: 'location_id',
    about: 'One row per JobNimbus invoice. Use for invoiced amounts, what is still due, aging and days to pay.',
    columns: [
      ['invoice_id', 'text', 'Invoice id'], ['invoice_number', 'text', 'Invoice number'], ['invoice_status', 'text', 'Invoice status'],
      ['total', 'num', 'Invoice total, dollars'], ['paid', 'num', 'Paid so far, dollars'], ['due', 'num', 'Still due, dollars'],
      ['date_invoice', 'date', 'Invoice date'], ['date_due', 'date', 'Due date'], ['date_paid_in_full', 'date', 'Paid in full on'],
      ['days_to_pay', 'num', 'Days from invoice to paid in full'], ['age_days', 'num', 'Days since the invoice date'],
      ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_name', 'text', 'Job name'], ['customer', 'text', 'Customer name'], ...LOC,
      ['job_type', 'text', 'Job type'], ['job_status', 'text', 'Job status'], ['job_stage', 'text', 'Job stage'], ['lead_type', 'text', 'Lead type'], ['sales_rep', 'text', 'Sales rep'],
      ['insurance_type', 'text', 'Insurance or Not Insurance'], ['insurer', 'text', 'Insurance carrier'],
    ],
  },
  {
    name: 'payments',
    perm: MONEY,
    scope: 'location_id',
    about: 'One row per payment OR credit memo recorded on a job. A credit memo is not a payment: to count payments use count with where is_credit_memo = false, and report credit memos separately. Collected money is collected_amount (credit memos count as 0); never add up `amount` for collected.',
    columns: [
      ['payment_id', 'text', 'Payment id'], ['amount', 'num', 'Amount recorded, dollars (includes credit memos)'], ['is_credit_memo', 'bool', 'A credit memo, not money received'],
      ['collected_amount', 'num', 'Money received, dollars (0 for a credit memo)'], ['paid_at', 'ts', 'When it was recorded'],
      ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_name', 'text', 'Job name'], ['customer', 'text', 'Customer name'], ...LOC,
      ['job_type', 'text', 'Job type'], ['job_status', 'text', 'Job status'], ['lead_type', 'text', 'Lead type'], ['sales_rep', 'text', 'Sales rep'],
      ['insurance_type', 'text', 'Insurance or Not Insurance'], ['insurer', 'text', 'Insurance carrier'],
    ],
  },
  {
    name: 'collections',
    perm: 'view_collections',
    scope: 'location_id',
    about: 'One row per open-AR job with what its collections notes say. Use for who owes, why it is stuck, carrier comparatives and jobs nobody followed up.',
    columns: [
      ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_name', 'text', 'Job name'], ['customer', 'text', 'Customer name'], ...LOC,
      ['job_type', 'text', 'Job type'], ['status', 'text', 'Job status'], ['sales_rep', 'text', 'Sales rep'], ['insurer', 'text', 'Insurance carrier'], ['adjuster_name', 'text', 'Adjuster'],
      ['invoice_total', 'num', 'Approved invoice total, dollars'], ['invoice_due', 'num', 'Still due, dollars'], ['last_invoice_date', 'date', 'Latest invoice date'], ['days_since_invoice', 'num', 'Days since the latest invoice'],
      ['category', 'text', 'What the notes say is holding payment'], ['needs_owner', 'bool', 'Collections asked the location for something'], ['owner_request', 'text', 'What they asked for'],
      ['comparative_sent', 'bool', 'The carrier sent a comparative estimate'], ['comparative_amount', 'num', 'Carrier comparative amount, dollars'], ['comparative_diff', 'num', 'Comparative minus our invoice, dollars'],
      ['summary', 'text', 'Short read of the notes'], ['last_human_note_at', 'ts', 'Last note by a person'], ['last_human_note_by', 'text', 'Who wrote it'],
      ['days_since_human_note', 'num', 'Days since a person last noted the job'], ['not_followed_up', 'bool', 'No note by a person in 7+ days'],
    ],
  },
  {
    name: 'calls',
    perm: CALLS,
    scope: 'location_id',
    about: 'One row per CallRail call. Use for call volume, missed calls by hour or day, first-time callers, call length and which calls became jobs. For what Google charged use google_leads.',
    columns: [
      ['call_id', 'text', 'Call id'], ...LOC, ['started_at', 'ts', 'When the call started'], ['direction', 'text', 'inbound or outbound'],
      ['answered', 'bool', 'A person answered'], ['voicemail', 'bool', 'Went to voicemail'], ['missed', 'bool', 'Not answered, or voicemail'],
      ['duration_seconds', 'num', 'Call length, seconds'], ['first_time_caller', 'bool', 'First call from this number'],
      ['source', 'text', 'CallRail source'], ['medium', 'text', 'CallRail medium'], ['callrail_says_google_ads', 'bool', 'CallRail flag; unreliable for paid leads'], ['tags', 'text', 'CallRail tags'],
      ['caller', 'text', 'Caller name'], ['caller_city', 'text', 'Caller city'], ['caller_state', 'text', 'Caller state'], ['call_summary', 'text', 'CallRail summary of the call'],
      ['has_job', 'bool', 'Linked to a job'], ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_type', 'text', 'Job type'], ['job_status', 'text', 'Job status'],
      ['job_stage', 'text', 'Job stage'], ['job_landed', 'bool', 'The linked job landed'], ['job_lead_type', 'text', 'The linked job\'s lead type'],
      ['callrail_id', 'text', 'CallRail call id: give it to call_transcript, or link https://app.callrail.com/calls/<callrail_id> to listen'],
      ['has_recording', 'bool', 'CallRail has a recording'], ['recording_seconds', 'num', 'Recording length, seconds'], ['campaign', 'text', 'CallRail campaign'], ['lead_status', 'text', 'CallRail lead status'],
    ],
  },
  {
    name: 'text_threads',
    perm: 'view_messages',
    scope: 'location_id',
    about: 'One row per text conversation with a customer. Use for reply speed, threads nobody answered and texts that became jobs.',
    columns: [
      ['thread_id', 'text', 'Thread id'], ...LOC, ['customer', 'text', 'Customer name'], ['source', 'text', 'Where the lead came from'], ['lead_status', 'text', 'CallRail lead status'],
      ['created_at', 'ts', 'Thread started'], ['first_inbound_at', 'ts', 'Customer\'s first text'], ['first_reply_at', 'ts', 'Our first reply'],
      ['minutes_to_first_reply', 'num', 'Minutes from their first text to our first reply'], ['never_replied', 'bool', 'They texted and nobody replied'], ['first_reply_by', 'text', 'Who replied first'],
      ['last_message_at', 'ts', 'Latest message'], ['messages', 'num', 'Messages in the thread'],
      ['has_job', 'bool', 'Linked to a job'], ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_status', 'text', 'Job status'], ['job_landed', 'bool', 'The linked job landed'],
    ],
  },
  {
    name: 'text_messages',
    perm: 'view_messages',
    scope: 'location_id',
    about: 'One row per text message, with its words. Use to read what was said in threads; filter by thread_id or a date range first.',
    columns: [
      ['message_id', 'text', 'Message id'], ['thread_id', 'text', 'Thread id'], ...LOC, ['customer', 'text', 'Customer name'],
      ['direction', 'text', 'inbound (from the customer) or outbound'], ['content', 'text', 'The text'], ['sent_by', 'text', 'Teammate who sent it'], ['sent_at', 'ts', 'When'],
    ],
  },
  {
    name: 'google_leads',
    perm: GOOGLE,
    scope: 'location_id',
    about: 'One row per Google Local Services lead (calls and messages). paid = Google charged for it (not credited, not in review). Use for paid leads, charge and dispute patterns. created_local is the ad account\'s local time.',
    columns: [
      ['lead_id', 'text', 'Google lead id'], ...LOC, ['account_id', 'text', 'Google ad account'], ['google_business_name', 'text', 'Business name on the Google account'],
      ['lead_type', 'text', 'PHONE_CALL or MESSAGE'], ['lead_category', 'text', 'Google category'], ['service_asked_for', 'text', 'Service the customer picked'],
      ['created_local', 'date', 'When the lead came in (account local time)'], ['charged', 'bool', 'Google marked it charged'], ['paid', 'bool', 'Charged, not credited, not in review'],
      ['charge_status', 'text', 'Google charge status'], ['charged_call_seconds', 'num', 'Length of the charged call, seconds'], ['dispute_status', 'text', 'Dispute status'], ['campaign_name', 'text', 'Campaign'],
      ['repeat_caller', 'bool', 'The same number reached this ad account in the 30 days before (Google does not charge repeat callers)'],
      ['job_id', 'text', 'The job this lead became'], ['job_number', 'text', 'Job number'], ['job_name', 'text', 'Job name'], ['job_status', 'text', 'Job status'],
      ['job_landed', 'bool', 'That job landed'], ['job_lead_type', 'text', 'That job\'s lead type'],
      ['job_match', 'text', 'How the job was found: linked by hand, its call, its text thread, or same phone (the location\'s job for that number created 1 day before to 14 days after). Empty = no job found'],
    ],
  },
  {
    name: 'google_ad_cost',
    perm: GOOGLE,
    scope: 'location_id',
    about: 'One row per Google ad account, campaign and day: what Google charged. channel_type LOCAL_SERVICES / PERFORMANCE_MAX are Local Services; SEARCH is PPC and has no location. Divide by paid google_leads for cost per paid lead. Top % (how often the ad showed at the top) = sum(top_impressions) ÷ sum(rated_impressions); absolute top % uses abs_top_impressions.',
    columns: [
      ['account_id', 'text', 'Google ad account'], ['day', 'date', 'Day'], ['campaign_name', 'text', 'Campaign'], ['channel_type', 'text', 'LOCAL_SERVICES, PERFORMANCE_MAX or SEARCH'],
      ['cost', 'num', 'Charged that day, dollars'], ['impressions', 'num', 'Impressions'], ['clicks', 'num', 'Clicks'],
      ['rated_impressions', 'num', 'Impressions on days Google reported a top share'], ['top_impressions', 'num', 'Impressions shown at the top of the results'], ['abs_top_impressions', 'num', 'Impressions shown in the very first position'], ...LOC,
    ],
  },
  {
    name: 'wyh_reviews',
    perm: 'view_wash_hands',
    scope: 'location_id',
    about: 'One row per Wash Your Hands review of a call, text or job lead. Use for review coverage, what was walked / landed / tested / sold, and follow-ups.',
    columns: [
      ['review_id', 'text', 'Review id'], ...LOC, ['kind', 'text', 'Kind of review'], ['vertical', 'text', 'mitigation or contents'], ['status', 'text', 'Review status'],
      ['reviewer', 'text', 'Who reviewed'], ['call_taken_by', 'text', 'Who took the call'], ['walked', 'text', 'Was the job walked'], ['landed', 'bool', 'Reviewer marked it landed'],
      ['not_landed_reason', 'text', 'Why it did not land'], ['insurance', 'bool', 'Insurance job'], ['tested', 'bool', 'Tested'], ['packout_sold', 'bool', 'Pack-out sold'], ['rooms_affected', 'num', 'Rooms affected'],
      ['call_opportunity', 'bool', 'The call was a real opportunity'], ['call_handled', 'bool', 'The call was handled properly'], ['coached', 'bool', 'The operator was given feedback'],
      ['needs_follow_up', 'bool', 'Flagged for follow up'], ['follow_up_reason', 'text', 'Why'], ['follow_up_resolved', 'bool', 'Follow up resolved'],
      ['created_at', 'ts', 'Review started'], ['completed_at', 'ts', 'Review submitted'],
      ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_status', 'text', 'Job status'], ['job_lead_type', 'text', 'Job lead type'], ['job_landed', 'bool', 'The job landed'],
    ],
  },
  {
    name: 'coaching',
    perm: 'view_wash_hands',
    scope: 'location_id',
    about: 'One row per coaching conversation logged in Wash Your Hands. Use for who coaches, who is coached and what was said.',
    columns: [
      ['entry_id', 'text', 'Entry id'], ['review_id', 'text', 'Review id'], ...LOC, ['coach', 'text', 'Who coached'], ['operator', 'text', 'Who was coached'],
      ['feedback', 'text', 'What was said'], ['responded', 'text', 'How they responded'], ['coached_at', 'ts', 'When'],
    ],
  },
  {
    name: 'visits',
    perm: VISITS,
    scope: 'location_id',
    about: 'One row per scheduled visit (inspection, monitor, demo, closeout, testing, contents visits, other). Use for the schedule, who is booked when, visits per tech, completion, time on site and how fast leads get an inspection.',
    columns: [
      ['visit_id', 'text', 'Visit id'], ...LOC, ['visit_type', 'text', 'inspection, monitor, demo, closeout, testing, initial_walk, pack_out, pack_back, adjuster_walk, check_pickup, other…'],
      ['visit_label', 'text', 'Name typed for an Other visit'], ['scheduled_date', 'date', 'Day of the visit'], ['arrival_window', 'text', 'Arrival window, e.g. 8am–10am'],
      ['status', 'text', 'scheduled, in_progress, completed or cancelled'], ['crew', 'text', 'Who is assigned, comma separated'], ['crew_count', 'num', 'How many are assigned'],
      ['completed_at', 'ts', 'When it was marked complete'], ['completed_by', 'text', 'Who marked it complete'], ['completion_pct', 'num', 'Demo completion %'],
      ['first_arrived_at', 'ts', 'First arrival on site (phone location)'], ['last_left_at', 'ts', 'Last departure'], ['minutes_on_site', 'num', 'Minutes from first arrival to last departure'],
      ['created_at', 'ts', 'When the visit was booked'],
      ['job_id', 'text', 'Job id (empty for a visit without a job)'], ['job_number', 'text', 'Job number'], ['job_name', 'text', 'Job name'], ['job_type', 'text', 'Job type'], ['job_status', 'text', 'Job status'], ['sales_rep', 'text', 'Job sales rep'],
    ],
  },
  {
    name: 'team',
    perm: null,
    scope: 'location_id',
    about: 'One row per person and location they work at: name, tier, role, sales rep or not. Use for who works where, how many techs a location has, who the sales reps are. Admins and executives have no location rows.',
    columns: [
      ['person_id', 'text', 'Person id'], ['person', 'text', 'Name'], ['tier', 'text', 'Access tier: admin, owner, executive, expansion_manager, technician, technician_2'],
      ['role', 'text', 'Role name (Project Manager, custom roles…)'], ...LOC, ['is_sales_rep', 'bool', 'A sales rep at this location'],
      ['on_jobnimbus', 'bool', 'Linked to a JobNimbus user'], ['joined_at', 'ts', 'When they joined DryOps'],
    ],
  },
  {
    name: 'equipment',
    perm: 'view_jobs',
    scope: 'location_id',
    about: 'One row per drying equipment line on a job room (air movers, dehumidifiers, air scrubbers…). Use for what is on site now, days on site, and equipment per job or location.',
    columns: [
      ['equipment_id', 'text', 'Equipment line id'], ...LOC, ['equipment_type', 'text', 'Type'], ['label', 'text', 'Label / model'], ['qty', 'num', 'Units on the line'],
      ['placed_on', 'date', 'Placed'], ['removed_on', 'date', 'Picked up (empty = still on site)'], ['on_site_now', 'bool', 'Not picked up yet'], ['days_on_site', 'num', 'Days placed to pickup (to today if still there)'],
      ['room', 'text', 'Room'], ['job_id', 'text', 'Job id'], ['job_number', 'text', 'Job number'], ['job_name', 'text', 'Job name'], ['job_status', 'text', 'Job status'],
    ],
  },
];

const BY_NAME = new Map(DATASETS.map(d => [d.name, d]));

module.exports = { DATASETS, BY_NAME };
