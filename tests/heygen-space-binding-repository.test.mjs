import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { canonicalJsonBytes } from '../lib/heygen-reconciliation-contract.js';
import {
  assertFreshHeygenProviderClaimTx,
  assertHeygenProviderReceiptTx,
  createHeygenSpaceBindingRepository,
  HEYGEN_SPACE_BINDING_VERSION,
  PRODUCTION_BINDING_CONFIRMATION_PHRASE,
  withFreshHeygenSpaceBindingTransaction,
  withHeygenSpaceBindingReceiptTransaction,
} from '../db/heygen-space-binding-repository.js';
import {
  providerAccountBindingPromotions,
  providerAccountBindings,
  providerVerifiedAccountScopes,
  users,
} from '../db/schema.js';

const DIGESTS = Object.freeze({
  credentialKey: '379cce9ec574ca3200393e18b481510e56c3113b8a2175dc2164a8290afbdb80',
  credentialScope: '2'.repeat(64),
  keyId: '3'.repeat(64),
  username: '4'.repeat(64),
  space: '5'.repeat(64),
  preflight: '6'.repeat(64),
  spaceProof: '7'.repeat(64),
  identity: '8'.repeat(64),
  result: '9'.repeat(64),
  database: 'a'.repeat(64),
  canonicalScope: 'c'.repeat(64),
});

const ACCOUNT_ID = 'account-binding-test';
const PRIVATE_EVIDENCE_DIR = process.platform === 'win32'
  ? 'C:\\private\\heygen-space-proof'
  : '/private/heygen-space-proof';
const NOW = '2026-10-01T16:00:00.000Z';

function proof() {
  return Object.freeze({
    version: 'heygen-space-qualification-proof/v1',
    provider: 'heygen',
    providerNativeScopeType: 'space',
    globalAccountIdVerified: false,
    credentialKeyFingerprint: DIGESTS.credentialKey,
    credentialScopeFingerprint: DIGESTS.credentialScope,
    keyIdDigest: DIGESTS.keyId,
    keyCreatedAt: '2026-10-01T14:35:48.000Z',
    usernameDigest: DIGESTS.username,
    providerSpaceFingerprint: DIGESTS.space,
    canonicalScopeKey: DIGESTS.canonicalScope,
    preflightEvidenceSha256: DIGESTS.preflight,
    spaceProofSha256: DIGESTS.spaceProof,
    identityDigest: DIGESTS.identity,
    evidenceRefVersion: 'heygen-space-anchor-evidence/v1',
    probeResultSha256: DIGESTS.result,
    spaceObservedAt: '2026-10-01T15:18:00.000Z',
    qualifiedAt: NOW,
    expiresAt: '2026-10-01T16:01:00.000Z',
    anchorExpiresAt: '2026-10-02T15:18:03.000Z',
  });
}

function tableRows(state, table) {
  if (table === users) return state.users;
  if (table === providerVerifiedAccountScopes) return state.scopes;
  if (table === providerAccountBindings) return state.bindings;
  if (table === providerAccountBindingPromotions) return state.promotions;
  throw new Error('unexpected table');
}

function cloneState(state) {
  return {
    users: state.users.map(row => ({ ...row })),
    scopes: state.scopes.map(row => ({ ...row })),
    bindings: state.bindings.map(row => ({ ...row })),
    promotions: state.promotions.map(row => ({ ...row })),
    sequence: state.sequence,
  };
}

function createExecutor(initial = {}) {
  const state = {
    users: initial.users || [{ id: ACCOUNT_ID }],
    scopes: initial.scopes || [],
    bindings: initial.bindings || [],
    promotions: initial.promotions || [],
    sequence: 0,
  };
  const operations = [];

  function buildTransaction(draft) {
    return {
      select() {
        return {
          from(table) {
            operations.push(`select:${tableRows(draft, table) === draft.users ? 'users'
              : tableRows(draft, table) === draft.scopes ? 'scopes'
                : tableRows(draft, table) === draft.bindings ? 'bindings' : 'promotions'}`);
            const rows = tableRows(draft, table);
            const query = {
              where() { return query; },
              limit: async count => rows.slice(0, count),
              then(resolve, reject) { return Promise.resolve(rows.slice()).then(resolve, reject); },
            };
            return query;
          },
        };
      },
      insert(table) {
        return {
          values(values) {
            let ignoreConflict = false;
            const statement = {
              onConflictDoNothing() { ignoreConflict = true; return statement; },
              async returning() {
                const rows = tableRows(draft, table);
                let conflict = false;
                if (table === providerVerifiedAccountScopes) {
                  conflict = rows.some(row => row.provider === values.provider
                    && row.providerAccountFingerprint === values.providerAccountFingerprint);
                } else if (table === providerAccountBindings) {
                  conflict = rows.some(row => row.applicationAccountId === values.applicationAccountId
                    && row.provider === values.provider && row.environment === values.environment
                    && row.projectId === values.projectId
                    && row.databaseBindingSha256 === values.databaseBindingSha256
                    && row.lifecycleState === 'active');
                }
                if (conflict && ignoreConflict) return [];
                if (conflict) throw new Error('unique conflict');
                draft.sequence += 1;
                const now = new Date(NOW);
                const row = {
                  id: `00000000-0000-4000-8000-${String(draft.sequence).padStart(12, '0')}`,
                  ...values,
                  ...(table === providerAccountBindings ? {
                    lifecycleState: values.lifecycleState || 'active',
                    revokedAt: values.revokedAt || null,
                    createdAt: values.createdAt || now,
                    updatedAt: values.updatedAt || now,
                  } : {}),
                  ...(table === providerAccountBindingPromotions ? {
                    revokedAt: values.revokedAt || null,
                  } : {}),
                };
                rows.push(row);
                operations.push(`insert:${table === providerVerifiedAccountScopes ? 'scope'
                  : table === providerAccountBindings ? 'binding' : 'promotion'}`);
                return [row];
              },
            };
            return statement;
          },
        };
      },
    };
  }

  return {
    state,
    operations,
    async transaction(callback) {
      operations.push('transaction');
      const draft = cloneState(state);
      try {
        const result = await callback(buildTransaction(draft));
        Object.assign(state, draft);
        operations.push('commit');
        return result;
      } catch (error) {
        operations.push('rollback');
        throw error;
      }
    },
  };
}

