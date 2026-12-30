// Dory: access rules, tools, budget, model wire shapes and the answer loop.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { ROLE_DEFAULTS, ROLES, resolvePermissions, buildActor, can, scopeFor, locationFilter } = require('../dory/actor');
const { TOOLS, toolsFor, runTool, surnameOf } = require('../dory/tools');
const { mergeSettings, checkBudget } = require('../dory/budget');
const { toAnthropic, fromAnthropic, toOpenAI, fromOpenAI, toGemini, fromGemini, costUsd, makeModel } = require('../dory/models');
const { answer, historyFromRows, FALLBACK } = require('../dory/engine');
const { buildSystem } = require('../dory/prompt');
const { denverBounds } = require('../dory');

const LOC_A = '11111111-1111-1111-1111-111111111111';
const LOC_B = '22222222-2222-2222-2222-222222222222';
const profile = (role, extra = {}) => ({ id: `id-${role}`, role, full_name: `Test ${role}`, location_ids: [LOC_A], ...extra });
const actorOf = (role, extra) => buildActor(profile(role, extra));

// A database double that records every path and answers from a table.
function fakeDb(answers = {}) {
  const calls = [];
  const reply = (key, path) => { calls.push(path); const a = Object.entries(answers).find(([k]) => path.startsWith(k)); return a ? a[1] : []; };
  return {
    calls,
    get: async (p) => reply('get', p),
    getAll: async (p) => reply('getAll', p),
    count: async (p) => { calls.push(p); return 7; },
    rpc: async (fn, args) => { calls.push(`rpc:${fn}:${JSON.stringify(args)}`); return answers[`rpc:${fn}`] || []; },
  };
}
const ctxFor = (actor, db = fakeDb(), svc = fakeDb()) => ({ actor, db, svc, today: '2026-12-01' });

// ── Permissions ───────────────────────────────────────────────────────────────
test('permission defaults match the app fixture and cover every role', () => {
  assert.deepStrictEqual(ROLES, ['admin', 'owner', 'executive', 'expansion_manager', 'technician', 'technician_2']);
  for (const r of ROLES) assert.strictEqual(ROLE_DEFAULTS[r].use_dory, true);
  assert.strictEqual(ROLE_DEFAULTS.admin.manage_dory, true);
  assert.strictEqual(ROLE_DEFAULTS.owner.manage_dory, false);
});

test('a custom role\'s switches override the base role, and can never grant commissions', () => {
  const p = resolvePermissions('owner', { view_financials: false, view_messages: false, view_commissions: true });
  assert.strictEqual(p.view_financials, false);
  assert.strictEqual(p.view_messages, false);
  assert.strictEqual(p.view_commissions, false);
  assert.strictEqual(p.view_jobs, true);
});

test('referral partners, unknown roles and demo logins get no actor', () => {
  assert.strictEqual(buildActor(profile('lead_source')), null);
  assert.strictEqual(buildActor(profile('nonsense')), null);
  assert.strictEqual(buildActor(profile('owner', { is_demo: true })), null);
  // A presentation login the settings list is let through by loadActor.
  assert.strictEqual(buildActor(profile('owner', { is_demo: true }), { demoAllowed: true }).role, 'owner');
  assert.strictEqual(buildActor(null), null);
});

test('owners are held to their own locations; admins and executives are company-wide', () => {
  const owner = actorOf('owner');
  assert.deepStrictEqual(scopeFor(owner), { ids: [LOC_A], dropped: [] });
  assert.deepStrictEqual(scopeFor(owner, [LOC_A, LOC_B]), { ids: [LOC_A], dropped: [LOC_B] });
  assert.deepStrictEqual(scopeFor(owner, [LOC_B]), { ids: [], dropped: [LOC_B] });
  assert.strictEqual(scopeFor(actorOf('admin')).all, true);
  assert.strictEqual(scopeFor(actorOf('executive')).all, true);
  assert.deepStrictEqual(scopeFor(actorOf('admin'), [LOC_B]).ids, [LOC_B]);
});

test('an empty scope filters to nothing, never to everything', () => {
  assert.strictEqual(locationFilter('location_id', { all: true }), '');
  assert.match(locationFilter('location_id', { ids: [] }), /in\.\("00000000-0000-0000-0000-000000000000"\)/);
  assert.match(locationFilter('location_id', { ids: [LOC_A] }), new RegExp(`in\\.\\("${LOC_A}"\\)`));
});

// ── The deny matrix: every role × every tool ─────────────────────────────────
const EXPECT = {
  describe_data: ROLES,
  query_data: ROLES,
  job_notes: ['admin', 'owner', 'expansion_manager', 'technician', 'technician_2'],
  netsuite_transactions: ['admin', 'owner', 'executive', 'expansion_manager'],
  note_gap: ROLES,
  // tool: roles that may call it with the built-in defaults
  find_locations: ROLES,
  find_people: ROLES,
  find_jobs: ['admin', 'owner', 'expansion_manager', 'technician', 'technician_2'],
  count_jobs: ['admin', 'owner', 'expansion_manager', 'technician', 'technician_2'],
  get_job: ['admin', 'owner', 'expansion_manager', 'technician', 'technician_2'],
  list_visits: ['admin', 'owner', 'technician', 'technician_2'],
  count_photos: ['admin', 'owner', 'expansion_manager', 'technician', 'technician_2'],
  conversion_by_month: ['admin', 'owner', 'executive', 'expansion_manager'],
  cash_flow: ['admin', 'owner', 'executive', 'expansion_manager'],
  conversion: ['admin', 'owner', 'executive', 'expansion_manager'],
  profit_and_loss: ['admin', 'owner', 'executive', 'expansion_manager'],
  card_spend: ['admin', 'owner', 'executive', 'expansion_manager'],
  count_calls: ['admin', 'executive', 'expansion_manager'],
  find_calls: ['admin', 'executive', 'expansion_manager'],
  call_transcript: ['admin', 'executive', 'expansion_manager'],
  google_paid_leads: ['admin', 'owner', 'executive', 'expansion_manager'],
  google_jobs_landed: ['admin', 'owner', 'executive', 'expansion_manager'],
  google_profiles: ['admin', 'owner', 'executive', 'expansion_manager'],
  job_payments: ['admin', 'owner', 'executive', 'expansion_manager'],
  check_payment_in_bank: ['admin', 'owner', 'executive', 'expansion_manager'],
  bank_reconciliation: ['admin', 'owner', 'executive', 'expansion_manager'],
};

test('every tool is in the matrix', () => {
  assert.deepStrictEqual(TOOLS.map(t => t.name).sort(), Object.keys(EXPECT).sort());
});

for (const tool of Object.keys(EXPECT)) {
  for (const role of ROLES) {
    const allowed = EXPECT[tool].includes(role);
    test(`${role} ${allowed ? 'may' : 'may NOT'} call ${tool}`, async () => {
      const actor = actorOf(role);
      assert.strictEqual(toolsFor(actor).some(t => t.name === tool), allowed, 'what the model is shown');
      const db = fakeDb();
      const r = await runTool(ctxFor(actor, db), tool, { query: 'ab', from: '2026-12-01', to: '2026-12-01', months: 3, month: '2026-11', from_month: '2026-11', to_month: '2026-11', job_id: LOC_A });
      if (allowed) assert.notStrictEqual(r.denied, true);
      else {
        assert.strictEqual(r.denied, true);
        assert.match(r.result, /no_access/);
        assert.strictEqual(db.calls.length, 0, 'a denied tool must not touch the database');
      }
    });
  }
}

test('a custom role with Financials off loses the money tools even on the owner tier', async () => {
  const pm = actorOf('owner', { app_roles: { permissions: { view_financials: false } } });
  assert.strictEqual(toolsFor(pm).some(t => t.name === 'cash_flow'), false);
  const r = await runTool(ctxFor(pm), 'cash_flow', { from_month: '2026-11', to_month: '2026-11' });
  assert.strictEqual(r.denied, true);
});

test('a model that calls a tool it was never shown is still refused', async () => {
  const r = await runTool(ctxFor(actorOf('technician')), 'card_spend', { month: '2026-11' });
  assert.strictEqual(r.denied, true);
});

// ── Location scoping inside the tools ────────────────────────────────────────
test('find_jobs adds the owner\'s location filter and none for an admin', async () => {
  const dbO = fakeDb(); await runTool(ctxFor(actorOf('owner'), dbO), 'find_jobs', { query: 'Mark Sanchez' });
  assert.ok(dbO.calls.some(p => p.startsWith('jobs?') && p.includes(`location_id=in.("${LOC_A}")`)));
  const dbA = fakeDb(); await runTool(ctxFor(actorOf('admin'), dbA), 'find_jobs', { query: 'Mark Sanchez' });
  assert.ok(dbA.calls.some(p => p.startsWith('jobs?') && !p.includes('location_id=in.')));
});

test('an owner asking about another location gets nothing from it', async () => {
  const db = fakeDb();
  await runTool(ctxFor(actorOf('owner'), db), 'count_jobs', { statuses: ['In Progress'], location_ids: [LOC_B] });
  const path = db.calls.find(p => p.startsWith('jobs?'));
  assert.match(path, /00000000-0000-0000-0000-000000000000/);
  assert.ok(!path.includes(LOC_B));
});

