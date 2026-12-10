import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import ffmpegPath from 'ffmpeg-static';

import { validateIdentityUpload } from '../lib/identity-upload.js';
import {
  DERIVATION_VERSION,
  ENROLLMENT_MEDIA_CONSENT_PURPOSE,
  ENROLLMENT_MEDIA_LIMITS,
  EnrollmentMediaError,
  extractionDurationsDisagree,
  logEnrollmentInspectionFailure,
  logStreamGap,
  prepareEnrollmentMedia,
  redactMediaDiagnostics,
} from '../services/enrollment-media.js';

let workdir;
let extractionRoot;
let baseMp4;
let validPayload;
let validMov;
let validWebm;
let videoOnly;
let audioOnly;
let silentMedia;
let oversizedDimensions;
let excessiveDuration;
let shortDuration;
let streamDurationMismatch;
let unsupportedCodec;
let excessiveFrameRate;
let excessivePixelArea;
let excessivePixelRate;
let longCompressedAudio;
let durationlessWebm;
let durationlessShortWebm;

function runFfmpeg(args, timeout = 90_000) {
  const result = spawnSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    shell: false,
  });
  assert.equal(result.status, 0, result.stderr || `FFmpeg exited ${result.status}`);
}

function makeMp4(output, { duration = 5.2, size = '160x120', audioSource = `sine=frequency=440:sample_rate=48000:duration=${duration}`, rate = 5 } = {}) {
  runFfmpeg([
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=${duration}`,
    '-f', 'lavfi', '-i', audioSource,
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', '-f', 'mp4', output,
  ]);
}

function sha256(pathname) {
  return createHash('sha256').update(readFileSync(pathname)).digest('hex');
}

function request(pathname, overrides = {}) {
  const sourceSha256 = overrides.expectedSha256 || sha256(pathname);
  return {
    filePath: pathname,
    expectedSha256: sourceSha256,
    consent: overrides.consent === undefined ? {
      granted: true,
      purpose: ENROLLMENT_MEDIA_CONSENT_PURPOSE,
      sourceSha256,
    } : overrides.consent,
    tempRoot: extractionRoot,
  };
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof EnrollmentMediaError);
    assert.equal(error.code, code);
    assert.equal(error.failureCategory, 'ENROLLMENT_MEDIA');
    assert.doesNotMatch(error.message, /lux-enrollment|\\|\//i);
    return true;
  });
}

async function largestTemporaryFile(root) {
  let largest = 0;
  try {
    for (const directory of await readdir(root, { withFileTypes: true })) {
      if (!directory.isDirectory()) continue;
      const nested = path.join(root, directory.name);
      for (const entry of await readdir(nested, { withFileTypes: true })) {
        if (entry.isFile()) largest = Math.max(largest, (await stat(path.join(nested, entry.name))).size);
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return largest;
}

before(() => {
  assert.ok(ffmpegPath, 'ffmpeg-static must provide a bundled binary');
});

before(async () => {
  workdir = await mkdtemp(path.join(os.tmpdir(), 'lux-enrollment-test-'));
  extractionRoot = await mkdtemp(path.join(os.tmpdir(), 'lux-enrollment-extract-'));
  baseMp4 = path.join(workdir, 'base.mp4');
  validPayload = path.join(workdir, 'phone-upload.payload');
  validMov = path.join(workdir, 'phone-upload.movdata');
  validWebm = path.join(workdir, 'phone-upload.webmdata');
  videoOnly = path.join(workdir, 'video-only.mp4');
  audioOnly = path.join(workdir, 'audio-only.mp4');
  silentMedia = path.join(workdir, 'silent.mp4');
  oversizedDimensions = path.join(workdir, 'oversized-dimensions.mp4');
  excessiveDuration = path.join(workdir, 'excessive-duration.mp4');
  shortDuration = path.join(workdir, 'short-duration.mp4');
  streamDurationMismatch = path.join(workdir, 'stream-duration-mismatch.mp4');
  unsupportedCodec = path.join(workdir, 'unsupported-codec.mp4');
  excessiveFrameRate = path.join(workdir, 'excessive-frame-rate.mp4');
  excessivePixelArea = path.join(workdir, 'excessive-pixel-area.mp4');
  excessivePixelRate = path.join(workdir, 'excessive-pixel-rate.mp4');
  longCompressedAudio = path.join(workdir, 'long-compressed-audio.webm');
  durationlessWebm = path.join(workdir, 'durationless.webm');
  durationlessShortWebm = path.join(workdir, 'durationless-short.webm');

  makeMp4(baseMp4);
  runFfmpeg(['-display_rotation', '90', '-i', baseMp4, '-map', '0', '-c', 'copy', '-f', 'mp4', validPayload]);
  runFfmpeg(['-i', baseMp4, '-map', '0', '-c', 'copy', '-f', 'mov', validMov]);
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=5:duration=5.2',
    '-f', 'lavfi', '-i', 'sine=frequency=550:sample_rate=48000:duration=5.2',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libvpx-vp9', '-deadline', 'realtime',
    '-cpu-used', '8', '-b:v', '180k', '-c:a', 'libopus', '-shortest', '-f', 'webm', validWebm,
  ]);
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=5:duration=5.2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an', '-f', 'mp4', videoOnly,
  ]);
  runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5.2',
    '-c:a', 'aac', '-vn', '-f', 'mp4', audioOnly,
  ]);
  makeMp4(silentMedia, { audioSource: 'sine=frequency=440:sample_rate=48000:duration=5.2,volume=0.001' });
  makeMp4(oversizedDimensions, { size: '4100x16', rate: 1 });
  makeMp4(excessiveDuration, { duration: 60.5, size: '64x64', rate: 1 });
  makeMp4(shortDuration, { duration: 4 });
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=5:duration=5.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mp4', streamDurationMismatch,
  ]);
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=5:duration=5.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5.2',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'mpeg4', '-q:v', '5',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-f', 'mp4', unsupportedCodec,
  ]);
  makeMp4(excessiveFrameRate, { duration: 0.1, size: '64x64', rate: 121 });
  makeMp4(excessivePixelArea, { duration: 1.1, size: '3072x3072', rate: 1 });
  makeMp4(excessivePixelRate, { duration: 0.1, size: '3840x2160', rate: 61 });
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=5:duration=5.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=120',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libvpx-vp9', '-deadline', 'realtime',
    '-cpu-used', '8', '-b:v', '80k', '-c:a', 'libopus', '-b:a', '12k',
    '-live', '1', '-f', 'webm', longCompressedAudio,
  ]);
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=10:duration=5.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5.2',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libvpx', '-deadline', 'realtime',
    '-cpu-used', '8', '-b:v', '40k', '-c:a', 'libopus', '-shortest', '-live', '1',
    '-f', 'webm', durationlessWebm,
  ]);
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=10:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libvpx', '-deadline', 'realtime',
    '-cpu-used', '8', '-b:v', '40k', '-c:a', 'libopus', '-shortest', '-live', '1',
    '-f', 'webm', durationlessShortWebm,
  ]);
});

function webmHeaderDeclaresDuration(buffer) {
  const cluster = buffer.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
  const header = cluster > 0 ? buffer.subarray(0, cluster) : buffer.subarray(0, Math.min(buffer.length, 4096));
  return header.includes(Buffer.from([0x44, 0x89]));
}

after(async () => {
  await rm(workdir, { recursive: true, force: true });
  await rm(extractionRoot, { recursive: true, force: true });
});

test('real MP4 bytes with an unrelated extension produce compatible bounded enrollment audio', async () => {
  const result = await prepareEnrollmentMedia(request(validPayload));
  assert.equal(result.derivationVersion, DERIVATION_VERSION);
  assert.equal(result.audioMimeType, 'audio/wav');
  assert.equal(result.audioBytes, result.audioBuffer.length);
  assert.ok(result.audioBytes > 44 && result.audioBytes <= ENROLLMENT_MEDIA_LIMITS.maxAudioBytes);
  assert.equal(result.audioSha256, createHash('sha256').update(result.audioBuffer).digest('hex'));
  assert.equal(result.source.sha256, sha256(validPayload));
  assert.equal(result.source.container, 'mp4');
  assert.equal(result.source.mimeType, 'video/mp4');
  assert.equal(result.source.videoCodec, 'h264');
  assert.equal(result.source.audioCodec, 'aac');
  assert.equal(result.source.fullDecode, true);
  assert.equal(Math.abs(result.source.rotationDegrees), 90);
  assert.ok(result.durationMs >= ENROLLMENT_MEDIA_LIMITS.minDurationMs);
  assert.ok(result.audioAnalysis.rmsDbfs >= result.audioAnalysis.minimumRmsDbfs);
  assert.equal(result.audioAnalysis.speechOrIdentityClassified, false);

  const identityUpload = validateIdentityUpload({
    kind: 'voice',
    dataUrl: `data:audio/wav;base64,${result.audioBuffer.toString('base64')}`,
  });
  assert.equal(identityUpload.contentType, 'audio/wav');
  assert.equal(identityUpload.codec, 'pcm-16');
  assert.equal(identityUpload.channels, 1);
  assert.equal(identityUpload.sampleRate, 16_000);
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('a WebM without a container Duration element is timed from decoded timestamps', async () => {
  const bytes = await readFile(durationlessWebm);
  assert.equal(webmHeaderDeclaresDuration(bytes), false);
  const result = await prepareEnrollmentMedia(request(durationlessWebm));
  assert.equal(result.source.container, 'webm');
  assert.equal(result.source.mimeType, 'video/webm');
  assert.equal(result.source.videoCodec, 'vp8');
  assert.equal(result.source.audioCodec, 'opus');
  assert.ok(result.source.videoDurationMs >= ENROLLMENT_MEDIA_LIMITS.minDurationMs);
  assert.ok(result.source.videoDurationMs <= ENROLLMENT_MEDIA_LIMITS.maxDurationMs);
  assert.ok(result.durationMs >= 5_000 && result.durationMs <= 6_000);
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('a short WebM without a container Duration element still fails the 5 second minimum', async () => {
  assert.equal(webmHeaderDeclaresDuration(await readFile(durationlessShortWebm)), false);
  await rejectsWithCode(prepareEnrollmentMedia(request(durationlessShortWebm)), 'DURATION_MINIMUM');
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('real MOV and WebM containers are identified from bytes and fully decoded', async () => {
  const mov = await prepareEnrollmentMedia(request(validMov));
  assert.equal(mov.source.container, 'mov');
  assert.equal(mov.source.mimeType, 'video/quicktime');
  assert.equal(mov.source.videoCodec, 'h264');

  const webm = await prepareEnrollmentMedia(request(validWebm));
  assert.equal(webm.source.container, 'webm');
  assert.equal(webm.source.mimeType, 'video/webm');
  assert.equal(webm.source.videoCodec, 'vp9');
  assert.equal(webm.source.audioCodec, 'opus');
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('consent is required and bound to the exact expected source hash before extraction', async () => {
  await rejectsWithCode(prepareEnrollmentMedia(request(validPayload, { consent: null })), 'EXTRACTION_CONSENT_REQUIRED');
  const expectedSha256 = sha256(validPayload);
  await rejectsWithCode(prepareEnrollmentMedia(request(validPayload, {
    expectedSha256,
    consent: { granted: true, purpose: ENROLLMENT_MEDIA_CONSENT_PURPOSE, sourceSha256: '0'.repeat(64) },
  })), 'CONSENT_SOURCE_MISMATCH');
  const wrongSha = '0'.repeat(64);
  await rejectsWithCode(prepareEnrollmentMedia(request(validPayload, {
    expectedSha256: wrongSha,
    consent: { granted: true, purpose: ENROLLMENT_MEDIA_CONSENT_PURPOSE, sourceSha256: wrongSha },
  })), 'SOURCE_HASH_MISMATCH');
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('missing video, missing audio, and truncated bytes never produce enrollment audio', async () => {
  await assert.rejects(prepareEnrollmentMedia(request(audioOnly)), error => error instanceof EnrollmentMediaError);
  await rejectsWithCode(prepareEnrollmentMedia(request(videoOnly)), 'AUDIO_STREAM_REQUIRED');
  const malformed = path.join(workdir, 'malformed.payload');
  await writeFile(malformed, Buffer.from('not media bytes'));
  await assert.rejects(prepareEnrollmentMedia(request(malformed)), error => error instanceof EnrollmentMediaError);
  const truncated = path.join(workdir, 'truncated.payload');
  const bytes = await readFile(validPayload);
  await writeFile(truncated, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
  await assert.rejects(prepareEnrollmentMedia(request(truncated)), error => error instanceof EnrollmentMediaError);
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('near-silent extracted PCM is rejected by the explicit RMS threshold', async () => {
  await rejectsWithCode(prepareEnrollmentMedia(request(silentMedia)), 'AUDIO_NEAR_SILENT');
  assert.equal(ENROLLMENT_MEDIA_LIMITS.minimumAudioRmsDbfs, -50);
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('source byte, dimension, and duration limits fail closed', async () => {
  const oversized = path.join(workdir, 'oversized.bin');
  await writeFile(oversized, Buffer.from([0]));
  await truncate(oversized, ENROLLMENT_MEDIA_LIMITS.maxSourceBytes + 1);
  const arbitrarySha = 'a'.repeat(64);
  await rejectsWithCode(prepareEnrollmentMedia({
    filePath: oversized,
    expectedSha256: arbitrarySha,
    consent: { granted: true, purpose: ENROLLMENT_MEDIA_CONSENT_PURPOSE, sourceSha256: arbitrarySha },
    tempRoot: extractionRoot,
  }), 'SOURCE_BYTE_LIMIT');
  await rejectsWithCode(prepareEnrollmentMedia(request(oversizedDimensions)), 'DIMENSION_LIMIT');
  await rejectsWithCode(prepareEnrollmentMedia(request(shortDuration)), 'DURATION_MINIMUM');
  await rejectsWithCode(prepareEnrollmentMedia(request(excessiveDuration)), 'DURATION_LIMIT');
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('frame, decoded-pixel, and pixel-rate budgets reject hostile media before enrollment', async () => {
  await rejectsWithCode(prepareEnrollmentMedia(request(excessiveFrameRate)), 'FRAME_RATE_LIMIT');
  await rejectsWithCode(prepareEnrollmentMedia(request(excessivePixelArea)), 'PIXEL_AREA_LIMIT');
  await rejectsWithCode(prepareEnrollmentMedia(request(excessivePixelRate)), 'PIXEL_RATE_LIMIT');
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('a real long compressed audio stream hits the during-write cap and leaves no temporary output', async () => {
  let monitoring = true;
  let largestObserved = 0;
  const monitor = (async () => {
    while (monitoring) {
      largestObserved = Math.max(largestObserved, await largestTemporaryFile(extractionRoot));
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  })();
  try {
    await rejectsWithCode(prepareEnrollmentMedia(request(longCompressedAudio)), 'DURATION_LIMIT');
  } finally {
    monitoring = false;
    await monitor;
  }
  assert.ok(largestObserved > 0, 'the real FFmpeg output must be observed while it is bounded');
  assert.ok(
    largestObserved <= ENROLLMENT_MEDIA_LIMITS.maxAudioWriteBytes + (64 * 1024),
    `${largestObserved} exceeded the FFmpeg write cap plus one bounded muxer chunk`,
  );
  assert.ok(largestObserved <= ENROLLMENT_MEDIA_LIMITS.maxAudioBytes, `${largestObserved} exceeded the stored-audio bound`);
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('one overall processing deadline bounds all FFmpeg passes', async () => {
  await rejectsWithCode(prepareEnrollmentMedia({ ...request(validPayload), timeoutMs: 1 }), 'FFMPEG_TIMEOUT');
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('unsupported codecs stay rejected, and a 5.2 second video with 8 seconds of audio is accepted at the shorter track', async () => {
  await rejectsWithCode(prepareEnrollmentMedia(request(unsupportedCodec)), 'VIDEO_CODEC_UNSUPPORTED');
  const result = await prepareEnrollmentMedia(request(streamDurationMismatch));
  assert.ok(result.durationMs >= 5_000 && result.durationMs < 6_000);
  assert.equal(result.durationMs, Math.min(result.source.videoDurationMs, result.source.audioDurationMs));
  assert.ok(result.source.audioDurationMs >= 7_500 && result.source.audioDurationMs <= 8_500);
  assert.ok(Math.abs(wavDurationMs(result.audioBuffer) - result.source.audioDurationMs) < 2);
  assert.deepEqual(await readdir(extractionRoot), []);
});

function withoutDefaultDuration(bytes) {
  const source = Buffer.from(bytes);
  const at = source.indexOf(Buffer.from([0x23, 0xe3, 0x83]));
  // Variable timestamps can already omit DefaultDuration. A constant rate
  // still writes it, and that element is what makes ffmpeg print an fps token.
  if (at < 0) return source;
  const sizeByte = source[at + 3];
  assert.equal(sizeByte & 0xc0, 0x80);
  const total = 3 + 1 + (sizeByte & 0x7f);
  const replacement = Buffer.alloc(total);
  replacement[0] = 0xec;
  replacement[1] = 0x80 | (total - 2);
  replacement.copy(source, at);
  return source;
}

function videoProbeLine(pathname) {
  const result = spawnSync(ffmpegPath, [
    '-hide_banner', '-nostdin', '-nostats', '-i', pathname,
    '-map', '0:v:0', '-frames:v', '0', '-an', '-f', 'null', '-',
  ], { encoding: 'utf8', timeout: 30_000, windowsHide: true, shell: false });
  const input = String(result.stderr || '').split('Stream mapping:')[0];
  const line = input.split(/\r?\n/).find(item => /:\s*Video:\s*/.test(item));
  assert.ok(line, result.stderr || 'inspection produced no video stream line');
  return line;
}

function assertChromeStyleProbe(line) {
  assert.match(line, /1k tbr/i);
  assert.match(line, /1k tbn/i);
  assert.doesNotMatch(line, /\bfps\b/i);
  assert.doesNotMatch(line, /\d+(?:\.\d+)?\s+fps/i);
}

async function makeVariableTimestampWebm(output) {
  // Millisecond timestamps that do not sit on a 24/25/30 fps grid. ffmpeg
  // then has no numeric fps token and prints Chrome's "1k tbr, 1k tbn".
  const timestampsMs = [0, 137, 409, 580, 1003, 1411, 1907, 2333, 3011, 3449, 4103, 4700, 5309, 5900];
  const select = timestampsMs.map(stamp => `eq(n\\,${stamp})`).join('+');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x224466:s=160x120:r=1000:d=6.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6.05',
    '-filter_complex', `[0:v]select='${select}',setpts=PTS-STARTPTS[v]`,
    '-map', '[v]', '-map', '1:a:0', '-fps_mode', 'vfr',
    '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '20k',
    '-c:a', 'libopus', '-shortest', '-f', 'webm', output,
  ]);
  await writeFile(output, withoutDefaultDuration(await readFile(output)));
}

async function makeHighRateWebm(output) {
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=130:duration=5.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5.2',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libvpx', '-deadline', 'realtime',
    '-cpu-used', '8', '-b:v', '20k', '-c:a', 'libopus', '-shortest', '-f', 'webm', output,
  ]);
  await writeFile(output, withoutDefaultDuration(await readFile(output)));
}

async function ffmpegShim(mode) {
  const shimPath = path.join(workdir, `ffmpeg-${mode}.mjs`);
  await writeFile(shimPath, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
const real = ${JSON.stringify(ffmpegPath)};
const args = process.argv.slice(2);
const framesFlag = args.indexOf('-frames:v');
const inspection = framesFlag >= 0 && args[framesFlag + 1] === '0';
const audio = args.includes('pcm_s16le');
if (!inspection && !audio) {
  const frames = ${mode === 'zero-duration' ? 8 : 0};
  const microseconds = ${mode === 'zero-duration' ? 0 : 5_200_000};
  process.stdout.write('frame=' + frames + '\\nout_time_us=' + microseconds + '\\nprogress=end\\n');
  process.exit(0);
}
const child = spawn(real, args, { stdio: 'inherit' });
child.on('error', () => process.exit(1));
child.on('exit', code => process.exit(code ?? 1));
`);
  await chmod(shimPath, 0o755);
  return shimPath;
}

test('a Chrome-style variable-frame-rate WebM without an fps token derives a rate at or below 120', async () => {
  const fixture = path.join(workdir, 'chrome-vfr.webm');
  await makeVariableTimestampWebm(fixture);
  const line = videoProbeLine(fixture);
  assertChromeStyleProbe(line);
  assert.match(line, /vp8/i);
  const result = await prepareEnrollmentMedia(request(fixture));
  assert.equal(result.source.container, 'webm');
  assert.equal(result.source.mimeType, 'video/webm');
  assert.equal(result.source.videoCodec, 'vp8');
  assert.equal(result.source.audioCodec, 'opus');
  assert.ok(result.source.videoDurationMs >= ENROLLMENT_MEDIA_LIMITS.minDurationMs);
  assert.ok(result.source.videoDurationMs <= ENROLLMENT_MEDIA_LIMITS.maxDurationMs);
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('a variable-frame-rate WebM whose decoded rate is over 120 fps still fails', async () => {
  const fixture = path.join(workdir, 'chrome-vfr-high.webm');
  await makeHighRateWebm(fixture);
  assertChromeStyleProbe(videoProbeLine(fixture));
  await rejectsWithCode(prepareEnrollmentMedia(request(fixture)), 'FRAME_RATE_LIMIT');
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('a variable-frame-rate decode with zero frames or zero duration fails closed', async () => {
  const fixture = path.join(workdir, 'chrome-vfr-zero.webm');
  await makeVariableTimestampWebm(fixture);
  assertChromeStyleProbe(videoProbeLine(fixture));
  // A header-only WebM does not finish decode with frame=0, so the decode
  // progress is mocked. Inspection still uses the real Chrome-style file.
  const zeroFrames = await ffmpegShim('zero-frames');
  const zeroDuration = await ffmpegShim('zero-duration');
  await rejectsWithCode(prepareEnrollmentMedia({ ...request(fixture), ffmpegPath: zeroFrames }), 'FRAME_RATE_UNAVAILABLE');
  await rejectsWithCode(prepareEnrollmentMedia({ ...request(fixture), ffmpegPath: zeroDuration }), 'FRAME_RATE_UNAVAILABLE');
  assert.deepEqual(await readdir(extractionRoot), []);
});

test('safari-style fragmented MP4 and live WebM reach audio extraction', async () => {
  const fragmented = path.join(workdir, 'safari-fragmented.mp4');
  const liveWebm = path.join(workdir, 'safari-live.webm');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15:duration=5.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5.5',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    '-c:a', 'aac', '-b:a', '64k',
    '-metadata:s:v:0', 'rotate=90',
    '-movflags', '+empty_moov+default_base_moof+frag_keyframe',
    '-frag_duration', '1000000',
    '-f', 'mp4', fragmented,
  ]);
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15:duration=5.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5.5',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '180k',
    '-c:a', 'libopus', '-b:a', '32k',
    '-cluster_time_limit', '1000', '-live', '1',
    '-f', 'webm', liveWebm,
  ]);
  for (const fixture of [fragmented, liveWebm]) {
    const result = await prepareEnrollmentMedia(request(fixture));
    assert.ok(result.audioBytes > 44);
    assert.match(result.source.inspectionVersion, /inspect=tolerant\/decode=(?:explode|tolerant)$/);
  }
  const mp4 = await readFile(fragmented);
  assert.equal(mp4.subarray(4, 8).toString('ascii'), 'ftyp');
  const webm = await readFile(liveWebm);
  assert.equal(webm.includes(Buffer.from([0x1c, 0x53, 0xbb, 0x6b])), false);
});

test('inspection failure logs a redacted diagnostic without ids, emails, or file names', async () => {
  const stderr = [
    'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from /tmp/lux-enrollment-extract-source-abc/phone-video.mp4:',
    'Stream #0:0(und): Video: h264 (Baseline)',
    'Stream #0:1(und): Audio: aac',
    'owner@example.com 11111111-1111-4111-8111-111111111111',
    'C:\\Users\\ariel\\secret-clip.mp4',
  ].join('\n');
  const tail = redactMediaDiagnostics(stderr, {
    sourcePath: '/tmp/lux-enrollment-extract-source-abc/phone-video.mp4',
    temporaryRoot: '/tmp/lux-enrollment-extract-source-abc',
  });
  assert.match(tail, /<src>/);
  assert.match(tail, /<tmp>/);
  assert.equal(tail.includes('phone-video.mp4'), false);
  assert.equal(tail.includes('secret-clip'), false);
  assert.equal(tail.includes('owner@example.com'), false);
  assert.equal(tail.includes('11111111-1111-4111-8111-111111111111'), false);
  assert.equal(tail.includes('/tmp/'), false);

  const broken = path.join(workdir, 'broken-ftyp.mp4');
  const body = Buffer.alloc(32);
  body.writeUInt32BE(24, 0);
  body.write('ftypisom', 4);
  await writeFile(broken, body);
  const logs = [];
  const original = console.log;
  console.log = line => logs.push(String(line));
  try {
    await rejectsWithCode(prepareEnrollmentMedia({
      ...request(broken),
      accountIdHash: 'a'.repeat(24),
    }), 'MEDIA_INSPECTION_FAILED');
  } finally {
    console.log = original;
  }
  const event = logs.map(line => JSON.parse(line)).find(item => item.event === 'enrollment.media.inspection_failed');
  assert.ok(event);
  assert.equal(event.accountIdHash, 'a'.repeat(24));
  assert.equal(event.containerGuess, 'ftyp:isom');
  assert.equal(event.byteSize, body.length);
  const serialized = JSON.stringify(event);
  assert.equal(serialized.includes(broken), false);
  assert.equal(serialized.includes('broken-ftyp'), false);
  assert.doesNotMatch(serialized, /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  assert.doesNotMatch(serialized, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  const direct = logEnrollmentInspectionFailure({
    result: { code: 1, signal: null, stderr },
    pathname: '/tmp/lux-enrollment-extract-source-abc/phone-video.mp4',
    byteSize: 32,
    temporaryRoot: '/tmp/lux-enrollment-extract-source-abc',
    prefix: body,
    accountIdHash: 'not-a-masked-id',
    log: () => {},
  });
  assert.equal(direct.accountIdHash, undefined);
  assert.equal(direct.stderrTail.includes('phone-video.mp4'), false);
});

test('inspection diagnostics omit camera-roll title, artist, and location', async () => {
  const tagged = path.join(workdir, 'tagged-roll.mp4');
  runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-metadata', 'title=Summer Trip',
    '-metadata', 'artist=Ariel Example',
    '-metadata', 'location=+37.3317-122.0308/',
    '-metadata', 'comment=private beach note',
    '-f', 'mp4', tagged,
  ]);
  const probe = spawnSync(ffmpegPath, ['-hide_banner', '-i', tagged, '-f', 'null', '-'], { encoding: 'utf8' });
  const raw = String(probe.stderr || '');
  assert.match(raw, /Summer Trip/);
  assert.match(raw, /Ariel Example/);
  const tail = redactMediaDiagnostics(raw, { sourcePath: tagged, temporaryRoot: workdir });
  for (const secret of ['Summer Trip', 'Ariel Example', 'private beach note', '37.3317', '122.0308', 'location']) {
    assert.equal(tail.includes(secret), false, secret);
  }
  assert.equal(tail.includes(tagged), false);
  assert.ok(tail.split('\n').every(line => line.length <= 160));
  const logged = logEnrollmentInspectionFailure({
    result: { code: 1, signal: null, stderr: raw },
    pathname: tagged,
    byteSize: 32,
    temporaryRoot: workdir,
    prefix: await readFile(tagged),
    log: () => {},
  });
  const serialized = JSON.stringify(logged);
  assert.equal(serialized.includes('Summer Trip'), false);
  assert.equal(serialized.includes('Ariel Example'), false);
  assert.equal(serialized.includes('private beach note'), false);
  assert.equal(serialized.includes('37.3317'), false);
  assert.equal(serialized.includes(tagged), false);
});

function wavDurationMs(buffer) {
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'data') return (size / 32_000) * 1_000;
    offset += 8 + size + (size % 2);
  }
  assert.fail('extracted audio has no WAV data chunk');
}

