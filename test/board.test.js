// TV wall-board shaping (board.js). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { shortLocation, cleanName, roleOf, localClock, timeLabel, shapeStats, shapeJobs, shapeSchedule } = require('../board');

test('location names shorten to a brand, a city and a tag', () => {
  assert.deepStrictEqual(shortLocation('24 Hour Flood Pros of Dallas'), { name: '24', city: 'Dallas', tag: '24' });
  assert.deepStrictEqual(shortLocation('One Stop Restoration of Dallas'), { name: 'One Stop', city: 'Dallas', tag: 'OSR' });
  assert.deepStrictEqual(shortLocation('American Packout of Fort Worth'), { name: 'AP', city: 'Ft Worth', tag: 'AP' });
  assert.deepStrictEqual(shortLocation('Gurr Brothers Construction of Texas (Dallas)'), { name: 'Gurr Brothers Construction', city: 'Texas (Dallas)', tag: 'GBC' });
});

test('contact names lose the job suffix', () => {
  assert.strictEqual(cleanName('Mohamed Sayed (TXWF - DAL - MIT)', null), 'Mohamed Sayed');
  assert.strictEqual(cleanName('', 'Brad Echols (OSR - DAL - MIT)'), 'Brad Echols');
  assert.strictEqual(cleanName('Christopher  Davidson (DAL)', null), 'Christopher Davidson');
  assert.strictEqual(cleanName('Darren Wells1', null), 'Darren Wells');
});

test('roles: technicians, project managers (an owner-tier app role), everyone else is an owner', () => {
  const appRoles = { pm: { id: 'pm', name: 'Project Manager' } };
  assert.strictEqual(roleOf({ role: 'technician' }, appRoles), 'tech');
  assert.strictEqual(roleOf({ role: 'technician_2' }, appRoles), 'tech');
  assert.strictEqual(roleOf({ role: 'owner', app_role_id: 'pm' }, appRoles), 'pm');
  assert.strictEqual(roleOf({ role: 'owner' }, appRoles), 'owner');
  assert.strictEqual(roleOf({ role: 'admin' }, appRoles), 'owner');
});

test('the local clock gives the day, the minute and the UTC instants of midnight and the 1st', () => {
  const c = localClock(new Date('2026-11-30T20:05:00Z'), 'America/Chicago');   // 2:05 PM CST
  assert.strictEqual(c.date, '2026-11-30');
  assert.strictEqual(c.min, 14 * 60 + 5);
  assert.strictEqual(c.dayStart.toISOString(), '2026-11-30T06:00:00.000Z');
  assert.strictEqual(c.monthStart.toISOString(), '2026-11-01T06:00:00.000Z');
  assert.strictEqual(c.dayLabel, 'Mon Nov 30');
  assert.strictEqual(c.monthLabel, 'November');
  const summer = localClock(new Date('2026-07-04T03:30:00Z'), 'America/Chicago');   // Jul 3, 10:30 PM CDT
  assert.strictEqual(summer.date, '2026-07-03');
  assert.strictEqual(summer.dayStart.toISOString(), '2026-07-03T05:00:00.000Z');
});

test('times read as a clock time today and with the weekday before that', () => {
  const now = new Date('2026-11-30T20:05:00Z');
  assert.strictEqual(timeLabel(new Date('2026-11-30T18:57:00Z'), 'America/Chicago', now), '12:57 PM');
  assert.strictEqual(timeLabel(new Date('2026-11-29T21:38:00Z'), 'America/Chicago', now), 'Sun 3:38 PM');
});

test('stats: a Contents location has no calls, testing rate or packouts referred', () => {
  const month = { leads: 20, landed: 16, insurance: 13, tested: 1, packouts_sold: 0, invoiced: '227734.26', collected: 192544.52, ar: 309325.06, total_calls: 0, missed_calls: 0 };
  const ap = shapeStats({ location_type: 'Contents' }, { leads: 1, landed: 0 }, month);
  assert.deepStrictEqual(ap.today, { leads: 1, landed: 0, calls: null, missed: null });
  assert.strictEqual(ap.month.tested, null);
  assert.strictEqual(ap.month.po, null);
  assert.strictEqual(ap.month.invoiced, 227734.26);
  const mit = shapeStats({ location_type: 'Mitigation' }, { leads: 0, landed: 0, total_calls: 3, missed_calls: 1 }, { ...month, packouts_sold: 11, tested: 12 });
  assert.deepStrictEqual(mit.today, { leads: 0, landed: 0, calls: 3, missed: 1 });
  assert.strictEqual(mit.month.po, 11);
  assert.deepStrictEqual(shapeStats({ location_type: 'Mitigation' }, null, null).today, { leads: 0, landed: 0, calls: 0, missed: 0 });
});

