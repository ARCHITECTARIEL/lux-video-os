const raceOptIn = 'i-understand-this-drops-the-schema';
const raceDatabase = /^(?:race|throwaway|vos_race)[a-z0-9_]*$/;
const roleGuardDatabase = /^(?:throwaway|vos_role_guard)[a-z0-9_]*$/;
const allowedParameters = new Set(['sslmode', 'connect_timeout', 'application_name', 'channel_binding']);

function targetError(message) {
  return Object.assign(new Error(message), { code: 'DISPOSABLE_POSTGRES_TEST_TARGET_REQUIRED' });
}

function validateLoopbackDatabase(value, databasePattern) {
  let url, database, role;
  try {
    url = new URL(value);
    database = decodeURIComponent(url.pathname.slice(1));
    role = decodeURIComponent(url.username);
  } catch {
    throw targetError('A valid local Postgres connection is required.');
  }
  const parameters = [...url.searchParams.keys()];
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || !databasePattern.test(database) || !role || url.hash
    || new Set(parameters).size !== parameters.length || parameters.some(key => !allowedParameters.has(key))) {
    throw targetError('The test requires a loopback database, a disposable database name and no connection overrides.');
  }
  return { database, role };
}

export function raceTestSkip(env = process.env) {
  return (!env.VIDEO_OS_PG_RACE_TEST_URL || env.VIDEO_OS_PG_RACE_TEST_OPT_IN !== raceOptIn)
    && 'A disposable loopback database and explicit race-test opt-in are required.';
}

export function validateRaceDatabase(env = process.env) {
  if (raceTestSkip(env)) throw targetError('Explicit consent to use a disposable race database is required.');
  const connection = validateLoopbackDatabase(env.VIDEO_OS_PG_RACE_TEST_URL, raceDatabase);
  const proxy = env.VIDEO_OS_PG_RACE_TEST_WSPROXY || '';
  if (!/^(?:localhost|127\.0\.0\.1):[1-9]\d{0,4}$/.test(proxy) || Number(proxy.split(':')[1]) > 65535) {
    throw targetError('The race test requires a loopback WebSocket proxy and a valid port.');
  }
  return { ...connection, proxy };
}

export function validateRoleGuardDatabase(env = process.env) {
  if (env.VIDEO_OS_ROLE_GUARD_PG_OPT_IN !== 'i-understand-this-uses-a-throwaway-db') {
    throw targetError('Explicit consent to use a disposable role-guard database is required.');
  }
  return validateLoopbackDatabase(env.VIDEO_OS_ROLE_GUARD_PG_URL, roleGuardDatabase);
}

export function assertDisposableDatabaseIdentity(target, identity) {
  if (identity?.database !== target.database || identity.role !== target.role) {
    throw targetError('The connected database and role do not match the disposable test target.');
  }
}

export async function verifyDisposableDatabaseIdentity(pool, target) {
  const { rows } = await pool.query('select current_database() as database, current_user as role');
  assertDisposableDatabaseIdentity(target, rows[0]);
}
import { spawnSync } from 'node:child_process';


export function isLocalDockerEndpoint(endpoint) {
  return /^(?:unix:\/\/\/\S+|npipe:\/\/\/\/\.\/pipe\/\S+)$/.test(endpoint || '');
}

export function assertLocalDockerTests() {
  if (process.env.DOCKER_HOST && !isLocalDockerEndpoint(process.env.DOCKER_HOST)) {
    throw targetError('The migration test requires a local Docker socket.');
  }
  const result = spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
    encoding: 'utf8', timeout: 5_000, windowsHide: true,
  });
  if (result.status !== 0 || !isLocalDockerEndpoint(result.stdout.trim())) {
    throw targetError('The active Docker context must use a local Docker socket.');
  }
}