function offsetMp4(output, videoSeconds, audioSeconds) {
  runFfmpeg([
    '-f', 'lavfi', '-i', `testsrc2=size=64x64:rate=2:duration=${videoSeconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${audioSeconds}`,
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mp4', output,
  ], 120_000);
}

test('phone clock skew within 2 seconds keeps the shorter duration and the full WAV', async () => {
  const cases = [
    ['audio-shorter-1.2.mp4', 15, 13.8, 'audio'],
    ['video-shorter-1.2.mp4', 13.8, 15, 'video'],
    ['audio-shorter-1.9.mp4', 15, 13.1, 'audio'],
    ['video-shorter-1.9.mp4', 13.1, 15, 'video'],
  ];
  for (const [name, videoSeconds, audioSeconds, shorterTrack] of cases) {
    const pathname = path.join(workdir, name);
    offsetMp4(pathname, videoSeconds, audioSeconds);
    const result = await prepareEnrollmentMedia(request(pathname));
    const video = result.source.videoDurationMs;
    const audio = result.source.audioDurationMs;
    const gap = Math.abs(video - audio);
    assert.ok(gap > 900 && gap <= 2_000, `${name} gap ${gap} video ${video} audio ${audio}`);
    const shorter = Math.min(video, audio);
    assert.equal(result.durationMs, shorter, name);
    assert.equal(result.source.durationMs, shorter, name);
    assert.equal(shorterTrack === 'audio' ? audio : video, shorter, name);
    const wavMs = wavDurationMs(result.audioBuffer);
    assert.ok(Math.abs(wavMs - audio) < 2, `${name} wav ${wavMs} audio ${audio}`);
    if (shorterTrack === 'video') assert.ok(wavMs > shorter + 900, `${name} wav was trimmed to the video`);
    else assert.ok(Math.abs(wavMs - shorter) < 2, `${name} wav was not the full audio track`);
    assert.equal(result.audioBytes, result.audioBuffer.length);
  }
});

