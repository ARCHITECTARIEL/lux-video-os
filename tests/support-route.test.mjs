import assert from 'node:assert/strict';
import test from 'node:test';
import { createSupportHandler } from '../routes/video-os-lite/support.js';

function response() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status) { this.statusCode = status; },
    end(raw) { this.body = raw ? JSON.parse(raw) : null; },
  };
}

function request({ method = 'POST', body } = {}) {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

function handlerDeps(overrides = {}) {
  const opsLogCalls = [];
  const emailCalls = [];
  return {
    authenticate: () => ({ accountId: 'account-support-test' }),
    rateLimit: async () => true,
    getJobById: async () => null,
    opsLog: (input) => { opsLogCalls.push(input); },
    sendEmail: async (args) => { emailCalls.push(args); },
    newCorrelationId: () => 'corr-support-test-fixed',
    env: {},
    ...overrides,
    __opsLogCalls: opsLogCalls,
    __emailCalls: emailCalls,
  };
}

test('rejects unauthenticated requests before reading the body', async () => {
  const deps = handlerDeps({ authenticate: () => { throw new Error('no session'); } });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'x' } }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'sign_in_required');
  assert.equal(deps.__opsLogCalls.length, 0);
});

test('rejects non-POST methods', async () => {
  const deps = handlerDeps();
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ method: 'GET' }), res);
  assert.equal(res.statusCode, 405);
});

test('rejects a request with no message', async () => {
  const deps = handlerDeps();
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: '  ' } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'invalid_request');
});

test('rejects a message over the length cap', async () => {
  const deps = handlerDeps();
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'x'.repeat(2001) } }), res);
  assert.equal(res.statusCode, 400);
});

test('enforces the hourly rate limit', async () => {
  const deps = handlerDeps({ rateLimit: async () => false });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'Something is broken.' } }), res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'rate_limited');
});

test('a rate-limit check failure does not block a real report (fails open, not closed)', async () => {
  const deps = handlerDeps({ rateLimit: async () => { throw new Error('db unavailable'); } });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'Something is broken.' } }), res);
  assert.equal(res.statusCode, 200);
});

test('logs the report with job context even without a jobId, and does not attempt email when unconfigured', async () => {
  const deps = handlerDeps();
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'My video never finished.' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.notified, false);
  assert.equal(res.body.correlationId, 'corr-support-test-fixed');
  assert.equal(deps.__emailCalls.length, 0);
  assert.equal(deps.__opsLogCalls.length, 1);
  const logged = deps.__opsLogCalls[0];
  assert.equal(logged.event, 'customer.problem_reported');
  assert.equal(logged.accountId, 'account-support-test');
  assert.equal(logged.message, 'My video never finished.');
  assert.deepEqual(logged.details, { jobId: null, jobStatus: null, jobProvider: null, notified: false });
});

test('attaches real job context when jobId belongs to the caller, and sends email when configured', async () => {
  const job = { id: 'job-123', accountId: 'account-support-test', status: 'FAILED_FINAL', provider: 'heygen' };
  const deps = handlerDeps({ getJobById: async () => job, env: { VIDEO_OS_SUPPORT_EMAIL: 'support@example.invalid' } });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { jobId: 'job-123', message: 'This job failed and I was charged.' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.notified, true);
  assert.equal(deps.__emailCalls.length, 1);
  assert.equal(deps.__emailCalls[0].jobId, 'job-123');
  assert.equal(deps.__emailCalls[0].jobStatus, 'FAILED_FINAL');
  const logged = deps.__opsLogCalls[0];
  assert.deepEqual(logged.details, { jobId: 'job-123', jobStatus: 'FAILED_FINAL', jobProvider: 'heygen', notified: true });
});

test('never confirms or denies a job owned by a different account', async () => {
  const otherAccountsJob = { id: 'job-456', accountId: 'someone-else', status: 'FAILED_FINAL', provider: 'heygen' };
  const deps = handlerDeps({ getJobById: async () => otherAccountsJob });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { jobId: 'job-456', message: 'Not my job, but I tried.' } }), res);
  assert.equal(res.statusCode, 200);
  const logged = deps.__opsLogCalls[0];
  assert.deepEqual(logged.details, { jobId: null, jobStatus: null, jobProvider: null, notified: false });
});

test('a failed email send still reports success to the customer, since the ops-event record is the real guarantee', async () => {
  const deps = handlerDeps({ env: { VIDEO_OS_SUPPORT_EMAIL: 'support@example.invalid' }, sendEmail: async () => { throw new Error('resend down'); } });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'Hello?' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.notified, false);
  assert.equal(deps.__opsLogCalls[0].details.notified, false);
});

test('a logging failure does not prevent the customer from getting a success response', async () => {
  const deps = handlerDeps({ opsLog: () => { throw new Error('log sink down'); } });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'Hello?' } }), res);
  assert.equal(res.statusCode, 200);
});
