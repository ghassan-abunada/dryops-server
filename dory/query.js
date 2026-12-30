'use strict';
// ── Dory: the query builder ──────────────────────────────────────────────────
// The model never writes SQL. It describes a query (dataset, columns, how to
// group, what to add up, filters) and this file turns that description into
// one SELECT over a `dory` view:
//   • every dataset and column is checked against the catalog (datasets.js)
//     and against the asker's permissions, so a name that is not there fails;
//   • every value is written as a checked literal (number, boolean, date, or a
//     quoted string), so nothing typed by the model is ever run as SQL;
//   • the asker's locations are added to the WHERE of every query;
//   • row and group counts are capped.
// Pure: buildQuery returns { sql, columns } or throws QueryError.

const { BY_NAME, DATASETS } = require('./datasets');
const { can, scopeFor } = require('./actor');

const MAX_DETAIL_ROWS = 500;
const MAX_GROUP_ROWS = 1000;
const MAX_SELECT = 20;
const MAX_GROUP_BY = 3;
const MAX_MEASURES = 8;
const MAX_FILTERS = 12;
const TZ = 'America/Denver';

const BUCKETS = ['day', 'week', 'month', 'quarter', 'year', 'weekday', 'hour'];
const FNS = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max', 'median'];
const OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains', 'not_contains', 'is_null', 'not_null', 'between'];

class QueryError extends Error {}
const fail = (m) => { throw new QueryError(m); };

const ident = (name) => `"${String(name).replace(/"/g, '')}"`;
const quote = (v) => `'${String(v).replace(/\u0000/g, '').replace(/'/g, "''")}'`;
const isAlias = (v) => typeof v === 'string' && /^[a-z][a-z0-9_]{0,30}$/.test(v);

// The datasets and columns this person may use.
function visibleColumns(actor, ds) {
  return ds.columns.filter(c => c[3] == null || can(actor, c[3]));
}
function catalogFor(actor) {
  return DATASETS.filter(d => can(actor, d.perm)).map(d => ({
    dataset: d.name, about: d.about,
    columns: visibleColumns(actor, d).filter(c => c[0] !== 'location_id').map(c => `${c[0]} (${c[1]}): ${c[2]}`),
  }));
}

function literal(type, v, colName) {
  if (type === 'num') {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n) || (typeof v === 'string' && !/^-?\d+(\.\d+)?$/.test(v.trim()))) fail(`${colName} needs a number.`);
    return String(n);
  }
  if (type === 'bool') {
    if (v === true || v === 'true') return 'true';
    if (v === false || v === 'false') return 'false';
    fail(`${colName} needs true or false.`);
  }
  if (type === 'date' || type === 'ts') {
    const s = String(v ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?$/.test(s)) fail(`${colName} needs a date like 2026-11-01.`);
    return quote(s.replace('T', ' '));
  }
  const s = String(v ?? '');
  if (s.length > 200) fail(`A value for ${colName} is too long.`);
  return quote(s);
}

// A column as an expression. A `ts` is compared and bucketed in Mountain time.
function colExpr(col) {
  return col[1] === 'ts' ? `(${ident(col[0])} at time zone '${TZ}')` : ident(col[0]);
}
function bucketExpr(col, bucket) {
  if (col[1] !== 'ts' && col[1] !== 'date') fail(`${col[0]} is not a date, so it cannot be grouped by ${bucket}.`);
  const e = colExpr(col);
  if (bucket === 'weekday') return `to_char(${e}, 'ID Dy')`;
  if (bucket === 'hour') { if (col[1] !== 'ts') fail(`${col[0]} has no time of day.`); return `extract(hour from ${e})::int`; }
  return `date_trunc('${bucket}', ${e})::date`;
}

