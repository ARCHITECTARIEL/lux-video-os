export const VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
// Each candidate names a codec pair the enrollment allow-list accepts.
// Bare video/mp4 is omitted: Chrome without an AAC encoder reports it as
// supported and then records VP9, which the server rejects.
export const RECORDER_MIME_CANDIDATES = Object.freeze([
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a',
  'video/mp4;codecs=avc1,opus',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
]);

export function preferredRecorderMimeType(isTypeSupported) {
  const supported = typeof isTypeSupported === 'function' ? isTypeSupported : () => false;
  for (const type of RECORDER_MIME_CANDIDATES) {
    if (supported(type)) return type;
  }
  return '';
}

export function recorderFileExtension(mimeType) {
  const base = String(mimeType || '').split(';', 1)[0].trim().toLowerCase();
  if (base === 'video/mp4') return 'mp4';
  if (base === 'video/quicktime') return 'mov';
  if (base === 'video/webm') return 'webm';
  return 'webm';
}
export const INSPECT_VIDEO_TIMEOUT_MS = 12_000;
export const UNREADABLE_VIDEO_LENGTH_MESSAGE = 'We couldn\'t read this video\'s length. Try recording again or upload an MP4.';
export const VIDEO_METADATA_ERROR_MESSAGE = 'This browser could not read the video metadata. Try MP4, MOV, or WebM.';
export const VIDEO_READ_TIMEOUT_MESSAGE = 'The video took too long to read. Try a shorter MP4 or WebM file.';

export const PHOTO_CAPTURE_LIMITS = Object.freeze({
  minSide: 512,
  maxSide: 8192,
  maxBytes: 3_000_000,
  idealWidth: 1280,
  idealHeight: 720,
  jpegQualities: Object.freeze([0.92, 0.84, 0.76, 0.68, 0.6, 0.5, 0.4]),
});

// Phone portraits are often far above 3 MB. Cap the long side near 2048,
// keep the short side at least 512, then step JPEG quality before shrinking.
export const PHOTO_DOWNSCALE_LIMITS = Object.freeze({
  minSide: 512,
  maxSide: 2048,
  maxBytes: 3_000_000,
  jpegQualities: Object.freeze([0.9, 0.8, 0.7, 0.6]),
});
export const PHOTO_TOO_SMALL_MESSAGE = 'Use a portrait at least 512 × 512 pixels.';

const SEEK_TO_END_SECONDS = 1e101;

export function isUsableDuration(duration) {
  return Number.isFinite(duration) && duration > 0;
}

export function metadataDurationNeedsSeek(duration) {
  return !isUsableDuration(duration);
}

const DURATION_AGREEMENT_SECONDS = 1.5;

export function resolveVideoDuration({
  metadataDuration = null,
  wallClockDuration = null,
  minimumDurationSeconds = 5,
  maximumDurationSeconds = 60,
} = {}) {
  const limits = { minimumDurationSeconds, maximumDurationSeconds };
  const metadataOk = isUsableDuration(metadataDuration);
  const wallOk = isUsableDuration(wallClockDuration);
  if (wallOk && metadataOk) {
    const agrees = Math.abs(metadataDuration - wallClockDuration) <= DURATION_AGREEMENT_SECONDS;
    const metadataPasses = videoLengthError(metadataDuration, limits) == null;
    const wallPasses = videoLengthError(wallClockDuration, limits) == null;
    if (agrees && metadataPasses) return { duration: metadataDuration, source: 'metadata' };
    if (!metadataPasses && wallPasses) return { duration: wallClockDuration, source: 'wall-clock' };
    if (!agrees) return { duration: wallClockDuration, source: 'wall-clock' };
    return { duration: metadataDuration, source: 'metadata' };
  }
  if (wallOk) return { duration: wallClockDuration, source: 'wall-clock' };
  if (metadataOk) return { duration: metadataDuration, source: 'metadata' };
  return { duration: null, source: 'unreadable' };
}

