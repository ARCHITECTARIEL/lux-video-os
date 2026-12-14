import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import ffmpegPath from 'ffmpeg-static';

import {
  LUXIFY_CONTRACT_VERSION,
  LUXIFY_PROVIDER_CAPABILITY,
  LUXIFY_RENDER_MODE,
} from '../lib/luxify-contract.js';
import { finalOutputPath } from '../lib/video-os-output-acceptance.js';
import { PRIVATE_BLOB_CLASSIFICATIONS } from '../lib/video-os-private-blob.js';
import { issueLuxifyQuote, safeLuxifyQuoteProof, verifyLuxifyQuote } from '../lib/luxify-quote.js';
import { validateFinalMedia } from '../services/final-media-validation.js';
import { finishLuxifyMedia } from '../services/luxify-finisher.js';
import { disclosureBox } from '../services/luxify-local-overlays.js';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const IDEMPOTENCY = '22222222-2222-4222-8222-222222222222';
const IDENTITY = '33333333-3333-4333-8333-333333333333';
const LOOK_BINDINGS = [Object.freeze({ identityId: IDENTITY, providerLookId: 'look_a' })];
const ELIGIBILITY_REVISION = 'luxify-look-eligibility-v1:canary:finisher-r1';
const QUOTE_ENV = { VIDEO_OS_LUXIFY_720P_LUX_CREDITS: '41', VIDEO_OS_LUXIFY_1080P_LUX_CREDITS: '97' };
const QUOTE_SECRET = 'luxify-finisher-quote-secret-at-least-32-bytes';
const title = 'LUXIFY Generated Audio Proof';
const prompt = 'A cinematic provider clip with generated ambient audio.';
const quoteBinding = {
  accountId: 'account-luxify-finisher-proof',
  projectId: PROJECT,
  idempotencyKey: IDEMPOTENCY,
  title,
  prompt,
  lookBindings: LOOK_BINDINGS,
  eligibilityRevision: ELIGIBILITY_REVISION,
  aspectRatio: '16:9',
  resolution: '720p',
  durationSeconds: 4,
};
const quoteToken = issueLuxifyQuote(quoteBinding, {
  secret: QUOTE_SECRET,
  env: QUOTE_ENV,
  now: Date.parse('2026-10-11T18:00:00.000Z'),
  nonce: 'luxify-finisher-nonce-123456789',
}).token;
const quoteProof = safeLuxifyQuoteProof(verifyLuxifyQuote(quoteToken, quoteBinding, {
  secret: QUOTE_SECRET,
  env: QUOTE_ENV,
  now: Date.parse('2026-10-11T18:00:00.000Z'),
}));

const job = Object.freeze({
  id: 'job-luxify-finisher-proof',
  accountId: 'account-luxify-finisher-proof',
  projectId: PROJECT,
  idempotencyKey: IDEMPOTENCY,
  provider: 'heygen',
  format: 'landscape',
  title,
  costCredits: 41,
  input: Object.freeze({
    contractVersion: LUXIFY_CONTRACT_VERSION,
    renderMode: LUXIFY_RENDER_MODE,
    providerCapability: LUXIFY_PROVIDER_CAPABILITY,
    projectId: PROJECT,
    idempotencyKey: IDEMPOTENCY,
    title,
    prompt,
    lookIdentityIds: Object.freeze([IDENTITY]),
    resolution: '720p',
    aspectRatio: '16:9',
    durationSeconds: 4,
    lookBindings: Object.freeze(LOOK_BINDINGS),
    eligibleLookIds: Object.freeze(['look_a']),
    eligibilityRevision: ELIGIBILITY_REVISION,
    quoteProof,
    renderAuthorization: Object.freeze({
      version: 1,
      accountId: 'account-luxify-finisher-proof',
      tier: 'premium',
      entitlementKey: 'liveRendering',
      sourceType: 'admin_tester_grant',
      sourceId: null,
      jobId: 'job-luxify-finisher-proof',
    }),
  }),
});

