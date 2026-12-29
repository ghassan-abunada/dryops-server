// The user-lifecycle routes (/admin/create-user, /admin/users…) can hand out any
// role at any location, so they must stay behind requireStrictAdmin: requireAdmin
// also lets the owner tier through (Project Managers included).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const routes = [...src.matchAll(/^app\.\w+\('(\/admin\/(?:create-user|users)[^']*)',([^\n]*)/gm)];

test('every user-lifecycle route is admin only', () => {
  assert.ok(routes.some((r) => r[1] === '/admin/create-user'), 'create-user route not found');
  for (const [, route, rest] of routes) {
    assert.match(rest, /requireAuth, requireStrictAdmin,/, `${route} must use requireStrictAdmin`);
  }
});