test('search text cannot break out of the filter', async () => {
  const db = fakeDb();
  await runTool(ctxFor(actorOf('admin'), db), 'find_jobs', { query: 'x),location_id.neq.(1' });
  const path = decodeURIComponent(db.calls.find(p => p.startsWith('jobs?')));
  assert.ok(!/neq\.\(/.test(path));
});

test('get_job hides a job outside the asker\'s locations', async () => {
  const db = fakeDb({ get: [{ id: LOC_A, name: 'Hotel', location_id: LOC_B }] });
  const r = await runTool(ctxFor(actorOf('owner'), db), 'get_job', { job_id: LOC_A });
  assert.match(r.result, /not_found/);
});

test('a technician only ever lists their own visits', async () => {
  const db = fakeDb();
  const tech = actorOf('technician');
  await runTool(ctxFor(tech, db), 'list_visits', { from: '2026-12-01', to: '2026-12-02', person_id: LOC_B });
  const path = db.calls.find(p => p.startsWith('inspections?'));
  assert.ok(path.includes(`assigned_to_ids=cs.{${tech.id}}`));
  assert.ok(!path.includes(LOC_B));
});

test('conversion_by_month drops other locations\' rows for an owner and computes the rate', async () => {
  const rows = [
    { month: '2026-11-01', location_id: LOC_A, location_name: 'A1 Tulsa', leads: 40, landed: 10, invoiced: 0, collected: 0, calls: 0 },
    { month: '2026-11-01', location_id: LOC_B, location_name: 'Other', leads: 100, landed: 90, invoiced: 0, collected: 0, calls: 0 },
  ];
  const r = await runTool(ctxFor(actorOf('owner'), fakeDb({ 'rpc:exec_monthly_trends': rows })), 'conversion_by_month', { months: 3 });
  const data = JSON.parse(r.result);
  assert.strictEqual(data.rows.length, 1);
  assert.strictEqual(data.rows[0].conversion_pct, 25);
  assert.strictEqual(data.combined.leads, 40);
});

test('card_spend asks which cardholder when the name is ambiguous', async () => {
  const db = fakeDb({
    'rpc:financial_locations': [{ subsidiary_id: 3, subsidiary_name: 'A1 Tulsa LLC', location_ids: [LOC_A] }],
    'rpc:card_cardholders': [{ cardholder: 'Caleb Stone', spend: 10 }, { cardholder: 'Caleb Reed', spend: 20 }],
  });
  const r = await runTool(ctxFor(actorOf('owner'), db), 'card_spend', { month: '2026-11', cardholder: 'caleb' });
  assert.deepStrictEqual(JSON.parse(r.result).matches, ['Caleb Stone', 'Caleb Reed']);
});

test('a tool failure never throws and never invents data', async () => {
  const db = fakeDb(); db.get = async () => { throw new Error('boom'); };
  const r = await runTool(ctxFor(actorOf('admin'), db), 'find_jobs', { query: 'abc' });
  assert.strictEqual(r.ok, false);
  assert.match(r.result, /failed/);
});

test('google_paid_leads: charged minus credited / in review, cost per paid lead, owner scoped on the service read', async () => {
  const leads = [
    { google_lead_id: 'a', account_id: '950', location_id: LOC_A, lead_type: 'PHONE_CALL', charged: true },
    { google_lead_id: 'b', account_id: '950', location_id: LOC_A, lead_type: 'MESSAGE', charged: true },
    { google_lead_id: 'c', account_id: '950', location_id: LOC_A, lead_type: 'PHONE_CALL', charged: true },
    { google_lead_id: 'd', account_id: '950', location_id: LOC_A, lead_type: 'PHONE_CALL', charged: false },
  ];
  const svc = fakeDb({ getAll: [] });
  svc.getAll = async (p) => { svc.calls.push(p); return p.startsWith('lsa_leads_located') ? leads : p.startsWith('lsa_leads?') ? [{ google_lead_id: 'c' }] : [{ account_id: '950', cost_micros: 300000000 }, { account_id: '950', cost_micros: 100000000 }]; };
  const db = fakeDb({ locations: [{ id: LOC_A, name: 'A1 Dallas' }] });
  const r = await runTool(ctxFor(actorOf('owner'), db, svc), 'google_paid_leads', { from: '2026-11-01', to: '2026-11-30', location_ids: [LOC_A, LOC_B] });
  const d = JSON.parse(r.result);
  assert.deepStrictEqual(d.total, { leads: 4, paid_leads: 2, paid_calls: 1, paid_messages: 1, google_cost: 400, cost_per_paid_lead: 200 });
  assert.strictEqual(d.per_location[0].location, 'A1 Dallas');
  const path = svc.calls.find(p => p.startsWith('lsa_leads_located'));
  assert.ok(path.includes(`location_id=in.("${LOC_A}")`) && !path.includes(LOC_B));
  assert.ok(svc.calls.some(p => p.startsWith('lsa_campaign_daily') && p.includes('channel_type=neq.SEARCH')));
});

test('google_paid_leads: an owner with no locations in scope reads nothing', async () => {
  const svc = fakeDb();
  await runTool(ctxFor(actorOf('owner'), fakeDb(), svc), 'google_paid_leads', { from: '2026-11-01', to: '2026-11-30', location_ids: [LOC_B] });
  assert.match(svc.calls.find(p => p.startsWith('lsa_leads_located')), /00000000-0000-0000-0000-000000000000/);
});

const payJob = { id: LOC_A, name: 'Enna Holcomb (DAL - MIT)', number: '36726', status: 'Pending Payment', location_id: LOC_A, client_name: 'Enna Holcomb1 (DAL)' };
function payCtx(actor, nsRows) {
  const db = fakeDb({ jobs: [payJob], payments: [{ amount: 22977.65, jn_created: '2026-11-16T19:00:00+00:00' }], locations: [{ id: LOC_A, name: 'A1 Dallas' }] });
  const svc = fakeDb({ netsuite_subsidiary_map: [{ subsidiary_id: 7, subsidiary_name: 'A1 Dallas LLC' }] });
  const queries = [];
  const ctx = ctxFor(actor, db, svc);
  ctx.netsuite = async (q) => { queries.push(q); return nsRows(q, queries.length); };
  return { ctx, queries };
}

test('check_payment_in_bank: money-in entries only, the payment found on a bank line', async () => {
  const { ctx, queries } = payCtx(actorOf('owner'), () => [
    { id: 9, tranid: 'DEP12', type: 'Deposit', d: '2026-11-18', account: '1000 Chase Operating', accttype: 'Bank', amount: 22977.65, sub: 7 },
    { id: 9, tranid: 'DEP12', type: 'Deposit', d: '2026-11-18', entity: 'Enna Holcomb', account: '1499 Undeposited Funds', accttype: 'OthCurrAsset', amount: -22977.65, sub: 7 },
  ]);
  const d = JSON.parse((await runTool(ctx, 'check_payment_in_bank', { job_id: LOC_A })).result);
  assert.strictEqual(d.payments[0].status, 'in_bank');
  assert.strictEqual(d.payments[0].entry.date, '2026-11-18');
  assert.strictEqual(d.payments[0].entry.bank_account, '1000 Chase Operating');
  assert.match(queries[0], /tl\.subsidiary IN \(7\) AND t\.type IN \('Deposit','CustPymt','CashSale','CustDep'\) AND t\.trandate >= TO_DATE\('2026-11-09'/);
  assert.match(queries[0], /<= TO_DATE\('2026-12-01'/, 'never past today');
});

test('check_payment_in_bank: held in Undeposited Funds, or not found with what NetSuite has under the name', async () => {
  const held = payCtx(actorOf('admin'), () => [{ id: 5, type: 'CustPymt', d: '2026-11-16', entity: 'Enna Holcomb', account: '1499 Undeposited Funds', accttype: 'OthCurrAsset', amount: 22977.65, sub: 7 }]);
  assert.strictEqual(JSON.parse((await runTool(held.ctx, 'check_payment_in_bank', { job_id: LOC_A })).result).payments[0].status, 'received_not_deposited');
  const named = payCtx(actorOf('admin'), (q) => (q.includes("LIKE '%HOLCOMB%'")
    ? [{ id: 77, tranid: 'DEP90', type: 'Deposit', d: '2026-11-19', memo: 'Holcomb ins check', account: '1000 Chase Operating', accttype: 'Bank', amount: 22900 }] : []));
  const d = JSON.parse((await runTool(named.ctx, 'check_payment_in_bank', { job_id: LOC_A })).result);
  assert.strictEqual(d.payments[0].status, 'not_found');
  assert.strictEqual(d.netsuite_entries_by_customer_name.searched_for, 'HOLCOMB');
  assert.strictEqual(d.netsuite_entries_by_customer_name.lines[0].amount, 22900);
  assert.ok(!named.queries.some(q => /FROM customer/.test(q)), 'never reads the customer record (the role cannot)');
});

test('payment lookups refuse a job outside the asker\'s locations and never query NetSuite for it', async () => {
  const { ctx, queries } = payCtx(actorOf('owner', { location_ids: [LOC_B] }), () => []);
  assert.match((await runTool(ctx, 'check_payment_in_bank', { job_id: LOC_A })).result, /not_found/);
  assert.match((await runTool(ctx, 'job_payments', { job_id: LOC_A })).result, /not_found/);
  assert.strictEqual(queries.length, 0);
});

test('bank_reconciliation: a month of payments for the named locations, problems first', async () => {
  const db = fakeDb({
    payments: [
      { id: 'p1', amount: 8041.23, jn_created: '2026-11-04T18:00:00Z', job_id: '33333333-3333-3333-3333-333333333333', location_id: LOC_A },
      { id: 'p2', amount: 2000, jn_created: '2026-11-03T18:00:00Z', job_id: '44444444-4444-4444-4444-444444444444', location_id: LOC_A },
    ],
    jobs: [{ id: '33333333-3333-3333-3333-333333333333', name: 'Katie Earle (BOS-MIT)', number: '35980', client_name: 'Katie Earle' }, { id: '44444444-4444-4444-4444-444444444444', name: 'Matt Hersh (BOS-REB)', number: '64788', client_name: 'Matt Hersh' }],
    locations: [{ id: LOC_A, name: 'Patriot Boston' }],
  });
  const svc = fakeDb({ netsuite_subsidiary_map: [{ subsidiary_id: 12, subsidiary_name: 'Patriot Restoration of Boston', location_id: LOC_A }] });
  const ctx = ctxFor(actorOf('owner'), db, svc);
  ctx.today = '2026-12-30';
  const asked = [];
  ctx.netsuite = async () => [];
  ctx.netsuiteAll = async (q) => { asked.push(q); return { lines: [
    { id: 7, tranid: 'CS67511', type: 'CashSale', d: '2026-11-06', entity: 'Katie Earle', account: '10215 BOA', accttype: 'Bank', amount: 8041.23, sub: 12 },
    { id: 8, tranid: 'DEP5', type: 'Deposit', d: '2026-11-20', account: '10215 BOA', accttype: 'Bank', amount: 450, sub: 12 },
  ], truncated: false }; };
  const out = await runTool(ctx, 'bank_reconciliation', { month: '2026-11', location_ids: [LOC_A] });
  assert.strictEqual(out.ok, true, out.result);
  const d = JSON.parse(out.result);
  assert.deepStrictEqual(d.period, { from: '2026-11-01', to: '2026-11-30' });
  assert.deepStrictEqual(d.total.by_status, { in_bank: { payments: 1, amount: 8041.23 }, not_found: { payments: 1, amount: 2000 } });
  assert.strictEqual(d.payments.length, 1, 'only the problem is listed');
  assert.strictEqual(d.payments[0].customer, 'Matt Hersh');
  assert.strictEqual(d.money_in_bank_without_a_jobnimbus_payment.amount, 450);
  assert.ok(db.calls.some(p => p.startsWith('payments?') && p.includes(`location_id=in.("${LOC_A}")`) && p.includes('method_id.neq.-1')));
  assert.match(asked[0], /tl\.subsidiary IN \(12\)/);
});

test('bank_reconciliation needs named locations for a company-wide asker and stays inside an owner\'s', async () => {
  const ctx = ctxFor(actorOf('admin'));
  ctx.netsuite = async () => []; ctx.netsuiteAll = async () => ({ lines: [], truncated: false });
  assert.match((await runTool(ctx, 'bank_reconciliation', { month: '2026-11' })).result, /Name the locations/);
  const own = ctxFor(actorOf('owner'), fakeDb(), fakeDb());
  own.netsuite = ctx.netsuite; own.netsuiteAll = async () => { throw new Error('must not read NetSuite'); };
  assert.match((await runTool(own, 'bank_reconciliation', { month: '2026-11', location_ids: [LOC_B] })).result, /None of these locations/);
});

test('job_payments totals what JobNimbus recorded', async () => {
  const { ctx } = payCtx(actorOf('owner'), () => []);
  const d = JSON.parse((await runTool(ctx, 'job_payments', { job_id: LOC_A })).result);
  assert.strictEqual(d.collected_total, 22977.65);
  assert.strictEqual(d.payments[0].kind, 'payment');
  assert.strictEqual(d.payments[0].date, '2026-11-16');
});

test('conversion_by_month: totals come first and survive a company-wide list', async () => {
  const rows = [];
  for (let i = 0; i < 150; i++) rows.push({ month: '2026-11-01', location_id: `loc-${i}`, location_name: `A Very Long Location Name Number ${i} of Somewhere`, leads: 10, landed: 4, invoiced: 1000.5, collected: 900, calls: 3 });
  const r = await runTool(ctxFor(actorOf('admin'), fakeDb({ 'rpc:exec_monthly_trends': rows })), 'conversion_by_month', { months: 1 });
  const d = JSON.parse(r.result);
  assert.deepStrictEqual(d.combined, { leads: 1500, landed: 600, conversion_pct: 40 });
  assert.strictEqual(d.per_month[0].landed, 600);
  assert.strictEqual(d.per_month[0].locations, 150);
  assert.strictEqual(d.rows.length + d.rows_not_shown, 150);
});

test('google_jobs_landed: weekly totals, rate, and the owner scope re-applied on the rows', async () => {
  const rows = [
    { week_start: '2026-11-23', is_current: false, location_id: LOC_A, location_name: 'A1 Dallas', true_leads: 10, jobs_from_google: 4 },
    { week_start: '2026-11-23', is_current: false, location_id: LOC_B, location_name: 'Other', true_leads: 50, jobs_from_google: 40 },
    { week_start: '2026-11-30', is_current: true, location_id: LOC_A, location_name: 'A1 Dallas', true_leads: 2, jobs_from_google: 0 },
  ];
  const db = fakeDb({ 'rpc:google_lsa_conversion': rows });
  const d = JSON.parse((await runTool(ctxFor(actorOf('owner'), db), 'google_jobs_landed', { period: 'week', periods: 2 })).result);
  assert.deepStrictEqual(d.periods.map(p => [p.starts, p.in_progress, p.paid_leads, p.jobs_from_google, p.conversion_pct]), [['2026-11-30', true, 2, 0, 0], ['2026-11-23', false, 10, 4, 40]]);
  assert.ok(db.calls.some(c => c.startsWith('rpc:google_lsa_conversion:') && c.includes(LOC_A) && c.includes('"p_weeks":2')));
  const m = fakeDb({ 'rpc:google_lsa_conversion_monthly': [{ period_start: '2026-11-01', is_current: false, location_id: LOC_A, location_name: 'A1 Dallas', true_leads: 51, jobs_from_google: 12 }] });
  assert.strictEqual(JSON.parse((await runTool(ctxFor(actorOf('admin'), m), 'google_jobs_landed', { period: 'month', periods: 2 })).result).periods[0].conversion_pct, 23.5);
});

test('note_gap is recorded with the answer and not counted as a lookup; a failed lookup is counted', async () => {
  const model = scripted([
    { text: '', toolCalls: [{ id: 'g', name: 'note_gap', args: { what_was_asked: 'jobs landed from Yelp', what_is_missing: 'no lookup by lead source' } }, { id: 'f', name: 'find_jobs', args: { query: 'abc' } }], usage },
    { text: "I can't split landed jobs by lead source yet.", toolCalls: [], usage },
  ]);
  const db = fakeDb(); db.get = async () => { throw new Error('boom'); };
  const out = await answer({ model, system: 'S', history: [{ role: 'user', text: 'x' }], ctx: ctxFor(actorOf('admin'), db) });
  assert.strictEqual(out.gap, 'jobs landed from Yelp: no lookup by lead source');
  assert.strictEqual(out.toolCalls, 1);
  assert.strictEqual(out.failed, 1);
  assert.match(model.seen[1].messages[2].result, /noted/);
});

test('needs a look: one item per question, reasons merged, old rows get their question from the thread', () => {
  const { buildFlagged, questionsForAnswers } = require('../dory/review');
  const q = questionsForAnswers([{ id: 'm2', thread_id: 't', seq: 9 }], [{ thread_id: 't', seq: 3, text: 'first' }, { thread_id: 't', seq: 8, text: 'Did it hit the bank?' }, { thread_id: 't', seq: 12, text: 'later' }]);
  assert.strictEqual(q.get('m2'), 'Did it hit the bank?');
  const items = buildFlagged({
    usageRows: [
      { id: 'u1', user_id: 'p1', thread_id: 't1', message_id: 'm1', question: 'Jobs from Yelp?', gap: 'no lookup', denied: 1, failed: 0, created_at: '2026-12-01T10:00:00Z' },
      { id: 'u2', user_id: 'p2', thread_id: 't', message_id: 'm2', question: null, gap: null, denied: 0, failed: 0, reviewed_at: null, created_at: '2026-12-01T11:00:00Z' },
      { id: 'u3', user_id: 'p1', thread_id: 't3', message_id: 'm3', question: 'ok', gap: null, denied: 0, failed: 0, created_at: '2026-12-01T12:00:00Z' },
    ],
    feedbackRows: [{ message_id: 'm2', user_id: 'p2', correction: 'It did, on the 18th', created_at: '2026-12-01T11:05:00Z' }, { message_id: 'mx', user_id: 'p3', correction: null, created_at: '2026-12-01T09:00:00Z' }],
    questionOf: q, names: new Map([['p1', 'Gus'], ['p2', 'Tarik']]),
  });
  assert.deepStrictEqual(items.map(i => [i.usage_id, i.reasons, i.user_name]), [['u2', ['marked_wrong'], 'Tarik'], ['u1', ['gap', 'no_access'], 'Gus'], [null, ['marked_wrong'], 'Unknown']]);
  assert.strictEqual(items[0].question, 'Did it hit the bank?');
  assert.strictEqual(items[0].correction, 'It did, on the 18th');
  assert.strictEqual(items[1].missing, 'no lookup');
});

// ── Deep analysis: the query builder ─────────────────────────────────────────
const { buildQuery, catalogFor, QueryError } = require('../dory/query');
const { DATASETS } = require('../dory/datasets');

test('query: grouped by month with a filtered measure, scoped to the owner\'s locations', () => {
  const q = buildQuery(actorOf('owner'), {
    dataset: 'jobs',
    group_by: [{ column: 'created_at', bucket: 'month' }, 'lead_type'],
    measures: [{ fn: 'count', as: 'leads' }, { fn: 'count', as: 'landed', where: [{ column: 'landed', op: 'eq', value: true }] }, { fn: 'sum', column: 'invoice_total' }],
    filters: [{ column: 'job_type', op: 'eq', value: 'Mitigation' }, { column: 'created_at', op: 'gte', value: '2026-09-01' }],
    order_by: [{ by: 'leads', dir: 'desc' }], limit: 50,
  });
  assert.strictEqual(q.grouped, true);
  assert.deepStrictEqual(q.columns, ['created_at_month', 'lead_type', 'leads', 'landed', 'sum_invoice_total']);
  assert.ok(q.sql.startsWith('select date_trunc(\'month\', ("created_at" at time zone \'America/Denver\'))::date as "created_at_month"'));
  assert.ok(q.sql.includes(`from dory."jobs" where ("location_id" in ('${LOC_A}')) and (lower("job_type"::text) = lower('Mitigation'))`));
  assert.ok(q.sql.includes('count(*) filter (where ("landed" = true)) as "landed"'));
  assert.ok(q.sql.endsWith('group by 1, 2 order by "leads" desc nulls last limit 51'));
});

test('query: an admin gets no location filter; an owner with no locations gets nothing', () => {
  assert.ok(!buildQuery(actorOf('admin'), { dataset: 'calls', measures: [{ fn: 'count' }] }).sql.includes('location_id'));
  assert.ok(buildQuery(actorOf('owner', { location_ids: [] }), { dataset: 'jobs', measures: [{ fn: 'count' }] }).sql.includes('where (false)'));
});

test('query: detail rows are capped and a moment prints in local time', () => {
  const q = buildQuery(actorOf('admin'), { dataset: 'calls', select: ['location_name', 'started_at', 'caller'], order_by: [{ by: 'started_at', dir: 'desc' }], limit: 9999 });
  assert.strictEqual(q.limit, 500);
  assert.ok(q.sql.includes('to_char(("started_at" at time zone \'America/Denver\'), \'YYYY-MM-DD HH24:MI\') as "started_at"'));
  assert.ok(q.sql.endsWith('limit 501'));
});

test('query: nothing the model types is ever run as SQL', () => {
  const admin = actorOf('admin');
  const q = buildQuery(admin, { dataset: 'jobs', select: ['job_name'], filters: [{ column: 'customer', op: 'eq', value: "x'); drop table jobs; --" }, { column: 'job_name', op: 'contains', value: "50%_off' or 1=1" }] });
  assert.ok(q.sql.includes("lower('x''); drop table jobs; --')"));
  assert.ok(q.sql.includes("ilike '%50\\%\\_off'' or 1=1%'"));
  const bad = (spec, re) => assert.throws(() => buildQuery(admin, spec), (e) => e instanceof QueryError && re.test(e.message));
  bad({ dataset: 'profiles', select: ['id'] }, /Unknown dataset/);
  bad({ dataset: 'jobs', select: ['client_phone'] }, /Unknown column/);
  bad({ dataset: 'jobs', select: ['job_name; select 1'] }, /Unknown column/);
  bad({ dataset: 'jobs', measures: [{ fn: 'count', as: 'x"; drop' }] }, /"as" must be/);
  bad({ dataset: 'jobs', measures: [{ fn: 'pg_sleep', column: 'job_id' }] }, /fn: one of/);
  bad({ dataset: 'jobs', select: ['job_name'], filters: [{ column: 'days_in_status', op: 'gt', value: '1; select 1' }] }, /needs a number/);
  bad({ dataset: 'jobs', select: ['job_name'], filters: [{ column: 'created_at', op: 'gte', value: "2026-01-01' or '1'='1" }] }, /needs a date/);
  bad({ dataset: 'jobs', select: ['job_name'], filters: [{ column: 'status', op: 'raw', value: '1' }] }, /Unknown filter op/);
  bad({ dataset: 'jobs', group_by: [{ column: 'created_at', bucket: 'month); drop' }], measures: [{ fn: 'count' }] }, /Unknown bucket/);
  bad({ dataset: 'jobs', group_by: ['status'], measures: [{ fn: 'count' }], order_by: [{ by: '1; select 1' }] }, /not one of the outputs/);
});

test('query: permissions hide datasets and money columns', () => {
  const tech = actorOf('technician');
  assert.deepStrictEqual(catalogFor(tech).map(d => d.dataset), ['jobs', 'status_changes', 'visits', 'team', 'equipment']);
  assert.ok(!catalogFor(tech)[0].columns.some(c => c.startsWith('invoice_total')));
  assert.throws(() => buildQuery(tech, { dataset: 'jobs', select: ['invoice_due'] }), /Unknown column/);
  assert.throws(() => buildQuery(tech, { dataset: 'payments', measures: [{ fn: 'count' }] }), /NO_ACCESS/);
  assert.ok(catalogFor(actorOf('owner'))[0].columns.some(c => c.startsWith('invoice_total')));
  const noMoney = actorOf('owner', { app_roles: { permissions: { view_financials: false, view_collections: false, view_estimates: false } } });
  assert.ok(!catalogFor(noMoney).some(d => ['invoices', 'payments', 'collections'].includes(d.dataset)));
});

test('the catalog never offers phone numbers, emails or pay', () => {
  for (const d of DATASETS) {
    assert.ok(d.scope === 'location_id' && d.columns.some(c => c[0] === 'location_id'), `${d.name} is location scoped`);
    for (const c of d.columns) assert.ok(!/(^|_)(phone|email)(_|$)|commission|payroll|bank|salary/i.test(c[0]), `${d.name}.${c[0]}`);
  }
});

test('query_data runs the built query through dory_exec and flags a cut list', async () => {
  const svc = fakeDb();
  svc.rpc = async (fn, args) => { svc.calls.push(`${fn}:${args.p_sql}`); return Array.from({ length: 4 }, (_, i) => ({ status: `S${i}`, count: i })); };
  const r = await runTool(ctxFor(actorOf('owner'), fakeDb(), svc), 'query_data', { dataset: 'jobs', group_by: ['status'], measures: [{ fn: 'count' }], limit: 3 });
  const d = JSON.parse(r.result);
  assert.strictEqual(d.row_count, 3);
  assert.strictEqual(d.truncated, true);
  assert.ok(svc.calls[0].startsWith('dory_exec:select "status" as "status", count(*) as "count" from dory."jobs"'));
  const denied = await runTool(ctxFor(actorOf('technician'), fakeDb(), svc), 'query_data', { dataset: 'payments', measures: [{ fn: 'count' }] });
  assert.match(denied.result, /no_access/);
  const fixable = await runTool(ctxFor(actorOf('owner'), fakeDb(), svc), 'query_data', { dataset: 'jobs', select: ['nope'] });
  assert.match(fixable.result, /Unknown column/);
});

test('deep analysis: the first deep tool asks the gate once and moves to the strong model', async () => {
  const fast = scripted([{ text: '', toolCalls: [{ id: 'd', name: 'describe_data', args: {} }], usage }]);
  const strong = scripted([{ text: 'Here is the trend.', toolCalls: [], usage: { input: 100, cached: 0, cacheWrite: 0, output: 50 } }]);
  let asked = 0;
  const out = await answer({ model: fast, strongModel: strong, deepGate: async () => { asked++; return { ok: true }; }, system: 'S', history: [{ role: 'user', text: 'trend?' }], ctx: ctxFor(actorOf('owner')) });
  assert.strictEqual(asked, 1);
  assert.strictEqual(out.deep, true);
  assert.strictEqual(out.text, 'Here is the trend.');
  assert.strictEqual(fast.seen.length, 1); assert.strictEqual(strong.seen.length, 1);
  assert.deepStrictEqual([out.usageBy.fast.input, out.usageBy.strong.input], [10, 100]);
  assert.match(strong.seen[0].messages[2].result, /"dataset":"jobs"/);
});

test('deep analysis: refused by the quota, the question stays a normal one', async () => {
  const fast = scripted([
    { text: '', toolCalls: [{ id: 'd', name: 'query_data', args: { dataset: 'jobs', measures: [{ fn: 'count' }] } }], usage },
    { text: "You've used today's deep analyses.", toolCalls: [], usage },
  ]);
  const strong = scripted([{ text: 'never', toolCalls: [], usage }]);
  const svc = fakeDb();
  const out = await answer({ model: fast, strongModel: strong, deepGate: async () => ({ ok: false, message: "You've used today's 10 document reviews." }), system: 'S', history: [{ role: 'user', text: 'x' }], ctx: ctxFor(actorOf('owner'), fakeDb(), svc) });
  assert.strictEqual(out.deep, false);
  assert.strictEqual(strong.seen.length, 0);
  assert.strictEqual(svc.calls.length, 0, 'a refused deep tool reads nothing');
  assert.match(fast.seen[1].messages[2].result, /not_available/);
});

test('roles without deep analysis are never shown its tools', () => {
  const tech = actorOf('technician');
  assert.ok(toolsFor(tech).some(t => t.name === 'query_data'));
  assert.ok(!toolsFor(tech, { deep: false }).some(t => ['query_data', 'describe_data', 'job_notes', 'netsuite_transactions'].includes(t.name)));
  assert.ok(toolsFor(tech, { deep: false }).some(t => t.name === 'find_jobs'));
});

test('a credit memo is not looked for in the bank', async () => {
  const db = fakeDb({ jobs: [payJob], payments: [{ amount: 22977.65, jn_created: '2026-11-16T19:00:00+00:00', method_id: -1 }] });
  const ctx = ctxFor(actorOf('admin'), db, fakeDb({ netsuite_subsidiary_map: [{ subsidiary_id: 7, subsidiary_name: 'A1 Dallas LLC' }] }));
  let asked = 0; ctx.netsuite = async () => { asked++; return []; };
  const d = JSON.parse((await runTool(ctx, 'check_payment_in_bank', { job_id: LOC_A })).result);
  assert.match(d.note, /credit memos/);
  assert.strictEqual(d.credit_memos[0].amount, 22977.65);
  assert.strictEqual(asked, 0);
  const p = JSON.parse((await runTool(ctx, 'job_payments', { job_id: LOC_A })).result);
  assert.strictEqual(p.collected_total, 0);
  assert.strictEqual(p.credit_memos_total, 22977.65);
});

test('job_notes reads people\'s notes for a visible job only; netsuite_transactions totals by account', async () => {
  const db = fakeDb({ jobs: [{ ...payJob, jn_id: 'jn1' }], locations: [{ id: LOC_A, name: 'A1 Dallas' }] });
  const ctx = ctxFor(actorOf('owner'), db, fakeDb());
  ctx.jnNotes = async (id) => [{ date: '2026-11-20', by: 'Tarik', text: `note for ${id}` }];
  assert.strictEqual(JSON.parse((await runTool(ctx, 'job_notes', { job_id: LOC_A })).result).notes[0].text, 'note for jn1');
  const other = ctxFor(actorOf('owner', { location_ids: [LOC_B] }), db, fakeDb()); other.jnNotes = ctx.jnNotes;
  assert.match((await runTool(other, 'job_notes', { job_id: LOC_A })).result, /not_found/);

  const fin = fakeDb({ 'rpc:financial_locations': [{ subsidiary_id: 7, subsidiary_name: 'A1 Dallas LLC', location_ids: [LOC_A] }] });
  const nctx = ctxFor(actorOf('owner'), fin, fakeDb());
  const seen = []; nctx.netsuite = async (q) => { seen.push(q); return [{ account: '6100 Advertising', accttype: 'Expense', amount: 1200.5, n: 4 }, { account: '4000 Sales', accttype: 'Income', amount: -9000, n: 9 }]; };
  const d = JSON.parse((await runTool(nctx, 'netsuite_transactions', { from: '2026-11-01', to: '2026-11-30', kind: 'all', account_contains: "adv'; drop" })).result);
  assert.deepStrictEqual(d.rows.map(r => [r.account, r.amount]), [['4000 Sales', 9000], ['6100 Advertising', 1200.5]]);
  assert.ok(seen[0].includes('tl.subsidiary IN (7)') && seen[0].includes("LIKE '%ADV DROP%'") && !seen[0].includes("';"));
});

// ── Budget ───────────────────────────────────────────────────────────────────
test('daily cap, monthly budget and heavy-task rules', () => {
  const s = mergeSettings(null);
  assert.strictEqual(checkBudget(s, 'technician', { questionsToday: 99, monthSpendUsd: 0 }).allowed, true);
  const capped = checkBudget(s, 'technician', { questionsToday: 100, monthSpendUsd: 0 });
  assert.strictEqual(capped.allowed, false); assert.strictEqual(capped.reason, 'daily_cap');
  assert.strictEqual(checkBudget(s, 'owner', { questionsToday: 100, monthSpendUsd: 0 }).allowed, true);
  assert.strictEqual(checkBudget(s, 'owner', { questionsToday: 1, monthSpendUsd: 240 }).alert, true);
  const over = checkBudget(s, 'owner', { questionsToday: 1, monthSpendUsd: 300 });
  assert.strictEqual(over.allowed, true); assert.strictEqual(over.tier, 'cheap_only');
  // Every role gets deep analysis now (owner 2026-12-30); a settings row can still narrow it.
  assert.strictEqual(checkBudget(s, 'technician', { questionsToday: 0 }, { heavy: true }).allowed, true);
  assert.strictEqual(checkBudget(mergeSettings({ heavy_roles: ['admin'] }), 'technician', { questionsToday: 0 }, { heavy: true }).reason, 'heavy_role');
  assert.strictEqual(checkBudget(s, 'owner', { questionsToday: 0, heavyToday: 49 }, { heavy: true }).allowed, true);
  assert.strictEqual(checkBudget(s, 'owner', { questionsToday: 0, heavyToday: 50 }, { heavy: true }).reason, 'heavy_quota');
  assert.strictEqual(checkBudget(s, 'owner', { questionsToday: 0, heavyToday: 0, monthSpendUsd: 301 }, { heavy: true }).reason, 'budget');
  assert.strictEqual(checkBudget(mergeSettings({ enabled: false }), 'admin', {}).reason, 'off');
  assert.strictEqual(mergeSettings({ daily_caps: { technician: 5 } }).daily_caps.owner, 500);
});

test('cost: fresh, cached and output tokens priced separately; unknown models err high', () => {
  assert.ok(Math.abs(costUsd('claude-haiku-5-5', { input: 8000, cached: 22000, output: 1200 }) - 0.00162) < 1e-6);
  assert.ok(costUsd('some-new-model', { input: 1e6 }) >= 2);
});

// ── Model wire shapes ────────────────────────────────────────────────────────
const convo = [
  { role: 'user', text: 'How many jobs in progress?' },
  { role: 'assistant', text: '', toolCalls: [{ id: 't1', name: 'count_jobs', args: { statuses: ['In Progress'] } }, { id: 't2', name: 'find_locations', args: {} }] },
  { role: 'tool', toolCallId: 't1', name: 'count_jobs', result: '{"count":7}' },
  { role: 'tool', toolCallId: 't2', name: 'find_locations', result: '{"locations":[]}' },
];
const toolDefs = [{ name: 'count_jobs', description: 'Count jobs', parameters: { type: 'object', properties: {} } }];

test('anthropic: tool results share one user message; the shared prompt prefix is the cached block', () => {
  const a = toAnthropic({ system: 'SHAREDperson', systemPrefixChars: 6, messages: convo, tools: toolDefs });
  assert.deepStrictEqual(a.system.map(b => b.text), ['SHARED', 'person']);
  assert.ok(a.system[0].cache_control && !a.system[1].cache_control);
  assert.strictEqual(a.messages.length, 3);
  assert.deepStrictEqual(a.messages[2].content.map(b => b.tool_use_id), ['t1', 't2']);
  assert.strictEqual(a.tools[0].input_schema.type, 'object');
  const r = fromAnthropic({ content: [{ type: 'text', text: 'Seven.' }, { type: 'tool_use', id: 'x', name: 'count_jobs', input: { a: 1 } }], usage: { input_tokens: 5, cache_read_input_tokens: 9, output_tokens: 2 } });
  assert.strictEqual(r.text, 'Seven.'); assert.deepStrictEqual(r.toolCalls, [{ id: 'x', name: 'count_jobs', args: { a: 1 } }]);
  assert.deepStrictEqual(r.usage, { input: 5, cached: 9, cacheWrite: 0, output: 2 });
});

test('openai-compatible: system first, arguments as JSON text, cached tokens split out', () => {
  const o = toOpenAI({ system: 'S', messages: convo, tools: toolDefs });
  assert.strictEqual(o.messages[0].role, 'system');
  assert.strictEqual(o.messages[2].tool_calls[0].function.arguments, '{"statuses":["In Progress"]}');
  assert.strictEqual(o.messages[3].tool_call_id, 't1');
  const r = fromOpenAI({ choices: [{ message: { content: null, tool_calls: [{ id: 'c', function: { name: 'count_jobs', arguments: '{bad' } }] } }], usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens: 4 } });
  assert.deepStrictEqual(r.toolCalls, [{ id: 'c', name: 'count_jobs', args: {} }]);
  assert.deepStrictEqual(r.usage, { input: 20, cached: 80, cacheWrite: 0, output: 4 });
});

test('gemini: model role, function responses grouped, thought signature carried back', () => {
  const withSig = [convo[0], { role: 'assistant', text: '', toolCalls: [{ id: 't1', name: 'count_jobs', args: {}, meta: { thoughtSignature: 'sig' } }] }, convo[2]];
  const g = toGemini({ messages: withSig, tools: toolDefs });
  assert.strictEqual(g.contents[1].role, 'model');
  assert.strictEqual(g.contents[1].parts[0].thoughtSignature, 'sig');
  assert.strictEqual(g.contents[2].parts[0].functionResponse.name, 'count_jobs');
  const r = fromGemini({ candidates: [{ content: { parts: [{ functionCall: { name: 'count_jobs', args: {} }, thoughtSignature: 's2' }, { text: 'hidden', thought: true }] } }], usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 2 } });
  assert.strictEqual(r.toolCalls[0].meta.thoughtSignature, 's2'); assert.strictEqual(r.text, '');
  assert.deepStrictEqual(r.usage, { input: 40, cached: 10, cacheWrite: 0, output: 5 });
});

test('a model spec must name a known provider', () => {
  assert.throws(() => makeModel('haiku'), /provider:model/);
  assert.throws(() => makeModel('acme:model-1'), /unknown provider/);
});

// ── The answer loop ──────────────────────────────────────────────────────────
function scripted(replies) {
  const seen = [];
  return { seen, chat: async (req) => { seen.push(req); return replies[Math.min(seen.length - 1, replies.length - 1)]; } };
}
const usage = { input: 10, cached: 0, cacheWrite: 0, output: 5 };

test('answer: runs the tool, feeds the result back, returns text with sources and summed usage', async () => {
  const model = scripted([
    { text: '', toolCalls: [{ id: 'a', name: 'count_jobs', args: { statuses: ['In Progress'] } }], usage },
    { text: 'You have 7 jobs in progress.', toolCalls: [], usage },
  ]);
  const out = await answer({ model, system: 'S', history: [{ role: 'user', text: 'How many jobs in progress?' }], ctx: ctxFor(actorOf('owner')) });
  assert.strictEqual(out.text, 'You have 7 jobs in progress.');
  assert.strictEqual(out.toolCalls, 1);
  assert.strictEqual(out.usage.input, 20);
  assert.strictEqual(model.seen[1].messages[2].role, 'tool');
  assert.match(model.seen[1].messages[2].result, /"count":7/);
  assert.strictEqual(out.sources[0].kind, 'definition');
  assert.deepStrictEqual(out.steps.map(s => s.role), ['assistant', 'tool', 'assistant']);
});

test('answer: a denied tool is counted and the model is told there is no access', async () => {
  const model = scripted([
    { text: '', toolCalls: [{ id: 'a', name: 'cash_flow', args: { from_month: '2026-01', to_month: '2026-01' } }], usage },
    { text: "You don't have access to financials.", toolCalls: [], usage },
  ]);
  const out = await answer({ model, system: 'S', history: [{ role: 'user', text: 'cashflow?' }], ctx: ctxFor(actorOf('technician')) });
  assert.strictEqual(out.denied, 1);
  assert.match(model.seen[1].messages[2].result, /no_access/);
  assert.ok(!model.seen[0].tools.some(t => t.name === 'cash_flow'));
});

test('answer: a model that never stops calling tools is cut off', async () => {
  const model = scripted([{ text: '', toolCalls: [{ id: 'a', name: 'find_locations', args: {} }], usage }]);
  const out = await answer({ model, system: 'S', history: [{ role: 'user', text: 'x' }], ctx: ctxFor(actorOf('admin')), maxRounds: 3 });
  assert.strictEqual(out.text, FALLBACK);
  assert.deepStrictEqual(model.seen[2].tools, []);
});

test('history replay starts on a user turn and drops a half-stored tool turn', () => {
  const rows = [
    { role: 'assistant', text: 'orphan' },
    { role: 'user', text: 'q1' },
    { role: 'assistant', text: '', tool_calls: [{ id: 'a', name: 'x', args: {} }] },
    { role: 'tool', tool_call_id: 'a', tool_name: 'x', text: '{}' },
    { role: 'assistant', text: 'a1' },
    { role: 'user', text: 'q2' },
    { role: 'assistant', text: '', tool_calls: [{ id: 'b', name: 'x', args: {} }] },
  ];
  const h = historyFromRows(rows);
  assert.deepStrictEqual(h.map(m => m.role), ['user', 'assistant', 'tool', 'assistant', 'user']);
});

// ── Prompt and time ──────────────────────────────────────────────────────────
test('the shared prompt prefix is identical for two different people', () => {
  const k = [{ kind: 'term', title: 'Collected', body: 'Payments minus credit memos.' }, { kind: 'rule', body: 'Never quote a price.' }];
  const a = buildSystem({ actor: actorOf('owner'), knowledge: k, today: '2026-12-01', weekday: 'Tuesday', locationNames: ['A1 Tulsa'] });
  const b = buildSystem({ actor: actorOf('technician'), knowledge: k, today: '2026-12-01', weekday: 'Tuesday', memory: [{ fact: 'Prefers tables' }] });
  assert.strictEqual(a.prefixChars, b.prefixChars);
  assert.strictEqual(a.system.slice(0, a.prefixChars), b.system.slice(0, b.prefixChars));
  assert.match(a.system, /Never quote a price/);
  assert.match(a.system, /Sees: A1 Tulsa/);
  assert.match(b.system, /Prefers tables/);
  assert.ok(!a.system.includes('Prefers tables'));
});

test('Denver day and month boundaries, winter and summer', () => {
  const w = denverBounds(new Date('2026-12-02T03:30:00Z')); // 8:30pm Dec 1 MST
  assert.strictEqual(w.today, '2026-12-01');
  assert.strictEqual(w.dayStart, '2026-12-01T07:00:00.000Z');
  assert.strictEqual(w.monthStart, '2026-12-01T07:00:00.000Z');
  const s = denverBounds(new Date('2026-07-15T18:00:00Z')); // noon MDT
  assert.strictEqual(s.today, '2026-07-15');
  assert.strictEqual(s.dayStart, '2026-07-15T06:00:00.000Z');
});

// ── Saying what it is doing (dory/progress.js) ───────────────────────────────
{
  const { stepLabel, stepsLine, makeProgress } = require('../dory/progress');

  test('progress: each lookup is worded in plain words, never with an id', () => {
    assert.strictEqual(stepLabel('cash_flow', { from_month: '2026-11', to_month: '2026-11', location_ids: ['a', 'b'] }), 'Adding up cash in and out, Nov 2026 across 2 locations');
    assert.strictEqual(stepLabel('count_calls', { from: '2026-11-23', to: '2026-11-29' }), 'Counting calls, Nov 23 to Nov 29');
    assert.strictEqual(stepLabel('find_jobs', { query: 'Enna Holcomb' }), 'Finding the job "Enna Holcomb"');
    assert.strictEqual(stepLabel('job_payments', { job_id: 'j1' }, new Map([['j1', 'Enna Holcomb (DAL - MIT)']])), 'Reading invoices and payments for Enna Holcomb (DAL - MIT)');
    assert.strictEqual(stepLabel('job_payments', { job_id: '7299ff1a' }), 'Reading invoices and payments');
    assert.strictEqual(stepLabel('query_data', { dataset: 'calls', group_by: ['hour'] }), 'Studying calls, grouped by hour');
    assert.strictEqual(stepLabel('note_gap', { what_is_missing: 'x' }), null);
    assert.strictEqual(stepLabel('something_new', {}), 'Looking that up');
    for (const t of TOOLS) {
      const label = stepLabel(t.name, { job_id: '7299ff1a-3132-47d6-8830-aaf4b6d66104', location_ids: ['7299ff1a-3132-47d6-8830-aaf4b6d66104'] });
      if (t.name !== 'note_gap') assert.ok(label && label !== 'Looking that up', t.name + ' has its own wording');
      assert.ok(!/7299ff1a/.test(String(label)), t.name + ' shows no id');
    }
  });

  test('progress: several lookups at once name two and count the rest', () => {
    const calls = [{ name: 'count_calls', args: {} }, { name: 'count_jobs', args: {} }, { name: 'cash_flow', args: {} }, { name: 'note_gap', args: {} }];
    assert.strictEqual(stepsLine(calls), 'Counting calls · Counting jobs · 1 more');
    assert.strictEqual(stepsLine([{ name: 'note_gap', args: {} }]), null);
  });

  test('progress: one trail per person, cleared when the answer is out', () => {
    const p = makeProgress();
    assert.strictEqual(p.get('u'), null);
    p.start('u'); p.step('u', 'Reading your question'); p.step('u', 'Counting calls'); p.step('u', 'Counting calls'); p.step('u', 'Working out the answer');
    assert.deepStrictEqual(p.get('u'), { current: 'Working out the answer', done: ['Reading your question', 'Counting calls'] });
    assert.strictEqual(p.get('someone-else'), null);
    p.end('u');
    assert.strictEqual(p.get('u'), null);
  });

  test('progress: the answer loop reports its steps and names the job a lookup found', async () => {
    const seen = [];
    const model = scripted([
      { text: '', toolCalls: [{ id: 'c1', name: 'count_jobs', args: { stage: 'in_progress' } }], usage },
      { text: 'You have 3 jobs in progress.', toolCalls: [], usage },
    ]);
    const out = await answer({ model, system: 's', history: [{ role: 'user', text: 'How many jobs in progress?' }], ctx: ctxFor(actorOf('owner')), onStep: t => seen.push(t) });
    assert.ok(out.text);
    assert.deepStrictEqual(seen, ['Reading your question', 'Counting in progress jobs', 'Working out the answer']);
  });
}

// ── Gaps found in the conversation review (2026-12-06) ───────────────────────
test('query: a measure\'s own filter sits on the aggregate, inside the rounding', () => {
  const q = buildQuery(actorOf('admin'), { dataset: 'payments', measures: [
    { fn: 'sum', column: 'amount', as: 'credit_memos', where: [{ column: 'is_credit_memo', op: 'eq', value: true }] },
    { fn: 'median', column: 'amount', as: 'mid', where: [{ column: 'is_credit_memo', op: 'eq', value: false }] },
    { fn: 'avg', column: 'amount', as: 'plain' },
  ] });
  assert.ok(q.sql.includes('round((sum("amount") filter (where ("is_credit_memo" = true)))::numeric, 2) as "credit_memos"'), q.sql);
  assert.ok(q.sql.includes('round((percentile_cont(0.5) within group (order by "amount") filter (where ("is_credit_memo" = false)))::numeric, 2) as "mid"'), q.sql);
  assert.ok(q.sql.includes('round((avg("amount"))::numeric, 2) as "plain"'), q.sql);
  assert.ok(!/numeric, 2\) filter/.test(q.sql), 'no filter after the rounding');
});