function filterSql(cols, f) {
  if (!f || typeof f !== 'object') fail('Each filter needs a column and an op.');
  const col = cols.get(f.column) || fail(`Unknown column "${f.column}".`);
  if (!OPS.includes(f.op)) fail(`Unknown filter op "${f.op}". Use one of: ${OPS.join(', ')}.`);
  const e = colExpr(col), t = col[1];
  const lit = (v) => literal(t, v, col[0]);
  // A plain day against a moment means the whole day: "to Nov 29" keeps all of Nov 29.
  const wholeDay = (v) => t === 'ts' && /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '').trim());
  const nextDay = (v) => `(${lit(v)}::date + 1)`;
  switch (f.op) {
    case 'is_null': return `${e} is null`;
    case 'not_null': return `${e} is not null`;
    case 'eq':
      if (wholeDay(f.value)) return `${e} >= ${lit(f.value)} and ${e} < ${nextDay(f.value)}`;
      return t === 'text' ? `lower(${e}::text) = lower(${lit(f.value)})` : `${e} = ${lit(f.value)}`;
    case 'ne':
      if (wholeDay(f.value)) return `(${e} < ${lit(f.value)} or ${e} >= ${nextDay(f.value)} or ${e} is null)`;
      return t === 'text' ? `lower(${e}::text) is distinct from lower(${lit(f.value)})` : `${e} is distinct from ${lit(f.value)}`;
    case 'gt': return wholeDay(f.value) ? `${e} >= ${nextDay(f.value)}` : `${e} > ${lit(f.value)}`;
    case 'gte': return `${e} >= ${lit(f.value)}`;
    case 'lt': return `${e} < ${lit(f.value)}`;
    case 'lte': return wholeDay(f.value) ? `${e} < ${nextDay(f.value)}` : `${e} <= ${lit(f.value)}`;
    case 'between': {
      if (!Array.isArray(f.value) || f.value.length !== 2) fail(`between on ${col[0]} needs two values.`);
      const upper = wholeDay(f.value[1]) ? `${e} < ${nextDay(f.value[1])}` : `${e} <= ${lit(f.value[1])}`;
      return `${e} >= ${lit(f.value[0])} and ${upper}`;
    }
    case 'in': case 'not_in': {
      if (!Array.isArray(f.value) || !f.value.length || f.value.length > 50) fail(`${f.op} on ${col[0]} needs a list of 1 to 50 values.`);
      const list = f.value.map(v => (t === 'text' ? `lower(${lit(v)})` : lit(v))).join(', ');
      const left = t === 'text' ? `lower(${e}::text)` : e;
      return f.op === 'in' ? `${left} in (${list})` : `(${left} not in (${list}) or ${e} is null)`;
    }
    case 'contains': case 'not_contains': {
      if (t !== 'text') fail(`contains only works on text; ${col[0]} is ${t}.`);
      const s = String(f.value ?? '');
      if (!s || s.length > 100) fail(`contains on ${col[0]} needs 1 to 100 characters.`);
      const pat = quote(`%${s.replace(/[\\%_]/g, m => `\\${m}`)}%`);
      return f.op === 'contains' ? `${e}::text ilike ${pat}` : `(${e}::text not ilike ${pat} or ${e} is null)`;
    }
    default: return fail('Unknown filter.');
  }
}

function whereSql(cols, filters, label = 'filters') {
  if (filters == null) return [];
  if (!Array.isArray(filters)) fail(`${label} must be a list.`);
  if (filters.length > MAX_FILTERS) fail(`At most ${MAX_FILTERS} ${label}.`);
  return filters.map(f => filterSql(cols, f));
}