test('jobs: columns count everything, show the longest in status first, and total what is due', () => {
  const now = new Date('2026-11-30T20:00:00Z').getTime(), ago = (d) => new Date(now - d * 86400e3).toISOString();
  const jobs = [
    { client_name: 'A One (X)', status: 'Lead', location_id: 'l1', status_changed_at: ago(2) },
    { client_name: 'B Two', status: 'Customer Requested Hold', location_id: 'l1', status_changed_at: ago(9) },
    { client_name: 'C Three', status: 'In Progress', location_id: 'l2', status_changed_at: ago(4), lat: 32.9, lng: -96.8 },
    { client_name: 'D Four', status: 'Pending Abatement', location_id: 'l2', jn_updated: ago(1), lat: 32.7, lng: -97.1 },
    { client_name: 'E Five', status: 'In Progress', location_id: 'l2', status_changed_at: ago(3) },
    { client_name: 'F Six', status: 'Invoiced', location_id: 'l1', status_changed_at: ago(30), approved_invoice_due: '1200.60' },
    { client_name: 'G Seven', status: 'Invoiced', location_id: 'l1', status_changed_at: ago(40), approved_invoice_due: 800 },
  ];
  const { board, mapJobs } = shapeJobs(jobs, (id) => (id === 'l1' ? '24' : 'OSR'), now, 1);
  const col = (n) => board.find((c) => c.name === n);
  assert.strictEqual(col('Leads').n, 2);
  assert.deepStrictEqual(col('Leads').cards, [['B Two', '24', 9]]);
  assert.strictEqual(col('Leads').staleAfter, 3);
  assert.strictEqual(col('Invoiced').total, 2001);
  assert.deepStrictEqual(col('Invoiced').cards, [['G Seven', '24', 40, 800]]);
  assert.strictEqual(col('In Progress').n, 3);
  assert.deepStrictEqual(mapJobs, [['C Three', 'OSR', 4, 32.9, -96.8, 0], ['D Four', 'OSR', 1, 32.7, -97.1, 1]]);   // no pin without coordinates
});

test('schedule: blocks, people in order of appearance, roles and standing demo teams', () => {
  const profiles = [
    { id: 'a', full_name: 'Ali Zayyad', role: 'owner' }, { id: 'c', full_name: 'Colt Smith', role: 'owner', app_role_id: 'pm' },
    { id: 'k', full_name: 'Kyson Arrington', role: 'technician' }, { id: 'j', full_name: 'Jace Gilman', role: 'technician_2' }, { id: 'g', full_name: 'Aiden Gilman', role: 'technician' },
  ];
  const visits = [
    { task_type: 'demo', status: 'in_progress', block_kind: 'full_day', slot_start_min: 480, slot_end_min: 1080, assigned_to_ids: ['k'], completion_pct: 50, location_id: 'l1', jobs: { client_name: 'Brad Echols (DAL)' } },
    { task_type: 'adjuster_walk', status: 'scheduled', slot_start_min: 600, slot_end_min: 720, assigned_to_ids: ['c'], location_id: 'l1', jobs: { client_name: 'Mike Garcia' } },
    { task_type: 'other', task_label: 'Ride Along', status: 'scheduled', slot_start_min: null, slot_end_min: null, assigned_to_ids: [], location_id: 'l1', jobs: null },
    { task_type: 'monitor', status: 'completed', slot_start_min: 720, slot_end_min: 840, assigned_to_ids: ['a', 'missing'], location_id: 'l1', jobs: { client_name: '', name: 'Marvin Hsiao (A1)' } },
  ];
  const s = shapeSchedule(visits, profiles, { pm: { name: 'Project Manager' } }, [['g', 'j'], ['gone']], () => 'OSR');
  assert.deepStrictEqual(s.visits[0], { type: 'demo', s: 480, e: 1080, loc: 'OSR', who: 'Brad Echols', techs: ['Kyson Arrington'], status: 'in_progress', pct: 50 });
  assert.deepStrictEqual(s.visits[1], { type: 'adjuster_walk', s: 600, e: 720, loc: 'OSR', who: 'Mike Garcia', techs: ['Colt Smith'], status: 'scheduled', label: 'Adjuster' });
  assert.deepStrictEqual(s.visits[2], { type: 'other', s: 480, e: 1080, loc: 'OSR', who: '', techs: [], status: 'scheduled', label: 'Ride Along' });
  assert.deepStrictEqual(s.visits[3].techs, ['Ali Zayyad']);
  assert.strictEqual(s.unassigned, 1);
  assert.deepStrictEqual(s.techs, ['Kyson Arrington', 'Colt Smith', 'Ali Zayyad', 'Aiden Gilman', 'Jace Gilman']);
  assert.deepStrictEqual(s.roles, { 'Colt Smith': 'pm', 'Ali Zayyad': 'owner' });
  assert.deepStrictEqual(s.demoTeams, [['Aiden Gilman', 'Jace Gilman']]);
});