export function formatDurationSeconds(duration, { minimumDurationSeconds = null, maximumDurationSeconds = null } = {}) {
  if (!Number.isFinite(duration)) return '';
  let shown = Math.round(duration * 10) / 10;
  if (minimumDurationSeconds != null && duration < minimumDurationSeconds && shown >= minimumDurationSeconds) {
    shown = Math.floor(duration * 10) / 10;
  }
  if (maximumDurationSeconds != null && duration > maximumDurationSeconds && shown <= maximumDurationSeconds) {
    shown = Math.ceil(duration * 10) / 10;
  }
  return shown.toFixed(1);
}

export function videoLengthError(duration, { minimumDurationSeconds = 5, maximumDurationSeconds = 60 } = {}) {
  if (!isUsableDuration(duration)) return UNREADABLE_VIDEO_LENGTH_MESSAGE;
  if (duration < minimumDurationSeconds) {
    const shown = formatDurationSeconds(duration, { minimumDurationSeconds, maximumDurationSeconds });
    return `This video is ${shown} seconds. Record at least ${minimumDurationSeconds} seconds.`;
  }
  if (duration > maximumDurationSeconds) {
    const shown = formatDurationSeconds(duration, { minimumDurationSeconds, maximumDurationSeconds });
    return `This video is ${shown} seconds. Keep it under ${maximumDurationSeconds} seconds.`;
  }
  return null;
}

export function recordingWallClockSeconds({ startedAt, stoppedAt, pausedMs = 0 } = {}) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(stoppedAt)) return null;
  const paused = Number.isFinite(pausedMs) && pausedMs > 0 ? pausedMs : 0;
  const elapsed = stoppedAt - startedAt - paused;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return null;
  return elapsed / 1000;
}

