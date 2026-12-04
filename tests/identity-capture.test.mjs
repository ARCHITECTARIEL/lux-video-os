import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  INSPECT_VIDEO_TIMEOUT_MS,
  PHOTO_CAPTURE_LIMITS,
  PHOTO_DOWNSCALE_LIMITS,
  PHOTO_TOO_SMALL_MESSAGE,
  UNREADABLE_VIDEO_LENGTH_MESSAGE,
  VIDEO_METADATA_ERROR_MESSAGE,
  browserPermissionHelp,
  cameraAccessMessage,
  formatDurationSeconds,
  inspectVideoFile,
  isUsableDuration,
  planPhotoDownscale,
  portraitCameraConstraintAttempts,
  portraitCropLayout,
  preferredRecorderMimeType,
  prefersNativePhotoCapture,
  recorderFileExtension,
  recordingWallClockSeconds,
  resolveVideoDuration,
  selectSnapshotEncoding,
  signedOutNotice,
  snapshotLayout,
  validateVideoFile,
  videoLengthError,
} from '../public/identity-capture.js';

test('recorder mime order stays on codec pairs the server accepts', () => {
  const choose = supported => preferredRecorderMimeType(type => supported.has(type));
  const safari = new Set([
    'video/mp4',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
  ]);
  const chromeWithAac = new Set([
    ...safari,
    'video/mp4;codecs=avc1,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ]);
  const chromeWithoutAac = new Set([
    'video/mp4',
    'video/mp4;codecs=avc1,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ]);
  const chromeWebmOnly = new Set([
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ]);
  const firefox = new Set(['video/webm', 'video/webm;codecs=vp8,opus']);
  assert.equal(choose(safari), 'video/mp4;codecs=avc1.42E01E,mp4a.40.2');
  assert.equal(choose(chromeWithAac), 'video/mp4;codecs=avc1.42E01E,mp4a.40.2');
  assert.equal(choose(chromeWithoutAac), 'video/mp4;codecs=avc1,opus');
  assert.equal(choose(chromeWebmOnly), 'video/webm;codecs=vp9,opus');
  assert.equal(choose(firefox), 'video/webm;codecs=vp8,opus');
  assert.equal(choose(new Set(['video/mp4', 'video/webm'])), '');
  for (const chosen of [choose(safari), choose(chromeWithAac), choose(chromeWithoutAac), choose(chromeWebmOnly), choose(firefox)]) {
    assert.notEqual(chosen, 'video/mp4');
    assert.match(chosen, /codecs=/);
  }
  assert.equal(recorderFileExtension('video/mp4;codecs=avc1.42E01E,mp4a.40.2'), 'mp4');
  assert.equal(recorderFileExtension('video/mp4;codecs=avc1,opus'), 'mp4');
  assert.equal(recorderFileExtension('video/webm;codecs=vp9,opus'), 'webm');
  assert.equal(recorderFileExtension('video/quicktime'), 'mov');
});

const limits = Object.freeze({
  maximumSizeInBytes: 100 * 1024 * 1024,
  minimumDurationSeconds: 5,
  maximumDurationSeconds: 60,
  maximumDimensionPx: 4096,
  allowedContentTypes: ['video/mp4', 'video/quicktime', 'video/webm'],
});

function controllableVideo(width = 640, height = 480) {
  return {
    preload: '',
    muted: false,
    playsInline: false,
    src: '',
    duration: Number.NaN,
    videoWidth: width,
    videoHeight: height,
    currentTime: 0,
    onloadedmetadata: null,
    onerror: null,
    ondurationchange: null,
    ontimeupdate: null,
    onseeked: null,
    onresize: null,
    onloadeddata: null,
    load() {},
    removeAttribute() { this.src = ''; },
  };
}

function inspectionDouble(video, extra = {}) {
  let timeoutFn = null;
  let timeoutMs = null;
  let revoked = 0;
  return {
    ...extra,
    createVideo: () => video,
    createObjectURL: () => 'blob:fixture',
    revokeObjectURL: () => { revoked += 1; },
    scheduleTimeout(fn, ms) { timeoutFn = fn; timeoutMs = ms; return 7; },
    cancelTimeout() {},
    timeoutMsSeen: () => timeoutMs,
    revoked: () => revoked,
    expire: () => timeoutFn(),
  };
}

function videoFile(overrides = {}) {
  return { name: 'clip.webm', type: 'video/webm', size: 2_000, lastModified: 1, ...overrides };
}

test('duration helpers treat Infinity, NaN, and zero as unreadable and keep a positive wall clock', () => {
  for (const duration of [Number.POSITIVE_INFINITY, Number.NaN, 0, -1]) {
    assert.equal(isUsableDuration(duration), false);
    assert.equal(videoLengthError(duration), UNREADABLE_VIDEO_LENGTH_MESSAGE);
    assert.deepEqual(resolveVideoDuration({ metadataDuration: duration, wallClockDuration: 8.5 }), {
      duration: 8.5,
      source: 'wall-clock',
    });
  }
  assert.deepEqual(resolveVideoDuration({ metadataDuration: 12, wallClockDuration: 12.4 }), { duration: 12, source: 'metadata' });
  assert.deepEqual(resolveVideoDuration({ metadataDuration: 12, wallClockDuration: 3 }), { duration: 3, source: 'wall-clock' });
  assert.deepEqual(resolveVideoDuration({ metadataDuration: 1, wallClockDuration: 15 }), { duration: 15, source: 'wall-clock' });
  assert.deepEqual(resolveVideoDuration({ metadataDuration: 1e101, wallClockDuration: 15 }), { duration: 15, source: 'wall-clock' });
  assert.deepEqual(resolveVideoDuration({ metadataDuration: 15 }), { duration: 15, source: 'metadata' });
  assert.deepEqual(resolveVideoDuration({ metadataDuration: Number.POSITIVE_INFINITY, wallClockDuration: 0 }), {
    duration: null,
    source: 'unreadable',
  });
  assert.equal(videoLengthError(12), null);
  assert.equal(videoLengthError(5), null);
  assert.equal(videoLengthError(60), null);
  assert.equal(videoLengthError(4.96), 'This video is 4.9 seconds. Record at least 5 seconds.');
  assert.equal(videoLengthError(3.2), 'This video is 3.2 seconds. Record at least 5 seconds.');
  assert.equal(videoLengthError(72.4), 'This video is 72.4 seconds. Keep it under 60 seconds.');
  assert.equal(videoLengthError(60.04), 'This video is 60.1 seconds. Keep it under 60 seconds.');
  assert.equal(formatDurationSeconds(4), '4.0');
});

test('recording wall-clock duration excludes paused time', () => {
  assert.equal(recordingWallClockSeconds({ startedAt: 1_000, stoppedAt: 11_000, pausedMs: 4_000 }), 6);
  assert.equal(recordingWallClockSeconds({ startedAt: 0, stoppedAt: 5_000, pausedMs: 0 }), 5);
  assert.equal(recordingWallClockSeconds({ startedAt: 0, stoppedAt: 4_000, pausedMs: 4_000 }), null);
  assert.equal(recordingWallClockSeconds({ startedAt: 20, stoppedAt: 10, pausedMs: 0 }), null);
  assert.equal(recordingWallClockSeconds({}), null);
});

test('camera denial and a missing camera use different plain messages', () => {
  assert.equal(cameraAccessMessage({ name: 'NotAllowedError' }, 'photo'), 'Camera access was denied. Choose a portrait instead.');
  assert.equal(cameraAccessMessage({ name: 'NotFoundError' }, 'photo'), 'No camera was found. Choose a portrait instead.');
  assert.equal(cameraAccessMessage({ name: 'NotReadableError' }, 'photo'), 'The camera could not be started. Choose a portrait instead.');
  assert.match(cameraAccessMessage({ name: 'NotAllowedError' }, 'video'), /Camera or microphone access was denied/);
  assert.match(cameraAccessMessage({ name: 'NotAllowedError' }, 'video', 'Mozilla/5.0 Chrome/120.0'), /In Chrome, select the lock icon/);
  assert.match(cameraAccessMessage({ name: 'NotAllowedError' }, 'video', 'Mozilla/5.0 Edg/120.0'), /In Edge/);
  assert.match(cameraAccessMessage({ name: 'NotAllowedError' }, 'video', 'Mozilla/5.0 Firefox/121.0'), /In Firefox/);
  assert.match(cameraAccessMessage({ name: 'NotAllowedError' }, 'video', 'Mozilla/5.0 (Macintosh) Safari/17.0'), /In Safari/);
  assert.match(cameraAccessMessage({ name: 'NotFoundError' }, 'video'), /No camera or microphone was found/);
  assert.match(cameraAccessMessage({ name: 'NotReadableError' }, 'video'), /camera is in use/);
  assert.match(cameraAccessMessage({ name: 'SecurityError' }, 'video'), /was denied/);
  assert.match(cameraAccessMessage({ name: 'AbortError' }, 'video'), /was not granted/);
  assert.equal(browserPermissionHelp('Mozilla/5.0 Chrome/120.0 Safari/537.36'), browserPermissionHelp('Chrome'));
  assert.doesNotMatch(cameraAccessMessage({ name: 'NotAllowedError' }, 'video'), /NotAllowedError/);
});

test('portrait snapshot layout stays inside 512 to 8192 pixels and the camera request is video only', () => {
  const hd = snapshotLayout(1280, 720);
  assert.equal(hd.canvasWidth, 1280);
  assert.equal(hd.canvasHeight, 720);
  assert.equal(snapshotLayout(320, 240), null);
  assert.equal(snapshotLayout(20_000, 100), null);
  assert.equal(snapshotLayout(0, 720), null);
  const large = snapshotLayout(9000, 6000);
  assert.ok(large.canvasWidth <= PHOTO_CAPTURE_LIMITS.maxSide);
  assert.ok(large.canvasHeight <= PHOTO_CAPTURE_LIMITS.maxSide);
  assert.ok(Math.min(large.canvasWidth, large.canvasHeight) >= PHOTO_CAPTURE_LIMITS.minSide);
  assert.equal(large.offsetX, 0);
  assert.equal(large.offsetY, 0);
  assert.equal(large.canvasWidth, large.drawWidth);
  assert.equal(large.canvasHeight, large.drawHeight);
  for (const attempt of portraitCameraConstraintAttempts()) {
    assert.equal(attempt.audio, false);
    assert.deepEqual(attempt.video.facingMode, { ideal: 'user' });
  }
  const [preferred, fallback] = portraitCameraConstraintAttempts();
  assert.equal(preferred.video.width.min, 1280);
  assert.equal(preferred.video.height.min, 720);
  assert.ok(preferred.video.width.ideal >= 1280);
  assert.ok(preferred.video.height.ideal >= 720);
  assert.equal(fallback.video.width.ideal, 1280);
  assert.equal(fallback.video.height.ideal, 720);
  assert.equal(fallback.video.width.min, undefined);
});

test('JPEG quality steps down, then the frame shrinks, until the photo is 3 MB or smaller', async () => {
  const stepped = await selectSnapshotEncoding({
    sourceWidth: 1280,
    sourceHeight: 720,
    measure: ({ quality }) => (quality > 0.7 ? 4_000_000 : 1_500_000),
  });
  assert.equal(stepped.ok, true);
  assert.equal(stepped.quality, 0.68);
  assert.equal(stepped.canvasWidth, 1280);
  assert.equal(stepped.canvasHeight, 720);
  assert.equal(stepped.bytes, 1_500_000);

  const shrunk = await selectSnapshotEncoding({
    sourceWidth: 4096,
    sourceHeight: 4096,
    measure: ({ canvasWidth, canvasHeight, quality }) => Math.ceil(canvasWidth * canvasHeight * quality),
  });
  assert.equal(shrunk.ok, true);
  assert.ok(shrunk.bytes > 0 && shrunk.bytes <= PHOTO_CAPTURE_LIMITS.maxBytes);
  assert.ok(shrunk.canvasWidth >= PHOTO_CAPTURE_LIMITS.minSide && shrunk.canvasWidth <= PHOTO_CAPTURE_LIMITS.maxSide);
  assert.ok(shrunk.canvasHeight >= PHOTO_CAPTURE_LIMITS.minSide && shrunk.canvasHeight <= PHOTO_CAPTURE_LIMITS.maxSide);
  assert.ok(shrunk.attempts.length < 40);

  const impossible = await selectSnapshotEncoding({
    sourceWidth: 512,
    sourceHeight: 512,
    measure: () => 9_000_000,
  });
  assert.equal(impossible.ok, false);
  assert.equal(impossible.reason, 'too-large');
  assert.equal((await selectSnapshotEncoding({ sourceWidth: 1, sourceHeight: 400, measure: () => 1 })).reason, 'unreadable-frame');
});

test('Take a photo uses the native camera on a phone and the in-page camera on a desktop', () => {
  assert.equal(prefersNativePhotoCapture({ coarsePointer: true, mobileUserAgentData: false, userAgent: 'Mozilla/5.0' }), true);
  assert.equal(prefersNativePhotoCapture({ coarsePointer: false, mobileUserAgentData: true, userAgent: 'Mozilla/5.0' }), true);
  assert.equal(prefersNativePhotoCapture({ coarsePointer: false, mobileUserAgentData: false, userAgent: 'Mozilla/5.0 (Linux; Android 14)' }), false);
  assert.equal(prefersNativePhotoCapture({ coarsePointer: null, mobileUserAgentData: null, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }), true);
  assert.equal(prefersNativePhotoCapture({ coarsePointer: null, mobileUserAgentData: null, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel)' }), true);
  assert.equal(prefersNativePhotoCapture({ coarsePointer: null, mobileUserAgentData: null, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), false);
});

test('a webcam frame is center-cropped to a square and a short side under 512 is rejected', () => {
  const landscape = portraitCropLayout(1920, 1080);
  assert.equal(landscape.ok, true);
  assert.equal(landscape.canvasWidth, 1080);
  assert.equal(landscape.canvasHeight, 1080);
  assert.equal(landscape.sourceX, 420);
  assert.equal(landscape.sourceY, 0);
  assert.equal(landscape.sourceSize, 1080);
  const portrait = portraitCropLayout(1080, 1920);
  assert.equal(portrait.sourceX, 0);
  assert.equal(portrait.sourceY, 420);
  assert.equal(portraitCropLayout(640, 480).reason, 'too-small');
});

test('phone photo downscale caps the long side, steps quality from 0.9 to 0.6, then shrinks without going under 512', async () => {
  assert.deepEqual([...PHOTO_DOWNSCALE_LIMITS.jpegQualities], [0.9, 0.8, 0.7, 0.6]);
  const phone = snapshotLayout(4032, 3024, PHOTO_DOWNSCALE_LIMITS);
  assert.ok(Math.max(phone.canvasWidth, phone.canvasHeight) <= 2048);
  assert.ok(Math.min(phone.canvasWidth, phone.canvasHeight) >= 512);

  const qualities = [];
  const stepped = await planPhotoDownscale({
    sourceWidth: 4032,
    sourceHeight: 3024,
    measure: ({ quality, canvasWidth, canvasHeight }) => {
      qualities.push(quality);
      assert.ok(Math.max(canvasWidth, canvasHeight) <= 2048);
      assert.ok(Math.min(canvasWidth, canvasHeight) >= 512);
      return quality > 0.75 ? 4_000_000 : 900_000;
    },
  });
  assert.equal(stepped.ok, true);
  assert.deepEqual(qualities, [0.9, 0.8, 0.7]);
  assert.equal(stepped.quality, 0.7);
  assert.equal(stepped.bytes, 900_000);

  const shrunk = await planPhotoDownscale({
    sourceWidth: 4000,
    sourceHeight: 4000,
    measure: ({ canvasWidth, canvasHeight }) => canvasWidth * canvasHeight,
  });
  assert.equal(shrunk.ok, true);
  assert.ok(shrunk.bytes > 0 && shrunk.bytes <= PHOTO_DOWNSCALE_LIMITS.maxBytes);
  assert.ok(Math.min(shrunk.canvasWidth, shrunk.canvasHeight) >= 512);
  assert.ok(Math.max(shrunk.canvasWidth, shrunk.canvasHeight) <= 2048);

  const impossible = await planPhotoDownscale({ sourceWidth: 512, sourceHeight: 512, measure: () => 9_000_000 });
  assert.equal(impossible.ok, false);
  assert.equal(impossible.reason, 'too-large');
  const undersized = await planPhotoDownscale({ sourceWidth: 320, sourceHeight: 240, measure: () => 1_000 });
  assert.equal(undersized.ok, false);
  assert.equal(undersized.reason, 'too-small');
  assert.equal(undersized.attempts.length, 0);
  assert.equal(PHOTO_TOO_SMALL_MESSAGE, 'Use a portrait at least 512 × 512 pixels.');
});

test('a signed-out session notice is the server error and nothing else', () => {
  assert.equal(signedOutNotice({ ok: true, signedIn: false, error: 'Your session expired. Sign in again.' }), 'Your session expired. Sign in again.');
  assert.equal(signedOutNotice({ ok: true, signedIn: false, error: 'Account not found.' }), 'Account not found.');
  assert.equal(signedOutNotice({ ok: true, signedIn: false }), '');
  assert.equal(signedOutNotice({ ok: true, signedIn: true, error: 'Your session expired. Sign in again.' }), '');
});

test('inspectVideoFile reads a finite metadata duration without seeking', async () => {
  const video = controllableVideo(1280, 720);
  const options = inspectionDouble(video);
  const pending = inspectVideoFile(videoFile(), options);
  video.duration = 12.5;
  video.onloadedmetadata();
  const result = await pending;
  assert.equal(result.duration, 12.5);
  assert.equal(result.durationSource, 'metadata');
  assert.equal(result.width, 1280);
  assert.equal(result.height, 720);
  assert.equal(video.currentTime, 0);
  assert.equal(options.timeoutMsSeen(), INSPECT_VIDEO_TIMEOUT_MS);
  assert.equal(options.revoked(), 1);
});

test('an uploaded file with no wall clock still seeks when duration is Infinity, NaN, or zero', async () => {
  for (const initial of [Number.POSITIVE_INFINITY, Number.NaN, 0]) {
    const video = controllableVideo();
    const options = inspectionDouble(video);
    const pending = inspectVideoFile(videoFile(), options);
    video.duration = initial;
    video.onloadedmetadata();
    assert.ok(video.currentTime > 1e10);
    video.duration = 8;
    video.ondurationchange();
    assert.equal(video.currentTime, 0);
    video.onseeked();
    const result = await pending;
    assert.equal(result.duration, 8);
    assert.equal(result.durationSource, 'seek');
    assert.equal(options.revoked(), 1);
  }
});

test('Given a Chrome WebM with duration Infinity and a wall clock, When metadata loads, Then the length is used immediately', async () => {
  for (const initial of [Number.POSITIVE_INFINITY, Number.NaN, 0]) {
    const video = controllableVideo();
    const options = inspectionDouble(video, { wallClockDurationSeconds: 8.2 });
    const started = Date.now();
    const pending = inspectVideoFile(videoFile({ type: 'video/webm' }), options);
    video.duration = initial;
    video.onloadedmetadata();
    const result = await pending;
    assert.equal(result.duration, 8.2);
    assert.equal(result.durationSource, 'wall-clock');
    assert.equal(video.currentTime, 0);
    assert.ok(Date.now() - started < INSPECT_VIDEO_TIMEOUT_MS);
    assert.equal(options.revoked(), 1);
  }
});

test('Given a Safari MP4 whose duration agrees with the timer, When metadata loads, Then metadata wins', async () => {
  const video = controllableVideo(1920, 1080);
  const options = inspectionDouble(video, { wallClockDurationSeconds: 11 });
  const pending = inspectVideoFile(videoFile({ type: 'video/mp4', name: 'clip.mp4' }), options);
  video.duration = 11.4;
  video.onloadedmetadata();
  const result = await pending;
  assert.equal(result.duration, 11.4);
  assert.equal(result.durationSource, 'metadata');
  assert.equal(result.width, 1920);
  assert.equal(video.currentTime, 0);
});

test('a 15 second recording passes when Safari reports 1s, 0, Infinity, NaN, or a seek duration', async () => {
  for (const reported of [1, 0, Number.POSITIVE_INFINITY, Number.NaN, 1e101]) {
    const video = controllableVideo(0, 0);
    const options = inspectionDouble(video, { wallClockDurationSeconds: 15 });
    const pending = inspectVideoFile(videoFile({ type: 'video/mp4', name: 'clip.mp4' }), options);
    video.duration = reported;
    video.onloadedmetadata();
    assert.equal(video.currentTime, 0);
    video.videoWidth = 1920;
    video.videoHeight = 1080;
    video.onresize();
    const result = await pending;
    assert.equal(result.duration, 15);
    assert.equal(result.durationSource, 'wall-clock');
    assert.equal(result.width, 1920);
    assert.equal(result.height, 1080);
    assert.equal(options.revoked(), 1);
  }

  const unread = controllableVideo(0, 0);
  const unreadOptions = inspectionDouble(unread, { wallClockDurationSeconds: 15 });
  const unreadPending = inspectVideoFile(videoFile({ type: 'video/mp4' }), unreadOptions);
  unread.duration = 1;
  unread.onloadedmetadata();
  assert.equal(unread.currentTime, 0);
  unreadOptions.expire();
  await assert.rejects(unreadPending, error => error.message === UNREADABLE_VIDEO_LENGTH_MESSAGE);
});

test('a 15 second recording passes when Safari cannot play the MP4', async () => {
  const captured = { capturedWidth: 1080, capturedHeight: 1920, wallClockDurationSeconds: 15 };
  const errored = controllableVideo(0, 0);
  const errorOptions = inspectionDouble(errored, captured);
  const errorPending = inspectVideoFile(videoFile({ type: 'video/mp4', name: 'clip.mp4' }), errorOptions);
  errored.onerror();
  const errorResult = await errorPending;
  assert.equal(errorResult.duration, 15);
  assert.equal(errorResult.width, 1080);
  assert.equal(errorResult.height, 1920);
  assert.equal(errorResult.durationSource, 'wall-clock');
  assert.equal(errored.currentTime, 0);

  const silent = controllableVideo(0, 0);
  const silentOptions = inspectionDouble(silent, captured);
  const silentPending = inspectVideoFile(videoFile({ type: 'video/mp4' }), silentOptions);
  silentOptions.expire();
  const silentResult = await silentPending;
  assert.equal(silentResult.duration, 15);
  assert.equal(silentResult.durationSource, 'wall-clock');
  assert.equal(silentResult.width, 1080);

  const blank = controllableVideo(0, 0);
  const blankOptions = inspectionDouble(blank, captured);
  const blankPending = inspectVideoFile(videoFile({ type: 'video/mp4' }), blankOptions);
  blank.duration = 1;
  blank.onloadedmetadata();
  assert.equal(blank.currentTime, 0);
  blankOptions.expire();
  const blankResult = await blankPending;
  assert.equal(blankResult.duration, 15);
  assert.equal(blankResult.width, 1080);
  assert.equal(blankResult.height, 1920);

  const unexplained = controllableVideo(0, 0);
  const unexplainedOptions = inspectionDouble(unexplained, { wallClockDurationSeconds: 15 });
  const unexplainedPending = inspectVideoFile(videoFile({ type: 'video/mp4' }), unexplainedOptions);
  unexplained.onerror();
  await assert.rejects(unexplainedPending, error => error.message === VIDEO_METADATA_ERROR_MESSAGE);
});

test('inspectVideoFile uses the recording wall clock when the seek never yields a finite duration', async () => {
  const video = controllableVideo();
  const options = inspectionDouble(video, { wallClockDurationSeconds: 9.25 });
  const pending = inspectVideoFile(videoFile(), options);
  video.duration = Number.POSITIVE_INFINITY;
  video.onloadedmetadata();
  const result = await pending;
  assert.equal(result.duration, 9.25);
  assert.equal(result.durationSource, 'wall-clock');
  assert.equal(video.currentTime, 0);
});

test('inspectVideoFile distinguishes an unreadable length from a file that never loads', async () => {
  const unread = controllableVideo();
  const unreadOptions = inspectionDouble(unread);
  const unreadPending = inspectVideoFile(videoFile(), unreadOptions);
  unread.duration = 0;
  unread.onloadedmetadata();
  unreadOptions.expire();
  await assert.rejects(unreadPending, error => error.message === UNREADABLE_VIDEO_LENGTH_MESSAGE);

  const stalled = controllableVideo();
  const stalledOptions = inspectionDouble(stalled, { wallClockDurationSeconds: 8 });
  const stalledPending = inspectVideoFile(videoFile(), stalledOptions);
  stalledOptions.expire();
  await assert.rejects(stalledPending, /The video took too long to read/);
});

test('validateVideoFile accepts in-range durations and names too-short, too-long, and unreadable videos', async () => {
  async function validateWith(duration, extra = {}, file = videoFile()) {
    const video = controllableVideo();
    video.load = () => {
      video.duration = duration;
      video.onloadedmetadata?.();
    };
    return validateVideoFile(file, limits, inspectionDouble(video, extra));
  }

  const finite = await validateWith(12);
  assert.equal(finite.duration, 12);
  assert.equal((await validateWith(5)).duration, 5);
  assert.equal((await validateWith(60)).duration, 60);
  assert.equal((await validateWith(12, { wallClockDurationSeconds: 12.4 })).durationSource, 'metadata');
  assert.equal((await validateWith(1, { wallClockDurationSeconds: 15 })).duration, 15);
  assert.equal((await validateWith(1, { wallClockDurationSeconds: 15 })).durationSource, 'wall-clock');
  await assert.rejects(validateWith(3), error => error.message === 'This video is 3.0 seconds. Record at least 5 seconds.');

  await assert.rejects(validateWith(3.2), error => error.message === 'This video is 3.2 seconds. Record at least 5 seconds.');
  await assert.rejects(validateWith(72), error => error.message === 'This video is 72.0 seconds. Keep it under 60 seconds.');
  await assert.rejects(validateWith(4), error => error.message === 'This video is 4.0 seconds. Record at least 5 seconds.');
  await assert.rejects(validateVideoFile(videoFile({ type: 'image/jpeg' }), limits, {}), /MP4, MOV, or WebM/);
  await assert.rejects(validateVideoFile(videoFile({ size: 0 }), limits, {}), /empty/);
  await assert.rejects(validateVideoFile(videoFile({ size: limits.maximumSizeInBytes + 1 }), limits, {}), /100 MiB/);

  const video = controllableVideo();
  video.load = () => {
    video.duration = Number.POSITIVE_INFINITY;
    video.onloadedmetadata?.();
  };
  const options = inspectionDouble(video, { wallClockDurationSeconds: 8 });
  const pending = validateVideoFile(videoFile(), limits, options);
  options.expire();
  assert.equal((await pending).duration, 8);

  const shortClock = controllableVideo();
  shortClock.load = () => {
    shortClock.duration = Number.NaN;
    shortClock.onloadedmetadata?.();
  };
  const shortOptions = inspectionDouble(shortClock, { wallClockDurationSeconds: 3 });
  const shortPending = validateVideoFile(videoFile(), limits, shortOptions);
  shortOptions.expire();
  await assert.rejects(shortPending, error => error.message === 'This video is 3.0 seconds. Record at least 5 seconds.');

  const longClock = controllableVideo();
  longClock.load = () => {
    longClock.duration = 0;
    longClock.onloadedmetadata?.();
  };
  const longOptions = inspectionDouble(longClock, { wallClockDurationSeconds: 90 });
  const longPending = validateVideoFile(videoFile(), limits, longOptions);
  longOptions.expire();
  await assert.rejects(longPending, error => error.message === 'This video is 90.0 seconds. Keep it under 60 seconds.');
});

test('the identity wizard keeps the camera fallback, duration helper, and previous-file suffix', async () => {
  const [html, client] = await Promise.all([
    readFile(new URL('../public/identity.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/identity.js', import.meta.url), 'utf8'),
  ]);
  assert.match(html, /id="photo-capture-button"/);
  assert.match(html, /id="photo-capture-input"[^>]+accept="image\/jpeg,image\/png"[^>]+capture="user"/);
  assert.match(html, /id="photo-shutter"/);
  assert.match(html, /id="photo-retake"/);
  assert.match(html, /id="photo-use"/);
  assert.match(html, />Capture</);
  assert.match(html, />Use photo</);
  assert.match(client, /from '\.\/identity-capture\.js'/);
  assert.match(client, /createImageBitmap\(file, \{ imageOrientation: 'from-image' \}\)/);
  assert.match(client, /planPhotoDownscale\(/);
  assert.match(client, /prefersNativePhotoCapture\(/);
  assert.match(client, /portraitCropLayout\(/);
  assert.match(client, /signedOutNotice\(session\)/);
  assert.match(html, /id="signed-out-reason"/);
  assert.match(client, /stopPhotoCamera\(\)/);
  assert.match(client, /portraitCameraConstraintAttempts\(\)/);
  assert.match(client, /wallClockDurationSeconds/);
  assert.match(client, /Your previous valid video was kept\./);
  assert.match(client, /Your previous valid photo was kept\./);
  const capture = await readFile(new URL('../public/identity-capture.js', import.meta.url), 'utf8');
  assert.match(capture, /audio: false/);
});