test('hide: a link can switch off screens, but never all of them, and junk is ignored', () => {
  const { hiddenScreens } = require('../board');
  assert.deepEqual(hiddenScreens({ hide: ['board', 'schedule', 'stats', 'nope'] }), ['stats', 'schedule', 'board']);
  assert.deepEqual(hiddenScreens({ hide: ['stats', 'schedule', 'board', 'map', 'photos'] }), []);
  assert.deepEqual(hiddenScreens({ hide: 'schedule' }), []);
  assert.deepEqual(hiddenScreens(null), []);
});

test('jobs: packout and abatement stages sit on the same columns', () => {
  const { shapeJobs } = require('../board');
  const now = Date.parse('2026-12-08T12:00:00Z'), at = '2026-12-06T12:00:00Z';
  const job = (status, extra) => ({ client_name: status, status, location_id: 'l', status_changed_at: at, lat: 32.8, lng: -96.8, ...extra });
  const { board, mapJobs } = shapeJobs([job('PO in progress'), job('Waiting for Post Clearance'), job('PO Complete'), job('Pending Payments', { approved_invoice_due: 100 }), job('Lost')], () => 'AP', now);
  const n = Object.fromEntries(board.map((c) => [c.name, c.n]));
  assert.equal(n['In Progress'], 2); assert.equal(n['Work Complete'], 1); assert.equal(n['Pending Payment'], 1);
  assert.equal(board.reduce((t, c) => t + c.n, 0), 4);
  assert.equal(mapJobs.length, 2);
});

test('map stages: a link picks which stages get a pin and each pin carries its stage', () => {
  const { shapeJobs, mapStages } = require('../board');
  const stages = mapStages({ map_stages: [{ label: 'Packout in progress', statuses: ['PO in progress'], color: '#123456' }, { label: 'In storage', statuses: ['In storage'], color: 'red' }, { label: 'bad' }] });
  assert.deepEqual(stages.map((s) => s.color), ['#123456', '#2A8FD3']);
  const job = (status) => ({ client_name: status, status, location_id: 'l', status_changed_at: '2026-12-06T12:00:00Z', lat: 32.8, lng: -96.8 });
  const { mapJobs } = shapeJobs([job('In storage'), job('PO in progress'), job('In Progress')], () => 'AP', Date.parse('2026-12-08T12:00:00Z'), 8, stages);
  assert.deepEqual(mapJobs.map((j) => [j[0], j[5]]).sort(), [['In storage', 1], ['PO in progress', 0]]);
  assert.deepEqual(mapStages(null), []);
});

// ── Expansion board ──
const { shapeLeadFeed, shapeActivityFeed, shapeGoogle, topShare, sourceLabel, tabLabel } = require('../board');

