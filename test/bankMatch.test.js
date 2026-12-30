// Dory: JobNimbus payments ↔ NetSuite money-in entries (dory/bankMatch.js). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { receiptsFrom, matchPayments, summarize, nameKeys } = require('../dory/bankMatch');

const L = (o) => ({ memo: null, line_memo: null, entity: null, ...o });
const pay = (o) => ({ job_id: 'j', job_name: 'Job', customer: 'Customer', amount: 100, date: '2026-11-10', ...o });
const TODAY = '2026-12-30';

test('nameKeys: the surname, and long words of a company name', () => {
  assert.deepStrictEqual(nameKeys('Enna Holcomb (DAL)'), ['HOLCOMB']);
  assert.deepStrictEqual(nameKeys('Heritage Building Group LLC'), ['GROUP', 'HERITAGE', 'BUILDING']);
  assert.deepStrictEqual(nameKeys(''), []);
});

test('a card charge or a journal is never a candidate (the $1,000 Google Ads "match")', () => {
  const pieces = receiptsFrom([
    L({ id: 1, tranid: 'JE209915', type: 'Journal', d: '2026-11-18', entity: 'Google', account: '21409 PEX', accttype: 'CredCard', amount: 1000 }),
    L({ id: 2, type: 'VendBill', d: '2026-11-19', account: '10215 BOA', accttype: 'Bank', amount: 1000 }),
  ]);
  assert.deepStrictEqual(pieces, []);
  const r = matchPayments([pay({ customer: 'Josette Rawls', amount: 1000, date: '2026-11-24' })], pieces, { today: TODAY });
  assert.strictEqual(r.payments[0].status, 'not_found');
});

test('a cash sale straight to the bank, with the customer on it (Katie Earle)', () => {
  const pieces = receiptsFrom([
    L({ id: 7, tranid: 'CS67511', type: 'CashSale', d: '2026-11-06', entity: 'Katie Earle', account: '10215 BOA-1562 (PR-Boston)', accttype: 'Bank', amount: 8041.23 }),
    L({ id: 7, tranid: 'CS67511', type: 'CashSale', d: '2026-11-06', entity: 'Katie Earle', account: '40000 Income', accttype: 'Income', amount: -8041.23 }),
  ]);
  const r = matchPayments([pay({ customer: 'Katie Earle', job_name: 'Katie Earle (BOS-MIT)', amount: 8041.23, date: '2026-11-04' })], pieces, { today: TODAY });
  assert.strictEqual(r.payments[0].status, 'in_bank');
  assert.strictEqual(r.payments[0].entry.bank_account, '10215 BOA-1562 (PR-Boston)');
  assert.deepStrictEqual(r.unmatched_in_bank, []);
});

test('a check deposited with others is matched on its own line of the deposit', () => {
  const lines = [
    L({ id: 9, tranid: 'DEP100', type: 'Deposit', d: '2026-11-20', account: '10215 BOA', accttype: 'Bank', amount: 3000 }),
    L({ id: 9, tranid: 'DEP100', type: 'Deposit', d: '2026-11-20', entity: 'Matt Hersh', account: 'Undeposited Funds', accttype: 'OthCurrAsset', amount: -2000 }),
    L({ id: 9, tranid: 'DEP100', type: 'Deposit', d: '2026-11-20', entity: 'Someone Else', account: 'Undeposited Funds', accttype: 'OthCurrAsset', amount: -1000 }),
  ];
  const r = matchPayments([pay({ customer: 'Matt Hersh', amount: 2000, date: '2026-11-03' })], receiptsFrom(lines), { today: TODAY });
  assert.strictEqual(r.payments[0].status, 'in_bank');
  assert.strictEqual(r.payments[0].entry.deposit_total, 3000);
  assert.strictEqual(r.unmatched_in_bank.length, 1, 'the other check is money in with no JobNimbus payment');
});

