// Which JobNimbus contact type (contact workflow) a new contact gets.
// JobNimbus rejects a contact whose record_type_name is not one of the
// account's contact workflows ("Invalid record_type_name - Mitigation"), and
// those workflows can be renamed or removed in JobNimbus at any time, so the
// name is always picked from the account's own list, never assumed.
//
// Owner rule 2026-12-19: every new contact is a "Contact Record", whatever the
// job type. Only if the account has no such workflow: "Customer", then the
// first active contact workflow other than Subcontractor. null = the account lists
// none (or the settings could not be read): send no record_type_name and let
// JobNimbus use its default.

const PREFERRED = ['Contact Record', 'Customer'];

function pickContactType(workflows, jobType) {
  const active = (Array.isArray(workflows) ? workflows : [])
    .filter((w) => w && w.object_type === 'contact' && w.active !== false && String(w.name || '').trim());
  const find = (name) => active.find((w) => w.name.trim().toLowerCase() === String(name || '').trim().toLowerCase());
  for (const name of PREFERRED) {
    const hit = name && find(name);
    if (hit) return hit.name.trim();
  }
  const other = active.find((w) => w.name.trim().toLowerCase() !== 'subcontractor');
  return other ? other.name.trim() : null;
}

// The new contact's status in that workflow: "Lead" when the workflow has it
// (or lists no statuses), else the workflow's first status.
function contactStatus(workflows, typeName) {
  if (!typeName) return undefined;
  const w = (Array.isArray(workflows) ? workflows : []).find((x) => x && x.object_type === 'contact'
    && String(x.name || '').trim().toLowerCase() === typeName.toLowerCase());
  const statuses = (w && Array.isArray(w.statuses)) ? w.statuses : [];
  if (!statuses.length || statuses.some((s) => s.toLowerCase() === 'lead')) return 'Lead';
  return statuses[0];
}

const INVALID_TYPE_RE = /invalid record_type_name/i;
const isInvalidContactType = (msg) => INVALID_TYPE_RE.test(String(msg || ''));

module.exports = { pickContactType, contactStatus, isInvalidContactType };