test('query: a plain day against a moment covers the whole day', () => {
  const sql = (f) => buildQuery(actorOf('admin'), { dataset: 'payments', filters: [f], measures: [{ fn: 'count' }] }).sql;
  const e = `("paid_at" at time zone 'America/Denver')`;
  assert.ok(sql({ column: 'paid_at', op: 'between', value: ['2026-11-23', '2026-11-29'] }).includes(`${e} >= '2026-11-23' and ${e} < ('2026-11-29'::date + 1)`));
  assert.ok(sql({ column: 'paid_at', op: 'lte', value: '2026-11-29' }).includes(`${e} < ('2026-11-29'::date + 1)`));
  assert.ok(sql({ column: 'paid_at', op: 'gt', value: '2026-11-29' }).includes(`${e} >= ('2026-11-29'::date + 1)`));
  assert.ok(sql({ column: 'paid_at', op: 'eq', value: '2026-11-29' }).includes(`${e} >= '2026-11-29' and ${e} < ('2026-11-29'::date + 1)`));
  // A time of day is taken as written, and a date column is untouched.
  assert.ok(sql({ column: 'paid_at', op: 'lte', value: '2026-11-29 17:00' }).includes(`${e} <= '2026-11-29 17:00'`));
  const d = buildQuery(actorOf('admin'), { dataset: 'jobs', filters: [{ column: 'date_loss', op: 'between', value: ['2026-11-01', '2026-11-30'] }], measures: [{ fn: 'count' }] }).sql;
  assert.ok(d.includes(`"date_loss" >= '2026-11-01' and "date_loss" <= '2026-11-30'`));
});

