import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
  const savedReports = [];
  const emailCalls = [];
  return {
    authenticate: () => ({ accountId: 'account-support-test' }),
    rateLimit: async () => true,
    getJobById: async () => null,
    opsWriter: async (row) => { savedReports.push(row); },
    hourlyLimit: () => 5,
    sendEmail: async (args) => { emailCalls.push(args); },
    newCorrelationId: () => 'corr-support-test-fixed',
    env: {},
    ...overrides,
    __savedReports: savedReports,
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
  assert.equal(deps.__savedReports.length, 0);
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
  assert.equal(deps.__savedReports.length, 0);
});

test('declines a report without saving or emailing it when the rate limit check fails', async () => {
  const deps = handlerDeps({
    rateLimit: async () => { throw new Error('db unavailable'); },
    env: { VIDEO_OS_SUPPORT_EMAIL: 'support@example.invalid' },
  });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'Something is broken.' } }), res);
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { ok: false, code: 'support_unavailable', error: 'Could not save your report. Try again later.' });
  assert.equal(deps.__savedReports.length, 0);
  assert.equal(deps.__emailCalls.length, 0);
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
  assert.equal(deps.__savedReports.length, 1);
  const logged = deps.__savedReports[0];
  assert.equal(logged.event, 'customer.problem_reported');
  assert.equal(logged.accountId, 'account-support-test');
  assert.equal(logged.message, 'My video never finished.');
  assert.equal(logged.correlationId, res.body.correlationId);
  assert.deepEqual(logged.details, { jobId: null, jobStatus: null, jobProvider: null });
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
  const logged = deps.__savedReports[0];
  assert.equal(logged.entityId, 'job-123');
  assert.deepEqual(logged.details, { jobId: 'job-123', jobStatus: 'FAILED_FINAL', jobProvider: 'heygen' });
});

test('never confirms or denies a job owned by a different account', async () => {
  const otherAccountsJob = { id: 'job-456', accountId: 'someone-else', status: 'FAILED_FINAL', provider: 'heygen' };
  const deps = handlerDeps({ getJobById: async () => otherAccountsJob });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { jobId: 'job-456', message: 'Not my job, but I tried.' } }), res);
  assert.equal(res.statusCode, 200);
  const logged = deps.__savedReports[0];
  assert.equal(logged.entityId, null);
  assert.deepEqual(logged.details, { jobId: null, jobStatus: null, jobProvider: null });
});

test('a failed email send still reports success to the customer, since the ops-event record is the real guarantee', async () => {
  const deps = handlerDeps({ env: { VIDEO_OS_SUPPORT_EMAIL: 'support@example.invalid' }, sendEmail: async () => { throw new Error('resend down'); } });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'Hello?' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.notified, false);
  assert.equal(deps.__savedReports.length, 1);
});

test('a storage failure returns a generic retryable error without sending email', async () => {
  const deps = handlerDeps({
    opsWriter: async () => { throw new Error('log sink down'); },
    env: { VIDEO_OS_SUPPORT_EMAIL: 'support@example.invalid' },
  });
  const handler = createSupportHandler(deps);
  const res = response();
  await handler(request({ body: { message: 'Hello?' } }), res);
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { ok: false, code: 'support_unavailable', error: 'Could not save your report. Try again later.' });
  assert.equal(deps.__emailCalls.length, 0);
});

test('waits for the sanitized report to be saved before notifying support or replying', async () => {
  const storage = Promise.withResolvers();
  const rows = [];
  const deps = handlerDeps({
    opsWriter: async (row) => { rows.push(row); await storage.promise; },
    env: { VIDEO_OS_SUPPORT_EMAIL: 'support@example.invalid' },
  });
  const handler = createSupportHandler(deps);
  const res = response();
  const reply = handler(request({ body: { message: 'My email is reporter@example.invalid' } }), res);
  await setImmediate();
  try {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].message, 'My email is [redacted]');
    assert.equal(deps.__emailCalls.length, 0);
    assert.equal(res.statusCode, null);
  } finally {
    storage.resolve();
    await reply;
  }
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.notified, true);
  assert.equal(deps.__emailCalls.length, 1);
});