test('a track under 5 seconds or over 60 seconds keeps its own duration code', async () => {
  const shortAudio = path.join(workdir, 'video-12-audio-4.2.mp4');
  const longAudio = path.join(workdir, 'video-12-audio-61.mp4');
  offsetMp4(shortAudio, 12, 4.2);
  offsetMp4(longAudio, 12, 61);
  await rejectsWithCode(prepareEnrollmentMedia(request(shortAudio)), 'DURATION_MINIMUM');
  await rejectsWithCode(prepareEnrollmentMedia(request(longAudio)), 'DURATION_LIMIT');
});

test('a 12 second video with 17.8 seconds of audio succeeds, keeps the full WAV, and logs the gap', async () => {
  const pathname = path.join(workdir, 'iphone-gap-video-short.mp4');
  offsetMp4(pathname, 12, 17.8);
  const logs = [];
  const result = await prepareEnrollmentMedia({
    ...request(pathname),
    accountIdHash: 'abc123abc123abc123abc123',
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  assert.ok(result.durationMs >= 11_500 && result.durationMs <= 12_500, `duration ${result.durationMs}`);
  assert.equal(result.durationMs, result.source.durationMs);
  assert.equal(result.durationMs, Math.min(result.source.videoDurationMs, result.source.audioDurationMs));
  assert.ok(result.source.audioDurationMs >= 17_000 && result.source.audioDurationMs <= 18_500);
  const wavMs = wavDurationMs(result.audioBuffer);
  assert.ok(Math.abs(wavMs - result.source.audioDurationMs) < 2, `wav ${wavMs}`);
  assert.ok(wavMs > result.durationMs + 4_000);
  const gap = logs.find(item => item.event === 'enrollment.media.stream_gap');
  assert.ok(gap);
  assert.equal(logs.filter(item => item.event === 'enrollment.media.stream_gap').length, 1);
  assert.equal(gap.container, 'mp4');
  assert.equal(gap.videoCodec, 'h264');
  assert.equal(gap.audioCodec, 'aac');
  assert.equal(gap.processArch, process.arch);
  assert.equal(gap.videoMs, result.source.videoDurationMs);
  assert.equal(gap.audioMs, result.source.audioDurationMs);
  assert.equal(gap.gapMs, Math.abs(gap.videoMs - gap.audioMs));
  assert.ok(gap.gapMs > 5_000);
  assert.ok(Math.abs(gap.extractionMs - gap.audioMs) <= 500);
  assert.ok(gap.containerDurationMs >= 17_000 && gap.containerDurationMs <= 18_500);
  const serialized = JSON.stringify(gap);
  assert.equal(serialized.includes(pathname), false);
  assert.equal(serialized.includes('iphone-gap'), false);
  assert.equal(serialized.includes(workdir), false);
  assert.equal(serialized.includes('abc123abc123abc123abc123'), false);
  assert.equal(gap.accountIdHash, undefined);
  assert.doesNotMatch(serialized, /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  assert.doesNotMatch(serialized, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
});

test('a 17.8 second video with 12 seconds of audio succeeds at the shorter audio track', async () => {
  const pathname = path.join(workdir, 'iphone-gap-audio-short.mp4');
  offsetMp4(pathname, 17.8, 12);
  const logs = [];
  const result = await prepareEnrollmentMedia({
    ...request(pathname),
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  assert.ok(result.durationMs >= 11_500 && result.durationMs <= 12_500, `duration ${result.durationMs}`);
  assert.equal(result.durationMs, result.source.audioDurationMs);
  assert.ok(result.source.videoDurationMs >= 17_000 && result.source.videoDurationMs <= 18_500);
  assert.ok(Math.abs(wavDurationMs(result.audioBuffer) - result.source.audioDurationMs) < 2);
  const gap = logs.find(item => item.event === 'enrollment.media.stream_gap');
  assert.ok(gap);
  assert.ok(gap.gapMs > 5_000);
});

test('an aligned 15 second file succeeds without a stream gap log', async () => {
  const pathname = path.join(workdir, 'aligned-15.mp4');
  offsetMp4(pathname, 15, 15);
  const logs = [];
  const result = await prepareEnrollmentMedia({
    ...request(pathname),
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  assert.ok(result.durationMs >= 14_500 && result.durationMs <= 15_500);
  assert.ok(Math.abs(result.source.videoDurationMs - result.source.audioDurationMs) <= ENROLLMENT_MEDIA_LIMITS.streamGapLogMs);
  assert.equal(logs.some(item => item.event === 'enrollment.media.stream_gap'), false);
});

test('a stream gap log records container duration and stream starts and drops paths and emails', () => {
  const stderr = [
    'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from /tmp/lux-enrollment/clock-skew-phone.mp4:',
    '  Duration: 00:00:17.81, start: 0.000000, bitrate: 88 kb/s',
    '  Stream #0:0(und): Video: h264, yuv420p, 64x64, 2 fps, start: 0.066000',
    '  Stream #0:1(und): Audio: aac, 48000 Hz, start: 0.021000',
    'owner@example.com 11111111-1111-4111-8111-111111111111',
  ].join('\n');
  const logged = [];
  const fields = logStreamGap({
    videoMs: 12_021,
    audioMs: 17_813,
    extractionMs: 17_813,
    container: '/tmp/lux-enrollment/clock-skew-phone.mp4 owner@example.com',
    videoCodec: 'h264',
    audioCodec: '11111111-1111-4111-8111-111111111111',
    inspectionStderr: stderr,
    log: (event, payload) => logged.push({ event, ...payload }),
  });
  assert.equal(fields.containerDurationMs, 17_810);
  assert.equal(fields.videoStartMs, 66);
  assert.equal(fields.audioStartMs, 21);
  assert.equal(fields.gapMs, 5_792);
  assert.equal(fields.container, undefined);
  assert.equal(fields.audioCodec, undefined);
  assert.equal(fields.videoCodec, 'h264');
  const serialized = JSON.stringify(logged[0]);
  assert.equal(logged[0].event, 'enrollment.media.stream_gap');
  assert.equal(serialized.includes('/tmp/'), false);
  assert.equal(serialized.includes('clock-skew-phone'), false);
  assert.equal(serialized.includes('owner@example.com'), false);
  assert.equal(serialized.includes('11111111-1111-4111-8111-111111111111'), false);
});

test('the same-pass extraction check still fails when the WAV and the progress timestamp differ by more than 500 ms', async () => {
  assert.equal(ENROLLMENT_MEDIA_LIMITS.extractionDurationConsistencyMs, 500);
  assert.equal(ENROLLMENT_MEDIA_LIMITS.streamGapLogMs, 2_000);
  assert.equal(extractionDurationsDisagree(10_000, 10_500), false);
  assert.equal(extractionDurationsDisagree(10_000, 10_501), true);
  assert.equal(extractionDurationsDisagree(10_501, 10_000), true);
  const wrapper = path.join(workdir, 'shift-extraction-progress.mjs');
  await writeFile(wrapper, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
const ffmpeg = ${JSON.stringify(ffmpegPath)};
const args = process.argv.slice(2);
const child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = '';
let stderr = '';
child.stdout.on('data', chunk => { stdout += chunk; });
child.stderr.on('data', chunk => { stderr += chunk; });
child.on('error', () => process.exit(127));
child.on('close', code => {
  const wav = args.includes('wav');
  if (wav) stdout = stdout.replace(/out_time_us=(\\d+)/g, (_, value) => 'out_time_us=' + (Number(value) + 600000));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(code ?? 1);
});
`);
  await chmod(wrapper, 0o755);
  const logs = [];
  await rejectsWithCode(prepareEnrollmentMedia({
    ...request(validPayload),
    ffmpegPath: wrapper,
    log: (event, fields) => logs.push({ event, ...fields }),
  }), 'STREAM_DURATION_MISMATCH');
  assert.equal(logs.some(item => item.event === 'enrollment.media.stream_gap'), false);
});

test('protocol paths are rejected without invoking FFmpeg', async () => {
  const sourceSha256 = 'b'.repeat(64);
  await rejectsWithCode(prepareEnrollmentMedia({
    filePath: 'https://example.invalid/phone.mp4',
    expectedSha256: sourceSha256,
    consent: { granted: true, purpose: ENROLLMENT_MEDIA_CONSENT_PURPOSE, sourceSha256 },
  }), 'INPUT_PROTOCOL_DENIED');
});