test('query: location_ids narrows to the named location and never widens an owner', () => {
  const admin = buildQuery(actorOf('admin'), { dataset: 'payments', location_ids: ['loc-a1'], measures: [{ fn: 'count' }] }).sql;
  assert.ok(admin.includes(`"location_id" in ('loc-a1')`), admin);
  const owner = actorOf('owner');
  const mine = owner.locs[0];
  const o = buildQuery(owner, { dataset: 'payments', location_ids: [mine, 'someone-elses'], measures: [{ fn: 'count' }] }).sql;
  assert.ok(o.includes(`"location_id" in ('${mine}')`) && !o.includes('someone-elses'), o);
  assert.ok(buildQuery(owner, { dataset: 'payments', location_ids: ['someone-elses'], measures: [{ fn: 'count' }] }).sql.includes('where (false)'));
  assert.throws(() => buildQuery(actorOf('admin'), { dataset: 'payments', location_ids: ["x') or true --"], measures: [{ fn: 'count' }] }), /location_ids/);
});

test('query_data: a bare count over payments warns that credit memos are in it', async () => {
  const svc = { rpc: async () => [{ n: 7, collected: 28078.44 }] };
  const ctx = { ...ctxFor(actorOf('admin')), svc };
  const bare = JSON.parse((await runTool(ctx, 'query_data', { dataset: 'payments', measures: [{ fn: 'sum', column: 'collected_amount', as: 'collected' }, { fn: 'count', as: 'n' }] })).result);
  assert.match(bare.count_note, /credit memos/);
  const right = JSON.parse((await runTool(ctx, 'query_data', { dataset: 'payments', measures: [{ fn: 'count', as: 'n', where: [{ column: 'is_credit_memo', op: 'eq', value: false }] }] })).result);
  assert.strictEqual(right.count_note, undefined);
  const jobs = JSON.parse((await runTool(ctx, 'query_data', { dataset: 'jobs', measures: [{ fn: 'count' }] })).result);
  assert.strictEqual(jobs.count_note, undefined);
});

