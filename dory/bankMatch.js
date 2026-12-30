'use strict';
// ── Dory: did the payments reach the bank? ──────────────────────────────────
// Pairs payments recorded in JobNimbus with money-in entries in NetSuite
// (owner 2026-12-30). Pure: the caller reads both sides and passes the rows.
//
// NetSuite side, from the posting lines of the location's books:
//   • only transactions that bring money in: Deposit, CustPymt (customer
//     payment), CashSale, CustDep (customer deposit). Card charges, bills and
//     journals are never candidates, so a $1,000 Google Ads charge can no
//     longer "match" a $1,000 payment (Josette Rawls, 2026-12-02).
//   • a Deposit is split into the pieces it is made of (its non-bank credit
//     lines: one per check or payment it carried), so a check deposited with
//     others still has its own amount and name to match. All its pieces are in
//     the bank when the deposit has a bank line.
//   • a CustPymt / CashSale / CustDep is one piece: in the bank when it posted
//     straight to a bank account, else received but not deposited yet
//     (Undeposited Funds) until a Deposit carries it.
//
// Matching, strongest first, each NetSuite piece used once:
//   1. same amount to the cent AND the customer's surname (or the job number)
//      on the entry                                      → in_bank / received_not_deposited
//   2. same amount, the only such piece in the window   → likely_in_bank
//   3. the customer named, amount within 5% (card fees)  → likely_in_bank
//   4. two or three unmatched payments that add up to the cent to one deposit
//      piece with no name, within 10 days                → likely_in_bank
//   otherwise                                            → not_found (too_recent if
//      JobNimbus recorded it in the last 5 days)
// The window is 7 days before JobNimbus recorded the payment to 45 days after.

