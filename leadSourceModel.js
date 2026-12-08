// Lead sources: the pure rules (owner 2026-12-02). A lead source is a
// lead_source_companies row (DryOps owns the list; a JobNimbus source link is
// optional), a partner is a lead_sources row on one source.
//
// Twin of the app's lib/leadSourceModel.ts (pickCompanyForJnSource,
// solePartnerId) — keep them in step. test/leadSourceModel.test.js pins both.

const active = (c) => (c.status == null ? 'active' : c.status) === 'active';

// The lead source a JobNimbus source id stands for at a location: the
// location's own active source linked to it, else a built-in one (location_id
// null). Two candidates at the same level are ambiguous → null (never guess).
function pickCompanyForJnSource(companies, jnSourceId, locationId) {
  if (jnSourceId == null || jnSourceId === '') return null;
  const linked = (companies || []).filter(c => active(c) && c.jn_source_id != null && Number(c.jn_source_id) === Number(jnSourceId));
  const own = locationId ? linked.filter(c => c.location_id === locationId) : [];
  if (own.length) return own.length === 1 ? own[0] : null;
  const global = linked.filter(c => c.location_id == null);
  return global.length === 1 ? global[0] : null;
}

// The partner a job on this lead source belongs to when nobody picked one: the
// source's only partner, else null.
function solePartnerId(partners, companyId) {
  if (!companyId) return null;
  const on = (partners || []).filter(p => p.company_id === companyId);
  return on.length === 1 ? on[0].id : null;
}

// What a JobNimbus sync should do to jobs.lead_source_company_id.
//   current: { id, jn_source_id } of the job's lead source now, or null
//   pick:    pickCompanyForJnSource's answer for the job's JobNimbus source
// Returns the company id to write, or undefined to leave the column alone.
// A job with no source gets the pick. A job whose source is linked to ANOTHER
// JobNimbus source follows JobNimbus (someone changed it there). A source set
// by hand that is not linked to JobNimbus is never overwritten.
function nextLeadSourceCompany(current, pick) {
  if (!pick) return undefined;
  if (!current || !current.id) return pick.id;
  if (current.id === pick.id) return undefined;
  if (current.jn_source_id != null && Number(current.jn_source_id) !== Number(pick.jn_source_id)) return pick.id;
  return undefined;
}

module.exports = { pickCompanyForJnSource, solePartnerId, nextLeadSourceCompany };