function fixture(options = {}) {
  const events = [];
  const executor = options.executor || createExecutor();
  const env = options.env || {
    VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'verification',
    DATABASE_URL: 'postgresql://user:secret@verification.example.test/database?sslmode=require',
    HEYGEN_API_KEY: 'secret-test-key',
  };
  const verifiedProof = options.proof || proof();
  const proofBrand = new WeakSet([verifiedProof]);
  const clock = options.now || (() => new Date(NOW));
  const repository = createHeygenSpaceBindingRepository({
    env: () => env,
    now: clock,
    executor,
    targetPreflight: options.targetPreflight || (async () => {
      events.push('target-preflight');
      return Object.freeze({
        environment: 'verification',
        projectId: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
        databaseBindingSha256: DIGESTS.database,
        databaseUrl: env.DATABASE_URL,
        unpooledUrl: null,
      });
    }),
    loadVerifiedHeygenSpaceAnchor: async ({ privateEvidenceDirectory }) => {
      events.push(`private-anchor:${privateEvidenceDirectory}`);
      return Object.freeze({ kind: 'private-anchor', credentialKeyFingerprint: DIGESTS.credentialKey });
    },
    loadPinnedHeygenSpaceAnchorProjection: async () => {
      events.push('public-anchor');
      return Object.freeze({ kind: 'public-anchor', credentialKeyFingerprint: DIGESTS.credentialKey });
    },
    qualifyHeygenCredential: async ({ apiKey }) => {
      events.push(`qualify:${apiKey === env.HEYGEN_API_KEY}`);
      if (options.onQualify) options.onQualify(env);
      return Object.freeze({ kind: 'qualification' });
    },
    validateFreshHeygenQualification: () => {
      events.push('join-proof');
      return verifiedProof;
    },
    assertFreshHeygenSpaceProof: candidate => {
      events.push('assert-proof');
      if (!proofBrand.has(candidate) || Date.parse(candidate.expiresAt) < clock().getTime()) {
        throw Object.assign(new Error('stale proof'), { code: 'HEYGEN_SPACE_PROOF_STALE' });
      }
      return candidate;
    },
    assertFreshHeygenBootstrapProof: candidate => {
      events.push('assert-bootstrap-proof');
      if (!proofBrand.has(candidate) || Date.parse(candidate.expiresAt) < clock().getTime()) {
        throw Object.assign(new Error('stale proof'), { code: 'HEYGEN_SPACE_PROOF_STALE' });
      }
      return candidate;
    },
    acquireProviderLifecycleLock: async () => {
      events.push('account-lock');
      executor.operations.push('account-lock');
    },
    loadPinnedHeygenSpaceMarkerManifest: async () => null,
    ...(options.markerDependencies || {}),
  });
  return { repository, executor, env, events, verifiedProof };
}

test('bootstrap creates exactly one immutable scope, binding, and verified promotion and is idempotent', async () => {
  const { repository, executor, events } = fixture();
  const first = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  const second = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });

  assert.equal(first.version, HEYGEN_SPACE_BINDING_VERSION);
  assert.equal(second.bindingId, first.bindingId);
  assert.equal(executor.state.scopes.length, 1);
  assert.equal(executor.state.bindings.length, 1);
  assert.equal(executor.state.promotions.length, 1);
  assert.equal(executor.state.scopes[0].providerAccountFingerprint, DIGESTS.space);
  assert.equal(executor.state.scopes[0].canonicalScopeKey, DIGESTS.canonicalScope);
  assert.equal(executor.state.scopes[0].evidenceDigest, DIGESTS.spaceProof);
  assert.equal(executor.state.bindings[0].credentialEvidenceDigest, DIGESTS.preflight);
  assert.equal(executor.state.promotions[0].evidenceDigest, DIGESTS.identity);
  assert.equal(executor.state.promotions[0].observedAt.toISOString(), proof().spaceObservedAt);
  assert.deepEqual(events.slice(0, 5), [
    'target-preflight',
    `private-anchor:${PRIVATE_EVIDENCE_DIR}`,
    'qualify:true',
    'join-proof',
    'assert-bootstrap-proof',
  ]);
  const firstTransaction = executor.operations.indexOf('transaction');
  assert.equal(executor.operations[firstTransaction + 1], 'account-lock');
  assert.equal(executor.operations[firstTransaction + 2], 'select:users');
});

test('fresh resolver joins live qualification to exact persisted graph and returns only branded authority', async () => {
  const { repository } = fixture();
  await repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR });
  const binding = await repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID });
  assert.equal(repository.assertFreshHeygenSpaceBinding(binding), binding);
  assert.throws(
    () => repository.assertFreshHeygenSpaceBinding(JSON.parse(JSON.stringify(binding))),
    error => error.code === 'HEYGEN_SPACE_BINDING_UNVERIFIED',
  );
  const status = repository.safeHeygenSpaceBindingStatus(binding);
  assert.equal(status.verified, true);
  assert.equal(status.runtimeActivation, false);
  assert.equal(status.globalAccountIdVerified, false);
  assert.equal(status.providerSpaceFingerprint, DIGESTS.space);
  assert.equal(Object.hasOwn(status, 'applicationAccountId'), false);
  assert.equal(Object.hasOwn(status, 'bindingId'), false);
  assert.equal(JSON.stringify(status).includes(ACCOUNT_ID), false);
});

test('claim transaction stays on the executor captured by the branded binding', async () => {
  const intendedExecutor = createExecutor();
  const unrelatedCachedExecutor = createExecutor();
  const { repository } = fixture({ executor: intendedExecutor });
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  const before = intendedExecutor.operations.length;
  const value = await withFreshHeygenSpaceBindingTransaction({ accountId: ACCOUNT_ID, providerBinding: binding }, async tx => {
    assert.equal(assertFreshHeygenProviderClaimTx(tx, { accountId: ACCOUNT_ID, providerBinding: binding }), binding);
    return 'claimed';
  });
  assert.equal(value, 'claimed');
  assert.equal(intendedExecutor.operations[before], 'transaction');
  assert.equal(intendedExecutor.operations[before + 1], 'account-lock');
  assert.equal(unrelatedCachedExecutor.operations.length, 0);
  await assert.rejects(
    withFreshHeygenSpaceBindingTransaction({ accountId: ACCOUNT_ID, providerBinding: { ...binding } }, async () => {}),
    error => error.code === 'HEYGEN_SPACE_BINDING_UNVERIFIED',
  );
  await assert.rejects(
    withFreshHeygenSpaceBindingTransaction({ accountId: 'different-account', providerBinding: binding }, async () => {}),
    error => error.code === 'HEYGEN_SPACE_BINDING_ACCOUNT_MISMATCH',
  );
});

test('returned binding rejects clock rollback and the exact expiry boundary', async () => {
  let current = new Date(NOW);
  const { repository } = fixture({ now: () => current });
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  current = new Date('2026-10-01T15:59:59.999Z');
  assert.throws(
    () => repository.assertFreshHeygenSpaceBinding(binding),
    error => error.code === 'HEYGEN_SPACE_BINDING_STALE',
  );
  current = new Date('2026-10-01T16:01:00.000Z');
  assert.throws(
    () => repository.assertFreshHeygenSpaceBinding(binding),
    error => error.code === 'HEYGEN_SPACE_BINDING_STALE',
  );
});

