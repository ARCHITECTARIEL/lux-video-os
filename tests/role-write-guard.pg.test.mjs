import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { assertDisposableDatabaseIdentity, validateRoleGuardDatabase } from './helpers/disposable-postgres-test-target.mjs';

const url = process.env.VIDEO_OS_ROLE_GUARD_PG_URL;
const enabled = process.env.VIDEO_OS_ROLE_GUARD_PG_OPT_IN === 'i-understand-this-uses-a-throwaway-db' && Boolean(url);

function psql(script) {
  const env = { ...process.env };
  delete env.PGHOSTADDR;
  delete env.PGSERVICE;
  delete env.PGSERVICEFILE;
  delete env.PGOPTIONS;
  const result = spawnSync('psql', ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-d', url, '-f', '-'], {
    input: script, encoding: 'utf8', env, maxBuffer: 1 << 20,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

test('0014 role CHECK, trigger, privilege setting, and legacy precheck on loopback throwaway PG', {
  skip: enabled ? false : 'explicit opt-in and loopback throwaway URL required',
}, async () => {
  const target = validateRoleGuardDatabase();
  const probe = psql("select json_build_object('database', current_database(), 'role', current_user);");
  assert.equal(probe.status, 0, 'Disposable Postgres identity read failed.');
  assertDisposableDatabaseIdentity(target, JSON.parse(probe.output.trim()));
  const migration = await readFile('drizzle/0014_pre_role_guard.sql', 'utf8');
  const sql = migration.replaceAll('--> statement-breakpoint', '');
  const setup = "BEGIN; CREATE TEMP TABLE users (id text PRIMARY KEY, role text NOT NULL DEFAULT 'customer');";
  const fixture = `${setup}\n${sql}\nINSERT INTO users(id,role) VALUES ('one','customer');`;
  const repository = await readFile('db/repositories.js', 'utf8');
  const repositorySetting = repository.match(/select set_config\('lux\.role_write', 'admin', (true|false)\)/)?.[0];
  assert.equal(repositorySetting, "select set_config('lux.role_write', 'admin', true)", 'execute the repository setting verbatim');
  assert.equal(psql(`${fixture}\nROLLBACK;`).status, 0, 'guard migration must apply to a clean throwaway table');

  for (const statement of [
    "UPDATE users SET role='ceo' WHERE id='one';",
    "INSERT INTO users(id,role) VALUES ('two','workspace');",
    "INSERT INTO users(id,role) VALUES ('two','admin');",
    "INSERT INTO users(id,role) VALUES ('one','customer') ON CONFLICT (id) DO UPDATE SET role='ceo';",
    "COPY users(id,role) FROM STDIN;\ntwo\tceo\n\\.",
    `SELECT set_config('lux.role_write','admin',true); UPDATE users SET role='admin' WHERE id='one';`,
    ...['Admin', 'admin ', 'administrator', ''].map(flag => `SELECT set_config('lux.role_write','${flag}',true); UPDATE users SET role='ceo' WHERE id='one';`),
  ]) {
    assert.notEqual(psql(`${fixture}\n${statement}\nROLLBACK;`).status, 0, statement);
  }
  assert.equal(psql(`${fixture}\n${repositorySetting}; UPDATE users SET role='ceo' WHERE id='one'; ROLLBACK;`).status, 0);
  // One psql process models a reused pooled connection. A session-level setting
  // survives COMMIT and would incorrectly authorize the following UPDATE.
  const pooledSession = `${fixture}\nCOMMIT;\nBEGIN; ${repositorySetting}; COMMIT;\nUPDATE users SET role='ceo' WHERE id='one';`;
  assert.notEqual(psql(pooledSession).status, 0, 'transaction-local privilege must not leak to the next transaction on the same session');
  assert.notEqual(psql(`${setup}\nINSERT INTO users(id,role) VALUES ('legacy','unknown');\n${sql}\nROLLBACK;`).status, 0, 'legacy precheck must abort');
});
