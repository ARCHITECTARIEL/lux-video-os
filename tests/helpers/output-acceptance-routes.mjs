import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { acceptedJob } from './output-acceptance-fixture.mjs';
import { makeSession } from '../../lib/video-os-account.js';
import { mediaAssets, videoJobs } from '../../db/schema.js';
import * as privateBlob from '../../lib/video-os-private-blob.js';

// Synthetic persistence boundary; real repository queries, handlers and DTO run.
const records = [];
const accepted = acceptedJob('sadtalker'); records.push(accepted);
const legacy = acceptedJob(); legacy.id = '22222222-2222-4333-8444-555555555555'; legacy.title = 'Legacy pending'; delete legacy.output.acceptance; records.push(legacy);
const deleted = acceptedJob('heygen', { id: '33333333-2222-4333-8444-555555555555' }); deleted.title = 'Deleted accepted'; deleted.videoDeletedAt = '2026-09-29T13:00:00Z'; records.push(deleted);
const finalAsset = { id: '44444444-2222-4333-8444-555555555555', accountId: accepted.accountId,
  jobId: accepted.id, kind: 'final', privatePathname: accepted.output.privatePathname,
  sha256: accepted.output.sha256, bytes: accepted.output.bytes, contentType: 'video/mp4', quarantinedAt: null };
let persistedAsset = finalAsset;
const db = { select(projection) {
  let params = [];
  return { from(table) { this.table = table; return this; }, where(condition) { params = new PgDialect().sqlToQuery(condition).params; return this; },
    innerJoin() { return this; }, orderBy() { return this; }, limit() { return this; }, then(resolve, reject) {
    let rows = [];
    if (this.table === mediaAssets && persistedAsset?.accountId === params[0]) {
      if (projection?.asset) {
        const [accountId, jobId, pathname, kind, status] = params;
        if (persistedAsset.jobId === jobId && persistedAsset.privatePathname === pathname && persistedAsset.kind === kind
          && records.some(job => job.accountId === accountId && job.id === jobId && job.status === status && !job.videoDeletedAt)) {
          rows = [{ asset: { ...persistedAsset } }];
        }
      } else if (persistedAsset.id === params[1]) rows = [{ ...persistedAsset }];
    }
    if (this.table === videoJobs) {
      rows = records.filter(job => params.length === 1 && job.id === params[0]
        || job.accountId === params[0] && (params.length === 1 || job.id === params[1]));
    }
    return Promise.resolve(rows).then(resolve, reject);
  } };
} };
mock.module('../../db/client.js', { namedExports: { database: () => db } });
let blobReads = 0;
let storedBytes = Buffer.from('video');
let afterBlobRead;
mock.module('../../lib/video-os-private-blob.js', { namedExports: { ...privateBlob, getPrivateBlob: async pathname => {
  blobReads++; assert.equal(pathname, accepted.output.privatePathname);
  return { blob: { etag: 'test-etag' }, stream: (async function* () { yield storedBytes; afterBlobRead?.(); })() };
} } });
const { default: history } = await import('../../routes/video-os-lite/results-v2.js');
const { default: finalize } = await import('../../api/video-os-lite/finalize-v2.js');
const { default: download } = await import('../../api/video-os-lite/download-v2.js');
const { default: asset } = await import('../../routes/video-os-lite/asset.js');
process.env.VIDEO_OS_SESSION_SECRET = 'synthetic-contract-test-secret';

let issuedSession = 0;
async function call(handler, { accountId = accepted.accountId, method = 'GET', jobId = accepted.id, url, admin = false } = {}) {
  const token = accountId ? makeSession(accountId, `${accountId}@example.test`, 3600 + issuedSession++) : null;
  const chunks = [];
  const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, write(value) { chunks.push(value); }, end(value) {
    if (Buffer.isBuffer(value)) this.write(value);
    else if (value) this.body = JSON.parse(value);
  } };
  const headers = token ? { cookie: `vos_session=${encodeURIComponent(token)}` } : {};
  if (admin) headers['x-test-admin'] = 'true';
  await handler({ method, url: url || `/api/video-os-lite/download?jobId=${jobId}`, headers, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ jobId })); } }, res);
  return { status: res.statusCode, body: res.body, headers: res.headers, bytes: Buffer.concat(chunks).toString() };
}