test('receipt transaction preserves accepted evidence after claim freshness or key expires', async () => {
  let current = new Date(NOW);
  const { repository, env, executor } = fixture({ now: () => current });
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  current = new Date(binding.expiresAt);
  env.HEYGEN_API_KEY = 'rotated-after-provider-response';
  assert.throws(() => repository.assertFreshHeygenSpaceBinding(binding), error => (
    ['HEYGEN_SPACE_BINDING_STALE', 'HEYGEN_BINDING_INPUT_DRIFT'].includes(error.code)
  ));
  const before = executor.operations.length;
  const saved = await withHeygenSpaceBindingReceiptTransaction({ accountId: ACCOUNT_ID, providerBinding: binding }, async tx => {
    assert.equal(assertHeygenProviderReceiptTx(tx, { accountId: ACCOUNT_ID, providerBinding: binding }), binding);
    return 'receipt-saved';
  });
  assert.equal(saved, 'receipt-saved');
  assert.equal(executor.operations[before], 'transaction');
  assert.equal(executor.operations[before + 1], 'account-lock');
});

test('returned binding expires at the anchor boundary even when qualification lasts longer', async () => {
  let current = new Date(NOW);
  const shortAnchorProof = Object.freeze({ ...proof(), anchorExpiresAt: '2026-10-01T16:00:30.000Z' });
  const { repository } = fixture({ proof: shortAnchorProof, now: () => current });
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  assert.equal(binding.expiresAt, shortAnchorProof.anchorExpiresAt);
  current = new Date(shortAnchorProof.anchorExpiresAt);
  assert.throws(
    () => repository.assertFreshHeygenSpaceBinding(binding),
    error => error.code === 'HEYGEN_SPACE_BINDING_STALE',
  );
});

test('production environment without the explicit confirmation fails before target files, provider access, or a transaction', async () => {
  const executor = createExecutor();
  let fileAccesses = 0;
  let providerCalls = 0;
  const repository = createHeygenSpaceBindingRepository({
    env: () => ({
      VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'production',
      // Deliberately no VIDEO_OS_PRODUCTION_BINDING_CONFIRMED -- requesting
      // the environment string alone must never be enough.
      DATABASE_URL: 'postgresql://do-not-use',
      HEYGEN_API_KEY: 'do-not-use',
    }),
    executor,
    lstat: async () => { fileAccesses += 1; throw new Error('must not run'); },
    qualifyHeygenCredential: async () => { providerCalls += 1; throw new Error('must not run'); },
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'PRODUCTION_BINDING_NOT_EXPLICITLY_CONFIRMED',
  );
  assert.equal(fileAccesses, 0);
  assert.equal(providerCalls, 0);
  assert.equal(executor.operations.length, 0);
});

test('production environment with the wrong confirmation value still fails before any access', async () => {
  const executor = createExecutor();
  let fileAccesses = 0;
  const repository = createHeygenSpaceBindingRepository({
    env: () => ({
      VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'production',
      VIDEO_OS_PRODUCTION_BINDING_CONFIRMED: 'yes', // not the exact pinned phrase
      DATABASE_URL: 'postgresql://do-not-use',
      HEYGEN_API_KEY: 'do-not-use',
    }),
    executor,
    lstat: async () => { fileAccesses += 1; throw new Error('must not run'); },
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'PRODUCTION_BINDING_NOT_EXPLICITLY_CONFIRMED',
  );
  assert.equal(fileAccesses, 0);
  assert.equal(executor.operations.length, 0);
});

test('a running Vercel production runtime rejects a conflicting environment before any access', async () => {
  const executor = createExecutor();
  const repository = createHeygenSpaceBindingRepository({
    env: () => ({
      VERCEL_ENV: 'production',
      VERCEL_PROJECT_ID: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
      VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'verification',
      DATABASE_URL: 'postgresql://do-not-use',
      HEYGEN_API_KEY: 'do-not-use',
    }),
    executor,
    lstat: async () => { throw new Error('must not run'); },
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'CANONICAL_TARGET_UNVERIFIED',
  );
  assert.equal(executor.operations.length, 0);
});

test('deployed production resolution requires exact application project before any access', async () => {
  for (const projectId of [undefined, '', ' prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW', 'prj_other']) {
    const executor = createExecutor();
    let fileAccesses = 0;
    const repository = createHeygenSpaceBindingRepository({
      env: () => ({ VERCEL_ENV: 'production', VERCEL_PROJECT_ID: projectId,
        DATABASE_URL: 'postgresql://do-not-use', HEYGEN_API_KEY: 'do-not-use' }),
      executor,
      lstat: async () => { fileAccesses += 1; throw new Error('must not run'); },
    });
    await assert.rejects(repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
      error => error.code === 'CANONICAL_TARGET_UNVERIFIED');
    assert.equal(fileAccesses, 0);
    assert.equal(executor.operations.length, 0);
  }
});

test('deployed production bootstrap remains forbidden with exact project and confirmation', async () => {
  const executor = createExecutor();
  let fileAccesses = 0;
  const repository = createHeygenSpaceBindingRepository({
    env: () => ({ VERCEL_ENV: 'production', VERCEL_PROJECT_ID: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
      VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'production',
      VIDEO_OS_PRODUCTION_BINDING_CONFIRMED: PRODUCTION_BINDING_CONFIRMATION_PHRASE,
      DATABASE_URL: 'postgresql://do-not-use', HEYGEN_API_KEY: 'do-not-use' }),
    executor,
    lstat: async () => { fileAccesses += 1; throw new Error('must not run'); },
  });
  await assert.rejects(repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR }), error => error.code === 'CANONICAL_TARGET_UNVERIFIED');
  assert.equal(fileAccesses, 0);
  assert.equal(executor.operations.length, 0);
});

test('missing verification selector fails closed before provider or database access', async () => {
  const executor = createExecutor();
  let providerCalls = 0;
  const repository = createHeygenSpaceBindingRepository({
    env: () => ({ DATABASE_URL: 'postgresql://do-not-use', HEYGEN_API_KEY: 'do-not-use' }),
    executor,
    qualifyHeygenCredential: async () => { providerCalls += 1; throw new Error('must not run'); },
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_BINDING_ENVIRONMENT_UNSUPPORTED',
  );
  assert.equal(providerCalls, 0);
  assert.equal(executor.operations.length, 0);
});

test('target preflight failure occurs before anchor loading, qualification, or database transaction', async () => {
  const executor = createExecutor();
  const { repository, events } = fixture({
    executor,
    targetPreflight: async () => {
      events?.push('target-failed');
      throw Object.assign(new Error('target held'), { code: 'DATABASE_PREFLIGHT_FAILED' });
    },
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'DATABASE_PREFLIGHT_FAILED',
  );
  assert.equal(events.some(event => event.startsWith('qualify:')), false);
  assert.equal(executor.operations.length, 0);
});

test('missing application account is checked after the account lock and rolls back all rows', async () => {
  const executor = createExecutor({ users: [] });
  const { repository } = fixture({ executor });
  await assert.rejects(
    repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR }),
    error => error.code === 'APPLICATION_ACCOUNT_NOT_FOUND',
  );
  const transaction = executor.operations.indexOf('transaction');
  assert.equal(executor.operations[transaction + 1], 'account-lock');
  assert.equal(executor.operations[transaction + 2], 'select:users');
  assert.equal(executor.operations.at(-1), 'rollback');
  assert.equal(executor.state.scopes.length, 0);
  assert.equal(executor.state.bindings.length, 0);
  assert.equal(executor.state.promotions.length, 0);
});

test('credential drift after qualification fails before the database transaction', async () => {
  const executor = createExecutor();
  const { repository } = fixture({
    executor,
    onQualify(env) { env.HEYGEN_API_KEY = 'rotated-test-key'; },
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_BINDING_INPUT_DRIFT',
  );
  assert.equal(executor.operations.length, 0);
});

test('credential drift after claim resolution invalidates the HTTP-boundary assertion', async () => {
  const { repository, env, executor } = fixture();
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  env.HEYGEN_API_KEY = 'rotated-after-resolution';
  assert.throws(
    () => repository.assertFreshHeygenSpaceBinding(binding),
    error => error.code === 'HEYGEN_BINDING_INPUT_DRIFT',
  );
  const before = executor.operations.length;
  await assert.rejects(
    withFreshHeygenSpaceBindingTransaction({ accountId: ACCOUNT_ID, providerBinding: binding }, async () => {}),
    error => error.code === 'HEYGEN_BINDING_INPUT_DRIFT',
  );
  assert.equal(executor.operations.length, before);
});

test('credential mismatch with pinned anchor fails before any provider request', async () => {
  const executor = createExecutor();
  let providerCalls = 0;
  const env = {
    VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'verification',
    DATABASE_URL: 'postgresql://user:secret@verification.example.test/database?sslmode=require',
    HEYGEN_API_KEY: 'different-key',
  };
  const repository = createHeygenSpaceBindingRepository({
    env: () => env,
    now: () => new Date(NOW),
    executor,
    targetPreflight: async () => ({
      environment: 'verification',
      projectId: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
      databaseBindingSha256: DIGESTS.database,
      databaseUrl: env.DATABASE_URL,
      unpooledUrl: null,
    }),
    loadPinnedHeygenSpaceAnchorProjection: async () => ({ credentialKeyFingerprint: DIGESTS.credentialKey }),
    loadPinnedHeygenSpaceMarkerManifest: async () => null,
    qualifyHeygenCredential: async () => { providerCalls += 1; throw new Error('must not run'); },
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_CREDENTIAL_ANCHOR_MISMATCH',
  );
  assert.equal(providerCalls, 0);
  assert.equal(executor.operations.length, 0);
});

test('resolver rejects persisted scope evidence drift without changing rows', async () => {
  const { repository, executor } = fixture();
  await repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR });
  executor.state.scopes[0].evidenceDigest = 'f'.repeat(64);
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_SPACE_SCOPE_CONFLICT',
  );
  assert.equal(executor.state.scopes[0].evidenceDigest, 'f'.repeat(64));
  assert.equal(executor.operations.at(-1), 'rollback');
});