let directory;
let validMedia;
let videoOnlyMedia;

function makeMedia(output, { audio = true } = {}) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=0x1b263b:s=1280x720:r=2:d=4',
  ];
  if (audio) args.push('-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=8000:duration=4');
  args.push('-map', '0:v:0', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
  if (audio) args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '32k', '-shortest');
  args.push('-movflags', '+faststart', output);
  const result = spawnSync(ffmpegPath, args, { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(result.status, 0, `fixture ffmpeg failed: ${String(result.stderr).slice(-500)}`);
}

async function downloadFixture(fixture, _sourceUrl, target) {
  await copyFile(fixture, target);
  return (await stat(target)).size;
}

const FINISHING_OVERLAY_ENV = 'VIDEO_OS_LUXIFY_FINISHING_OVERLAY_ENABLED';

afterEach(() => {
  delete process.env[FINISHING_OVERLAY_ENV];
});

function averageRgb(buffer, width, box) {
  let r = 0, g = 0, b = 0, count = 0;
  for (let y = Math.max(0, box.y); y < Math.min(box.y + box.h, buffer.length / (width * 3)); y += 1) {
    for (let x = Math.max(0, box.x); x < Math.min(box.x + box.w, width); x += 1) {
      const offset = (y * width + x) * 3;
      r += buffer[offset]; g += buffer[offset + 1]; b += buffer[offset + 2];
      count += 1;
    }
  }
  if (!count) throw new Error('disclosure box sampling window is empty');
  return { r: r / count, g: g / count, b: b / count };
}

function extractFrameRgb(input, atSeconds, width, height) {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-ss', String(atSeconds), '-i', input, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, 'pipe:1'];
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`frame extraction failed: ${stderr.slice(-400)}`)));
  });
}

