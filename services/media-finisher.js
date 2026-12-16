import { tmpdir } from 'node:os';
import { mkdtemp } from 'node:fs/promises';
import { inspectMedia } from './final-media-validation.js';
import { resolveRenderFfmpeg } from './enrollment-ffmpeg.js';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import { join } from 'node:path';
import { assertAllowedMediaUrl, assertPublicDns } from '../lib/video-os-security.js';
import { PRIVATE_BLOB_CLASSIFICATIONS, putPrivateBlob } from '../lib/video-os-private-blob.js';
import { preparePremiumPresenterFinish } from './premium-presenter-finishing.js';

const boundedNumber = (value, fallback, minimum, maximum) => Math.min(maximum, Math.max(minimum, Number.isFinite(Number(value)) ? Number(value) : fallback));
const maxBytes = () => boundedNumber(process.env.VIDEO_OS_MAX_SOURCE_BYTES, 250_000_000, 1_000_000, 500_000_000);
const timeoutMs = () => boundedNumber(process.env.VIDEO_OS_SOURCE_TIMEOUT_MS, 60_000, 5_000, 120_000);
const safeName = (value) => String(value || 'video-os').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'video-os';

export function createPinnedLookup(pinned) {
  const address = String(pinned?.address || '');
  const family = net.isIP(address);
  if (!family) throw Object.assign(new Error('Pinned provider address is invalid.'), { failureCategory: 'SOURCE_POLICY' });
  return (_host, options, callback) => {
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

export async function downloadProviderMedia(sourceUrl, target) {
  const url = assertAllowedMediaUrl(sourceUrl);
  const [pinned] = await assertPublicDns(url);
  let response;
  let request;
  const deadline = setTimeout(() => {
    const error = Object.assign(new Error('Provider media exceeded the absolute deadline.'), { failureCategory: 'SOURCE_TIMEOUT' });
    response?.destroy(error);
    request?.destroy(error);
  }, timeoutMs());
  try {
    response = await new Promise((resolve, reject) => {
    request = https.get(url, { timeout: timeoutMs(), lookup: createPinnedLookup(pinned) }, resolve);
    request.on('timeout', () => request.destroy(Object.assign(new Error('Provider media timed out.'), { failureCategory: 'SOURCE_TIMEOUT' })));
    request.on('error', reject);
  });
  if (response.statusCode >= 300 && response.statusCode < 400) throw Object.assign(new Error('Provider redirects are denied.'), { failureCategory: 'SOURCE_POLICY' });
  if (response.statusCode < 200 || response.statusCode >= 300) throw Object.assign(new Error(`Provider media HTTP ${response.statusCode}.`), { failureCategory: 'SOURCE_POLICY' });
  const declared = Number(response.headers['content-length'] || 0);
  if (declared > maxBytes()) throw Object.assign(new Error('Provider media exceeds byte limit.'), { failureCategory: 'SOURCE_TOO_LARGE' });
  const type = String(response.headers['content-type'] || '').toLowerCase();
  if (type && !type.includes('video/mp4') && !type.includes('application/octet-stream')) throw Object.assign(new Error('Provider media is not MP4.'), { failureCategory: 'SOURCE_MIME' });
  const file = await open(target, 'w');
  let bytes = 0;
  let header = Buffer.alloc(0);
  try {
    for await (const chunk of response) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes()) throw Object.assign(new Error('Provider media exceeds byte limit.'), { failureCategory: 'SOURCE_TOO_LARGE' });
      if (header.length < 16) header = Buffer.concat([header, buffer]).subarray(0, 16);
      await file.write(buffer);
    }
  } finally { await file.close(); }
  if (!bytes || header.subarray(4, 8).toString('ascii') !== 'ftyp') throw Object.assign(new Error('Provider media failed MP4 signature validation.'), { failureCategory: 'SOURCE_MIME' });
  return bytes;
  } catch (error) {
    await rm(target, { force: true }).catch(() => {});
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}

function dimensions(format) {
  if (format === 'landscape') return [1920, 1080];
  if (format === 'square') return [1080, 1080];
  return [1080, 1920];
}

async function runFfmpeg(args) {
  const ffmpegPath = await resolveRenderFfmpeg();
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(Object.assign(new Error(`FFmpeg exited ${code}: ${stderr.slice(-900)}`), { failureCategory: 'FINISH_FFMPEG' })));
  });
}

export async function hashFile(path) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Cinematic grade, applied after the crop/scale/eq pass already in vf below.
// Grain is generated by ffmpeg's own `noise` source filter -- pure math, no
// external asset -- so there is zero licensing exposure (see the Premium
// Kit v2 VFX research: every stock light-leak/grain *footage* pack checked
// explicitly prohibits baking third-party assets into automated,
// multi-customer SaaS output; a procedurally-generated filter has nothing
// to redistribute, so that restriction never applies here).
const FILM_GRAIN_STRENGTH = Number(process.env.VIDEO_OS_FILM_GRAIN_STRENGTH ?? 8);

