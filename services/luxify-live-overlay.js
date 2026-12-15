// Applies the mandatory AI-disclosure burn-in to a live, single-clip LUXIFY
// render. Composes the disclosure plate as an ASS subtitle document (built by
// disclosureAss() in services/luxify-local-overlays.js) instead of the
// drawtext filter the internal multi-shot Runway pipeline uses: the bundled
// ffmpeg-static binary has no drawtext filter at all (see the explicit
// FFMPEG_UNAVAILABLE check and comment in luxify-local-pipeline.js, which is
// why that local/offline tool requires an external --ffmpeg instead). The
// `ass` filter is backed by libass, which ffmpeg-static DOES include, and can
// load the bundled font by family name from a plain directory via its
// `fontsdir` option -- no system font installation required. Confirmed
// against the actual linux-x64 ffmpeg-static binary (what Vercel deploys),
// not just local dev.
// Gated by VIDEO_OS_LUXIFY_FINISHING_OVERLAY_ENABLED; callers must preserve
// the caller-side behavior of running this only after the raw provider
// download has already been integrity-checked.
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { resolveRenderFfmpeg } from './enrollment-ffmpeg.js';
import { AI_DISCLOSURE_TEXT } from '../lib/luxify-local-brief.js';
import { disclosureAss } from './luxify-local-overlays.js';
import { ffFilterPath } from './luxify-local-pipeline.js';

export const LUXIFY_OVERLAY_FONT_PATH = join(process.cwd(), 'public/assets/fonts/geist-bold.ttf');
// Must match the bundled TTF's own internal family name (its `name` table's
// nameID 1 record), not its filename -- libass's fontsdir loader selects by
// family, confirmed empirically against public/assets/fonts/geist-bold.ttf.
const LUXIFY_OVERLAY_FONT_FAMILY = 'Geist';
const DEFAULT_THEME = 'dark';
const OVERLAY_FFMPEG_TIMEOUT_MS = 2 * 60 * 1000;

function overlayError(code, message) {
  return Object.assign(new Error(message), { code, failureCategory: 'LUXIFY_OVERLAY', statusCode: 422 });
}

function runFfmpeg(ffmpeg, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(overlayError('LUXIFY_OVERLAY_FFMPEG_FAILED', `LUXIFY overlay FFmpeg exited ${code}: ${stderr.slice(-900)}`));
    });
  });
}

// Burns the mandatory AI-disclosure label into the clip, full duration, as
// the last filter in the graph so nothing can cover it -- the same invariant
// services/luxify-local-overlays.js already encodes for the internal tool.
// Preserves exact width/height (no scale/crop -- the source is already at the
// job's contracted resolution) and pins -t to the source's own duration so
// validateFinalMedia's dimension/duration checks still pass unchanged.
// Audio is stream-copied, not re-encoded: the source must already be AAC to
// have passed validation, and this pass only ever touches video.
export async function applyLuxifyDisclosureOverlay(input, output, { width, height, durationSeconds, workdir, fontPath = LUXIFY_OVERLAY_FONT_PATH, theme = DEFAULT_THEME, ffmpegTimeoutMs = OVERLAY_FFMPEG_TIMEOUT_MS } = {}) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw overlayError('LUXIFY_OVERLAY_DIMENSIONS_INVALID', 'LUXIFY overlay requires known positive output dimensions.');
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw overlayError('LUXIFY_OVERLAY_DURATION_INVALID', 'LUXIFY overlay requires a known positive source duration.');
  }
  try {
    await stat(fontPath);
  } catch {
    throw overlayError('LUXIFY_OVERLAY_FONT_MISSING', `LUXIFY overlay font is not available at ${fontPath}.`);
  }

  await mkdir(workdir, { recursive: true });
  // A dedicated, font-only directory: fontsdir scans and attempts to load
  // every file in it as a font, and public/assets/fonts/ also holds the
  // font's OFL license text, which libass fails to parse (loudly, but
  // harmlessly) if pointed at directly.
  const fontsDir = join(workdir, 'overlay-fonts');
  await mkdir(fontsDir, { recursive: true });
  await writeFile(join(fontsDir, 'geist-bold.ttf'), await readFile(fontPath));
  const assFile = join(workdir, 'disclosure.ass');
  await writeFile(assFile, disclosureAss({ fontFamily: LUXIFY_OVERLAY_FONT_FAMILY, width, height, theme, text: AI_DISCLOSURE_TEXT, durationSeconds }));

  const filter = `ass=filename=${ffFilterPath(assFile)}:fontsdir=${ffFilterPath(fontsDir)}:shaping=simple`;
  const args = [
    '-y', '-i', input,
    '-filter_complex', `[0:v]${filter}[vout]`,
    '-map', '[vout]', '-map', '0:a',
    '-t', String(durationSeconds),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-c:a', 'copy',
    '-movflags', '+faststart',
    output,
  ];
  const ffmpegPath = await resolveRenderFfmpeg().catch(() => {
    throw overlayError('LUXIFY_OVERLAY_FFMPEG_UNAVAILABLE', 'FFmpeg is unavailable for LUXIFY overlay finishing.');
  });
  await runFfmpeg(ffmpegPath, args, ffmpegTimeoutMs);

  const info = await stat(output);
  if (!info.size) throw overlayError('LUXIFY_OVERLAY_EMPTY_OUTPUT', 'LUXIFY overlay FFmpeg produced an empty output file.');
  return { bytes: info.size };
}
