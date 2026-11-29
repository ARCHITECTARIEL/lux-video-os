import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import defaultFfmpegPath from 'ffmpeg-static';
import { logEvent } from '../lib/video-os-security.js';

const inflightCopies = new Map();
const warmCopies = new Map();

function unique(values) {
  const seen = new Set();
  const ordered = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    ordered.push(value);
  }
  return ordered;
}

function executableMode(mode) {
  return (mode & 0o111) !== 0;
}

async function digestFile(file) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', chunk => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });
  const digest = hash.digest('hex');
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Object.assign(new Error('Enrollment media processing is unavailable.'), { code: 'FFMPEG_UNAVAILABLE' });
  return digest;
}

async function validCopy(dest, size, lstatImpl) {
  try {
    const info = await lstatImpl(dest);
    return !info.isSymbolicLink() && info.isFile() && info.size === size && executableMode(info.mode);
  } catch {
    return false;
  }
}

function unavailable(message = 'Enrollment media processing is unavailable.') {
  const error = new Error(message);
  error.code = 'FFMPEG_UNAVAILABLE';
  return error;
}

/**
 * First existing regular file wins. Enrollment has no runtime ffmpeg env
 * override; callers may still pass `override` for an explicit server path.
 * Then the step module directory, the process working directory, and ffmpeg-static.
 * A bundled file without the exec bit is copied once under os.tmpdir() and chmod'd there.
 */
export async function resolveEnrollmentFfmpeg({
  override,
  moduleUrl,
  cwd = process.cwd(),
  staticPath = defaultFfmpegPath,
  lstatImpl = lstat,
  copyFileImpl = copyFile,
  chmodImpl = chmod,
  renameImpl = rename,
  rmImpl = rm,
  tmpRoot = tmpdir(),
  log = logEvent,
} = {}) {
  let moduleDir = '';
  if (moduleUrl) {
    try { moduleDir = dirname(fileURLToPath(moduleUrl)); } catch { moduleDir = ''; }
  }
  const candidates = unique([
    override,
    moduleDir ? join(moduleDir, 'ffmpeg') : '',
    cwd ? join(cwd, 'ffmpeg') : '',
    staticPath,
  ]);
  for (const candidate of candidates) {
    let info;
    try { info = await lstatImpl(candidate); } catch { continue; }
    if (info.isSymbolicLink() || !info.isFile()) continue;
    if (executableMode(info.mode)) {
      rememberMaterialization(candidate, {});
      return candidate;
    }
    return materializeExecutable(candidate, info, {
      lstatImpl, copyFileImpl, chmodImpl, renameImpl, rmImpl, tmpRoot, log,
    });
  }
  return undefined;
}

const materialization = new Map();

function rememberMaterialization(binary, details) {
  materialization.set(binary, details);
}

async function materializeExecutable(source, info, deps) {
  const warmKey = `${source}\0${info.size}\0${info.mtimeMs}`;
  const cached = warmCopies.get(warmKey);
  if (cached && await validCopy(cached, info.size, deps.lstatImpl)) {
    rememberMaterialization(cached, { copyPath: cached });
    return cached;
  }
  if (!inflightCopies.has(warmKey)) {
    let resolveJob;
    let rejectJob;
    const job = new Promise((resolve, reject) => { resolveJob = resolve; rejectJob = reject; });
    inflightCopies.set(warmKey, job);
    (async () => {
      const digest = await digestFile(source);
      const dest = join(deps.tmpRoot, `lux-ffmpeg-${digest}`);
      const path = await writeExecutableCopy(source, dest, info.size, deps);
      warmCopies.set(warmKey, path);
      rememberMaterialization(path, { copyPath: path });
      return path;
    })().then(resolveJob, rejectJob).finally(() => inflightCopies.delete(warmKey));
  }
  return inflightCopies.get(warmKey);
}

async function writeExecutableCopy(source, dest, size, deps) {
  if (await validCopy(dest, size, deps.lstatImpl)) return dest;
  const part = `${dest}.${process.pid}.${randomBytes(6).toString('hex')}.part`;
  try {
    await deps.copyFileImpl(source, part);
    try { await deps.chmodImpl(part, 0o755); } catch (error) {
      throw Object.assign(error, { copyStage: 'chmod' });
    }
    const copied = await deps.lstatImpl(part);
    if (copied.isSymbolicLink() || !copied.isFile() || copied.size !== size || !executableMode(copied.mode)) {
      throw Object.assign(new Error('Enrollment media processing is unavailable.'), { code: 'EIO', errno: -5, copyStage: 'verify' });
    }
    await deps.renameImpl(part, dest);
  } catch (error) {
    await deps.rmImpl(part, { force: true }).catch(() => {});
    logEnrollmentFfmpegSpawnFailure(source, error, deps.log, { copyPath: dest, copyErrno: error?.errno });
    throw unavailable();
  }
  if (!(await validCopy(dest, size, deps.lstatImpl))) {
    const error = Object.assign(new Error('Enrollment media processing is unavailable.'), { code: 'EIO', errno: -5 });
    logEnrollmentFfmpegSpawnFailure(source, error, deps.log, { copyPath: dest, copyErrno: error.errno });
    throw unavailable();
  }
  return dest;
}

export function logEnrollmentFfmpegSpawnFailure(binary, error, log = logEvent, extra = {}) {
  const details = { ...(materialization.get(binary) || {}), ...extra };
  log('enrollment.ffmpeg.spawn_failed', {
    code: 'FFMPEG_UNAVAILABLE',
    ffmpegPath: typeof binary === 'string' ? binary : '',
    errno: typeof error?.errno === 'number' ? error.errno : undefined,
    spawnCode: typeof error?.code === 'string' ? error.code : undefined,
    copyPath: typeof details.copyPath === 'string' ? details.copyPath : undefined,
    copyErrno: typeof details.copyErrno === 'number' ? details.copyErrno : undefined,
  });
}