// spec → { sql, columns: output column names, grouped }
// `opts.trusted`: the calling tool already checked its own permission key (the
// location scope below still applies).
function buildQuery(actor, spec, opts = {}) {
  if (!spec || typeof spec !== 'object') fail('Describe the query: dataset, then select or group_by + measures.');
  const ds = BY_NAME.get(spec.dataset) || fail(`Unknown dataset "${spec.dataset}". Call describe_data for the list.`);
  if (!opts.trusted && !can(actor, ds.perm)) fail('NO_ACCESS');
  const cols = new Map(visibleColumns(actor, ds).map(c => [c[0], c]));
  const need = (name) => cols.get(name) || fail(`Unknown column "${name}" in ${ds.name}.`);

  // The asker's locations, on every query. Rows with no location only show to company-wide roles.
  // location_ids (from find_locations) narrows it; ids outside the asker's own are dropped.
  const wanted = Array.isArray(spec.location_ids) ? spec.location_ids.map(String).filter(Boolean).slice(0, 200) : [];
  for (const id of wanted) if (!/^[0-9a-zA-Z-]{1,64}$/.test(id)) fail('location_ids must be ids from find_locations.');
  const scope = scopeFor(actor, wanted);
  const where = [];
  if (!scope.all) where.push(scope.ids.length ? `${ident(ds.scope)} in (${scope.ids.map(quote).join(', ')})` : 'false');
  where.push(...whereSql(cols, spec.filters));

  const measures = Array.isArray(spec.measures) ? spec.measures : [];
  const groupBy = Array.isArray(spec.group_by) ? spec.group_by : [];
  if (measures.length > MAX_MEASURES) fail(`At most ${MAX_MEASURES} measures.`);
  if (groupBy.length > MAX_GROUP_BY) fail(`At most ${MAX_GROUP_BY} group_by columns.`);
  const out = [];
  const used = new Set();
  const take = (alias) => { if (used.has(alias)) fail(`Two outputs are both named "${alias}". Give one an "as".`); used.add(alias); return alias; };
  const from = `from dory.${ident(ds.name)}`;
  const whereClause = where.length ? ` where ${where.map(w => `(${w})`).join(' and ')}` : '';

  if (!measures.length && !groupBy.length) {
    // Detail rows.
    const select = Array.isArray(spec.select) && spec.select.length ? spec.select : fail('Give select (columns to list) or group_by + measures.');
    if (select.length > MAX_SELECT) fail(`At most ${MAX_SELECT} columns in select.`);
    const parts = select.map(name => { const c = need(name); take(c[0]); return c[1] === 'ts' ? `to_char(${colExpr(c)}, 'YYYY-MM-DD HH24:MI') as ${ident(c[0])}` : ident(c[0]); });
    const order = (Array.isArray(spec.order_by) ? spec.order_by : []).slice(0, 3).map(o => {
      const c = need(o && o.by);
      return `${ident(c[0])} ${o.dir === 'asc' ? 'asc' : 'desc'} nulls last`;
    });
    const limit = Math.min(MAX_DETAIL_ROWS, Math.max(1, Math.floor(Number(spec.limit)) || 50));
    return { sql: `select ${parts.join(', ')} ${from}${whereClause}${order.length ? ` order by ${order.join(', ')}` : ''} limit ${limit + 1}`, columns: [...used], grouped: false, limit };
  }

  // Grouped, with measures.
  if (!measures.length) fail('group_by needs at least one measure, for example {"fn":"count"}.');
  const groups = groupBy.map(g => {
    const name = typeof g === 'string' ? g : g && g.column;
    const bucket = typeof g === 'object' && g ? g.bucket : null;
    const c = need(name);
    if (bucket != null && !BUCKETS.includes(bucket)) fail(`Unknown bucket "${bucket}". Use one of: ${BUCKETS.join(', ')}.`);
    const alias = take(bucket ? `${c[0]}_${bucket}` : c[0]);
    const expr = bucket ? bucketExpr(c, bucket) : (c[1] === 'ts' ? `${colExpr(c)}::date` : ident(c[0]));
    return { alias, expr };
  });
  const ms = measures.map((m) => {
    if (!m || !FNS.includes(m.fn)) fail(`Each measure needs fn: one of ${FNS.join(', ')}.`);
    let expr, finish = (x) => x;
    if (m.fn === 'count' && !m.column) expr = 'count(*)';
    else {
      const c = need(m.column || fail(`Measure ${m.fn} needs a column.`));
      const e = ident(c[0]);
      if (m.fn === 'count') expr = `count(${e})`;
      else if (m.fn === 'count_distinct') expr = `count(distinct ${e})`;
      else if (m.fn === 'min' || m.fn === 'max') { if (c[1] === 'bool') fail(`${m.fn} does not work on ${c[0]}.`); expr = `${m.fn}(${c[1] === 'ts' ? colExpr(c) : e})`; }
      else {
        if (c[1] !== 'num') fail(`${m.fn} needs a number column; ${c[0]} is ${c[1]}. To count rows where it is true, use {"fn":"count","where":[…]}.`);
        expr = m.fn === 'median' ? `percentile_cont(0.5) within group (order by ${e})` : `${m.fn}(${e})`;
        finish = (x) => `round((${x})::numeric, 2)`;
      }
    }
    const filt = whereSql(cols, m.where, 'measure filters');
    if (filt.length) expr = `${expr} filter (where ${filt.map(w => `(${w})`).join(' and ')})`;
    expr = finish(expr);
    // Unnamed outputs: count, sum_invoice_total… with _2, _3 when the name is taken.
    let auto = m.column ? `${m.fn}_${m.column}` : 'count';
    for (let n = 2; m.as == null && used.has(auto); n++) auto = `${m.column ? `${m.fn}_${m.column}` : 'count'}_${n}`;
    const alias = take(m.as != null ? (isAlias(m.as) ? m.as : fail(`"as" must be lowercase letters, digits or _ (got "${m.as}").`)) : auto);
    return { alias, expr };
  });
  const order = (Array.isArray(spec.order_by) ? spec.order_by : []).slice(0, 3).map(o => {
    const by = o && o.by;
    if (!used.has(by)) fail(`order_by "${by}" is not one of the outputs: ${[...used].join(', ')}.`);
    return `${ident(by)} ${o.dir === 'asc' ? 'asc' : 'desc'} nulls last`;
  });
  if (!order.length) order.push(groups.length ? groups.map(g => ident(g.alias)).join(', ') : '1');
  const limit = Math.min(MAX_GROUP_ROWS, Math.max(1, Math.floor(Number(spec.limit)) || 100));
  const select = [...groups.map(g => `${g.expr} as ${ident(g.alias)}`), ...ms.map(m => `${m.expr} as ${ident(m.alias)}`)];
  const sql = `select ${select.join(', ')} ${from}${whereClause}${groups.length ? ` group by ${groups.map((_, i) => i + 1).join(', ')}` : ''} order by ${order.join(', ')} limit ${limit + 1}`;
  return { sql, columns: [...used], grouped: true, limit };
}

module.exports = { buildQuery, catalogFor, QueryError, MAX_DETAIL_ROWS, MAX_GROUP_ROWS };