before(async () => {
  assert.ok(ffmpegPath, 'ffmpeg-static must provide its bundled binary');
  directory = await mkdtemp(join(tmpdir(), 'luxify-finisher-fixtures-'));
  validMedia = join(directory, 'valid.mp4');
  videoOnlyMedia = join(directory, 'video-only.mp4');
  makeMedia(validMedia);
  makeMedia(videoOnlyMedia, { audio: false });
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('LUXIFY validates then stores the exact provider bytes without replacing generated audio', async () => {
  const lifecycle = [];
  let stagedPath;
  let stored;
  let writeOptions;
  let classification;
  let requestedPath;
  const source = await readFile(validMedia);
  const sourceHash = createHash('sha256').update(source).digest('hex');

  const artifact = await finishLuxifyMedia(job, 'https://provider.invalid/luxify.mp4', {
    downloadProviderMedia: async (url, target) => {
      lifecycle.push('download');
      stagedPath = target;
      return downloadFixture(validMedia, url, target);
    },
    validateFinalMedia: async (...args) => {
      lifecycle.push('validate');
      return validateFinalMedia(...args);
    },
    putPrivateBlob: async (kind, pathname, body, options) => {
      lifecycle.push('store');
      classification = kind;
      requestedPath = pathname;
      writeOptions = options;
      const chunks = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      stored = Buffer.concat(chunks);
      return { pathname, created: true };
    },
  });

  assert.deepEqual(lifecycle, ['download', 'validate', 'store']);
  assert.deepEqual(stored, source, 'the provider MP4 and generated audio must remain byte-identical');
  assert.equal(classification, PRIVATE_BLOB_CLASSIFICATIONS.FINISHED_CUSTOMER_VIDEO);
  assert.equal(requestedPath, finalOutputPath(job.accountId, job.id, sourceHash));
  assert.deepEqual(writeOptions, { contentType: 'video/mp4', addRandomSuffix: false, allowOverwrite: false });
  assert.equal(artifact.privatePathname, requestedPath);
  assert.equal(artifact.sha256, sourceHash);
  assert.equal(artifact.bytes, source.length);
  assert.equal(artifact.sourceBytes, source.length);
  assert.equal(artifact.sourceDurationMs, 4_000);
  assert.equal(artifact.width, 1280);
  assert.equal(artifact.height, 720);
  assert.equal(artifact.acceptance.media.audioCodec, 'aac');
  assert.equal(artifact.acceptance.renderMode, LUXIFY_RENDER_MODE);
  await assert.rejects(stat(stagedPath), { code: 'ENOENT' });
});

test('LUXIFY decode failure never reaches private storage and cleans temporary bytes', async () => {
  let stagedPath;
  let writes = 0;
  await assert.rejects(
    finishLuxifyMedia(job, 'https://provider.invalid/video-only.mp4', {
      downloadProviderMedia: async (url, target) => {
        stagedPath = target;
        return downloadFixture(videoOnlyMedia, url, target);
      },
      putPrivateBlob: async () => { writes += 1; },
    }),
    error => error.failureCategory === 'FINAL_MEDIA_VALIDATION' && error.validationCode === 'AUDIO_STREAM_REQUIRED',
  );
  assert.equal(writes, 0);
  await assert.rejects(stat(stagedPath), { code: 'ENOENT' });
});

test('an identical LUXIFY retry targets one immutable content-addressed object', async () => {
  const objects = new Map();
  const writes = [];
  const run = () => finishLuxifyMedia(job, 'https://provider.invalid/luxify.mp4', {
    downloadProviderMedia: (url, target) => downloadFixture(validMedia, url, target),
    putPrivateBlob: async (_kind, pathname, body, options) => {
      const chunks = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const existing = objects.get(pathname);
      if (existing) assert.deepEqual(existing, bytes);
      else objects.set(pathname, bytes);
      writes.push({ pathname, options });
      return { pathname, created: !existing };
    },
  });

  const first = await run();
  const replay = await run();
  assert.equal(first.privatePathname, replay.privatePathname);
  assert.equal(first.sha256, replay.sha256);
  assert.equal(objects.size, 1);
  assert.deepEqual(writes.map(value => value.pathname), [first.privatePathname, first.privatePathname]);
  for (const write of writes) {
    assert.equal(write.options.addRandomSuffix, false);
    assert.equal(write.options.allowOverwrite, false);
  }
});

test('non-LUXIFY jobs fail before download or storage', async () => {
  let calls = 0;
  await assert.rejects(
    finishLuxifyMedia({ ...job, input: {} }, 'https://provider.invalid/not-luxify.mp4', {
      downloadProviderMedia: async () => { calls += 1; },
      putPrivateBlob: async () => { calls += 1; },
    }),
    error => error.code === 'LUXIFY_JOB_BINDING_INVALID' && error.failureCategory === 'FINAL_MEDIA_VALIDATION',
  );
  assert.equal(calls, 0);
});

test('with the finishing-overlay flag off, output stays byte-identical (default behavior unchanged)', async () => {
  const source = await readFile(validMedia);
  let stored;
  await finishLuxifyMedia(job, 'https://provider.invalid/luxify.mp4', {
    downloadProviderMedia: (url, target) => downloadFixture(validMedia, url, target),
    putPrivateBlob: async (_kind, pathname, body) => {
      const chunks = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      stored = Buffer.concat(chunks);
      return { pathname, created: true };
    },
  });
  assert.deepEqual(stored, source, 'flag-off path must remain byte-for-byte identical to today');
});

test('with the finishing-overlay flag on, the mandatory AI-disclosure label is burned in, full duration and exact dimensions preserved', async () => {
  process.env[FINISHING_OVERLAY_ENV] = 'true';
  let stored;
  const workdir = await mkdtemp(join(tmpdir(), 'luxify-finisher-overlay-out-'));
  try {
    const artifact = await finishLuxifyMedia(job, 'https://provider.invalid/luxify.mp4', {
      downloadProviderMedia: (url, target) => downloadFixture(validMedia, url, target),
      putPrivateBlob: async (_kind, pathname, body) => {
        const chunks = [];
        for await (const chunk of body) chunks.push(Buffer.from(chunk));
        stored = Buffer.concat(chunks);
        return { pathname, created: true };
      },
    });

    const source = await readFile(validMedia);
    assert.notDeepEqual(stored, source, 'overlay-enabled output must differ from the raw provider bytes');
    assert.equal(artifact.width, 1280, 'overlay pass must not change contracted width');
    assert.equal(artifact.height, 720, 'overlay pass must not change contracted height');
    assert.ok(Math.abs(artifact.durationMs - 4_000) <= 200, 'overlay pass must preserve the contracted duration');
    assert.equal(artifact.acceptance.media.videoCodec, 'h264');
    assert.equal(artifact.acceptance.media.audioCodec, 'aac');

    // Confirm the disclosure plate actually rendered at its documented
    // position: compare against a plain re-encode of the SAME source with no
    // drawtext filter at all, isolating the overlay's effect from ordinary
    // re-encode noise. The disclosure box must differ meaningfully between
    // the two; a safe region far from the box (frame center) must not.
    const { writeFile } = await import('node:fs/promises');
    const overlayPath = join(workdir, 'overlay.mp4');
    const plainPath = join(workdir, 'plain.mp4');
    await writeFile(overlayPath, stored);
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, ['-y', '-i', validMedia, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'copy', plainPath], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', c => { stderr += c; });
      child.on('close', code => code === 0 ? resolve() : reject(new Error(`baseline re-encode failed: ${stderr.slice(-400)}`)));
    });

    const box = disclosureBox(1280, 720);
    const sampleBox = { x: box.x + 4, y: box.y + 4, w: Math.max(1, box.w - 8), h: Math.max(1, box.h - 8) };
    const centerBox = { x: 580, y: 300, w: 120, h: 120 };
    const [overlayDisclosure, plainDisclosure] = await Promise.all([
      extractFrameRgb(overlayPath, 3.5, 1280, 720).then(f => averageRgb(f, 1280, sampleBox)),
      extractFrameRgb(plainPath, 3.5, 1280, 720).then(f => averageRgb(f, 1280, sampleBox)),
    ]);
    const [overlayCenter, plainCenter] = await Promise.all([
      extractFrameRgb(overlayPath, 3.5, 1280, 720).then(f => averageRgb(f, 1280, centerBox)),
      extractFrameRgb(plainPath, 3.5, 1280, 720).then(f => averageRgb(f, 1280, centerBox)),
    ]);
    const delta = (a, b) => Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
    const boxDelta = delta(overlayDisclosure, plainDisclosure);
    const centerDelta = delta(overlayCenter, plainCenter);
    assert.ok(boxDelta > 15, `disclosure box should differ from the no-overlay baseline there, got delta ${boxDelta} (${JSON.stringify({ overlayDisclosure, plainDisclosure })})`);
    assert.ok(centerDelta < 5, `frame center (far from the disclosure box) should match the no-overlay baseline, got delta ${centerDelta} (${JSON.stringify({ overlayCenter, plainCenter })})`);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
});

test('malformed persisted LUXIFY jobs fail before provider download', async () => {
  for (const mutate of [
    value => { delete value.input.quoteProof; },
    value => { delete value.input.lookBindings; },
    value => { value.input.script = 'Presenter words must not enter LUXIFY.'; },
    value => { value.input.voice = { voiceId: 'voice_1' }; },
  ]) {
    const malformed = structuredClone(job);
    mutate(malformed);
    let calls = 0;
    await assert.rejects(
      finishLuxifyMedia(malformed, 'https://provider.invalid/malformed.mp4', {
        downloadProviderMedia: async () => { calls += 1; },
        putPrivateBlob: async () => { calls += 1; },
      }),
      error => error.code === 'LUXIFY_JOB_BINDING_INVALID' && error.failureCategory === 'FINAL_MEDIA_VALIDATION',
    );
    assert.equal(calls, 0);
  }
});
