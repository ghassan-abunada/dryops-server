// Contact type for new JobNimbus contacts (jnContactType.js). Run: npm test
const test = require('node:test');
const assert = require('node:assert');
const { pickContactType, contactStatus, isInvalidContactType } = require('../jnContactType');

const wf = (name, object_type = 'contact', active = true) => ({ name, object_type, active });

test('always Contact Record when the account has it', () => {
  assert.strictEqual(pickContactType([wf('Mitigation'), wf('Contact Record'), wf('Subcontractor')], 'Mitigation'), 'Contact Record');
  assert.strictEqual(pickContactType([wf('Contents'), wf('contact record')], 'Contents'), 'contact record');
});

test('without Contact Record: Customer, then any but Subcontractor', () => {
  assert.strictEqual(pickContactType([wf('Mitigation'), wf('Customer')], 'Mitigation'), 'Customer');
  assert.strictEqual(pickContactType([wf('Subcontractor'), wf('Homeowner')], 'Mitigation'), 'Homeowner');
  assert.strictEqual(pickContactType([wf('Subcontractor')], 'Mitigation'), null);
});

test('no contact workflows → null (send no type)', () => {
  assert.strictEqual(pickContactType([wf('Mitigation', 'job')], 'Mitigation'), null);
  assert.strictEqual(pickContactType(undefined, 'Mitigation'), null);
});

test('recognises JobNimbus\'s rejection', () => {
  assert.ok(isInvalidContactType('undefined - kxfnz7go338qy08xvis84o3 - Invalid record_type_name - Mitigation'));
  assert.ok(!isInvalidContactType('Duplicate display_name'));
});

test('status: Lead when the workflow has it, else its first status', () => {
  const wfs = [{ ...wf('Customer'), statuses: ['New', 'Active'] }, { ...wf('Mitigation'), statuses: ['Lead', 'Sold'] }, wf('Bare')];
  assert.strictEqual(contactStatus(wfs, 'Mitigation'), 'Lead');
  assert.strictEqual(contactStatus(wfs, 'Customer'), 'New');
  assert.strictEqual(contactStatus(wfs, 'Bare'), 'Lead');
  assert.strictEqual(contactStatus(wfs, null), undefined);
});