test('resolver rejects a promotion that rewrites the original provider observation time', async () => {
  const { repository, executor } = fixture();
  await repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR });
  executor.state.promotions[0].observedAt = new Date('2026-10-01T15:19:00.000Z');
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_SPACE_PROMOTION_CONFLICT',
  );
  assert.equal(executor.state.promotions[0].observedAt.toISOString(), '2026-10-01T15:19:00.000Z');
  assert.equal(executor.operations.at(-1), 'rollback');
});

test('revoked bindings and promotions cannot be revived by the fresh resolver', async () => {
  for (const revoke of ['binding', 'promotion']) {
    const { repository, executor } = fixture();
    await repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR });
    if (revoke === 'binding') {
      executor.state.bindings[0].lifecycleState = 'revoked';
      executor.state.bindings[0].revokedAt = new Date(NOW);
    } else {
      executor.state.promotions[0].state = 'revoked';
      executor.state.promotions[0].revokedAt = new Date(NOW);
    }
    const before = JSON.stringify(executor.state);
    await assert.rejects(
      repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
      error => ['HEYGEN_SPACE_BINDING_CONFLICT', 'HEYGEN_SPACE_BINDING_NOT_ACTIVE', 'HEYGEN_SPACE_PROMOTION_CONFLICT'].includes(error.code),
    );
    assert.equal(JSON.stringify(executor.state), before);
    assert.equal(executor.operations.at(-1), 'rollback');
  }
});

test('multiple promotion history fails closed without selecting or writing a replacement', async () => {
  const { repository, executor } = fixture();
  await repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR });
  executor.state.promotions.push({
    ...executor.state.promotions[0],
    id: '00000000-0000-4000-8000-999999999999',
    state: 'revoked',
    revokedAt: new Date(NOW),
  });
  const before = JSON.stringify(executor.state);
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_SPACE_PROMOTION_CONFLICT',
  );
  assert.equal(JSON.stringify(executor.state), before);
  assert.equal(executor.operations.at(-1), 'rollback');
});

test('per-call inputs reject caller-supplied targets, digests, actors, and raw bindings', async () => {
  const { repository, executor } = fixture();
  for (const extra of ['target', 'databaseBindingSha256', 'actor', 'providerBinding']) {
    await assert.rejects(
      repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID, [extra]: 'untrusted' }),
      error => error.code === 'INVALID_HEYGEN_SPACE_BINDING_INPUT',
    );
  }
  assert.equal(executor.operations.length, 0);
});