test('a payment held in Undeposited Funds is received, not deposited; the deposit wins once it exists', () => {
  const held = [L({ id: 3, tranid: 'PYMT1', type: 'CustPymt', d: '2026-11-12', entity: 'Genci Muca', account: 'Undeposited Funds', accttype: 'OthCurrAsset', amount: 3990.88 })];
  const p = pay({ customer: 'Genci Muca', amount: 3990.88, date: '2026-11-18' });
  assert.strictEqual(matchPayments([p], receiptsFrom(held), { today: TODAY }).payments[0].status, 'received_not_deposited');
  const both = [...held,
    L({ id: 4, tranid: 'DEP2', type: 'Deposit', d: '2026-11-21', account: '10215 BOA', accttype: 'Bank', amount: 3990.88 }),
    L({ id: 4, tranid: 'DEP2', type: 'Deposit', d: '2026-11-21', entity: 'Genci Muca', account: 'Undeposited Funds', accttype: 'OthCurrAsset', amount: -3990.88 })];
  assert.strictEqual(matchPayments([p], receiptsFrom(both), { today: TODAY }).payments[0].status, 'in_bank');
});

test('same amount and no name: likely when it is the only one, unresolved when several', () => {
  const one = receiptsFrom([L({ id: 5, type: 'Deposit', d: '2026-11-15', account: 'BOA', accttype: 'Bank', amount: 1028.29 })]);
  const p = pay({ customer: 'Susannah Sunderland', amount: 1028.29, date: '2026-11-12' });
  assert.strictEqual(matchPayments([p], one, { today: TODAY }).payments[0].status, 'likely_in_bank');
  const two = receiptsFrom([
    L({ id: 5, type: 'Deposit', d: '2026-11-15', account: 'BOA', accttype: 'Bank', amount: 500 }),
    L({ id: 6, type: 'Deposit', d: '2026-11-16', account: 'BOA', accttype: 'Bank', amount: 500 }),
  ]);
  const r = matchPayments([pay({ amount: 500 })], two, { today: TODAY }).payments[0];
  assert.strictEqual(r.status, 'not_found');
  assert.strictEqual(r.candidates.length, 2);
});

test('the customer named and the amount a card fee off', () => {
  const pieces = receiptsFrom([L({ id: 8, type: 'CustPymt', d: '2026-11-13', entity: 'Victoria Lomanno', account: 'BOA', accttype: 'Bank', amount: 9771.07 })]);
  const r = matchPayments([pay({ customer: 'Victoria Lomanno', amount: 10073.27, date: '2026-11-11' })], pieces, { today: TODAY }).payments[0];
  assert.strictEqual(r.status, 'likely_in_bank');
  assert.match(r.reason, /differs by \$302\.20 \(less/);
});

test('two payments that add up to one unnamed deposit', () => {
  const pieces = receiptsFrom([L({ id: 10, type: 'Deposit', d: '2026-11-08', account: 'BOA', accttype: 'Bank', amount: 7677.58 })]);
  const r = matchPayments([
    pay({ job_id: 'a', customer: 'Joe Disipio', amount: 5677.58, date: '2026-11-04' }),
    pay({ job_id: 'b', customer: 'Brooke Ames', amount: 2000, date: '2026-11-05' }),
    pay({ job_id: 'c', customer: 'Far Away', amount: 999, date: '2026-10-01' }),
  ], pieces, { today: TODAY });
  assert.deepStrictEqual(r.payments.map(x => x.status), ['likely_in_bank', 'likely_in_bank', 'not_found']);
  assert.match(r.payments[0].reason, /2 payments add up to it exactly/);
});

test('outside the window is not a match; a payment from the last days is too recent', () => {
  const pieces = receiptsFrom([L({ id: 11, type: 'CashSale', d: '2026-09-01', entity: 'Late Pay', account: 'BOA', accttype: 'Bank', amount: 300 })]);
  assert.strictEqual(matchPayments([pay({ customer: 'Late Pay', amount: 300, date: '2026-11-10' })], pieces, { today: TODAY }).payments[0].status, 'not_found');
  assert.strictEqual(matchPayments([pay({ amount: 300, date: '2026-12-28' })], [], { today: TODAY }).payments[0].status, 'too_recent');
});

test('one entry pays one payment, never two', () => {
  const pieces = receiptsFrom([L({ id: 12, type: 'CashSale', d: '2026-11-11', entity: 'Ann Lee', account: 'BOA', accttype: 'Bank', amount: 250 })]);
  const r = matchPayments([pay({ job_id: 'x', customer: 'Ann Lee', amount: 250 }), pay({ job_id: 'y', customer: 'Ann Lee', amount: 250 })], pieces, { today: TODAY });
  assert.deepStrictEqual(r.payments.map(x => x.status).sort(), ['in_bank', 'not_found']);
  assert.deepStrictEqual(summarize(r.payments), { in_bank: { payments: 1, amount: 250 }, not_found: { payments: 1, amount: 250 } });
});
