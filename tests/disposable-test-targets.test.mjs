import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertIsolatedLiveBlobScope, assertIsolatedLiveDatabaseIdentity, isolatedLiveTestSkip, validateIsolatedLiveTestTarget,
} from './helpers/isolated-live-test-target.mjs';
import {
  assertDisposableDatabaseIdentity, isLocalDockerEndpoint, raceTestSkip, validateRaceDatabase, validateRoleGuardDatabase,
} from './helpers/disposable-postgres-test-target.mjs';

const verification = JSON.parse(readFileSync(new URL('../config/database-target.verification.json', import.meta.url), 'utf8'));
const [host, pooler] = verification.hosts;
const { database } = verification;
const [role] = verification.roles;
const store = '8uyr0JDWkUyha8sy';
const isolated = {
  VIDEO_OS_ISOLATED_LIVE: '1',
  DATABASE_URL: `postgresql://${role}:synthetic-password@${pooler}/${database}?sslmode=require`,
  DATABASE_URL_UNPOOLED: `postgresql://${role}:synthetic-password@${host}/${database}?sslmode=require`,
  VIDEO_OS_EXPECTED_DB_HOST: pooler,
  VIDEO_OS_EXPECTED_DB_NAME: database,
  VIDEO_OS_EXPECTED_BLOB_STORE: store,
  BLOB_READ_WRITE_TOKEN: `vercel_blob_rw_${store}_synthetic-value`,
  STORAGE_DRIVER: 'blob',
};
const managedError = { code: 'ISOLATED_LIVE_TEST_TARGET_REQUIRED' };
const localError = { code: 'DISPOSABLE_POSTGRES_TEST_TARGET_REQUIRED' };

test('ambient credentials never enable integration cases or register a preflight', () => {
  const hooks = { before: () => assert.fail('Skip before any network probe') };
  const env = { ...isolated, VIDEO_OS_ISOLATED_LIVE: '' };
  assert.match(isolatedLiveTestSkip(hooks, { env }), /guarded|reviewed disposable/);
  env.VIDEO_OS_ISOLATED_LIVE = '1';
  assert.match(isolatedLiveTestSkip(hooks, { env, enabled: false }), /guarded|reviewed disposable/);
});