const first = await call(history);
const freshSession = await call(history);
assert.deepEqual(freshSession.body, first.body, 'fresh session recovers real route DTOs');
assert.equal(first.body.results[0].tier, 'standard');
assert.equal(first.body.results[0].outputAccepted, true);
assert.equal(first.body.results[1].outputAccepted, false);
assert.equal(first.body.results[1].url, null);
assert.equal(first.body.results[2].outputAccepted, true);
assert.equal(first.body.results[2].url, null);
accepted.provider = 'heygen';
assert.equal((await call(history)).body.results[0].tier, 'premium');
assert.equal((await call(finalize, { method: 'POST' })).body.ready, true);
accepted.provider = 'sadtalker';
const acceptedOutput = accepted.output;
accepted.output = {};
assert.equal((await call(finalize, { method: 'POST' })).status, 202);
assert.equal((await call(download)).status, 409);
accepted.output = acceptedOutput;
accepted.status = 'failed';
assert.equal((await call(finalize, { method: 'POST' })).status, 409);
assert.equal((await call(download)).status, 409);
accepted.status = 'ready';
for (const handler of [history, finalize, download]) assert.equal((await call(handler, { accountId: null, method: handler === finalize ? 'POST' : 'GET' })).status, 401);
for (const handler of [finalize, download]) assert.equal((await call(handler, { accountId: 'wrong-owner', method: handler === finalize ? 'POST' : 'GET' })).status, 404);
assert.deepEqual((await call(history, { accountId: 'wrong-owner' })).body.results, []);
for (const [jobId, finalStatus, downloadStatus, ready] of [[accepted.id, 200, 200, true], [legacy.id, 202, 409, false], [deleted.id, 410, 410, false]]) {
  const f = await call(finalize, { jobId, method: 'POST' });
  assert.equal(f.status, finalStatus); assert.equal(f.body.ready, ready);
  assert.equal((await call(download, { jobId })).status, downloadStatus);
}
assert.equal(blobReads, 1, 'denied/unaccepted/deleted requests never read storage');
assert.equal((await call(download)).bytes, 'video');
storedBytes = Buffer.from('other');
const corrupted = await call(download);
assert.equal(corrupted.status, 409);
assert.equal(corrupted.bytes, '', 'never stream bytes before identity verification');
storedBytes = Buffer.from('video');
// No mutation/backfill is performed on a status/history read.
assert.equal(legacy.output.acceptance, undefined);
// Notification gate uses the same evidence; no email is actually sent.
const repo = await import('../../db/repositories.js');
const notifications = await import('../../lib/video-os-notifications.js');
let emails = 0;
mock.module('../../db/repositories.js', { namedExports: { ...repo, getAccount: async () => ({ user: { email: 'synthetic@example.test' } }) } });
mock.module('../../lib/video-os-notifications.js', { namedExports: { ...notifications, sendRenderReadyEmail: async () => { emails++; } } });
process.env.VIDEO_OS_PUBLIC_ORIGIN = 'https://synthetic.example';
const { notifyRenderReady } = await import('../../lib/video-os-render-notify.js');
await notifyRenderReady(accepted, { ...accepted, justCompleted: true });
assert.equal(emails, 1);
for (const job of [legacy, deleted, { ...accepted, status: 'failed' }]) await notifyRenderReady(job, { ...job, justCompleted: true });
await notifyRenderReady(accepted, accepted);
assert.equal(emails, 1, 'legacy/unavailable/failed/replayed outputs never trigger ready email');

const { createAdminHandler } = await import('../../routes/video-os-lite/admin.js');
const admin = createAdminHandler({ isAdminRequest: req => Boolean(req.headers['x-test-admin']), opsWriter: async () => {} });
const finalRoutes = [
  [download, {}, 'attachment'],
  [download, { url: `/api/video-os-lite/download?jobId=${accepted.id}&disposition=inline` }, 'inline'],
  [asset, { url: `/api/video-os-lite/asset?assetId=${finalAsset.id}` }],
  [admin, { url: `/api/video-os-lite/admin?operation=video&jobId=${accepted.id}`, admin: true }, 'inline'],
];
for (const [handler, options, disposition] of finalRoutes) {
  const response = await call(handler, options);
  assert.equal(response.status, 200);
  assert.equal(response.bytes, 'video');
  if (disposition) assert.ok(response.headers['Content-Disposition'].startsWith(disposition));
  assert.equal(response.headers['Cache-Control'], 'private, no-store');
}
const priorReads = blobReads;
for (const [handler, options] of finalRoutes) {
  assert.equal((await call(handler, { ...options, admin: false, accountId: null })).status, 401);
  const otherOwner = await call(handler, { ...options, admin: false, accountId: 'wrong-owner' });
  assert.equal(otherOwner.status, handler === admin ? 401 : 404);
}
for (const unavailable of [null, { ...finalAsset, bytes: finalAsset.bytes + 1 }, { ...finalAsset, quarantinedAt: new Date() }]) {
  persistedAsset = unavailable;
  for (const [handler, options] of finalRoutes) {
    const response = await call(handler, options);
    const status = handler === asset && (!unavailable || unavailable.quarantinedAt) ? 404 : 410;
    assert.equal(response.status, status);
    assert.equal(response.bytes, '');
  }
}
assert.equal(blobReads, priorReads, 'unavailable or unauthorized final media never reads Blob');
for (const [handler, options] of finalRoutes) {
  persistedAsset = finalAsset;
  afterBlobRead = () => { persistedAsset = { ...finalAsset, quarantinedAt: new Date() }; };
  const interrupted = await call(handler, options);
  assert.equal(interrupted.status, 410);
  assert.equal(interrupted.bytes, '', 'quarantine during private verification prevents delivery');
  persistedAsset = finalAsset;
  afterBlobRead = undefined;
  storedBytes = Buffer.from('other');
  const corrupted = await call(handler, options);
  assert.equal(corrupted.status, 409);
  assert.equal(corrupted.bytes, '', 'integrity failure never streams partial data');
  storedBytes = Buffer.from('video');
}
if (process.argv.includes('--emit-history')) process.stdout.write(JSON.stringify(first.body));