// Optional color LUT (.cube file) for a stronger cinematic grade. Off by
// default until a specific LUT is actually vetted and placed at this path
// (darkyboys/opensource-luts and cybars69/lut-s were identified as
// genuinely public-domain/CC0 sources -- verify current license text
// directly before vendoring any specific file, license terms can change).
function colorLutFilter(env) {
  const lutPath = String(env.VIDEO_OS_COLOR_LUT_PATH || '').trim();
  if (!lutPath) return '';
  // ffmpeg's filtergraph mini-language treats ':' as an option separator
  // and '\' as its escape character, so a literal path containing either
  // (a Windows drive letter, Windows backslashes) gets mangled unless
  // quoted. Using the explicit file='...' form and single-quoting the
  // value sidesteps both: only the quote character itself needs escaping
  // inside a single-quoted ffmpeg option value.
  const normalized = lutPath.replace(/\\/g, '/').replace(/'/g, "'\\''");
  return `,lut3d=file='${normalized}'`;
}

export function cinematicFinishingFilterGraph(width, height, env = process.env) {
  const grainStrength = Number(env.VIDEO_OS_FILM_GRAIN_STRENGTH ?? FILM_GRAIN_STRENGTH);
  return [
    `scale=${width}:${height}:force_original_aspect_ratio=increase`,
    `crop=${width}:${height}`,
    'setsar=1',
    `eq=saturation=1.14:contrast=1.06${colorLutFilter(env)}`,
    `drawbox=x=0:y=0:w=iw:h=${Math.max(12, Math.floor(height / 80))}:color=0x111827@0.18:t=fill`,
    `noise=alls=${grainStrength}:allf=t+u`,
    'format=yuv420p',
  ].join(',');
}

export async function finishMedia(job, sourceUrl, dependencies = {}) {
  const [width, height] = dimensions(job.format);
  const workdir = await mkdtemp(join(tmpdir(), 'video-os-finish-'));
  await mkdir(workdir, { recursive: true });
  const input = join(workdir, 'source.mp4');
  const output = join(workdir, 'final.mp4');
  try {
    const download = dependencies.downloadProviderMedia || downloadProviderMedia;
    const putBlob = dependencies.putPrivateBlob || putPrivateBlob;
    const runner = dependencies.runFfmpeg || runFfmpeg;
    const sourceBytes = await download(sourceUrl, input);
    const source = await inspectMedia(input);
    const sourceDurationMs = source.durationMs;
    const startedAt = Date.now();
    const vf = cinematicFinishingFilterGraph(width, height);
    const premium = await preparePremiumPresenterFinish(job, { width, height, source, workdir });
    const inputs = premium?.inputs ?? ['-f', 'lavfi', '-i', 'sine=frequency=196:sample_rate=48000'];
    const graph = premium
      ? `${vf},${premium.videoFilter}[vout];${premium.audioFilter}`
      : `${vf}[vout];[1:a]volume=0.025[music];[0:a][music]amix=inputs=2:duration=first:dropout_transition=1[aout]`;
    await runner(['-y', '-i', input, ...inputs, '-filter_complex', graph, '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', output]);
    const [info, sha256] = await Promise.all([stat(output), hashFile(output)]);
    // A zero-exit-code FFmpeg process is not proof of a usable result -- a
    // disk-full write, a killed-after-open process, or a degenerate filter
    // graph can all leave `output` present but empty. Confirmed reproducible:
    // `ffmpeg ... -vframes 0 ...` prints "Output file is empty, nothing was
    // encoded" and still exits 0. Without this check that empty file would be
    // hashed, uploaded, and the job marked 'ready' -- delivering a broken
    // video to the customer instead of failing (and releasing credits) like
    // services/hyperframes-finisher.js already guards against.
    if (!info.size) throw Object.assign(new Error('FFmpeg produced an empty output file.'), { failureCategory: 'FINISH_FFMPEG' });
    const pathname = `video-os/finals/${safeName(job.accountId)}/${safeName(job.id)}-${sha256}.mp4`;
    const blob = await putBlob(PRIVATE_BLOB_CLASSIFICATIONS.FINISHED_CUSTOMER_VIDEO, pathname, createReadStream(output), { contentType: 'video/mp4', addRandomSuffix: false, allowOverwrite: false });
    return { privatePathname: blob.pathname, sourceDurationMs, bytes: info.size, sha256, sourceBytes, ffmpegMs: Date.now() - startedAt, width, height, filename: `${safeName(job.title)}-${job.format}.mp4` };
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}
