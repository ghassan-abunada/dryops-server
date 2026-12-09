// JobNimbus activity webhook → one jn_activities row (supabase_jn_activities.sql). Pure, so it can be tested.

// JobNimbus sends dates as Unix seconds (sometimes as a string of digits).
function toISO(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : (/^\d+$/.test(String(v)) ? Number(v) : NaN);
  if (!Number.isNaN(n)) return n > 0 ? new Date(n * 1000).toISOString() : null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function jnActivityRow(rec) {
  const jnid = rec && (rec.jnid || rec.id);
  if (!jnid) return null;
  const ref = (r) => (r && typeof r === 'object' ? r : {});
  const related = Array.isArray(rec.related) ? rec.related.filter((r) => r && typeof r === 'object').map((r) => ({ id: r.id, type: r.type, name: r.name })) : [];
  const primary = ref(rec.primary), job = primary.type === 'job' ? primary : ref(related.find((r) => r.type === 'job'));
  const loc = Number(ref(rec.location).id);
  return {
    jn_id: String(jnid), record_type: rec.record_type_name || null, note: rec.note == null ? null : String(rec.note).slice(0, 20000),
    is_status_change: rec.is_status_change === true, created_by: rec.created_by || null, created_by_name: rec.created_by_name || null,
    primary_type: primary.type || null, primary_jn_id: primary.id || null, primary_name: primary.name || null, job_jn_id: job.id || null,
    jn_location_id: Number.isInteger(loc) ? loc : null, related,
    jn_created: toISO(rec.date_created), jn_updated: toISO(rec.date_updated), received_at: new Date().toISOString(),
  };
}

module.exports = { jnActivityRow };
