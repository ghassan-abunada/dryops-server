'use strict';
// ── Jobs ↔ lead sources (owner 2026-12-02) ───────────────────────────────────
// A job's JobNimbus source (jobs.jn_source_id) is mirrored by the webhook and
// the reconcile pass. When a DryOps lead source is linked to that JobNimbus
// source (lead_source_companies.jn_source_id), the job gets that lead source
// too (jobs.lead_source_company_id), so the Lead Sources tab, the partner
// portal and the payout sheet see jobs that were created in JobNimbus.
//   applyToJnJob(jnId, facts)  after a webhook / reconcile write
//   backfill(companyId)        after an owner links a source (POST below)
// The rule lives in leadSourceModel.js (twin of the app's lib/leadSourceModel.ts).
const { pickCompanyForJnSource, nextLeadSourceCompany } = require('./leadSourceModel');

const CACHE_MS = 5 * 60 * 1000;

module.exports = function createLeadSourceSync(deps) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = deps;
  const headers = { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' };
  const warn = (...a) => console.warn('[lead-sources]', ...a);

  async function sb(path, init) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...headers, ...((init && init.headers) || {}) } });
    if (!r.ok) throw new Error(`${path.split('?')[0]} ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.status === 204 ? null : r.json().catch(() => null);
  }

  // Every lead source linked to a JobNimbus source (active or not: the rule
  // skips archived ones, and a job's CURRENT source may be archived).
  let cache = null; let cachedAt = 0;
  async function linkedCompanies() {
    if (cache && Date.now() - cachedAt < CACHE_MS) return cache;
    cache = (await sb('lead_source_companies?jn_source_id=not.is.null&select=id,location_id,jn_source_id,is_builtin,status')) || [];
    cachedAt = Date.now();
    return cache;
  }
  function invalidate() { cache = null; }

  // The company id to write for one job, or undefined to leave it alone.
  async function companyFor(facts) {
    if (!facts || facts.jn_source_id == null) return undefined;
    const companies = await linkedCompanies();
    const pick = pickCompanyForJnSource(companies, facts.jn_source_id, facts.location_id || null);
    const currentId = facts.lead_source_company_id || null;
    const current = currentId ? (companies.find(c => c.id === currentId) || { id: currentId, jn_source_id: null }) : null;
    return nextLeadSourceCompany(current, pick);
  }

  // facts: { location_id, jn_source_id, lead_source_company_id } as they stand after the write.
  // Returns the lead source id it wrote, or null when it left the job alone.
  async function applyToJnJob(jnId, facts) {
    try {
      const next = await companyFor(facts);
      if (next === undefined) return null;
      await sb(`jobs?jn_id=eq.${encodeURIComponent(String(jnId))}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ lead_source_company_id: next }),
      });
      return next;
    } catch (err) { warn('apply', String(jnId), err.message); return null; }
  }

  // Jobs on this source's JobNimbus source with no lead source yet → this one,
  // where the rule picks it (a location's own source, else the built-in).
  async function backfill(companyId, { dryrun = false } = {}) {
    invalidate();
    const [co] = (await sb(`lead_source_companies?id=eq.${encodeURIComponent(companyId)}&select=id,location_id,jn_source_id,status`)) || [];
    if (!co) { const e = new Error('lead source not found'); e.status = 404; throw e; }
    if (co.jn_source_id == null) return { matched: 0, updated: 0, reason: 'not linked to a JobNimbus source' };
    const companies = await linkedCompanies();
    const scope = co.location_id ? `&location_id=eq.${encodeURIComponent(co.location_id)}` : '';
    const ids = [];
    for (let offset = 0; ; offset += 1000) {
      const rows = (await sb(`jobs?jn_source_id=eq.${co.jn_source_id}&lead_source_company_id=is.null${scope}&select=id,location_id&order=id&limit=1000&offset=${offset}`)) || [];
      for (const j of rows) {
        const pick = pickCompanyForJnSource(companies, co.jn_source_id, j.location_id);
        if (pick && pick.id === co.id) ids.push(j.id);
      }
      if (rows.length < 1000) break;
    }
    if (!dryrun) {
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        await sb(`jobs?id=in.(${chunk.join(',')})&lead_source_company_id=is.null`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ lead_source_company_id: co.id }),
        });
      }
    }
    return { matched: ids.length, updated: dryrun ? 0 : ids.length };
  }

  return { applyToJnJob, backfill, invalidate, companyFor };
};