test('managed opt-in requires the exact credential and store pair before registering a preflight', () => {
  const mismatches = [
    { DATABASE_URL: isolated.DATABASE_URL.replace(pooler, 'shared.invalid') },
    { DATABASE_URL: isolated.DATABASE_URL.replace(`/${database}`, '/neondb') },
    { DATABASE_URL: isolated.DATABASE_URL.replace(role, 'wrong-role') },
    { DATABASE_URL: isolated.DATABASE_URL + '&host=shared.invalid' },
    { DATABASE_URL_UNPOOLED: isolated.DATABASE_URL_UNPOOLED.replace(host, 'shared.invalid') },
    { VIDEO_OS_EXPECTED_DB_HOST: host },
    { VIDEO_OS_EXPECTED_DB_NAME: 'neondb' },
    { BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_unreviewed_synthetic-value' },
    { VIDEO_OS_EXPECTED_BLOB_STORE: 'unreviewed' },
    { STORAGE_DRIVER: 'fs' },
    { VERCEL_BLOB_API_URL: 'https://wrong-api.invalid' },
    { NEXT_PUBLIC_VERCEL_BLOB_PROXY_THROUGH_ALTERNATIVE_API: 'enabled' },
  ];
  for (const mismatch of mismatches) {
    let registered = false;
    assert.throws(
      () => isolatedLiveTestSkip({ before: () => { registered = true; } }, { env: { ...isolated, ...mismatch } }),
      error => error.code === managedError.code && !/synthetic-password|synthetic-value/.test(error.message),
    );
    assert.equal(registered, false);
  }
  let before;
  assert.equal(isolatedLiveTestSkip({ before: hook => { before = hook; } }, { env: isolated }), false);
  assert.equal(typeof before, 'function');
});

test('read-only preflight rejects an unexpected connected DB identity or a non-private Blob scope', () => {
  const target = validateIsolatedLiveTestTarget(isolated);
  assert.deepEqual({ database: target.database, role: target.role, blobStore: target.blobStore }, { database, role, blobStore: store });
  assert.doesNotThrow(() => assertIsolatedLiveDatabaseIdentity(target, { database, role }));
  assert.throws(() => assertIsolatedLiveDatabaseIdentity(target, { database: 'neondb', role }), managedError);
  assert.throws(() => assertIsolatedLiveDatabaseIdentity(target, { database, role: 'unexpected' }), managedError);
  assert.doesNotThrow(() => assertIsolatedLiveBlobScope(target, { blobs: [] }));
  assert.doesNotThrow(() => assertIsolatedLiveBlobScope(target, { blobs: [{ url: `https://${store}.private.blob.vercel-storage.com/video-os/example` }] }));
  for (const url of [
    `https://${store}.public.blob.vercel-storage.com/value`,
    'https://unreviewed.private.blob.vercel-storage.com/value',
    `https://synthetic-user@${store}.private.blob.vercel-storage.com/value`,
  ]) assert.throws(() => assertIsolatedLiveBlobScope(target, { blobs: [{ url }] }), managedError);
});

const race = {
  VIDEO_OS_PG_RACE_TEST_URL: 'postgresql://race:synthetic-password@localhost:5432/vos_race_test?sslmode=disable',
  VIDEO_OS_PG_RACE_TEST_OPT_IN: 'i-understand-this-drops-the-schema',
  VIDEO_OS_PG_RACE_TEST_WSPROXY: '127.0.0.1:6543',
};

test('loopback races require opt-in, a throwaway database, and a bounded local proxy', () => {
  assert.match(raceTestSkip({ ...race, VIDEO_OS_PG_RACE_TEST_OPT_IN: '' }), /opt-in/);
  const target = validateRaceDatabase(race);
  assert.deepEqual(target, { database: 'vos_race_test', role: 'race', proxy: '127.0.0.1:6543' });
  assert.doesNotThrow(() => assertDisposableDatabaseIdentity(target, { database: 'vos_race_test', role: 'race' }));
  assert.throws(() => assertDisposableDatabaseIdentity(target, { database: 'vos_race_test', role: 'other' }), localError);
  for (const override of [
    { VIDEO_OS_PG_RACE_TEST_URL: race.VIDEO_OS_PG_RACE_TEST_URL.replace('localhost', 'remote.invalid') },
    { VIDEO_OS_PG_RACE_TEST_URL: race.VIDEO_OS_PG_RACE_TEST_URL.replace('vos_race_test', 'postgres') },
    { VIDEO_OS_PG_RACE_TEST_URL: race.VIDEO_OS_PG_RACE_TEST_URL + '&hostaddr=203.0.113.10' },
    { VIDEO_OS_PG_RACE_TEST_URL: race.VIDEO_OS_PG_RACE_TEST_URL + '&sslmode=require' },
    { VIDEO_OS_PG_RACE_TEST_WSPROXY: 'localhost:65536' },
    { VIDEO_OS_PG_RACE_TEST_WSPROXY: 'remote.invalid:5432' },
  ]) assert.throws(() => validateRaceDatabase({ ...race, ...override }), localError);
});

test('role-guard and Docker rehearsals exclude shared or remote targets', () => {
  const guard = {
    VIDEO_OS_ROLE_GUARD_PG_URL: 'postgresql://race:synthetic-password@127.0.0.1/vos_role_guard_test',
    VIDEO_OS_ROLE_GUARD_PG_OPT_IN: 'i-understand-this-uses-a-throwaway-db',
  };
  assert.deepEqual(validateRoleGuardDatabase(guard), { database: 'vos_role_guard_test', role: 'race' });
  assert.throws(() => validateRoleGuardDatabase({ ...guard, VIDEO_OS_ROLE_GUARD_PG_URL: guard.VIDEO_OS_ROLE_GUARD_PG_URL + '?host=remote.invalid' }), localError);
  for (const endpoint of ['unix:///var/run/docker.sock', 'npipe:////./pipe/dockerDesktopLinuxEngine']) assert.equal(isLocalDockerEndpoint(endpoint), true);
  for (const endpoint of ['ssh://user@remote.invalid', 'tcp://remote.invalid:2376', 'npipe:////remote/pipe/docker_engine']) assert.equal(isLocalDockerEndpoint(endpoint), false);
});

test('normal browser tests ignore hosted proof settings and own their loopback fixture', () => {
  const script = "import config from './playwright.config.js'; console.log(JSON.stringify({ use: config.use, server: config.webServer, hasAppStorage: Boolean(process.env.DATABASE_URL || process.env.BLOB_READ_WRITE_TOKEN || process.env.STORAGE_FS_ROOT) }));";
  const run = base => spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true,
    env: {
      ...process.env,
      ...isolated,
      STORAGE_FS_ROOT: 'synthetic-fs-root',
      VIDEO_OS_PROOF_BASE_URL: 'https://private-proof.invalid',
      VIDEO_OS_PROOF_USERNAME: 'synthetic-proof-user',
      VIDEO_OS_PROOF_PASSWORD: 'synthetic-proof-password',
      PLAYWRIGHT_BASE_URL: base,
    },
  });
  for (const [base, port] of [['', 4187], ['http://localhost:4192', 4192]]) {
    const local = run(base);
    assert.equal(local.status, 0, local.stderr);
    const { use, server, hasAppStorage } = JSON.parse(local.stdout);
    assert.equal(use.baseURL, `http://127.0.0.1:${port}`);
    assert.equal(server.url, use.baseURL);
    assert.equal(server.reuseExistingServer, false);
    assert.match(server.command, /tools\/serve-public\.mjs/);
    assert.equal(hasAppStorage, false);
  }
  const remote = run('https://shared.invalid');
  assert.equal(remote.status, 1);
  assert.match(remote.stderr, /local fixture origin/);
  assert.doesNotMatch(remote.stderr, /shared\.invalid|synthetic-proof-password/);
});

test('offline preload clears app credentials while preserving opt-in loopback test settings', () => {
  const keys = ['DATABASE_URL', 'BLOB_READ_WRITE_TOKEN', 'STORAGE_DRIVER', 'STORAGE_FS_ROOT', 'VIDEO_OS_ISOLATED_LIVE', 'HEYGEN_API_KEY', 'VIDEO_OS_PG_RACE_TEST_URL', 'VIDEO_OS_PG_RACE_TEST_OPT_IN'];
  const child = spawnSync(process.execPath, [
    '--import', './tests/helpers/offline-test-environment.mjs',
    '-e', `console.log(JSON.stringify(${JSON.stringify(keys)}.filter(key => key in process.env)))`,
  ], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true,
    env: { ...process.env, ...isolated, ...race, STORAGE_FS_ROOT: 'synthetic-fs-root', HEYGEN_API_KEY: 'synthetic-provider-key' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), ['VIDEO_OS_PG_RACE_TEST_URL', 'VIDEO_OS_PG_RACE_TEST_OPT_IN']);
});