test('conversion: any date range, the company definition, locations ranked', async () => {
  const seen = [];
  const svc = { rpc: async (name, args) => { seen.push(args.p_sql); return [
    { location_name: 'A1 Restoration of Dallas', leads: 7, landed: 5 },
    { location_name: 'Patriot Restoration of Boston', leads: 9, landed: 4 },
    { location_name: 'Empty', leads: 0, landed: 0 },
  ]; } };
  const r = await runTool({ ...ctxFor(actorOf('admin')), svc }, 'conversion', { from: '2026-11-23', to: '2026-11-29' });
  const d = JSON.parse(r.result);
  assert.deepStrictEqual(d.combined, { leads: 16, landed: 9, conversion_pct: 56.3 });
  assert.deepStrictEqual(d.locations_ranked.map(x => [x.rank, x.location, x.conversion_pct]), [[1, 'A1 Restoration of Dallas', 71.4], [2, 'Patriot Restoration of Boston', 44.4]]);
  assert.ok(seen[0].includes('count(*) filter (where ("is_active" = true)) as "leads"'), seen[0]);
  assert.ok(seen[0].includes(`< ('2026-11-29'::date + 1)`), 'the last day is included');
  // An owner is held to their own locations even though the tool builds its own query.
  const owner = actorOf('owner');
  await runTool({ ...ctxFor(owner), svc }, 'conversion', { from: '2026-11-23', to: '2026-11-29' });
  assert.ok(seen[1].includes(`"location_id" in (`), seen[1]);
  const bad = JSON.parse((await runTool({ ...ctxFor(actorOf('admin')), svc }, 'conversion', { from: '2026-11-29', to: '2026-11-23' })).result);
  assert.strictEqual(bad.error, 'bad_request');
});