test('expansion: tab labels and source names', () => {
  assert.deepEqual(['24 Hour Flood Pros of Austin', 'Arkansas Water and Fire', 'A1 Restoration of Tulsa'].map(tabLabel), ['Austin', 'Arkansas', 'Tulsa']);
  assert.equal(sourceLabel('Google Local Services Ads'), 'Google LSA');
  assert.equal(sourceLabel('24hourfloodpros.com'), 'Website');
  assert.equal(sourceLabel(null), 'Direct');
  assert.equal(cleanName('Cate Powell(RAL)', ''), 'Cate Powell');
});

test('expansion: lead feed is newest first and says what became of each lead', () => {
  const now = new Date('2026-12-09T20:00:00Z');
  const rows = shapeLeadFeed({
    calls: [{ id: 1, start_time: '2026-12-09T15:00:00Z', answered: false, voicemail: true, source: 'Google Local Services Ads', customer_name: 'WIRELESS CALLER', customer_phone_number: '+15125550147' }],
    threads: [{ id: 2, first_inbound_at: '2026-12-09T18:00:00Z', first_reply_at: '2026-12-09T18:04:00Z', first_reply_by_name: 'Ali Khan', source: 'Google Local Services Ads', customer_name: 'Dana W' }],
    jobs: [{ id: 3, jn_created: '2026-12-09T16:00:00Z', client_name: 'Okafor (ATX - MIT)', lead_type: 'Plumber', jn_source_name: 'Reliant' }],
  }, 'America/Chicago', now);
  assert.deepEqual(rows.map((r) => r.kind), ['text', 'job', 'call']);
  const back = shapeLeadFeed({ threads: [{ id: 9, first_inbound_at: '2026-12-08T18:00:00Z', last_inbound_at: '2026-12-09T19:00:00Z', last_direction: 'inbound', customer_name: 'Google Local Services', customer_phone_number: '+19195550100' }] }, 'America/Chicago', now);
  assert.deepEqual([back[0].title, back[0].parts], ['(919) 555-0100', ['Google LSA text', ['waiting for a reply', 'miss']]]);
  assert.deepEqual(rows[0].parts, ['Google LSA text', ['replied in 4 min by Ali', 'text']]);
  assert.equal(rows[1].title, 'Okafor');
  assert.equal(rows[2].title, '(512) 555-0147');
  assert.deepEqual(rows[2].parts[1], ['missed, left a voicemail', 'miss']);
  const { callLength } = require('../board');
  assert.deepEqual([45, 200, 3900, 0].map(callLength), ['45 sec', '3 min', '1 h 5 min', '']);
  const onLine = shapeLeadFeed({ calls: [{ id: 6, start_time: now.toISOString(), answered: false, source: 'Google Local Services Ads', customer_name: 'A B', tracking_phone_number: '+15124026347' }], lines: new Map([['5124026347', 'A1 Restoration-Austin']]) }, 'America/Chicago', now)[0];
  assert.deepEqual(onLine.parts, ['Google LSA', ['missed', 'miss']]);
  assert.deepEqual(onLine.more.find((m) => m[0] === 'Called'), ['Called', 'A1 Restoration-Austin · (512) 402-6347']);
  assert.deepEqual(shapeLeadFeed({ calls: [{ id: 5, start_time: now.toISOString(), answered: true, duration: 200, source: 'Google Local Services Ads', customer_name: 'A B' }] }, 'America/Chicago', now)[0].parts, ['Google LSA', ['answered', 'lead'], '3 min']);
});

test('expansion: notes take at most half the activity feed while other things happened', () => {
  const now = new Date('2026-12-09T20:00:00Z');
  const notes = Array.from({ length: 12 }, (_, i) => ({ id: i, at: new Date(now - i * 60000).toISOString(), job: 'Job', by: 'Tina Ray', text: 'x' }));
  const payments = Array.from({ length: 6 }, (_, i) => ({ id: i, jn_created: new Date(now - 3600e3 - i * 60000).toISOString(), amount: 4280, job_id: 'j' }));
  const mixed = shapeActivityFeed({ notes, payments }, () => 'Bennett', 'America/Chicago', now);
  const moved = shapeActivityFeed({ moves: [{ id: 1, changed_at: now.toISOString(), old_status: 'Lead', new_status: 'In Progress', job: 'Okafor' }], docs: [{ id: 'x', at: now.toISOString(), what: 'Invoice created', job: 'Okafor', by: 'Tina Ray' }] }, () => '', 'America/Chicago', now);
  assert.deepEqual(moved.map((r) => [r.title, r.parts[0]]).sort(), [['Invoice created on Okafor', 'by Tina'], ['Okafor', 'Lead → ']]);
  assert.equal(mixed.filter((r) => r.kind === 'note').length, 12);
  assert.equal(shapeActivityFeed({ notes, payments }, () => 'Bennett', 'America/Chicago', now, 8).filter((r) => r.kind === 'note').length, 4);
  assert.equal(mixed.find((r) => r.kind === 'pay').title, '$4,280 received');
  assert.equal(shapeActivityFeed({ notes }, () => '', 'America/Chicago', now, 8).length, 8);
});

