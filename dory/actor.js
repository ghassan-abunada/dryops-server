'use strict';
// ── Dory: who is asking ──────────────────────────────────────────────────────
// Dory answers as the person who asked, never more. This file resolves that
// person: base role, the RESOLVED permission map (role defaults + the custom
// app role's overrides, the same rule as the app's lib/permissionKeys.ts) and
// the locations they may be told about.
//
// Two rules that the database does not enforce today, so they live here:
//   1. Custom-role switches are UI-only in the app. Dory checks the resolved
//      key on every tool, so "Messages off" also means Dory will not read texts.
//   2. Owners can read every location through RLS. In Dory an owner (and any
//      owner-tier role such as Project Manager) is held to profiles.location_ids
//      (owner decision 2026-12-01). Admins and executives stay company-wide.
//
// ROLE_DEFAULTS is the byte twin of BASE_ROLE_DEFAULTS in the app; both repos
// pin it to test/fixtures/doryPermissionDefaults.json.

const ROLE_DEFAULTS = require('./permissionDefaults.json');

const ROLES = Object.keys(ROLE_DEFAULTS);
const KEYS = Object.keys(ROLE_DEFAULTS.admin);
const COMPANY_WIDE = new Set(['admin', 'executive']);

function resolvePermissions(role, overrides) {
  const base = ROLE_DEFAULTS[role] || ROLE_DEFAULTS.technician;
  const out = { ...base };
  if (overrides && typeof overrides === 'object') {
    for (const k of KEYS) {
      // view_commissions is per person, never granted by a role.
      if (k !== 'view_commissions' && typeof overrides[k] === 'boolean') out[k] = overrides[k];
    }
  }
  return out;
}

// profile = a profiles row with app_roles(permissions) embedded.
function buildActor(profile, opts) {
  if (!profile || !profile.id) return null;
  const ids = Array.isArray(profile.location_ids) && profile.location_ids.length
    ? profile.location_ids
    : (profile.location_id ? [profile.location_id] : []);
  const role = ROLES.includes(profile.role) ? profile.role : null;
  // lead_source (referral partners) and unknown roles get no Dory at all.
  if (!role) return null;
  // Demo logins get no Dory, except the presentation logins listed in
  // dory_settings.demo_profile_ids (dory/index.js loadActor decides that).
  if (profile.is_demo && !(opts && opts.demoAllowed)) return null;
  return {
    id: String(profile.id),
    role,
    name: String(profile.full_name || '').trim() || 'DryOps user',
    jn_user_id: profile.jn_user_id || null,
    locs: ids.map(String),
    perms: resolvePermissions(role, profile.app_roles && profile.app_roles.permissions),
    companyWide: COMPANY_WIDE.has(role),
  };
}

// perm: a key, an array of keys (any one is enough), or null (everyone).
function can(actor, perm) {
  if (!actor) return false;
  if (perm == null) return true;
  const keys = Array.isArray(perm) ? perm : [perm];
  return keys.some(k => actor.perms[k] === true);
}

function inScope(actor, locationId) {
  if (!actor || locationId == null) return false;
  return actor.companyWide || actor.locs.includes(String(locationId));
}

// The locations a read may cover. `requested` (ids the model asked for) can
// only narrow the scope; anything outside it is dropped and reported.
// Returns { all: true } for a company-wide actor with nothing requested,
// otherwise { ids: [...], dropped: [...] }.
function scopeFor(actor, requested) {
  const want = Array.isArray(requested) ? requested.map(String).filter(Boolean) : [];
  if (actor.companyWide) return want.length ? { ids: want, dropped: [] } : { all: true, ids: null, dropped: [] };
  if (!want.length) return { ids: actor.locs.slice(), dropped: [] };
  const ids = want.filter(id => actor.locs.includes(id));
  return { ids, dropped: want.filter(id => !actor.locs.includes(id)) };
}

// PostgREST `in.(...)` filter for a location column, or '' when unrestricted.
function locationFilter(column, scope) {
  if (scope.all) return '';
  const ids = (scope.ids || []).map(id => `"${String(id).replace(/"/g, '')}"`);
  // An empty scope must match nothing, never everything. The nil uuid is a
  // valid value for both the text and the uuid location columns.
  return `&${column}=in.(${ids.length ? ids.join(',') : '"00000000-0000-0000-0000-000000000000"'})`;
}

module.exports = { ROLE_DEFAULTS, ROLES, KEYS, resolvePermissions, buildActor, can, inScope, scopeFor, locationFilter };