test('profit_and_loss: profit, margin and EBITDA from the accounts, with what was added back', async () => {
  const accounts = [
    { account_name: 'Sales', account_type: 'Income', amount: 1000 },
    { account_name: 'Materials', account_type: 'COGS', amount: 300 },
    { account_name: 'Payroll', account_type: 'Expense', amount: 400 },
    { account_name: 'Depreciation Expense', account_type: 'Expense', amount: 50 },
    { account_name: 'Payroll Taxes', account_type: 'Expense', amount: 30 },
    { account_name: 'Interest Income', account_type: 'OthIncome', amount: 10 },
  ];
  const db = fakeDb({ 'rpc:financial_locations': [{ subsidiary_id: 7, subsidiary_name: 'A1 Restoration of Dallas', location_ids: ['x'] }], 'rpc:financial_accounts': accounts });
  const d = JSON.parse((await runTool(ctxFor(actorOf('admin'), db), 'profit_and_loss', { from_month: '2026-11', to_month: '2026-11' })).result);
  assert.strictEqual(d.combined.gross_profit, 700);
  assert.strictEqual(d.combined.gross_margin_pct, 70);
  assert.strictEqual(d.combined.operating_profit, 220);
  assert.strictEqual(d.combined.net_profit, 230);
  assert.strictEqual(d.combined.depreciation_interest_tax_added_back, 50); // payroll taxes are not an add-back
  assert.strictEqual(d.combined.ebitda, 280);
  assert.strictEqual(d.largest_expenses[0].account, 'Payroll');
  assert.match(d.ebitda_note, /adds back/);
  const none = fakeDb({ 'rpc:financial_locations': [{ subsidiary_id: 7, subsidiary_name: 'A1', location_ids: ['x'] }], 'rpc:financial_accounts': accounts.filter(a => !/Depreciation/.test(a.account_name)) });
  const n = JSON.parse((await runTool(ctxFor(actorOf('admin'), none), 'profit_and_loss', { from_month: '2026-11', to_month: '2026-11' })).result);
  assert.strictEqual(n.combined.ebitda, n.combined.net_profit);
  assert.match(n.ebitda_note, /no depreciation/);
  // A technician has no financial access.
  const tech = await runTool(ctxFor(actorOf('technician'), db), 'profit_and_loss', { from_month: '2026-11', to_month: '2026-11' });
  assert.ok(tech.denied);
});

