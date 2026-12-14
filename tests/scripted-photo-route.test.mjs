import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { verifyScriptedPhotoQuote } from '../lib/scripted-photo-quote.js';
import { createScriptedPhotoHandler, recoverOwnedJob } from '../routes/video-os-lite/scripted-photo.js';

const accountId = 'scripted-route-owner';
const projectId = '11111111-1111-4111-8111-111111111111';
const identityId = '22222222-2222-4222-8222-222222222222';
const idempotencyKey = '33333333-3333-4333-8333-333333333333';
const title = 'Saved scripted-photo project';
const script = 'This exact script belongs to the saved owner project.';
const secret = 'scripted-photo-route-session-secret-at-least-32-bytes';

function response() {
  return { headers: {}, setHeader(name, value) { this.headers[name] = value; }, end(raw) { this.body = raw ? JSON.parse(raw) : null; } };
}

function request(method, { body, query = '', headers = {} } = {}) {
  return {
    method,
    url: `/api/video-os-lite/scripted-photo${query}`,
    headers: {
      origin: 'https://video.example',
      'sec-fetch-site': 'same-origin',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body,
  };
}

function fixtures(overrides = {}) {
  const project = {
    id: projectId, accountId, identityId, title, script, avatar: {}, voice: {},
    settings: { contractVersion: 'scripted-photo-v1', tier: 'STANDARD', format: 'vertical' },
    createdAt: new Date('2026-09-30T15:00:00.000Z'), updatedAt: new Date('2026-09-30T15:01:00.000Z'),
  };
  const context = {
    project,
    identity: { id: identityId },
    input: {
      contractVersion: 'scripted-photo-v1', tier: 'STANDARD', projectId, identityId, script,
      avatar: { avatarId: 'private-avatar' }, voice: { voiceId: 'private-voice' },
      sourceBinding: { consentId: randomUUID(), photoSha256: 'a'.repeat(64), voiceSha256: 'b'.repeat(64), providerAvatarGroupId: 'private-avatar-group', providerRenderableAvatarId: 'private-avatar', providerVoiceId: 'private-voice' },
    },
  };
  const calls = { rate: [], save: [], authorize: [], context: [], recover: [], binding: [], providerRead: [], providerStatus: [] };
  const existingJob = overrides.existingJob ?? null;
  const handler = createScriptedPhotoHandler({
    authenticate: () => ({ accountId, email: 'owner@example.test' }),
    environment: { VIDEO_OS_PUBLIC_ORIGIN: 'https://video.example', VIDEO_OS_SCRIPTED_PHOTO_ENABLED: 'true', VIDEO_OS_STANDARD_SCRIPTED_CREDITS: '37' },
    rateLimit: async input => { calls.rate.push(input); return true; },
    ensureAccountRecord: async () => ({}),
    saveProjectRecord: async input => { calls.save.push(input); return project; },
    getProject: async () => project,
    getReservationContext: async input => { calls.context.push(input); return context; },
    authorizeTier: async (owner, tier) => { calls.authorize.push({ owner, tier }); },
    recoverExistingJob: async input => {
      calls.recover.push(input);
      if (existingJob && input.format !== undefined && input.format !== existingJob.format) {
        throw Object.assign(new Error('Idempotency key belongs to a different format.'), { statusCode: 409, failureCategory: 'RECONCILIATION' });
      }
      return existingJob;
    },
    resolveProviderBinding: async input => {
      calls.binding.push(input);
      return { applicationAccountId: accountId, bindingId: 'verified-binding', originScopeKey: 'a'.repeat(64), verifiedAccountScopeId: 'verified-account-scope' };
    },
    prepareProviderRead: async input => {
      calls.providerRead.push(input);
      return { accountId, identityId, component: 'avatar', providerAvatarGroupId: 'private-avatar-group', providerRenderableAvatarId: 'private-avatar' };
    },
    readProviderAvatarStatus: async input => {
      calls.providerStatus.push(input);
      return {
        ready: true,
        avatarGroup: { providerGroupId: 'private-avatar-group', status: 'completed', consentStatus: 'accepted', ready: true },
        avatarLook: { providerLookId: 'private-avatar', providerGroupId: 'private-avatar-group', avatarType: 'photo_avatar', status: 'completed', ready: true },
      };
    },
    providerObservationNow: () => Date.parse('2026-09-30T16:00:00.000Z'),
    quoteOptions: { secret, now: Date.parse('2026-09-30T16:00:00.000Z'), nonce: 'route-test-nonce-123456789' },
    ...overrides,
  });
  return { handler, calls, project, context };
}

test('GET capabilities stays available with precise reasons while feature and Standard price are unset', async () => {
  const { handler, calls } = fixtures({ environment: { VIDEO_OS_PUBLIC_ORIGIN: 'https://video.example' } });
  const res = response();
  await handler(request('GET'), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.contractVersion, 'scripted-photo-v1');
  assert.equal(res.body.pricingVersion, 'scripted-photo-pricing-v1');
  assert.equal(res.body.capabilities.enabled, false);
  assert.deepEqual(res.body.capabilities.tiers.STANDARD.reasons, ['feature_disabled', 'standard_price_unconfigured']);
  assert.deepEqual(res.body.capabilities.tiers.PREMIUM.reasons, ['feature_disabled']);
  assert.equal(res.body.existingJob, null);
  assert.equal(calls.recover.length, 0);
});

test('GET idempotency recovery returns only an owned existing job and never creates work', async () => {
  const existingJob = { id: 'job-existing', status: 'workflow_started', title, format: 'vertical', costCredits: 37 };
  const { handler, calls } = fixtures({ existingJob });
  const res = response();
  await handler(request('GET', { query: `?contractVersion=scripted-photo-v1&projectId=${projectId}&tier=STANDARD&idempotencyKey=${idempotencyKey}` }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.existingJob, existingJob);
  assert.deepEqual(calls.recover, [{ accountId, contractVersion: 'scripted-photo-v1', projectId, tier: 'STANDARD', idempotencyKey }]);
  assert.equal(calls.save.length, 0);
  assert.equal(calls.context.length, 0);
  const partial = response();
  await handler(request('GET', { query: `?idempotencyKey=${idempotencyKey}` }), partial);
  assert.equal(partial.statusCode, 400);
});

test('default recovery adapter forwards optional format to the repository binding check', async () => {
  let captured;
  const job = { id: 'job-existing', input: { contractVersion: 'scripted-photo-v1' } };
  const intent = { accountId, contractVersion: 'scripted-photo-v1', projectId, tier: 'STANDARD', format: 'landscape', idempotencyKey };
  const result = await recoverOwnedJob(intent, {
    lookup: async request => { captured = request; return job; },
    serialize: value => ({ id: value.id }),
  });
  assert.deepEqual(captured, { accountId, idempotencyKey, projectId, tier: 'STANDARD', format: 'landscape' });
  assert.deepEqual(result, { id: 'job-existing' });
});

test('save-project accepts only strict client fields and stores server-owned contract settings', async () => {
  const { handler, calls } = fixtures();
  const body = { action: 'save-project', contractVersion: 'scripted-photo-v1', projectId, tier: 'STANDARD', title, script, identityId, format: 'vertical' };
  const res = response();
  await handler(request('POST', { body }), res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(calls.save, [{
    id: projectId, accountId, identityId, title, script, avatar: {}, voice: {},
    settings: { contractVersion: 'scripted-photo-v1', tier: 'STANDARD', format: 'vertical' },
  }]);
  assert.deepEqual(res.body.project, {
    id: projectId, identityId, title, script, tier: 'STANDARD', format: 'vertical', contractVersion: 'scripted-photo-v1',
    createdAt: '2026-09-30T15:00:00.000Z', updatedAt: '2026-09-30T15:01:00.000Z',
  });
  const controlled = response();
  await handler(request('POST', { body: { ...body, provider: 'heygen' } }), controlled);
  assert.equal(controlled.statusCode, 400);
  assert.equal(controlled.body.code, 'invalid_request');
});

test('quote loads the owned saved project and ready identity, authorizes its tier, and exposes no provider fields', async () => {
  const { handler, calls, context } = fixtures();
  const res = response();
  await handler(request('POST', { body: { action: 'quote', projectId, tier: 'STANDARD', format: 'vertical', idempotencyKey } }), res);
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.quote.credits, 37);
  assert.equal(res.body.quote.pricingVersion, 'scripted-photo-pricing-v1');
  assert.ok(res.body.quote.token);
  assert.doesNotMatch(res.body.quote.token, /private-avatar-group|private-avatar/);
  const quoteClaims = JSON.parse(Buffer.from(res.body.quote.token.split('.')[0], 'base64url').toString('utf8'));
  assert.equal(Object.hasOwn(quoteClaims, 'providerAvatarGroupId'), false);
  assert.equal(Object.hasOwn(quoteClaims, 'providerRenderableAvatarId'), false);
  assert.equal(res.body.project.provider, undefined);
  assert.equal(res.body.project.sourceBinding, undefined);
  assert.deepEqual(calls.authorize, [{ owner: accountId, tier: 'standard' }]);
  assert.deepEqual(calls.context, [{ accountId, projectId, identityId, title, script, tier: 'STANDARD' }]);
  assert.deepEqual(calls.binding, [{ accountId }]);
  assert.deepEqual(calls.providerStatus, [{ groupId: 'private-avatar-group', lookId: 'private-avatar' }]);
  assert.doesNotThrow(() => verifyScriptedPhotoQuote(res.body.quote.token, {
    accountId, projectId, identityId, idempotencyKey, title, script, format: 'vertical', tier: 'STANDARD', sourceBinding: context.input.sourceBinding, credits: 37,
  }, { secret, now: Date.parse('2026-09-30T16:01:00.000Z') }));
});

test('quote denies pending consent, group drift, and provider readback outage without issuing a token', async () => {
  const quoteBody = { action: 'quote', projectId, tier: 'STANDARD', format: 'vertical', idempotencyKey };
  const cases = [
    {
      readProviderAvatarStatus: async () => ({
        ready: false,
        avatarGroup: { providerGroupId: 'private-avatar-group', status: 'completed', consentStatus: 'pending', ready: true },
        avatarLook: { providerLookId: 'private-avatar', providerGroupId: 'private-avatar-group', avatarType: 'photo_avatar', status: 'completed', ready: true },
      }),
      statusCode: 409,
    },
    {
      prepareProviderRead: async () => ({ accountId, identityId, component: 'avatar', providerAvatarGroupId: 'different-group', providerRenderableAvatarId: 'private-avatar' }),
      statusCode: 409,
    },
    {
      readProviderAvatarStatus: async () => { throw new TypeError('provider read unavailable'); },
      statusCode: 503,
    },
  ];
  for (const fixture of cases) {
    const { handler } = fixtures(fixture);
    const res = response();
    await handler(request('POST', { body: quoteBody }), res);
    assert.equal(res.statusCode, fixture.statusCode, JSON.stringify(res.body));
    assert.equal(res.body.quote, undefined);
  }
});

test('quote rejects saved project tier or format drift before issuing a token', async () => {
  const { handler, calls } = fixtures({
    getProject: async () => ({ id: projectId, accountId, identityId, title, script, settings: { contractVersion: 'scripted-photo-v1', tier: 'PREMIUM', format: 'vertical' } }),
  });
  const res = response();
  await handler(request('POST', { body: { action: 'quote', projectId, tier: 'STANDARD', format: 'vertical', idempotencyKey } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.quote, undefined);
  assert.equal(calls.context.length, 0);
});

test('disabled scripted-photo quoting fails before any provider consent read', async () => {
  const { handler, calls } = fixtures({
    environment: { VIDEO_OS_PUBLIC_ORIGIN: 'https://video.example', VIDEO_OS_STANDARD_SCRIPTED_CREDITS: '37' },
  });
  const res = response();
  await handler(request('POST', { body: { action: 'quote', projectId, tier: 'STANDARD', format: 'vertical', idempotencyKey } }), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.quote, undefined);
  assert.equal(calls.binding.length, 0);
  assert.equal(calls.providerRead.length, 0);
  assert.equal(calls.providerStatus.length, 0);
});

test('same-key quote retry returns the exact existing job without authorizing or creating a second quote', async () => {
  const existingJob = { id: 'job-existing', status: 'provider_submitted', title, format: 'vertical', costCredits: 37 };
  const { handler, calls } = fixtures({
    existingJob,
    environment: { VIDEO_OS_PUBLIC_ORIGIN: 'https://video.example' },
    getProject: async () => { throw new Error('existing job recovery must not depend on mutable project state'); },
  });
  const res = response();
  await handler(request('POST', { body: { action: 'quote', projectId, tier: 'STANDARD', format: 'vertical', idempotencyKey } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.recovered, true);
  assert.equal(res.body.quote, null);
  assert.equal(res.body.project, null);
  assert.deepEqual(res.body.existingJob, existingJob);
  assert.equal(calls.authorize.length, 0);
  assert.equal(calls.context.length, 0);
  assert.equal(calls.binding.length, 0);
  assert.deepEqual(calls.recover, [{ accountId, contractVersion: 'scripted-photo-v1', projectId, tier: 'STANDARD', format: 'vertical', idempotencyKey }]);
  const changedFormat = response();
  await handler(request('POST', { body: { action: 'quote', projectId, tier: 'STANDARD', format: 'landscape', idempotencyKey } }), changedFormat);
  assert.equal(changedFormat.statusCode, 409);
});

test('authentication, same-origin JSON, and account rate limits fail before mutation', async () => {
  const unauthenticated = fixtures({ authenticate: () => null });
  const authRes = response();
  await unauthenticated.handler(request('GET'), authRes);
  assert.equal(authRes.statusCode, 401);

  const wrongOrigin = fixtures();
  const originRes = response();
  await wrongOrigin.handler(request('POST', { body: {}, headers: { origin: 'https://other.example' } }), originRes);
  assert.equal(originRes.statusCode, 403);
  const missingOriginRes = response();
  await wrongOrigin.handler(request('POST', { body: {}, headers: { origin: undefined } }), missingOriginRes);
  assert.equal(missingOriginRes.statusCode, 403);

  const malformed = fixtures();
  const malformedRes = response();
  await malformed.handler(request('POST', { body: '{' }), malformedRes);
  assert.equal(malformedRes.statusCode, 400);
  assert.equal(malformedRes.body.code, 'invalid_request');

  const limited = fixtures({ rateLimit: async () => false });
  const limitedRes = response();
  await limited.handler(request('GET'), limitedRes);
  assert.equal(limitedRes.statusCode, 429);
  assert.equal(limited.calls.save.length, 0);
});

const stagedHost = 'video-os-scripted-photo-test.vercel.app';
const stagedOrigin = `https://${stagedHost}`;
const stagedEnvironment = {
  VIDEO_OS_PUBLIC_ORIGIN: 'https://video.example',
  VIDEO_OS_STAGING_SCRIPTED_PHOTO: 'true',
  VERCEL_ENV: 'production',
  VERCEL_URL: stagedHost,
  VIDEO_OS_SCRIPTED_PHOTO_ENABLED: 'true',
  VIDEO_OS_STANDARD_SCRIPTED_CREDITS: '37',
};

test('staged same-host requests can read capabilities, save a draft, and request a quote', async () => {
  const { handler, calls } = fixtures({ environment: stagedEnvironment });
  const headers = { host: stagedHost, origin: stagedOrigin };
  const capabilities = response();
  await handler(request('GET', { headers: { ...headers, origin: undefined } }), capabilities);
  assert.equal(capabilities.statusCode, 200);
  const saved = response();
  const intent = { projectId, tier: 'STANDARD', format: 'vertical' };
  await handler(request('POST', { headers, body: { action: 'save-project', contractVersion: 'scripted-photo-v1', ...intent, title, script, identityId } }), saved);
  assert.equal(saved.statusCode, 200);
  assert.equal(calls.save.length, 1);
  const quote = response();
  await handler(request('POST', { headers, body: { action: 'quote', ...intent, idempotencyKey } }), quote);
  assert.equal(quote.statusCode, 201);
  assert.equal(calls.authorize.length, 1);
  assert.equal(calls.providerStatus.length, 1);
});

test('staged transport does not accept live or cross-site origins, forged hosts, or absent POST origins', async () => {
  const { handler, calls } = fixtures({ environment: stagedEnvironment });
  for (const [method, headers] of [
    ['GET', { origin: undefined }],
    ['GET', { host: 'video.example', origin: stagedOrigin }],
    ['POST', { origin: stagedOrigin }],
    ['POST', { host: 'video.example', origin: stagedOrigin }],
    ['POST', { host: stagedHost, origin: 'https://video.example' }],
    ['POST', { host: stagedHost, origin: undefined }],
    ['POST', { host: stagedHost, origin: stagedOrigin, 'sec-fetch-site': 'cross-site' }],
  ]) {
    const res = response();
    await handler(request(method, { headers, body: {} }), res);
    assert.equal(res.statusCode, 403, JSON.stringify({ method, headers }));
    assert.equal(res.body.code, 'origin_not_allowed');
  }
  assert.equal(calls.rate.length, 0);
  assert.equal(calls.save.length, 0);
  assert.equal(calls.providerStatus.length, 0);
});

test('staged requests fail closed without an opt-in or a valid protected production deployment URL', async () => {
  for (const overrides of [
    { VIDEO_OS_STAGING_SCRIPTED_PHOTO: undefined },
    { VERCEL_URL: undefined },
    { VERCEL_URL: 'https://video-os-scripted-photo-test.vercel.app' },
    { VERCEL_ENV: 'preview' },
    { VIDEO_OS_PUBLIC_ORIGIN: 'bad configured origin' },
    { VIDEO_OS_PUBLIC_ORIGIN: 'https://video.example/path' },
    { VIDEO_OS_PUBLIC_ORIGIN: 'http://video.example' },
  ]) {
    const { handler, calls } = fixtures({ environment: { ...stagedEnvironment, ...overrides } });
    const res = response();
    await handler(request('POST', { headers: { host: stagedHost, origin: stagedOrigin }, body: {} }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'origin_not_allowed');
    assert.equal(calls.rate.length, 0);
  }
});

test('route rejection emits a sanitized operational event without changing the response contract', async () => {
  const marker = 'owner@example.test?token=never-log-this';
  const handler = createScriptedPhotoHandler({
    authenticate: () => { throw new Error(marker); },
  });
  const res = response();
  const lines = [];
  const originalLog = console.log;
  console.log = line => lines.push(String(line));
  try {
    await handler(request('GET'), res);
  } finally {
    console.log = originalLog;
  }

  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { ok: false, code: 'sign_in_required', error: 'Sign in to continue.' });
  const event = lines.map(line => JSON.parse(line)).find(item => item.event === 'scripted_photo.request.rejected');
  assert.equal(event?.status, 401);
  assert.equal(event?.code, 'sign_in_required');
  assert.equal(JSON.stringify(event).includes(marker), false);
});
