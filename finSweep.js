'use strict';
// Deletion stage of the daily invoice / payment sweeps (sweepFinancialTable in
// server.js). Everything that touches the network is passed in, so the rules
// that decide what may be deleted are testable on their own.
//
// A row may be deleted only when all of these hold:
//   * JobNimbus's full list does not have it (the caller's diff),
//   * a direct GET for it answers 404 (nothing else counts),
//   * the same endpoint still answers 200 for records we know are there, so a
//     JobNimbus fault that 404s everything stops the run,
//   * a full copy is saved in public.deleted_financials first.
// A backlog larger than maxDelete is cleared over several runs, not refused.

const MAX_CANDIDATE_SHARE = 0.05;  // more than this missing = a bad pull, not deletions
const MIN_CANDIDATE_FLOOR = 50;    // ...but small tables may lose a few rows
const CONTROL_COUNT = 5;
const CHUNK = 50;

/** Throws when too much of the table is missing to be believable. */
function assertPlausible(candidateCount, localCount) {
  const limit = Math.max(MIN_CANDIDATE_FLOOR, Math.floor(localCount * MAX_CANDIDATE_SHARE));
  if (candidateCount > limit) {
    throw new Error(`${candidateCount} of ${localCount} rows missing from JobNimbus exceeds ${limit} — aborting, nothing deleted`);
  }
}

/** Evenly spaced ids that JobNimbus's list does have. */
function pickControls(liveIds, count = CONTROL_COUNT) {
  if (liveIds.length <= count) return [...liveIds];
  const step = Math.floor(liveIds.length / count);
  return Array.from({ length: count }, (_, i) => liveIds[i * step]);
}

/**
 * getStatus(id) → HTTP status of the direct GET
 * fetchRows(ids) → full local rows · archive(rows) · remove(ids): each throws on failure
 */
async function clearDeleted({
  candidates, liveIds, localCount, maxDelete, verifyCap,
  getStatus, fetchRows, archive, remove,
  pause = () => new Promise(t => setTimeout(t, 100)),
  warn = () => {},
}) {
  const result = { deleted: 0, skipped: 0, remaining: 0, deletedIds: [] };
  if (!candidates.length) return result;
  assertPlausible(candidates.length, localCount);

  const checkControls = async () => {
    const controls = pickControls(liveIds);
    if (!controls.length) throw new Error('no live records to check against — nothing deleted');
    for (const id of controls) {
      const status = await getStatus(id);
      if (status !== 200) throw new Error(`live record ${id} answered ${status} — JobNimbus lookups can't be trusted, nothing deleted`);
      await pause();
    }
  };

  await checkControls();
  const confirmed = [];
  for (const id of candidates.slice(0, verifyCap)) {
    if (confirmed.length >= maxDelete) break;
    const status = await getStatus(id);
    if (status === 404) confirmed.push(id);
    else { result.skipped++; warn(`${id} verify got ${status} — skipped`); }
    await pause();
  }
  // Again after the loop: a fault that began part-way would look like deletions.
  if (confirmed.length) await checkControls();

  for (let i = 0; i < confirmed.length; i += CHUNK) {
    const chunk = confirmed.slice(i, i + CHUNK);
    const rows = await fetchRows(chunk);
    if (rows.length) await archive(rows);
    // Only what was archived: a row that was not read back is left for next time.
    const ids = rows.map(r => r.jn_id);
    if (ids.length) await remove(ids);
    result.deletedIds.push(...ids);
  }
  result.deleted = result.deletedIds.length;
  result.remaining = candidates.length - result.deleted - result.skipped;
  return result;
}

module.exports = { clearDeleted, assertPlausible, pickControls };
