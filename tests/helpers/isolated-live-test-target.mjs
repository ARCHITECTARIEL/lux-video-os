import { readFileSync } from 'node:fs';
import { Pool, neonConfig } from '@neondatabase/serverless';
import { list } from '@vercel/blob';
import ws from 'ws';
import { validateTarget } from '../../tools/check-migrations.mjs';

const verificationTarget = JSON.parse(readFileSync(new URL('../../config/database-target.verification.json', import.meta.url), 'utf8'));
const productionTarget = JSON.parse(readFileSync(new URL('../../config/database-target.production.json', import.meta.url), 'utf8'));
const verificationBlobStore = '8uyr0JDWkUyha8sy';
const optInMessage = 'Use tools/verify-isolated-live.mjs tests with the reviewed disposable database and Blob store.';

function targetError(message) {
  return Object.assign(new Error(message), { code: 'ISOLATED_LIVE_TEST_TARGET_REQUIRED' });
}

export function validateIsolatedLiveTestTarget(env = process.env) {
  if (verificationTarget.isDefault !== false || !verificationTarget.parentBranchId
    || verificationTarget.projectId === productionTarget.projectId
    || !/^mvp_verification_\d{8}$/.test(verificationTarget.database)
    || verificationTarget.hosts.some(host => productionTarget.hosts.includes(host))) {
    throw targetError('The reviewed verification target must be a non-default branch in a separate test project.');
  }

  let connection;
  try {
    connection = validateTarget(env.DATABASE_URL, verificationTarget, 'verification');
    if (env.DATABASE_URL_UNPOOLED) validateTarget(env.DATABASE_URL_UNPOOLED, verificationTarget, 'verification');
  } catch {
    throw targetError('Database credentials must match the reviewed verification host, database and role.');
  }
  if (connection.endpoint !== env.VIDEO_OS_EXPECTED_DB_HOST || connection.database !== env.VIDEO_OS_EXPECTED_DB_NAME) {
    throw targetError('The declared test database host and name must match the reviewed verification target.');
  }

  const token = env.BLOB_READ_WRITE_TOKEN || '';
  const tokenStore = /^vercel_blob_rw_([^_]+)_\S+$/i.exec(token)?.[1];
  if (env.STORAGE_DRIVER !== 'blob' || env.VIDEO_OS_EXPECTED_BLOB_STORE !== verificationBlobStore
    || tokenStore?.toLowerCase() !== verificationBlobStore.toLowerCase()
    || env.VERCEL_BLOB_API_URL || env.NEXT_PUBLIC_VERCEL_BLOB_API_URL
    || env.VERCEL_BLOB_PROXY_THROUGH_ALTERNATIVE_API || env.NEXT_PUBLIC_VERCEL_BLOB_PROXY_THROUGH_ALTERNATIVE_API) {
    throw targetError('Blob credentials must use the reviewed private verification store and the default Blob API.');
  }
  return { ...connection, branch: verificationTarget.branchId, blobStore: verificationBlobStore };
}

export function assertIsolatedLiveDatabaseIdentity(target, identity) {
  if (identity?.database !== target.database || identity.role !== target.role) {
    throw targetError('Connected database identity does not match the reviewed verification target.');
  }
}

export function assertIsolatedLiveBlobScope(target, page) {
  if (!Array.isArray(page?.blobs)) throw targetError('Blob store identity could not be verified.');
  const privateHost = `${target.blobStore.toLowerCase()}.private.blob.vercel-storage.com`;
  for (const blob of page.blobs) {
    let url;
    try { url = new URL(blob.url); } catch { throw targetError('Blob response contains an unverified object URL.'); }
    if (url.protocol !== 'https:' || url.host !== privateHost || url.username || url.password) {
      throw targetError('Blob response is outside the reviewed private verification store.');
    }
  }
}

export function isolatedLiveTestSkip(test, { enabled = true, env = process.env } = {}) {
  if (!enabled || env.VIDEO_OS_ISOLATED_LIVE !== '1') return optInMessage;
  const target = validateIsolatedLiveTestTarget(env);
  test.before(async () => {
    neonConfig.webSocketConstructor = ws;
    const pool = new Pool({ connectionString: env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
    pool.on('error', () => {});
    try {
      const identity = (await pool.query('select current_database() as database, current_user as role')).rows[0];
      assertIsolatedLiveDatabaseIdentity(target, identity);
      const page = await list({ token: env.BLOB_READ_WRITE_TOKEN, limit: 1, abortSignal: AbortSignal.timeout(15_000) });
      assertIsolatedLiveBlobScope(target, page);
    } catch {
      throw targetError('The disposable database and private Blob store could not be verified with read-only checks.');
    } finally {
      await pool.end();
    }
  });
  return false;
}