test('engine: an empty reply is asked for again on the stronger model, and counted when it stays empty', async () => {
  const u = { input: 1, cached: 0, cacheWrite: 0, output: 1 };
  const mk = (name, replies) => { const seen = []; let i = 0; return { name, seen, async chat(req) { seen.push(req); return replies[Math.min(i++, replies.length - 1)]; } }; };
  const fast = mk('fast', [{ text: '', toolCalls: [], usage: u, stop: 'end_turn' }]);
  const strong = mk('strong', [{ text: 'Patriot ranks 2nd of 13.', toolCalls: [], usage: u }]);
  const out = await answer({ model: fast, strongModel: strong, system: 'S', history: [{ role: 'user', text: 'rank?' }], ctx: ctxFor(actorOf('admin')) });
  assert.strictEqual(out.text, 'Patriot ranks 2nd of 13.');
  assert.strictEqual(out.failed, 0);
  assert.strictEqual(strong.seen.length, 1);
  assert.match(strong.seen[0].system, /Your last reply was empty/);
  assert.strictEqual(out.usageBy.strong.input, 1);
  // Still nothing: the fallback line, and it is counted so it shows under Needs a look.
  const mute = mk('strong', [{ text: '', toolCalls: [], usage: u }]);
  const out2 = await answer({ model: mk('fast', [{ text: '', toolCalls: [], usage: u }]), strongModel: mute, system: 'S', history: [{ role: 'user', text: 'x' }], ctx: ctxFor(actorOf('admin')) });
  assert.strictEqual(out2.text, FALLBACK);
  assert.strictEqual(out2.failed, 1);
});

test('engine: on the last round the model is told to answer from what it has', async () => {
  const u = { input: 1, cached: 0, cacheWrite: 0, output: 1 };
  const seen = [];
  const model = { name: 'm', async chat(req) { seen.push(req); return req.tools.length ? { text: '', toolCalls: [{ id: 'c' + seen.length, name: 'find_locations', args: { query: 'x' } }], usage: u } : { text: 'Here is what I found.', toolCalls: [], usage: u }; } };
  const out = await answer({ model, system: 'S', history: [{ role: 'user', text: 'x' }], ctx: ctxFor(actorOf('admin')), maxRounds: 3 });
  assert.strictEqual(out.text, 'Here is what I found.');
  assert.strictEqual(seen.length, 3);
  assert.ok(!/used all your lookups/.test(seen[1].system));
  assert.match(seen[2].system, /used all your lookups/);
  assert.strictEqual(seen[2].tools.length, 0);
});

