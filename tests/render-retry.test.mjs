import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { jobDto } from '../db/dto.js';
import { createAdminHandler } from '../routes/video-os-lite/admin.js';
import { createResultsHandler } from '../routes/video-os-lite/results-v2.js';
import { reviewRetryDraft } from '../lib/render-retry.js';

const accountId = 'retry-test-account';
const projectId = '11111111-1111-4111-8111-111111111111';
const identityId = '22222222-2222-4222-8222-222222222222';

function scriptedJob(tier) {
  return {
    id: 'job-retry',
    accountId,
    provider: 'heygen',
    status: 'failed',
    failureCategory: 'PROVIDER_REJECTED',
    title: 'Retry this video',
    format: 'vertical',
    projectId,
    input: {
      contractVersion: 'scripted-photo-v1',
      tier,
      projectId,
      identityId,
      script: 'Retry this script using a new quote.',
      sourceBinding: { providerAvatarGroupId: 'private-provider-group' },
      quoteProof: { providerReceipt: 'server-only-proof' },
      renderAuthorization: {
        version: 1, accountId, tier: tier.toLowerCase(), entitlementKey: 'fullAccess', jobId: 'job-retry',
      },
    },
  };
}

function response() {
  const headers = new Map();
  return {
    setHeader: (key, value) => headers.set(key.toLowerCase(), value),
    getHeader: key => headers.get(key.toLowerCase()),
    end(body) { this.body = JSON.parse(body); },
  };
}

for (const tier of ['STANDARD', 'PREMIUM']) {
  test(`${tier} retry is routed to owner review without a provider call`, async () => {
    const original = scriptedJob(tier);
    const handler = createAdminHandler({
      resolveAdminActor: () => 'admin_token',
      opsWriter: async () => {},
      getJob: async id => id === original.id ? original : assert.fail('modern retry must not look up a new reservation'),
      reserveRender: async () => assert.fail('modern retry must not reserve credits'),
      claimWorkflowStart: async () => assert.fail('modern retry must not claim a workflow'),
      dispatchClaimedJob: async () => assert.fail('modern retry must not dispatch'),
    });
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ jobId: original.id }))]), {
      method: 'POST', url: '/api/video-os-lite/admin?operation=retry-job', headers: { 'content-type': 'application/json' },
    });
    const res = response();
    await handler(req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, retryInStudio: true, jobId: original.id });
  });
}

test('the signed-in owner receives only the fields needed for a fresh Studio draft', async () => {
  const original = scriptedJob('STANDARD');
  const handler = createResultsHandler({
    readSession: req => {
      if (!req.headers.actor) throw Object.assign(new Error('Sign in required.'), { statusCode: 401 });
      return { accountId: req.headers.actor };
    },
    readOwnedJob: async (owner, id) => owner === accountId && id === original.id ? original : null,
  });
  for (const [actor, status] of [[undefined, 401], ['another-account', 404], [accountId, 200]]) {
    const res = response();
    await handler({ method: 'GET', url: '/api/video-os-lite/results?retryJobId=job-retry', headers: { actor } }, res);
    assert.equal(res.statusCode, status);
    assert.equal(res.getHeader('cache-control'), 'no-store');
    if (status !== 200) assert.ok(!res.body.draft);
    else assert.deepEqual(res.body.draft, {
      mode: 'scripted-photo', tier: 'STANDARD', title: original.title, script: original.input.script,
      identityId, format: 'vertical',
    });
  }
  assert.equal(jobDto(original).retryInStudio, true);
  assert.equal(jobDto(original).script, undefined);
});

test('active, ambiguous and invalid jobs cannot yield a Studio retry draft', () => {
  const original = scriptedJob('PREMIUM');
  for (const job of [
    { ...original, status: 'provider_submit_unknown' },
    { ...original, failureCategory: 'ADMIN_MANUAL_RESOLUTION' },
    { ...original, failureCategory: 'PROVIDER_SUBMIT_UNKNOWN' },
    { ...original, status: 'ready' },
    { ...original, projectId: identityId },
    { ...original, input: { ...original.input, contractVersion: 'scripted-photo-v9' } },
    { ...original, input: { ...original.input, renderAuthorization: null } },
  ]) assert.equal(reviewRetryDraft(job), null);
});

test('failed provider timeouts and inconclusive provider polls show recovery and forbid resubmission', async () => {
  const original = scriptedJob('PREMIUM');
  const providerJobId = 'already-claimed-render';
  for (const job of [
    { ...original, providerJobId, failureCategory: 'PROVIDER_TIMEOUT' },
    { ...original, providerJobId, failureCategory: 'PROVIDER_POLL' },
    { ...original, providerJobId, failureCategory: 'INTERNAL' },
    { ...original, failureCategory: 'INTERNAL', output: { heygenSubmission: { claimedAt: '2026-12-28T18:00:00Z' } } },
  ]) {
    assert.equal(reviewRetryDraft(job), null);
    assert.equal(jobDto(job).retryInStudio, undefined);
    assert.equal(jobDto(job).retryRequiresRecovery, true);
  }
  assert.ok(reviewRetryDraft({ ...original, providerJobId }));
  const job = { ...original, providerJobId, failureCategory: 'PROVIDER_TIMEOUT' };
  const handler = createAdminHandler({
    resolveAdminActor: () => 'admin_token',
    opsWriter: async () => {},
    getJob: async id => id === job.id ? job : assert.fail('recovery review must not look up a new reservation'),
    reserveRender: async () => assert.fail('recovery review must not reserve credits'),
    claimWorkflowStart: async () => assert.fail('recovery review must not claim a workflow'),
    dispatchClaimedJob: async () => assert.fail('recovery review must not dispatch'),
  });
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ jobId: job.id }))]), {
    method: 'POST', url: '/api/video-os-lite/admin?operation=retry-job', headers: { 'content-type': 'application/json' },
  });
  const res = response();
  await handler(req, res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /Check the recorded provider render/);
});