const MONEY_IN = new Set(['Deposit', 'CustPymt', 'CashSale', 'CustDep']);
const BEFORE_DAYS = 7, AFTER_DAYS = 45, RECENT_DAYS = 5, COMBO_DAYS = 10, FEE_PCT = 0.05;

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const cents = (v) => Math.round(num(v) * 100);
const dayNum = (iso) => Math.floor(Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`) / 864e5);

// "Enna Holcomb (DAL)" → ['HOLCOMB']; a company keeps its longest words too.
function nameKeys(name) {
  const words = String(name || '').replace(/\(.*?\)/g, ' ').replace(/[^A-Za-z\s'-]/g, ' ').split(/\s+/)
    .map(w => w.replace(/[^A-Za-z]/g, '').toUpperCase())
    .filter(w => w.length >= 3 && !/^(LLC|INC|THE|AND|MIT|CON|REB|TST|MR|MRS|MS)$/.test(w));
  if (!words.length) return [];
  const last = words[words.length - 1];
  const long = words.filter(w => w.length >= 5 && w !== last).slice(0, 2);
  return [last, ...long];
}

// NetSuite posting lines → money-in pieces.
// line: { id, tranid, type, d, memo, line_memo, entity, account, accttype, amount }
function receiptsFrom(lines) {
  const byTx = new Map();
  for (const l of lines || []) {
    if (!MONEY_IN.has(l.type)) continue;
    const k = String(l.id);
    if (!byTx.has(k)) byTx.set(k, []);
    byTx.get(k).push(l);
  }
  const pieces = [];
  for (const [txId, ls] of byTx) {
    const first = ls[0];
    const bank = ls.filter(l => l.accttype === 'Bank' && num(l.amount) > 0);
    const base = { tx_id: txId, number: first.tranid || null, type: first.type, date: String(first.d).slice(0, 10) };
    const text = (l) => [l.entity, l.memo, l.line_memo].filter(Boolean).join(' ');
    if (first.type === 'Deposit') {
      const parts = ls.filter(l => l.accttype !== 'Bank' && num(l.amount) < 0);
      const bankAccount = bank[0] ? bank[0].account : null;
      if (parts.length) {
        for (const p of parts) pieces.push({ ...base, amount: Math.abs(num(p.amount)), who: p.entity || null, text: text(p), in_bank: bank.length > 0, bank_account: bankAccount, deposit_total: bank.reduce((s, b) => s + num(b.amount), 0) });
      } else {
        for (const b of bank) pieces.push({ ...base, amount: num(b.amount), who: b.entity || null, text: text(b), in_bank: true, bank_account: b.account, deposit_total: num(b.amount) });
      }
    } else {
      const debit = ls.filter(l => num(l.amount) > 0);
      const into = bank[0] || debit[0];
      if (!into) continue;
      const named = ls.find(l => l.entity) || into;
      pieces.push({ ...base, amount: num(into.amount), who: named.entity || null, text: ls.map(text).join(' '), in_bank: into.accttype === 'Bank', bank_account: into.accttype === 'Bank' ? into.account : null, held_in: into.accttype === 'Bank' ? null : into.account });
    }
  }
  return pieces;
}

// payment: { id, job_id, job_name, job_number, customer, amount, date }
function matchPayments(payments, pieces, { today } = {}) {
  const todayN = dayNum(today || new Date().toISOString());
  const pays = (payments || []).filter(p => num(p.amount) > 0).map(p => ({ ...p, _c: cents(p.amount), _d: dayNum(p.date), _keys: [...nameKeys(p.customer || p.job_name), ...(p.job_number ? [String(p.job_number)] : [])] }));
  const ps = (pieces || []).map((x, i) => ({ ...x, _i: i, _c: cents(x.amount), _d: dayNum(x.date), _t: String(x.text || '').toUpperCase() }));
  const used = new Set();
  const result = new Map();
  const inWindow = (p, x) => x._d >= p._d - BEFORE_DAYS && x._d <= p._d + AFTER_DAYS;
  const named = (p, x) => p._keys.some(k => x._t.includes(k));
  // In the bank first, then the closest date.
  const order = (p) => (a, b) => (b.in_bank - a.in_bank) || (Math.abs(a._d - p._d) - Math.abs(b._d - p._d));
  const take = (p, x, status, reason, extra) => { used.add(x._i); result.set(p, { status, reason, entry: show(x), ...(extra || {}) }); };

  // 1. amount + name
  for (const p of pays) {
    const c = ps.filter(x => !used.has(x._i) && x._c === p._c && inWindow(p, x) && named(p, x)).sort(order(p));
    if (c.length) take(p, c[0], c[0].in_bank ? 'in_bank' : 'received_not_deposited', c[0].in_bank ? 'same amount and the customer on the entry' : `recorded in NetSuite${c[0].held_in ? ` in ${c[0].held_in}` : ''}, not deposited yet`);
  }
  // 2. amount alone, only when it is the one such entry in the window
  for (const p of pays) {
    if (result.has(p)) continue;
    const c = ps.filter(x => !used.has(x._i) && x._c === p._c && inWindow(p, x));
    if (c.length === 1) {
      const x = c[0];
      take(p, x, x.in_bank ? 'likely_in_bank' : 'received_not_deposited', x.in_bank ? 'same amount, the only one in the window; the customer is not named on the entry' : 'same amount recorded in NetSuite, not deposited yet; the customer is not named');
    } else if (c.length > 1) {
      result.set(p, { status: 'not_found', reason: `${c.length} entries have this amount and none names the customer, so none can be picked`, candidates: c.slice(0, 4).map(show) });
    }
  }
  // 3. the customer named, amount a little different (card fees, a split)
  for (const p of pays) {
    if (result.has(p) && result.get(p).status !== 'not_found') continue;
    const c = ps.filter(x => !used.has(x._i) && inWindow(p, x) && named(p, x) && Math.abs(x._c - p._c) <= Math.max(100, p._c * FEE_PCT)).sort(order(p));
    if (c.length) {
      const x = c[0];
      const diff = (x._c - p._c) / 100;
      take(p, x, x.in_bank ? 'likely_in_bank' : 'received_not_deposited', `the customer is on the entry, amount differs by $${Math.abs(diff).toFixed(2)} (${diff < 0 ? 'less' : 'more'}, often a card fee)`);
    }
  }
  // 4. a deposit piece with no name that two or three unmatched payments add up to
  const open = () => pays.filter(p => !result.has(p) || result.get(p).status === 'not_found');
  for (const x of ps.filter(x => !used.has(x._i) && x.in_bank && !x.who).sort((a, b) => b._c - a._c)) {
    const near = open().filter(p => Math.abs(x._d - p._d) <= COMBO_DAYS && p._c < x._c && x._d >= p._d - BEFORE_DAYS).slice(0, 40);
    let combo = null;
    for (let i = 0; i < near.length && !combo; i++) {
      for (let j = i + 1; j < near.length && !combo; j++) {
        const two = near[i]._c + near[j]._c;
        if (two === x._c) { combo = [near[i], near[j]]; break; }
        if (two > x._c) continue;
        for (let k = j + 1; k < near.length; k++) if (two + near[k]._c === x._c) { combo = [near[i], near[j], near[k]]; break; }
      }
    }
    if (combo) {
      used.add(x._i);
      for (const p of combo) result.set(p, { status: 'likely_in_bank', reason: `part of a $${(x._c / 100).toFixed(2)} deposit on ${x.date}: ${combo.length} payments add up to it exactly`, entry: show(x) });
    }
  }

  const out = pays.map(p => {
    const r = result.get(p) || { status: 'not_found', reason: 'no money-in entry for this amount or customer in the window' };
    if (r.status === 'not_found' && todayN - p._d <= RECENT_DAYS) { r.status = 'too_recent'; r.reason = `recorded in JobNimbus ${todayN - p._d} day(s) ago; deposits are often entered later`; }
    return {
      job_id: p.job_id, job: p.job_name || null, number: p.job_number || null, customer: p.customer || null, location: p.location || null,
      amount: p._c / 100, recorded_on: String(p.date).slice(0, 10), ...r,
      searched: { from: isoOf(p._d - BEFORE_DAYS), to: isoOf(p._d + AFTER_DAYS) },
    };
  });
  const unmatched_in_bank = ps.filter(x => !used.has(x._i) && x.in_bank).sort((a, b) => b._c - a._c).map(show);
  return { payments: out, unmatched_in_bank };
}

function isoOf(n) { return new Date(n * 864e5).toISOString().slice(0, 10); }
function show(x) {
  return { date: x.date, type: x.type, number: x.number, amount: x._c != null ? x._c / 100 : num(x.amount), who: x.who || null, bank_account: x.bank_account || null, in_bank: !!x.in_bank, ...(x.held_in ? { held_in: x.held_in } : {}), ...(x.deposit_total && x.type === 'Deposit' ? { deposit_total: Math.round(x.deposit_total * 100) / 100 } : {}) };
}

// Totals per status, for the headline.
function summarize(rows) {
  const by = {};
  for (const r of rows) {
    const t = by[r.status] || { payments: 0, amount: 0 };
    t.payments += 1; t.amount = Math.round((t.amount + r.amount) * 100) / 100;
    by[r.status] = t;
  }
  return by;
}

module.exports = { MONEY_IN, receiptsFrom, matchPayments, summarize, nameKeys, BEFORE_DAYS, AFTER_DAYS };