test('the prompt carries the rules the review called for', () => {
  const { CORE } = require('../dory/prompt');
  assert.match(CORE, /pass its ids as location_ids/);
  assert.match(CORE, /count only real payments/);
  assert.match(CORE, /profit_and_loss/);
  assert.match(CORE, /Always finish with an answer in words/);
});

test('google_profiles: new reviews, top %, health flags, and the owner scope on the service read', async () => {
  const row = (o) => ({ account_id: '1', business_name: 'A1 North Texas', location_id: LOC_A, location_name: 'A1 Dallas', as_of: '2026-12-07', total_reviews: 834, avg_rating: 5, gained_since: '2026-11-30', reviews_gained: 17, period_days: 30, charged_leads: 50, prev_charged_leads: 50, cost: 13014.85, prev_cost: 12000, phone_calls: 56, connected_calls: 49, weekly_budget: 3128.02, phone_responsiveness: 0.78, rated_impressions: 1303, top_impressions: 1293, abs_top_impressions: 700, ...o });
  const svc = fakeDb({ 'rpc:dory_google_profiles': [
    row({}),
    row({ account_id: '2', business_name: 'Slow One', total_reviews: 100, avg_rating: 4.2, reviews_gained: 0, charged_leads: 6, prev_charged_leads: 20, phone_calls: 10, connected_calls: 5, phone_responsiveness: 0.95, rated_impressions: 200, top_impressions: 100, abs_top_impressions: 20 }),
    row({ account_id: '3', business_name: 'Someone else', location_id: LOC_B, location_name: 'Other City' }),
  ] });
  const r = await runTool(ctxFor(actorOf('owner'), fakeDb(), svc), 'google_profiles', { from: '2026-11-30', to: '2026-12-06', location_ids: [LOC_A, LOC_B] });
  assert.strictEqual(r.ok, true);
  const d = JSON.parse(r.result);
  // The owner only holds LOC_A: the other location is neither asked for nor kept.
  const call = svc.calls.find(c => c.startsWith('rpc:dory_google_profiles'));
  assert.ok(call.includes(LOC_A) && !call.includes(LOC_B));
  assert.strictEqual(d.total.profiles, 2);
  assert.strictEqual(d.total.new_reviews, 17);
  assert.strictEqual(d.total.top_pct, 92.7); // (1293 + 100) / (1303 + 200)
  assert.strictEqual(d.total.profiles_worth_a_look, 2);
  const a1 = d.profiles.find(p => p.profile === 'A1 North Texas');
  assert.strictEqual(a1.new_reviews, 17);
  assert.strictEqual(a1.top_pct, 99.2);
  assert.strictEqual(a1.answered_pct, 87.5);
  assert.deepStrictEqual(a1.worth_a_look, ['Google responsiveness score 78%']);
  const slow = d.profiles.find(p => p.profile === 'Slow One');
  assert.deepStrictEqual(slow.worth_a_look, ['rating 4.2', 'no new reviews in the range', 'answered 50% of Google calls', 'paid leads down from 20 to 6', 'top of Google 50% of the time']);
  assert.ok(!('_rated' in a1));
});

test('google_profiles: defaults to the last 7 days, and an empty scope asks for nothing real', async () => {
  const svc = fakeDb();
  const r = await runTool(ctxFor(actorOf('owner'), fakeDb(), svc), 'google_profiles', { location_ids: [LOC_B] });
  const call = svc.calls.find(c => c.startsWith('rpc:dory_google_profiles'));
  assert.match(call, /00000000-0000-0000-0000-000000000000/);
  assert.match(call, /"p_from":"2026-11-25","p_to":"2026-12-01"/);
  assert.strictEqual(JSON.parse(r.result).total.profiles, 0);
  const all = fakeDb();
  await runTool(ctxFor(actorOf('admin'), fakeDb(), all), 'google_profiles', {});
  assert.match(all.calls.find(c => c.startsWith('rpc:dory_google_profiles')), /"p_location_ids":null/);
});


// ── Wider access (owner 2026-12-30) ──────────────────────────────────────────
const { userDb } = require('../dory');

test('rpc reads every page of a function that returns more than 1,000 rows', async () => {
  const total = 2345, seen = [];
  const fetchImpl = async (url, init) => {
    const range = init.headers.Range;
    seen.push(range || 'none');
    const [a] = range ? range.split('-').map(Number) : [0];
    const n = Math.max(0, Math.min(1000, total - a));
    return new Response(JSON.stringify(Array.from({ length: n }, (_, i) => ({ i: a + i }))), { status: 200 });
  };
  const db = userDb({ SUPABASE_URL: 'https://x', SUPABASE_SERVICE_KEY: 'k' }, 't', fetchImpl);
  const rows = await db.rpc('exec_monthly_trends', { p_start: '2026-03-01' });
  assert.strictEqual(rows.length, total);
  assert.deepStrictEqual(seen, ['none', '1000-1999', '2000-2999']);
  const small = userDb({ SUPABASE_URL: 'https://x', SUPABASE_SERVICE_KEY: 'k' }, 't', async () => new Response('{"ok":1}', { status: 200 }));
  assert.deepStrictEqual(await small.rpc('one'), { ok: 1 });
});

test('find_calls: scoped to the asker, phone searched but never returned, CallRail link', async () => {
  const asked = [];
  const ctx = {
    actor: actorOf('expansion_manager'), today: '2026-12-30',
    db: {
      get: async (q) => {
        asked.push(q);
        if (q.startsWith('locations?')) return [{ id: LOC_A, name: 'A1 Dallas' }];
        if (q.startsWith('jobs?')) return [];
        return [{ callrail_id: 'CAL0123456789abcdef', location_id: LOC_A, start_time: '2026-12-30T17:00:00Z', direction: 'inbound', duration: 90, answered: true, voicemail: false, customer_name: 'TRISH LACHELL', recording_url: 'https://r', job_id: null }];
      },
    },
  };
  const out = await runTool(ctx, 'find_calls', { caller: 'Trish', phone: '(682) 497-6320' });
  assert.strictEqual(out.ok, true);
  const q = asked.find(x => x.startsWith('calls?'));
  assert.ok(q.includes(`location_id=in.("${LOC_A}")`), 'held to their locations');
  assert.ok(q.includes('customer_phone_norm=eq.6824976320'));
  assert.ok(!/customer_phone/.test(q.split('&')[0]), 'the phone is not selected');
  const data = JSON.parse(out.result);
  assert.strictEqual(data.calls[0].listen_url, 'https://app.callrail.com/calls/CAL0123456789abcdef');
  assert.strictEqual(data.calls[0].has_recording, true);
});

test('call_transcript refuses a call outside the asker\'s locations', async () => {
  const ctx = { actor: actorOf('expansion_manager'), db: { get: async () => [{ callrail_id: 'CAL0123456789abcdef', location_id: LOC_B }] }, callDetails: async () => { throw new Error('must not be read'); } };
  const out = await runTool(ctx, 'call_transcript', { callrail_id: 'CAL0123456789abcdef' });
  assert.strictEqual(out.ok, false);
  assert.match(out.result, /not_found/);
});


test('live NetSuite reads include books merged into the location\'s (AFF Dallas 395 → One Stop 460)', async () => {
  const db = fakeDb({
    payments: [{ id: 'p1', amount: 26226.67, jn_created: '2026-11-02T18:00:00Z', job_id: '55555555-5555-5555-5555-555555555555', location_id: LOC_A }],
    jobs: [{ id: '55555555-5555-5555-5555-555555555555', name: 'Mariano Flores (AFF - DAL - MIT)', number: '53239', client_name: 'Mariano Flores (AFF - DAL)' }],
    locations: [{ id: LOC_A, name: 'One Stop Dallas' }],
  });
  const svc = fakeDb({
    netsuite_subsidiary_map: [{ subsidiary_id: 460, subsidiary_name: 'One Stop restoration of Dallas', location_id: LOC_A }],
    financial_subsidiary_merges: [{ from_subsidiary_id: 395, into_subsidiary_id: 460 }],
  });
  const ctx = ctxFor(actorOf('admin'), db, svc);
  ctx.today = '2026-12-30';
  const asked = [];
  ctx.netsuite = async () => [];
  ctx.netsuiteAll = async (q) => { asked.push(q); return { lines: [
    { id: 70, tranid: 'DEP7', type: 'Deposit', d: '2026-11-04', account: '10400 BOA-AFF Dallas', accttype: 'Bank', amount: 26226.67, sub: 395 },
    { id: 70, tranid: 'DEP7', type: 'Deposit', d: '2026-11-04', entity: 'Mariano Flores', account: 'Undeposited Funds', accttype: 'OthCurrAsset', amount: -26226.67, sub: 395 },
  ], truncated: false }; };
  const d = JSON.parse((await runTool(ctx, 'bank_reconciliation', { month: '2026-11', location_ids: [LOC_A] })).result);
  assert.match(asked[0], /tl\.subsidiary IN \(460,395\)/);
  assert.deepStrictEqual(d.total.by_status, { in_bank: { payments: 1, amount: 26226.67 } });
  assert.match(d.merged_books_included, /395/);
});