test('default target preflight validates pinned URL and schema before provider access', async () => {
  const executor = createExecutor();
  const order = [];
  const env = {
    VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'verification',
    DATABASE_URL: 'postgresql://user:secret@verification.example.test/database?sslmode=require',
    DATABASE_URL_UNPOOLED: 'postgresql://user:secret@verification-direct.example.test/database?sslmode=require',
    HEYGEN_API_KEY: 'secret-test-key',
  };
  const target = {
    version: 1,
    environment: 'verification',
    projectId: 'dawn-scene-51988854',
    branchId: 'br-wandering-violet-ai1egt3g',
    parentBranchId: 'br-young-base-ai9mgkgd',
    isDefault: false,
    hosts: [
      'ep-lingering-fire-aitvfm3y.c-4.us-east-1.aws.neon.tech',
      'ep-lingering-fire-aitvfm3y-pooler.c-4.us-east-1.aws.neon.tech',
    ],
    database: 'mvp_verification_20260930',
    roles: ['neondb_owner'],
    port: 5432,
    schemaLock: 'database-schema.lock.json',
  };
  const verifiedProof = proof();
  const repository = createHeygenSpaceBindingRepository({
    env: () => env,
    now: () => new Date(NOW),
    executor,
    lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
    loadTargetManifest: async () => {
      order.push('load-target');
      return {
        target,
        targetManifestSha256: 'b443ea305508910ddae9cee231d056be35e7511ab96e212c66b6770d09090fa9',
        targetManifestBinding: 'verification-manifest',
      };
    },
    loadSchemaLock: async () => {
      order.push('load-schema-lock');
      return { schemaLock: {}, schemaLockSha256: 'b'.repeat(64), schemaLockBinding: 'verification-schema-lock' };
    },
    validateTarget: url => {
      order.push(`validate-url:${url.includes('direct') ? 'unpooled' : 'canonical'}`);
      return { endpoint: 'verified', port: 5432, database: 'database', role: 'user', environment: 'verification' };
    },
    checkDatabaseMigrations: async () => {
      order.push('check-schema');
      return {
        verified: true,
        scope: 'live-database',
        journalVerified: true,
        environment: 'verification',
        targetManifestSha256: 'b443ea305508910ddae9cee231d056be35e7511ab96e212c66b6770d09090fa9',
      };
    },
    databaseBindingSha256: () => DIGESTS.database,
    loadVerifiedHeygenSpaceAnchor: async () => Object.freeze({ credentialKeyFingerprint: DIGESTS.credentialKey }),
    loadPinnedHeygenSpaceMarkerManifest: async () => null,
    loadPinnedHeygenSpaceAnchorProjection: async () => {
      order.push('load-anchor');
      return Object.freeze({ credentialKeyFingerprint: DIGESTS.credentialKey });
    },
    qualifyHeygenCredential: async () => {
      order.push('qualify');
      return Object.freeze({});
    },
    validateFreshHeygenQualification: () => verifiedProof,
    assertFreshHeygenSpaceProof: () => verifiedProof,
    assertFreshHeygenBootstrapProof: () => verifiedProof,
    acquireProviderLifecycleLock: async () => executor.operations.push('account-lock'),
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_SPACE_BINDING_NOT_ACTIVE',
  );
  assert.deepEqual(order.slice(0, 7), [
    'load-target',
    'validate-url:canonical',
    'validate-url:unpooled',
    'load-schema-lock',
    'check-schema',
    'load-anchor',
    'qualify',
  ]);
});

test('default target preflight validates the pinned production target only with explicit confirmation, same pipeline as verification', async () => {
  const executor = createExecutor();
  const order = [];
  const env = {
    VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'production',
    VIDEO_OS_PRODUCTION_BINDING_CONFIRMED: PRODUCTION_BINDING_CONFIRMATION_PHRASE,
    DATABASE_URL: 'postgresql://user:secret@production.example.test/database?sslmode=require',
    HEYGEN_API_KEY: 'secret-test-key',
  };
  // Exact real content of config/database-target.production.json -- the
  // pinned hash this test must satisfy is computed from this file, so a
  // realistic fixture (not an arbitrary one) is required for this to pass.
  const target = {
    version: 1,
    environment: 'production',
    projectId: 'still-voice-83326863',
    branchId: 'br-broad-sunset-awrsmiwa',
    isDefault: true,
    hosts: [
      'ep-autumn-morning-awa4hmb6.c-12.us-east-1.aws.neon.tech',
      'ep-autumn-morning-awa4hmb6-pooler.c-12.us-east-1.aws.neon.tech',
    ],
    database: 'neondb',
    roles: ['neondb_owner'],
    port: 5432,
    schemaLock: 'database-schema.lock.json',
    note: 'Owner-designated production target. Populated from independent Neon control-plane metadata and the redacted canonical-variable provenance audit; contains no credential.',
  };
  const verifiedProof = proof();
  const repository = createHeygenSpaceBindingRepository({
    env: () => env,
    now: () => new Date(NOW),
    executor,
    lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
    loadTargetManifest: async () => {
      order.push('load-target');
      return { target, targetManifestSha256: 'c'.repeat(64), targetManifestBinding: 'canonical-repository-manifest' };
    },
    loadSchemaLock: async () => {
      order.push('load-schema-lock');
      return { schemaLock: {}, schemaLockSha256: 'd'.repeat(64), schemaLockBinding: 'canonical-repository-schema-lock' };
    },
    validateTarget: url => {
      order.push(`validate-url:${url.includes('verification') ? 'unexpected' : 'canonical'}`);
      return { endpoint: 'verified', port: 5432, database: 'neondb', role: 'neondb_owner', environment: 'production' };
    },
    checkDatabaseMigrations: async () => {
      order.push('check-schema');
      return { verified: true, scope: 'live-database', journalVerified: true, environment: 'production', targetManifestSha256: 'c'.repeat(64) };
    },
    databaseBindingSha256: input => { assert.equal(input.environment, 'production'); return DIGESTS.database; },
    loadPinnedHeygenSpaceAnchorProjection: async () => {
      order.push('load-anchor');
      return Object.freeze({ credentialKeyFingerprint: DIGESTS.credentialKey });
    },
    qualifyHeygenCredential: async () => { order.push('qualify'); return Object.freeze({}); },
    validateFreshHeygenQualification: () => verifiedProof,
    assertFreshHeygenSpaceProof: () => verifiedProof,
    loadPinnedHeygenSpaceMarkerManifest: async () => null,
    acquireProviderLifecycleLock: async () => executor.operations.push('account-lock'),
  });
  await assert.rejects(
    repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_SPACE_BINDING_NOT_ACTIVE',
  );
  assert.deepEqual(order.slice(0, 5), ['load-target', 'validate-url:canonical', 'load-schema-lock', 'check-schema', 'load-anchor']);

  order.length = 0;
  env.VERCEL_ENV = 'production';
  env.VERCEL_PROJECT_ID = 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW';
  delete env.VIDEO_OS_SPACE_BINDING_ENVIRONMENT;
  delete env.VIDEO_OS_PRODUCTION_BINDING_CONFIRMED;
  const before = executor.operations.length;
  await assert.rejects(repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    error => error.code === 'HEYGEN_SPACE_BINDING_NOT_ACTIVE');
  assert.deepEqual(order.slice(0, 5), ['load-target', 'validate-url:canonical', 'load-schema-lock', 'check-schema', 'load-anchor']);
  assert.equal(executor.operations.slice(before).some(operation => /^(insert|update|delete):/.test(operation)), false);
});

test('bootstrap succeeds end to end for the confirmed production environment and yields a production-tagged binding', async () => {
  const { repository, executor } = fixture({
    env: {
      VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'production',
      VIDEO_OS_PRODUCTION_BINDING_CONFIRMED: PRODUCTION_BINDING_CONFIRMATION_PHRASE,
      DATABASE_URL: 'postgresql://user:secret@production.example.test/database?sslmode=require',
      HEYGEN_API_KEY: 'secret-test-key',
    },
    targetPreflight: async () => Object.freeze({
      environment: 'production',
      projectId: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
      databaseBindingSha256: DIGESTS.database,
      databaseUrl: 'postgresql://user:secret@production.example.test/database?sslmode=require',
      unpooledUrl: null,
    }),
  });
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  assert.equal(binding.environment, 'production');
  assert.equal(executor.state.bindings[0].environment, 'production');
  const status = repository.safeHeygenSpaceBindingStatus(binding);
  assert.equal(status.environment, 'production');
  assert.equal(status.runtimeActivation, false);
  assert.equal(repository.assertFreshHeygenSpaceBinding(binding), binding);
});

test('legacy static mode resolves an existing binding without provisioning or operator confirmation', async () => {
  const env = {
    VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'production',
    VIDEO_OS_PRODUCTION_BINDING_CONFIRMED: PRODUCTION_BINDING_CONFIRMATION_PHRASE,
    DATABASE_URL: 'postgresql://user:secret@production.example.test/database?sslmode=require',
    HEYGEN_API_KEY: 'secret-test-key',
  };
  const { repository, executor } = fixture({
    env,
    markerDependencies: { loadPinnedHeygenSpaceMarkerManifest: async () => null },
    targetPreflight: async (_env, _dependencies, operation) => {
      assert.equal(operation, env.VERCEL_ENV === 'production' ? 'resolve' : 'bootstrap');
      return Object.freeze({
        environment: 'production',
        projectId: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
        databaseBindingSha256: DIGESTS.database,
        databaseUrl: env.DATABASE_URL,
        unpooledUrl: null,
      });
    },
  });
  await repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR });
  const before = executor.operations.length;
  env.VERCEL_ENV = 'production';
  env.VERCEL_PROJECT_ID = 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW';
  delete env.VIDEO_OS_SPACE_BINDING_ENVIRONMENT;
  delete env.VIDEO_OS_PRODUCTION_BINDING_CONFIRMED;
  const binding = await repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID });
  assert.equal(binding.environment, 'production');
  assert.equal(repository.assertFreshHeygenSpaceBinding(binding), binding);
  assert.equal(executor.operations.slice(before).some(operation => /^(insert|update|delete):/.test(operation)), false);
  env.VERCEL_PROJECT_ID = 'prj_wrong';
  assert.throws(() => repository.assertFreshHeygenSpaceBinding(binding),
    error => error.code === 'CANONICAL_TARGET_UNVERIFIED');
});

