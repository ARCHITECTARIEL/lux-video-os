import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import defaultFfmpegPath from 'ffmpeg-static';
import { logEvent } from '../lib/video-os-security.js';
import { FFMPEG_LINUX_BINS } from './ffmpeg-linux-bins.js';

const inflightCopies = new Map();
const warmCopies = new Map();
const announcedBinaries = new Set();
let renderFfmpegPromise;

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

export async function readElfMachine(file) {
  let handle;
  try {
    handle = await open(file, 'r');
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, 20, 0);
    if (bytesRead < 20 || header.subarray(0, 4).toString('hex') !== '7f454c46') return undefined;
    return header.readUInt16LE(18);
  } catch {
    return undefined;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export function elfMachineBytes(machine) {
  if (!Number.isInteger(machine)) return undefined;
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(machine);
  return bytes.toString('hex');
}

export function ffmpegCouldNotExecute(result) {
  const stderr = String(result?.stderr || '');
  if (/Stream #\d+:\d+/.test(stderr) || /error opening input/i.test(stderr)) return false;
  if (result?.code === 126 || result?.code === 127) return true;
  if (result?.error && ['ENOEXEC', 'EACCES', 'EPERM'].includes(result.error.code)) return true;
  return /cannot execute|exec format error|permission denied|required file not found/i.test(stderr);
}

function archAccepts(machine, arch = process.arch) {
  if (!Number.isInteger(machine)) return true;
  const expected = FFMPEG_LINUX_BINS[arch]?.machine;
  if (!expected) return true;
  return machine === expected;
}

function spawnVersion(binary) {
  return new Promise(resolve => {
    const child = spawn(binary, ['-hide_banner', '-version'], { shell: false, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* close still settles */ } }, 15_000);
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.once('error', error => {
      clearTimeout(timer);
      resolve({ code: 127, stderr, error });
    });
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? 127, stderr });
    });
  });
}

/**
 * First existing regular file wins. An explicit override is used as given.
 * Then the arch-specific step binary (`ffmpeg-linux-x64` or `ffmpeg-linux-arm64`),
 * a legacy `ffmpeg` whose ELF machine matches this process, the working directory,
 * and ffmpeg-static. A foreign ELF is skipped. A file without the exec bit is
 * copied once under os.tmpdir() and chmod'd there. An ELF is smoke-tested with
 * `ffmpeg -version` before it is returned.
 */
export async function resolveEnrollmentFfmpeg({
  override,
  moduleUrl,
  cwd = process.cwd(),
  arch = process.arch,
  staticPath = defaultFfmpegPath,
  lstatImpl = lstat,
  copyFileImpl = copyFile,
  chmodImpl = chmod,
  renameImpl = rename,
  rmImpl = rm,
  tmpRoot = tmpdir(),
  spawnImpl = spawnVersion,
  readMachine = readElfMachine,
  log = logEvent,
} = {}) {
  let moduleDir = '';
  if (moduleUrl) {
    try { moduleDir = dirname(fileURLToPath(moduleUrl)); } catch { moduleDir = ''; }
  }
  const named = FFMPEG_LINUX_BINS[arch]?.file || '';
  const candidates = unique([
    override,
    moduleDir && named ? join(moduleDir, named) : '',
    moduleDir ? join(moduleDir, 'ffmpeg') : '',
    cwd && named ? join(cwd, named) : '',
    cwd ? join(cwd, 'ffmpeg') : '',
    staticPath,
  ]);
  for (const candidate of candidates) {
    let info;
    try { info = await lstatImpl(candidate); } catch { continue; }
    if (info.isSymbolicLink() || !info.isFile()) continue;
    const machine = await readMachine(candidate);
    if (candidate !== override && !archAccepts(machine, arch)) continue;
    // Windows uses the .exe suffix rather than POSIX mode bits.
    const useCandidate = executableMode(info.mode)
      || (process.platform === 'win32' && candidate.toLowerCase().endsWith('.exe') && !Number.isInteger(machine));
    const binary = useCandidate
      ? candidate
      : await materializeExecutable(candidate, info, {
        lstatImpl, copyFileImpl, chmodImpl, renameImpl, rmImpl, tmpRoot, log,
      });
    if (useCandidate) rememberMaterialization(binary, {});
    await smokeTestExecutable(binary, machine, { spawnImpl, log });
    return binary;
  }
  return undefined;
}

export function resolveRenderFfmpeg() {
  // Vercel places the architecture-specific binary beside the Workflow bundle.
  renderFfmpegPromise ??= resolveEnrollmentFfmpeg({ override: process.env.FFMPEG_BIN, moduleUrl: import.meta.url })
    .then(binary => {
      if (!binary) throw unavailable('Render media processing is unavailable.');
      return binary;
    })
    .catch(error => {
      renderFfmpegPromise = undefined;
      throw error;
    });
  return renderFfmpegPromise;
}

async function smokeTestExecutable(binary, machine, { spawnImpl, log }) {
  const resolvedMachine = Number.isInteger(machine) ? machine : await readElfMachine(binary);
  if (!Number.isInteger(resolvedMachine)) return binary;
  const result = await spawnImpl(binary);
  if (!ffmpegCouldNotExecute(result) && result?.code === 0) {
    if (!announcedBinaries.has(binary)) {
      announcedBinaries.add(binary);
      log('enrollment.ffmpeg.ready', {
        processArch: process.arch,
        elfMachine: elfMachineBytes(resolvedMachine),
      });
    }
    return binary;
  }
  logEnrollmentFfmpegSpawnFailure(binary, result?.error || { code: 'ENOEXEC', errno: -8 }, log, {
    processArch: process.arch,
    elfMachine: elfMachineBytes(resolvedMachine),
    exitCode: Number.isInteger(result?.code) ? result.code : undefined,
  });
  throw unavailable();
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
    processArch: extra.processArch || process.arch,
    elfMachine: typeof extra.elfMachine === 'string' ? extra.elfMachine : undefined,
    exitCode: Number.isInteger(extra.exitCode) ? extra.exitCode : undefined,
  });
}