export function browserPermissionHelp(userAgent = '') {
  const agent = String(userAgent);
  if (/Edg\//.test(agent)) return 'In Edge, select the lock icon in the address bar, allow Camera and Microphone, then reload this page.';
  if (/Firefox\//.test(agent)) return 'In Firefox, select the lock icon, remove the blocked camera and microphone permissions, then reload this page.';
  if (/Chrome|Chromium/.test(agent)) return 'In Chrome, select the lock icon in the address bar, allow Camera and Microphone, then reload this page.';
  if (/Safari\//.test(agent)) return 'In Safari, open Settings, then Websites, then Camera and Microphone, and allow this site.';
  return 'Allow the camera and microphone for this site in the browser settings, then reload this page.';
}

export function cameraAccessMessage(error, medium = 'video', userAgent = '') {
  const name = String(error?.name || '');
  const denied = name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError';
  const missing = name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError';
  const busy = name === 'NotReadableError' || name === 'TrackStartError';
  if (medium === 'photo') {
    if (denied) return 'Camera access was denied. Choose a portrait instead.';
    if (missing) return 'No camera was found. Choose a portrait instead.';
    return 'The camera could not be started. Choose a portrait instead.';
  }
  if (denied) return `Camera or microphone access was denied. ${browserPermissionHelp(userAgent)} You can also choose an existing video.`;
  if (missing) return 'No camera or microphone was found. Choose an existing video, or record with your phone camera.';
  if (busy) return 'The camera is in use by another app. Close that app, or choose an existing video.';
  return 'Camera or microphone access was not granted. Choose an existing video, or record with your phone camera.';
}

export function plainMediaError(error, fallback = 'This video could not be prepared. Try again.') {
  const message = String(error?.message || '').trim();
  const name = String(error?.name || '');
  if (!message || message === name || /^[A-Za-z]*Error$/.test(message)) return fallback;
  return message;
}

export function prefersNativePhotoCapture({
  coarsePointer = null,
  mobileUserAgentData = null,
  userAgent = '',
} = {}) {
  if (coarsePointer === true || mobileUserAgentData === true) return true;
  if (coarsePointer !== null || mobileUserAgentData !== null) return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(String(userAgent));
}

export function portraitCameraConstraintAttempts(limits = PHOTO_CAPTURE_LIMITS) {
  return [
    {
      audio: false,
      video: {
        facingMode: { ideal: 'user' },
        width: { min: limits.idealWidth, ideal: Math.max(limits.idealWidth, 1920) },
        height: { min: limits.idealHeight, ideal: Math.max(limits.idealHeight, 1080) },
      },
    },
    {
      audio: false,
      video: {
        facingMode: { ideal: 'user' },
        width: { ideal: limits.idealWidth },
        height: { ideal: limits.idealHeight },
      },
    },
  ];
}

function finiteSide(value) {
  const side = Number(value);
  return Number.isFinite(side) ? side : null;
}

export function photoFrameProblem(sourceWidth, sourceHeight, limits = PHOTO_CAPTURE_LIMITS) {
  const sw = finiteSide(sourceWidth);
  const sh = finiteSide(sourceHeight);
  if (sw == null || sh == null || sw < 2 || sh < 2) return 'unreadable-frame';
  if (sw < limits.minSide || sh < limits.minSide) return 'too-small';
  return null;
}

export function snapshotLayout(sourceWidth, sourceHeight, limits = PHOTO_CAPTURE_LIMITS) {
  if (photoFrameProblem(sourceWidth, sourceHeight, limits)) return null;
  const sw = finiteSide(sourceWidth);
  const sh = finiteSide(sourceHeight);
  const longSide = Math.max(sw, sh);
  const scale = longSide > limits.maxSide ? limits.maxSide / longSide : 1;
  const drawWidth = Math.min(limits.maxSide, Math.max(1, Math.round(sw * scale)));
  const drawHeight = Math.min(limits.maxSide, Math.max(1, Math.round(sh * scale)));
  if (drawWidth < limits.minSide || drawHeight < limits.minSide) return null;
  return {
    canvasWidth: drawWidth,
    canvasHeight: drawHeight,
    drawWidth,
    drawHeight,
    offsetX: 0,
    offsetY: 0,
    scale,
  };
}

export function portraitCropLayout(sourceWidth, sourceHeight, limits = PHOTO_CAPTURE_LIMITS) {
  const sw = finiteSide(sourceWidth);
  const sh = finiteSide(sourceHeight);
  if (sw == null || sh == null || sw < 2 || sh < 2) return { ok: false, reason: 'unreadable-frame' };
  const sourceSize = Math.min(sw, sh);
  if (sourceSize < limits.minSide) return { ok: false, reason: 'too-small' };
  const output = Math.min(sourceSize, limits.maxSide);
  return {
    ok: true,
    sourceX: Math.floor((sw - sourceSize) / 2),
    sourceY: Math.floor((sh - sourceSize) / 2),
    sourceSize,
    canvasWidth: output,
    canvasHeight: output,
  };
}

export function shrinkSnapshotLayout(layout, limits = PHOTO_CAPTURE_LIMITS, factor = 0.85) {
  if (!layout || !Number.isFinite(factor) || factor <= 0 || factor >= 1) return null;
  const canvasWidth = Math.round(layout.canvasWidth * factor);
  const canvasHeight = Math.round(layout.canvasHeight * factor);
  if (canvasWidth < limits.minSide || canvasHeight < limits.minSide) return null;
  if (canvasWidth === layout.canvasWidth && canvasHeight === layout.canvasHeight) return null;
  return {
    canvasWidth,
    canvasHeight,
    drawWidth: canvasWidth,
    drawHeight: canvasHeight,
    offsetX: 0,
    offsetY: 0,
    scale: layout.scale * factor,
  };
}

export function nextSnapshotLayout(layout, bytes, limits = PHOTO_CAPTURE_LIMITS) {
  const ratio = Number.isFinite(bytes) && bytes > 0 ? limits.maxBytes / bytes : 0.85 ** 2;
  const factor = Math.min(0.9, Math.max(0.5, Math.sqrt(Math.max(ratio, 0.01)) * 0.9));
  return shrinkSnapshotLayout(layout, limits, factor);
}

export function planPhotoDownscale({ sourceWidth, sourceHeight, measure, limits = PHOTO_DOWNSCALE_LIMITS } = {}) {
  return selectSnapshotEncoding({ sourceWidth, sourceHeight, measure, limits });
}

export function signedOutNotice(session) {
  if (!session || session.signedIn !== false) return '';
  return String(session.error || '').trim();
}

export async function selectSnapshotEncoding({ sourceWidth, sourceHeight, measure, limits = PHOTO_CAPTURE_LIMITS } = {}) {
  const problem = photoFrameProblem(sourceWidth, sourceHeight, limits);
  if (problem) return { ok: false, reason: problem, attempts: [] };
  let layout = snapshotLayout(sourceWidth, sourceHeight, limits);
  if (!layout) return { ok: false, reason: 'too-small', attempts: [] };
  const attempts = [];
  for (let pass = 0; pass < 24; pass += 1) {
    let smallestBytes = Infinity;
    for (const quality of limits.jpegQualities) {
      const bytes = await measure({ ...layout, quality });
      const attempt = { ...layout, quality, bytes };
      attempts.push(attempt);
      if (Number.isFinite(bytes) && bytes > 0) smallestBytes = Math.min(smallestBytes, bytes);
      if (Number.isFinite(bytes) && bytes > 0 && bytes <= limits.maxBytes) {
        return { ok: true, ...attempt, attempts };
      }
    }
    const next = nextSnapshotLayout(layout, smallestBytes, limits);
    if (!next) return { ok: false, reason: 'too-large', attempts };
    layout = next;
  }
  return { ok: false, reason: 'too-large', attempts };
}

function defaultCreateVideo() {
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;
  video.playsInline = true;
  return video;
}

export function inspectVideoFile(file, {
  wallClockDurationSeconds = null,
  capturedWidth = 0,
  capturedHeight = 0,
  timeoutMs = INSPECT_VIDEO_TIMEOUT_MS,
  createObjectURL = blob => URL.createObjectURL(blob),
  revokeObjectURL = url => URL.revokeObjectURL(url),
  createVideo = defaultCreateVideo,
  scheduleTimeout = (fn, ms) => setTimeout(fn, ms),
  cancelTimeout = id => clearTimeout(id),
} = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = createObjectURL(file);
    } catch {
      reject(new Error(VIDEO_METADATA_ERROR_MESSAGE));
      return;
    }
    const video = createVideo();
    video.preload = 'metadata';
    let settled = false;
    let phase = 'metadata';
    let metadataSeen = false;
    let resolvedDuration = null;
    let resolvedSource = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cancelTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.ondurationchange = null;
      video.ontimeupdate = null;
      video.onseeked = null;
      video.onresize = null;
      video.onloadeddata = null;
      try { video.removeAttribute?.('src'); } catch { /* the element is being discarded */ }
      try { video.load?.(); } catch { /* already detached */ }
      try { revokeObjectURL(url); } catch { /* the object URL was already released */ }
      if (error) reject(error);
      else resolve(value);
    };
    const succeed = (duration, source, size) => {
      resolvedDuration = duration;
      resolvedSource = source;
      finish(null, {
        duration,
        width: size?.width || video.videoWidth || 0,
        height: size?.height || video.videoHeight || 0,
        durationSource: source,
      });
    };
    const acceptTimer = () => {
      if (videoLengthError(wallClockDurationSeconds)) return false;
      const width = Number(capturedWidth) || 0;
      const height = Number(capturedHeight) || 0;
      if (width < 2 || height < 2) return false;
      succeed(wallClockDurationSeconds, 'wall-clock', { width, height });
      return true;
    };
    const timer = scheduleTimeout(() => {
      if (isUsableDuration(resolvedDuration) && video.videoWidth && video.videoHeight) {
        succeed(resolvedDuration, resolvedSource || 'metadata');
        return;
      }
      if (acceptTimer()) return;
      const fallback = resolveVideoDuration({ wallClockDuration: wallClockDurationSeconds });
      if (metadataSeen && fallback.duration != null && video.videoWidth && video.videoHeight) {
        succeed(fallback.duration, fallback.source);
        return;
      }
      finish(new Error(metadataSeen ? UNREADABLE_VIDEO_LENGTH_MESSAGE : VIDEO_READ_TIMEOUT_MESSAGE));
    }, timeoutMs);

    const armWallClock = duration => {
      if (video.videoWidth && video.videoHeight) {
        succeed(duration, 'wall-clock');
        return;
      }
      phase = 'waiting-dimensions';
      const ready = () => {
        if (!settled && video.videoWidth && video.videoHeight) succeed(duration, 'wall-clock');
      };
      video.onresize = ready;
      video.onloadeddata = ready;
    };

    const onSeekSignal = () => {
      if (settled) return;
      const duration = video.duration;
      if (phase === 'seeking') {
        if (!isUsableDuration(duration)) return;
        resolvedDuration = duration;
        resolvedSource = 'seek';
        phase = 'resetting';
        try {
          video.currentTime = 0;
        } catch {
          succeed(duration, 'seek');
        }
        return;
      }
      if (phase === 'resetting') succeed(resolvedDuration, 'seek');
    };

    video.onloadedmetadata = () => {
      if (settled) return;
      metadataSeen = true;
      const duration = video.duration;
      const choice = resolveVideoDuration({ metadataDuration: duration, wallClockDuration: wallClockDurationSeconds });
      if (choice.source === 'wall-clock') {
        // A finite but wrong Safari MP4 duration must not beat the recording timer,
        // and a known wall clock must not seek to 1e101 while dimensions are still 0.
        armWallClock(choice.duration);
        return;
      }
      if (choice.source === 'metadata') {
        succeed(choice.duration, 'metadata');
        return;
      }
      phase = 'seeking';
      video.ondurationchange = onSeekSignal;
      video.ontimeupdate = onSeekSignal;
      video.onseeked = onSeekSignal;
      try {
        video.currentTime = SEEK_TO_END_SECONDS;
      } catch {
        /* the element refused the seek; the timeout reports an unreadable length */
      }
    };
    video.onerror = () => {
      if (settled) return;
      if (acceptTimer()) return;
      if (isUsableDuration(resolvedDuration) && video.videoWidth && video.videoHeight) {
        succeed(resolvedDuration, resolvedSource || 'seek');
        return;
      }
      const fallback = resolveVideoDuration({ wallClockDuration: wallClockDurationSeconds });
      if ((phase === 'seeking' || phase === 'resetting') && fallback.duration != null && video.videoWidth && video.videoHeight) {
        succeed(fallback.duration, fallback.source);
        return;
      }
      finish(new Error(VIDEO_METADATA_ERROR_MESSAGE));
    };
    video.src = url;
    try { video.load?.(); } catch { /* load is optional for the injected test double */ }
  });
}

export async function validateVideoFile(file, limits, options = {}) {
  if (!file) throw new Error('Record or choose your phone video first.');
  const type = String(file.type || '').toLowerCase();
  const allowed = (limits?.allowedContentTypes || []).map(item => String(item).toLowerCase());
  if (!allowed.includes(type) || !VIDEO_TYPES.has(type)) throw new Error('Use an MP4, MOV, or WebM phone video.');
  if (!file.size) throw new Error('The selected video is empty.');
  const maximumSize = Math.min(
    Number(limits.maximumSizeInBytes),
    Number(options.absoluteMaximumSizeInBytes ?? limits.maximumSizeInBytes),
  );
  if (file.size > maximumSize) throw new Error('The phone video must be 100 MiB or smaller.');
  const metadata = await inspectVideoFile(file, options);
  const lengthError = videoLengthError(metadata.duration, limits);
  if (lengthError) throw new Error(lengthError);
  if (!metadata.width || !metadata.height) throw new Error(VIDEO_METADATA_ERROR_MESSAGE);
  if (metadata.width > limits.maximumDimensionPx || metadata.height > limits.maximumDimensionPx) {
    throw new Error(`Use a video no larger than ${limits.maximumDimensionPx} pixels on either side.`);
  }
  return metadata;
}