test('deployed marker mode resolves the existing production graph read-only and rejects secret drift', async () => {
  const executor = createExecutor();
  const databaseUrl = 'postgresql://user:secret@production.example.test/database?sslmode=require';
  const targetPreflight = async () => Object.freeze({
    environment: 'production', projectId: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
    databaseBindingSha256: DIGESTS.database, databaseUrl, unpooledUrl: null,
  });
  const bootstrap = fixture({ executor, targetPreflight, env: {
    VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'production',
    VIDEO_OS_PRODUCTION_BINDING_CONFIRMED: PRODUCTION_BINDING_CONFIRMATION_PHRASE,
    DATABASE_URL: databaseUrl, HEYGEN_API_KEY: 'secret-test-key',
  } });
  await bootstrap.repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR });
  const origin = proof();
  const refreshedProof = Object.freeze({ ...origin,
    originSpaceObservedAt: origin.spaceObservedAt,
    spaceObservedAt: '2026-10-01T16:00:00.500Z',
    anchorExpiresAt: '2026-10-01T16:01:00.500Z',
    freshnessEvidenceSha256: 'b'.repeat(64),
  });
  const env = { VERCEL_ENV: 'production', VERCEL_PROJECT_ID: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
    DATABASE_URL: databaseUrl, HEYGEN_API_KEY: 'secret-test-key', HEYGEN_SPACE_MARKER_ASSET_ID: 'synthetic-marker-id' };
  const calls = [];
  const marker = fixture({ executor, env, proof: refreshedProof, targetPreflight, markerDependencies: {
    loadPinnedHeygenSpaceMarkerManifest: async () => { calls.push('manifest'); return { marker: true }; },
    loadPinnedHeygenSpaceAnchorIdentity: async () => { calls.push('identity'); return { credentialKeyFingerprint: DIGESTS.credentialKey }; },
    loadPinnedHeygenSpaceAnchorProjection: async () => { throw new Error('expired static refresh must not be used'); },
    observePinnedHeygenSpaceMarker: async input => {
      calls.push('marker-get');
      assert.equal(input.markerAssetId, 'synthetic-marker-id');
      return { observedAt: refreshedProof.spaceObservedAt, freshnessEvidenceSha256: refreshedProof.freshnessEvidenceSha256 };
    },
    projectObservedHeygenSpaceMarker: () => { calls.push('projection'); return { credentialKeyFingerprint: DIGESTS.credentialKey }; },
  } });
  const before = executor.operations.length;
  const binding = await marker.repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID });
  assert.equal(binding.environment, 'production');
  assert.equal(binding.originSpaceObservedAt, origin.spaceObservedAt);
  assert.deepEqual(calls, ['manifest', 'identity', 'marker-get', 'projection']);
  assert.equal(executor.operations.slice(before).some(operation => /^(insert|update|delete):/.test(operation)), false);
  env.HEYGEN_SPACE_MARKER_ASSET_ID = 'changed-marker-id';
  assert.throws(() => marker.repository.assertFreshHeygenSpaceBinding(binding), { code: 'HEYGEN_BINDING_INPUT_DRIFT' });
});

test('deployed production does not fall back to the expired refresh when the live marker is rejected', async () => {
  const databaseUrl = 'postgresql://user:secret@production.example.test/database?sslmode=require';
  const calls = [];
  const { repository } = fixture({
    env: {
      VERCEL_ENV: 'production',
      VERCEL_PROJECT_ID: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
      DATABASE_URL: databaseUrl,
      HEYGEN_API_KEY: 'secret-test-key',
      HEYGEN_SPACE_MARKER_ASSET_ID: 'synthetic-marker-id',
    },
    targetPreflight: async () => Object.freeze({
      environment: 'production', projectId: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
      databaseBindingSha256: DIGESTS.database, databaseUrl, unpooledUrl: null,
    }),
    markerDependencies: {
      loadPinnedHeygenSpaceMarkerManifest: async () => ({ marker: true }),
      loadPinnedHeygenSpaceAnchorIdentity: async () => ({ credentialKeyFingerprint: DIGESTS.credentialKey }),
      loadPinnedHeygenSpaceAnchorProjection: async () => { calls.push('refresh'); throw new Error('expired refresh must not be used'); },
      observePinnedHeygenSpaceMarker: async () => {
        calls.push('marker-get');
        throw Object.assign(new Error('marker missing'), { code: 'HEYGEN_SPACE_MARKER_NOT_FOUND' });
      },
    },
  });
  await assert.rejects(repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }), { code: 'HEYGEN_SPACE_MARKER_NOT_FOUND' });
  assert.deepEqual(calls, ['marker-get']);
});