test('expansion: Google standing leads with the profile that has the most reviews', () => {
  const g = shapeGoogle([
    { account_id: 'a', day: '2026-12-01', total_reviews: 700, avg_rating: 5, phone_responsiveness: 0.9, business_name: 'Big' },
    { account_id: 'b', day: '2026-12-01', total_reviews: 100, avg_rating: 4.8, phone_responsiveness: 0.7, business_name: 'Small' },
    { account_id: 'a', day: '2026-12-09', total_reviews: 706, avg_rating: 5, phone_responsiveness: 0.88, business_name: 'Big' },
  ]);
  assert.equal(g.name, 'Big'); assert.equal(g.reviews, 706); assert.equal(g.gain, 6); assert.equal(g.answered, 88); assert.equal(g.profiles, 2);
  assert.equal(g.rises.length, 1);
  assert.equal(shapeGoogle([]), null);
  assert.equal(topShare([{ account_id: 'a', impressions: 100, abs_top_impression_pct: 0.5 }, { account_id: 'a', impressions: 300, abs_top_impression_pct: 0.7 }, { account_id: 'b', impressions: 10, abs_top_impression_pct: 0.2 }]), 65);
  assert.equal(topShare([{ account_id: 'a', impressions: 0, abs_top_impression_pct: 1 }]), null);
});

test('webhooks: only news a board shows makes it reload', () => {
  const { boardCares } = require('../board');
  assert.equal(boardCares('activity', { record_type_name: 'Note' }), true);
  assert.equal(boardCares('activity', { record_type_name: 'Invoice Created' }), true);
  assert.equal(boardCares('activity', { record_type_name: 'Task Modified' }), false);
  assert.equal(boardCares('activity', {}), true);
  assert.equal(boardCares('attachment', { record_type_name: 'Photo' }), true);
  assert.equal(boardCares('attachment', { content_type: 'application/pdf', filename: 'estimate.pdf' }), false);
  assert.equal(boardCares('attachment', { filename: 'IMG_2041.JPG' }), true);
});

test('expansion: notes DryOps wrote are said in plain words', () => {
  const { ownNote } = require('../board');
  assert.deepEqual(ownNote({ by: 'DryOps', job: 'Jeremy Garnett', text: 'WYH - Jared Lovell Call: Mon 12/7' }), { kind: 'wash', tone: 'wash', title: 'Jared washed their hands', parts: ['Jeremy Garnett'] });
  const one = shapeActivityFeed({ notes: [{ id: 1, at: new Date().toISOString(), job: 'J', by: 'Tina Ray', text: 'short', full: 'line one\nline two' }] }, () => '', 'America/Chicago', new Date())[0];
  assert.deepEqual([one.more, one.body], [[['Job', 'J'], ['Written by', 'Tina Ray']], 'line one line two']);
  assert.equal(ownNote({ by: 'DryOps', job: 'J', text: 'Created automatically from Asbestos Testing work order #12' }).title, 'Created from an Asbestos Testing work order');
  assert.equal(ownNote({ by: 'DryOps', job: 'J', text: 'Testing job created: X (HOU-TST)' }).title, 'Testing job created');
  assert.equal(ownNote({ by: 'Tina Ray', job: 'J', text: 'WYH - not ours' }), null);
  assert.equal(shapeActivityFeed({ notes: [{ id: 2, at: new Date().toISOString(), job: 'J', by: 'A B', text: 'x', full: 'schedule&nbsp;the job &amp; call<br>back' }] }, () => '', 'America/Chicago', new Date())[0].body, 'schedule the job & call back');
});
