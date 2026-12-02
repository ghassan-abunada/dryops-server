// Pins the server twin of the app's lib/leadSourceModel.ts (same cases as
// lib/__tests__/leadSourceModel.test.ts).
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickCompanyForJnSource, solePartnerId, nextLeadSourceCompany } = require('../leadSourceModel');

const LOC = 'loc-1';
const google = { id: 'g', location_id: null, jn_source_id: 8, is_builtin: true };
const bench = { id: 'b', location_id: LOC, jn_source_id: 41 };
const benchOther = { id: 'b2', location_id: 'loc-2', jn_source_id: 41 };
const archived = { id: 'old', location_id: LOC, jn_source_id: 41, status: 'archived' };

test('pickCompanyForJnSource: own location first, then built-in, never a guess', () => {
  assert.equal(pickCompanyForJnSource([google, bench, benchOther], 41, LOC).id, 'b');
  assert.equal(pickCompanyForJnSource([google, bench, benchOther], 41, 'loc-3'), null);
  assert.equal(pickCompanyForJnSource([google, bench], 8, LOC).id, 'g');
  assert.equal(pickCompanyForJnSource([google, bench], '8', LOC).id, 'g');
  assert.equal(pickCompanyForJnSource([bench, { ...bench, id: 'b3' }], 41, LOC), null);
  assert.equal(pickCompanyForJnSource([archived], 41, LOC), null);
  assert.equal(pickCompanyForJnSource([google], null, LOC), null);
});

test('solePartnerId: only when the source has exactly one partner', () => {
  assert.equal(solePartnerId([{ id: 'p1', company_id: 'b' }], 'b'), 'p1');
  assert.equal(solePartnerId([{ id: 'p1', company_id: 'b' }, { id: 'p2', company_id: 'b' }], 'b'), null);
  assert.equal(solePartnerId([{ id: 'p1', company_id: 'b' }], null), null);
});

test('nextLeadSourceCompany: fill empty, follow a JobNimbus change, keep a hand-set unlinked source', () => {
  assert.equal(nextLeadSourceCompany(null, bench), 'b');
  assert.equal(nextLeadSourceCompany({ id: 'b', jn_source_id: 41 }, bench), undefined);
  assert.equal(nextLeadSourceCompany({ id: 'g', jn_source_id: 8 }, bench), 'b');
  assert.equal(nextLeadSourceCompany({ id: 'hand', jn_source_id: null }, bench), undefined);
  assert.equal(nextLeadSourceCompany(null, null), undefined);
});