function previewMarkerFixture({ env, observe, projection, environment = 'verification', proof: liveProof, executor } = {}) {
  const databaseUrl = env.DATABASE_URL;
  const calls = [];
  const built = fixture({
    env,
    executor,
    proof: liveProof,
    targetPreflight: async () => Object.freeze({
      environment,
      projectId: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
      databaseBindingSha256: DIGESTS.database,
      databaseUrl,
      unpooledUrl: null,
    }),
    markerDependencies: {
      loadPinnedHeygenSpaceMarkerManifest: async () => { calls.push('manifest'); return { marker: true }; },
      loadPinnedHeygenSpaceAnchorIdentity: async () => { calls.push('identity'); return { credentialKeyFingerprint: DIGESTS.credentialKey }; },
      loadPinnedHeygenSpaceAnchorProjection: async () => { calls.push('refresh'); throw new Error('expired refresh must not be used'); },
      loadVerifiedHeygenSpaceAnchor: async () => { calls.push('private-anchor'); throw new Error('expired private anchor must not be used'); },
      observePinnedHeygenSpaceMarker: async input => {
        calls.push('marker-get');
        return observe(input);
      },
      projectObservedHeygenSpaceMarker: () => {
        calls.push('projection');
        return projection || { credentialKeyFingerprint: DIGESTS.credentialKey };
      },
    },
  });
  return { ...built, calls };
}

test('preview verification resolution uses the live retained marker and fails closed without falling back', async () => {
  const databaseUrl = 'postgresql://user:secret@verification.example.test/database?sslmode=require';
  const env = {
    VERCEL_ENV: 'preview',
    VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'verification',
    DATABASE_URL: databaseUrl,
    HEYGEN_API_KEY: 'secret-test-key',
    HEYGEN_SPACE_MARKER_ASSET_ID: 'synthetic-marker-id',
  };
  const accepted = previewMarkerFixture({
    env,
    observe: input => {
      assert.equal(input.markerAssetId, 'synthetic-marker-id');
      assert.equal(input.apiKey, 'secret-test-key');
      return { observedAt: '2026-10-01T16:00:00.500Z', freshnessEvidenceSha256: 'b'.repeat(64) };
    },
  });
  await accepted.repository.bootstrapVerifiedHeygenSpaceBinding({ accountId: ACCOUNT_ID, privateEvidenceDir: PRIVATE_EVIDENCE_DIR });
  accepted.calls.length = 0;
  const binding = await accepted.repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID });
  assert.equal(binding.environment, 'verification');
  assert.deepEqual(accepted.calls, ['manifest', 'identity', 'marker-get', 'projection']);
  assert.equal(accepted.events.includes('assert-bootstrap-proof'), false);

  for (const [label, error] of [
    ['missing', Object.assign(new Error('missing'), { code: 'HEYGEN_SPACE_MARKER_NOT_FOUND' })],
    ['mismatched', Object.assign(new Error('mismatched'), { code: 'HEYGEN_SPACE_MARKER_IDENTITY_MISMATCH' })],
  ]) {
    const rejected = previewMarkerFixture({
      env,
      observe: () => { throw error; },
    });
    await assert.rejects(
      rejected.repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
      failure => failure.code === error.code,
      label,
    );
    assert.equal(rejected.calls.includes('refresh'), false, label);
    assert.equal(rejected.calls.includes('private-anchor'), false, label);
  }

  const unset = { ...env };
  delete unset.HEYGEN_SPACE_MARKER_ASSET_ID;
  const missingId = previewMarkerFixture({
    env: unset,
    observe: input => {
      assert.equal(input.markerAssetId, undefined);
      throw Object.assign(new Error('id required'), { code: 'HEYGEN_SPACE_MARKER_ID_INVALID' });
    },
  });
  await assert.rejects(missingId.repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }), { code: 'HEYGEN_SPACE_MARKER_ID_INVALID' });
  assert.equal(missingId.calls.includes('refresh'), false);
});

test('verification binding bootstrap uses the live retained marker instead of the expired private anchor', async () => {
  const databaseUrl = 'postgresql://user:secret@verification.example.test/database?sslmode=require';
  const { repository, calls, events, executor } = previewMarkerFixture({
    env: {
      VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'verification',
      DATABASE_URL: databaseUrl,
      HEYGEN_API_KEY: 'secret-test-key',
      HEYGEN_SPACE_MARKER_ASSET_ID: 'synthetic-marker-id',
    },
    observe: input => {
      assert.equal(input.markerAssetId, 'synthetic-marker-id');
      return { observedAt: '2026-10-01T16:00:00.500Z', freshnessEvidenceSha256: 'b'.repeat(64) };
    },
  });
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  assert.equal(binding.environment, 'verification');
  assert.deepEqual(calls, ['manifest', 'identity', 'marker-get', 'projection']);
  assert.equal(events.includes('assert-bootstrap-proof'), false);
  assert.equal(events.includes('assert-proof'), true);
  assert.equal(executor.state.bindings.length, 1);
  calls.length = 0;
  const replay = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  assert.equal(replay.environment, 'verification');
  assert.equal(calls.includes('private-anchor'), false);
  assert.equal(calls.includes('refresh'), false);
  assert.equal(calls.includes('marker-get'), true);
});

function reviewedDatabaseUrl(target, host = target.hosts[0]) {
  return `postgresql://${encodeURIComponent(target.roles[0])}:synthetic@${host}:${target.port}/${encodeURIComponent(target.database)}?sslmode=require`;
}

test('preview preflight accepts only the pinned preview/default database', async () => {
  const preview = JSON.parse(readFileSync(new URL('../config/database-target.preview.json', import.meta.url), 'utf8'));
  const verification = JSON.parse(readFileSync(new URL('../config/database-target.verification.json', import.meta.url), 'utf8'));
  const production = JSON.parse(readFileSync(new URL('../config/database-target.production.json', import.meta.url), 'utf8'));
  const canonical = createHash('sha256').update(canonicalJsonBytes(preview)).digest('hex');
  assert.equal(canonical, '704e97add5260f53340362f6d4223da5f5e7d140d8a6b20a09fd412bf89eb020');
  async function attempt(selector, databaseUrl) {
    let qualified = 0;
    const repository = createHeygenSpaceBindingRepository({
      env: () => ({
        VIDEO_OS_SPACE_BINDING_ENVIRONMENT: selector,
        ...(selector === 'production' ? { VIDEO_OS_PRODUCTION_BINDING_CONFIRMED: PRODUCTION_BINDING_CONFIRMATION_PHRASE } : {}),
        DATABASE_URL: databaseUrl,
        HEYGEN_API_KEY: 'secret-test-key',
      }),
      now: () => new Date(NOW),
      executor: createExecutor(),
      checkDatabaseMigrations: async (_url, options) => ({
        verified: true,
        scope: 'live-database',
        journalVerified: true,
        environment: selector,
        targetManifestSha256: options.targetManifestSha256,
      }),
      loadPinnedHeygenSpaceMarkerManifest: async () => null,
      loadPinnedHeygenSpaceAnchorProjection: async () => ({ credentialKeyFingerprint: DIGESTS.credentialKey }),
      qualifyHeygenCredential: async () => { qualified += 1; return {}; },
      validateFreshHeygenQualification: () => proof(),
      assertFreshHeygenSpaceProof: value => value,
      acquireProviderLifecycleLock: async () => {},
    });
    try {
      await repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID });
      return { qualified };
    } catch (error) {
      return { code: error.code, qualified };
    }
  }
  for (const host of preview.hosts) {
    const accepted = await attempt('preview', reviewedDatabaseUrl(preview, host));
    assert.equal(accepted.code, 'HEYGEN_SPACE_BINDING_NOT_ACTIVE');
    assert.equal(accepted.qualified, 1);
  }
  assert.equal((await attempt('preview', reviewedDatabaseUrl(verification))).code, 'DATABASE_TARGET_MISMATCH');
  assert.equal((await attempt('preview', reviewedDatabaseUrl(production))).code, 'DATABASE_TARGET_MISMATCH');
  assert.equal((await attempt('verification', reviewedDatabaseUrl(preview))).code, 'DATABASE_TARGET_MISMATCH');
  assert.equal((await attempt('production', reviewedDatabaseUrl(preview))).code, 'DATABASE_TARGET_MISMATCH');
});

