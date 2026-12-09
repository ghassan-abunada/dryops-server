const test = require('node:test');
const assert = require('node:assert');
const { jnActivityRow } = require('../jnActivities');

test('activity webhook: a note becomes a row tied to its job and JobNimbus location', () => {
  const row = jnActivityRow({
    jnid: 'abc', type: 'activity', record_type_name: 'Note', note: 'Left vm', is_status_change: false, created_by: 'u1', created_by_name: 'Tina Ray',
    date_created: 1796850000, date_updated: '1796850060', location: { id: 245 },
    primary: { id: 'job1', type: 'job', name: 'Cate Powell(RAL)' }, related: [{ id: 'job1', type: 'job', name: 'Cate Powell(RAL)', extra: 'x' }, { id: 'c1', type: 'contact', name: 'Cate Powell' }],
  });
  assert.equal(row.jn_id, 'abc'); assert.equal(row.record_type, 'Note'); assert.equal(row.job_jn_id, 'job1'); assert.equal(row.jn_location_id, 245);
  assert.equal(row.jn_created, new Date(1796850000 * 1000).toISOString()); assert.equal(row.jn_updated, new Date(1796850060 * 1000).toISOString());
  assert.deepEqual(row.related[0], { id: 'job1', type: 'job', name: 'Cate Powell(RAL)' });
});

test('activity webhook: an activity on a contact still finds its job, and a bare record is refused', () => {
  const row = jnActivityRow({ jnid: 'x', record_type_name: 'Contact Modified', primary: { id: 'c1', type: 'contact', name: 'A' }, related: [{ id: 'j9', type: 'job', name: 'J' }] });
  assert.deepEqual([row.primary_type, row.job_jn_id, row.jn_location_id, row.jn_created, row.is_status_change], ['contact', 'j9', null, null, false]);
  assert.equal(jnActivityRow({ note: 'no id' }), null);
  assert.equal(jnActivityRow(null), null);
});