test('deployed production rejects a preview binding environment before any database access', async () => {
  const executor = createExecutor();
  let fileAccesses = 0;
  const repository = createHeygenSpaceBindingRepository({
    env: () => ({
      VERCEL_ENV: 'production',
      VERCEL_PROJECT_ID: 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW',
      VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'preview',
      DATABASE_URL: 'postgresql://do-not-use',
      HEYGEN_API_KEY: 'do-not-use',
    }),
    executor,
    lstat: async () => { fileAccesses += 1; throw new Error('must not run'); },
  });
  await assert.rejects(repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }), { code: 'CANONICAL_TARGET_UNVERIFIED' });
  await assert.rejects(repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  }), { code: 'CANONICAL_TARGET_UNVERIFIED' });
  assert.equal(fileAccesses, 0);
  assert.equal(executor.operations.length, 0);
});

test('local preview bootstrap uses the live retained marker when it is active', async () => {
  const databaseUrl = 'postgresql://neondb_owner:synthetic@preview.example.test/neondb?sslmode=require';
  const { repository, calls, events } = previewMarkerFixture({
    environment: 'preview',
    env: {
      VIDEO_OS_SPACE_BINDING_ENVIRONMENT: 'preview',
      DATABASE_URL: databaseUrl,
      HEYGEN_API_KEY: 'secret-test-key',
      HEYGEN_SPACE_MARKER_ASSET_ID: 'synthetic-marker-id',
    },
    observe: input => {
      assert.equal(input.markerAssetId, 'synthetic-marker-id');
      return { observedAt: '2026-10-01T16:00:00.500Z', freshnessEvidenceSha256: 'b'.repeat(64) };
    },
  });
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  assert.equal(binding.environment, 'preview');
  assert.deepEqual(calls, ['manifest', 'identity', 'marker-get', 'projection']);
  assert.equal(events.includes('assert-bootstrap-proof'), false);
  assert.equal(events.includes('private-anchor'), false);
  assert.equal(calls.includes('refresh'), false);
});

function liveMarkerProof(spaceObservedAt = '2026-10-01T16:00:00.500Z') {
  const origin = proof();
  const observedMs = Date.parse(spaceObservedAt);
  return Object.freeze({
    ...origin,
    originSpaceObservedAt: origin.spaceObservedAt,
    spaceObservedAt,
    anchorExpiresAt: new Date(observedMs + 60_000).toISOString(),
    freshnessEvidenceSha256: 'b'.repeat(64),
  });
}

async function assertLiveMarkerBootstrapSavesOriginalObservation(environment) {
  const live = liveMarkerProof();
  const databaseUrl = environment === 'preview'
    ? 'postgresql://neondb_owner:synthetic@preview.example.test/neondb?sslmode=require'
    : 'postgresql://user:secret@verification.example.test/database?sslmode=require';
  const env = {
    VIDEO_OS_SPACE_BINDING_ENVIRONMENT: environment,
    DATABASE_URL: databaseUrl,
    HEYGEN_API_KEY: 'secret-test-key',
    HEYGEN_SPACE_MARKER_ASSET_ID: 'synthetic-marker-id',
  };
  const { repository, executor } = previewMarkerFixture({
    environment,
    proof: live,
    env,
    observe: input => {
      assert.equal(input.markerAssetId, 'synthetic-marker-id');
      return { observedAt: live.spaceObservedAt, freshnessEvidenceSha256: live.freshnessEvidenceSha256 };
    },
  });
  const binding = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  assert.equal(binding.environment, environment);
  assert.equal(binding.originSpaceObservedAt, live.originSpaceObservedAt);
  assert.equal(binding.spaceObservedAt, live.spaceObservedAt);
  assert.notEqual(binding.spaceObservedAt, binding.originSpaceObservedAt);
  assert.equal(executor.state.promotions.length, 1);
  assert.equal(executor.state.promotions[0].state, 'verified');
  assert.equal(executor.state.promotions[0].observedAt.toISOString(), live.originSpaceObservedAt);
  assert.equal(executor.operations.at(-1), 'commit');

  const replay = await repository.bootstrapVerifiedHeygenSpaceBinding({
    accountId: ACCOUNT_ID,
    privateEvidenceDir: PRIVATE_EVIDENCE_DIR,
  });
  assert.equal(replay.promotionId, binding.promotionId);
  assert.equal(executor.state.promotions.length, 1);
  assert.equal(executor.state.promotions[0].observedAt.toISOString(), live.originSpaceObservedAt);

  const later = liveMarkerProof('2026-10-01T16:00:30.000Z');
  const resolved = previewMarkerFixture({
    environment,
    executor,
    proof: later,
    env,
    observe: () => ({ observedAt: later.spaceObservedAt, freshnessEvidenceSha256: later.freshnessEvidenceSha256 }),
  });
  const before = executor.operations.length;
  const again = await resolved.repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID });
  assert.equal(again.environment, environment);
  assert.equal(again.promotionId, binding.promotionId);
  assert.equal(again.originSpaceObservedAt, live.originSpaceObservedAt);
  assert.equal(again.spaceObservedAt, later.spaceObservedAt);
  assert.equal(executor.state.promotions.length, 1);
  assert.equal(executor.state.promotions[0].observedAt.toISOString(), live.originSpaceObservedAt);
  assert.equal(executor.operations.slice(before).some(operation => /^(insert|update|delete):/.test(operation)), false);

  executor.state.promotions[0].observedAt = new Date(later.spaceObservedAt);
  await assert.rejects(
    resolved.repository.resolveFreshHeygenSpaceBinding({ accountId: ACCOUNT_ID }),
    { code: 'HEYGEN_SPACE_PROMOTION_CONFLICT' },
  );
  assert.equal(executor.state.promotions[0].observedAt.toISOString(), later.spaceObservedAt);
  assert.equal(executor.operations.at(-1), 'rollback');
}

test('live-marker preview bootstrap saves the original observation and a later resolve accepts it', async () => {
  await assertLiveMarkerBootstrapSavesOriginalObservation('preview');
});

test('live-marker verification bootstrap saves the original observation and a later resolve accepts it', async () => {
  await assertLiveMarkerBootstrapSavesOriginalObservation('verification');
});
