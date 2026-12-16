import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { enrollmentFailureIsRetryable } from '../lib/enrollment-policy.js';
import { ENROLLMENT_MEDIA_CONSENT_PURPOSE, EnrollmentMediaError, prepareEnrollmentMedia } from '../services/enrollment-media.js';
import { resolveEnrollmentFfmpeg } from '../services/enrollment-ffmpeg.js';
import { assertStepFunctionFfmpeg } from '../tools/assert-step-ffmpeg.mjs';

function elf(machine = 0x3e) {
  const header = Buffer.alloc(64);
  header[0] = 0x7f;
  header[1] = 0x45;
  header[2] = 0x4c;
  header[3] = 0x46;
  header[4] = 2;
  header[5] = 1;
  header.writeUInt16LE(machine, 18);
  return header;
}

async function withDir(run) {
  const directory = await mkdtemp(join(tmpdir(), 'lux-ffmpeg-resolve-'));
  try { return await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test('ffmpeg resolution prefers an explicit path, then the step module, then cwd, then ffmpeg-static', async () => {
  await withDir(async directory => {
    const override = join(directory, 'override');
    const moduleBinary = join(directory, 'module', 'ffmpeg');
    const cwdBinary = join(directory, 'cwd', 'ffmpeg');
    const staticBinary = join(directory, 'static-ffmpeg');
    await writeFile(override, 'override');
    await chmod(override, 0o755);
    await mkdir(join(directory, 'module'));
    await mkdir(join(directory, 'cwd'));
    await writeFile(moduleBinary, 'module');
    await chmod(moduleBinary, 0o755);
    await writeFile(cwdBinary, 'cwd');
    await chmod(cwdBinary, 0o755);
    await writeFile(staticBinary, 'static');
    await chmod(staticBinary, 0o755);
    const moduleUrl = pathToFileURL(join(directory, 'module', 'step.js')).href;
    const shared = { moduleUrl, cwd: join(directory, 'cwd'), staticPath: staticBinary };
    assert.equal(await resolveEnrollmentFfmpeg({ ...shared, override }), override);
    await rm(override);
    assert.equal(await resolveEnrollmentFfmpeg(shared), moduleBinary);
    await rm(moduleBinary);
    assert.equal(await resolveEnrollmentFfmpeg(shared), cwdBinary);
    await rm(cwdBinary);
    assert.equal(await resolveEnrollmentFfmpeg(shared), staticBinary);
    await rm(staticBinary);
    assert.equal(await resolveEnrollmentFfmpeg(shared), undefined);
  });
});

function resolverFor(directory, binary, extra = {}) {
  return {
    moduleUrl: pathToFileURL(join(directory, 'step.js')).href,
    cwd: join(directory, 'missing-cwd'),
    staticPath: join(directory, 'missing-static'),
    tmpRoot: join(directory, 'tmp'),
    ...extra,
  };
}

test('Windows uses the local ffmpeg.exe without relying on POSIX mode bits', {
  skip: process.platform !== 'win32',
}, async () => {
  await withDir(async directory => {
    const binary = join(directory, 'ffmpeg.exe');
    await writeFile(binary, 'windows fixture');
    const resolved = await resolveEnrollmentFfmpeg(resolverFor(directory, binary, {
      staticPath: binary,
      copyFileImpl: async () => assert.fail('Windows executable was copied'),
    }));
    assert.equal(resolved, binary);
  });
});

test('a non-executable bundled ffmpeg is copied to tmp and chmodded there', async () => {
  await withDir(async directory => {
    const binary = join(directory, 'ffmpeg');
    const tmpRoot = join(directory, 'tmp');
    await mkdir(tmpRoot);
    await writeFile(binary, 'staged-bytes');
    await chmod(binary, 0o644);
    const resolved = await resolveEnrollmentFfmpeg(resolverFor(directory, binary, { tmpRoot }));
    assert.notEqual(resolved, binary);
    assert.match(resolved, /\/lux-ffmpeg-[a-f0-9]{64}$/);
    assert.equal(await readFile(resolved, 'utf8'), 'staged-bytes');
    assert.notEqual((await stat(resolved)).mode & 0o111, 0);
    assert.equal((await stat(binary)).mode & 0o111, 0);
    assert.equal((await stat(resolved)).size, (await stat(binary)).size);
  });
});

test('a second resolve reuses the executable tmp copy', async () => {
  await withDir(async directory => {
    const binary = join(directory, 'ffmpeg');
    const tmpRoot = join(directory, 'tmp');
    await mkdir(tmpRoot);
    await writeFile(binary, 'staged-bytes');
    await chmod(binary, 0o644);
    let copies = 0;
    const { copyFile } = await import('node:fs/promises');
    const options = resolverFor(directory, binary, {
      tmpRoot,
      copyFileImpl: async (from, to) => { copies += 1; await copyFile(from, to); },
    });
    const first = await resolveEnrollmentFfmpeg(options);
    const second = await resolveEnrollmentFfmpeg(options);
    assert.equal(second, first);
    assert.equal(copies, 1);
  });
});

test('concurrent resolves share one tmp copy', async () => {
  await withDir(async directory => {
    const binary = join(directory, 'ffmpeg');
    const tmpRoot = join(directory, 'tmp');
    await mkdir(tmpRoot);
    await writeFile(binary, 'staged-bytes');
    await chmod(binary, 0o644);
    let active = 0;
    let maxActive = 0;
    const { copyFile } = await import('node:fs/promises');
    const options = resolverFor(directory, binary, {
      tmpRoot,
      copyFileImpl: async (from, to) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, 40));
        await copyFile(from, to);
        active -= 1;
      },
    });
    const results = await Promise.all(Array.from({ length: 8 }, () => resolveEnrollmentFfmpeg(options)));
    assert.equal(new Set(results).size, 1);
    assert.equal(maxActive, 1);
    assert.equal(await readFile(results[0], 'utf8'), 'staged-bytes');
    assert.notEqual((await stat(results[0])).mode & 0o111, 0);
  });
});

test('an already executable ffmpeg is used directly', async () => {
  await withDir(async directory => {
    const binary = join(directory, 'ffmpeg');
    const tmpRoot = join(directory, 'tmp');
    await mkdir(tmpRoot);
    await writeFile(binary, 'ready');
    await chmod(binary, 0o755);
    const resolved = await resolveEnrollmentFfmpeg(resolverFor(directory, binary, { tmpRoot }));
    assert.equal(resolved, binary);
    assert.deepEqual(await readdir(tmpRoot), []);
  });
});

test('a copy or chmod failure is logged and stays FFMPEG_UNAVAILABLE', async () => {
  await withDir(async directory => {
    const binary = join(directory, 'ffmpeg');
    const source = join(directory, 'source.bin');
    const tmpRoot = join(directory, 'tmp');
    await mkdir(tmpRoot);
    await writeFile(binary, 'staged-bytes');
    await chmod(binary, 0o644);
    await writeFile(source, Buffer.from('not a video'));
    const sha256 = createHash('sha256').update(await readFile(source)).digest('hex');
    const logs = [];
    const original = console.log;
    console.log = line => logs.push(String(line));
    const resolve = () => resolveEnrollmentFfmpeg(resolverFor(directory, binary, {
      tmpRoot,
      chmodImpl: async () => { throw Object.assign(new Error('read-only'), { code: 'EROFS', errno: -30 }); },
    }));
    try {
      await assert.rejects(resolve, error => error.code === 'FFMPEG_UNAVAILABLE' && !/[\\/]/.test(error.message));
      await assert.rejects(prepareEnrollmentMedia({
        filePath: source,
        expectedSha256: sha256,
        consent: { granted: true, purpose: ENROLLMENT_MEDIA_CONSENT_PURPOSE, sourceSha256: sha256 },
        tempRoot: directory,
        ffmpegResolver: resolve,
      }), error => error instanceof EnrollmentMediaError && error.code === 'FFMPEG_UNAVAILABLE' && !/[\\/]/.test(error.message));
    } finally {
      console.log = original;
    }
    const event = logs.map(line => JSON.parse(line)).find(item => item.event === 'enrollment.ffmpeg.spawn_failed');
    assert.equal(event.code, 'FFMPEG_UNAVAILABLE');
    assert.equal(event.spawnCode, 'EROFS');
    assert.equal(event.copyErrno, -30);
    assert.match(event.copyPath, /\/lux-ffmpeg-[a-f0-9]{64}$/);
    assert.equal(event.ffmpegPath, binary);
    assert.equal(enrollmentFailureIsRetryable(event.code), true);
  });
});

test('exit 126 while inspecting an MP4 header is FFMPEG_UNAVAILABLE', async () => {
  await withDir(async directory => {
    const source = join(directory, 'clip.mp4');
    const binary = join(directory, 'fake-ffmpeg');
    const ftyp = Buffer.from([
      0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
      0x69, 0x73, 0x6f, 0x6d,
    ]);
    await writeFile(source, ftyp);
    await writeFile(binary, '#!/bin/sh\necho "cannot execute binary file: Exec format error" >&2\nexit 126\n');
    await chmod(binary, 0o755);
    const sha256 = createHash('sha256').update(ftyp).digest('hex');
    const logs = [];
    const original = console.log;
    console.log = line => logs.push(String(line));
    try {
      await assert.rejects(prepareEnrollmentMedia({
        filePath: source,
        expectedSha256: sha256,
        consent: { granted: true, purpose: ENROLLMENT_MEDIA_CONSENT_PURPOSE, sourceSha256: sha256 },
        ffmpegPath: binary,
        tempRoot: directory,
      }), error => error instanceof EnrollmentMediaError && error.code === 'FFMPEG_UNAVAILABLE' && !/[\\/]/.test(error.message));
    } finally {
      console.log = original;
    }
    const event = logs.map(line => JSON.parse(line)).find(item => item.event === 'enrollment.media.inspection_failed');
    assert.equal(event.exitCode, 126);
    assert.equal(event.containerGuess, 'ftyp:isom');
    assert.equal(event.processArch, process.arch);
    assert.match(event.stderrTail, /cannot execute binary file/);
    assert.equal(event.stderrTail.includes(binary), false);
    assert.equal(event.stderrTail.includes(directory), false);
  });
});

test('a missing ffmpeg logs the path and errno and stays FFMPEG_UNAVAILABLE', async () => {
  await withDir(async directory => {
    const source = join(directory, 'source.bin');
    const missing = join(directory, 'missing-ffmpeg');
    await writeFile(source, Buffer.from('not a video'));
    const sha256 = createHash('sha256').update(await readFile(source)).digest('hex');
    const logs = [];
    const original = console.log;
    console.log = line => logs.push(String(line));
    try {
      await assert.rejects(prepareEnrollmentMedia({
        filePath: source,
        expectedSha256: sha256,
        consent: { granted: true, purpose: ENROLLMENT_MEDIA_CONSENT_PURPOSE, sourceSha256: sha256 },
        ffmpegPath: missing,
        tempRoot: directory,
      }), error => error.code === 'FFMPEG_UNAVAILABLE' && !/[\\/]/.test(error.message));
    } finally {
      console.log = original;
    }
    const event = logs.map(line => JSON.parse(line)).find(item => item.event === 'enrollment.ffmpeg.spawn_failed');
    assert.equal(event.code, 'FFMPEG_UNAVAILABLE');
    assert.equal(event.ffmpegPath, missing);
    assert.equal(event.spawnCode, 'ENOENT');
    assert.equal(typeof event.errno, 'number');
    assert.equal(enrollmentFailureIsRetryable(event.code), true);
    assert.equal(event.ffmpegPath.includes('secret'), false);
  });
});

test('the step-function packaging check requires both Linux ffmpeg ELFs', async () => {
  await withDir(async directory => {
    const x64 = join(directory, 'ffmpeg-linux-x64');
    const arm64 = join(directory, 'ffmpeg-linux-arm64');
    await assert.rejects(() => assertStepFunctionFfmpeg(directory), /missing ffmpeg-linux-x64/);
    await writeFile(x64, elf(0x3e));
    await chmod(x64, 0o755);
    await assert.rejects(() => assertStepFunctionFfmpeg(directory), /missing ffmpeg-linux-arm64/);
    await writeFile(arm64, elf(0x3e));
    await chmod(arm64, 0o755);
    await assert.rejects(() => assertStepFunctionFfmpeg(directory), /not a Linux arm64 ELF/);
    await writeFile(arm64, elf(0xb7));
    await chmod(arm64, 0o644);
    await assert.rejects(() => assertStepFunctionFfmpeg(directory, { platform: 'linux' }), /not executable/);
    const warnings = [];
    const warned = await assertStepFunctionFfmpeg(directory, { platform: 'win32', warn: message => warnings.push(message) });
    assert.equal(warned.arm64.path, arm64);
    assert.equal(warned.x64.machineBytes, '3e00');
    assert.equal(warned.arm64.machineBytes, 'b700');
    assert.match(warnings.join('\n'), /no POSIX exec bit/);
    assert.match(warnings.join('\n'), /not on Release's pinned path/);
    await chmod(arm64, 0o755);
    const found = await assertStepFunctionFfmpeg(directory);
    assert.equal(found.x64.path, x64);
    assert.equal(found.arm64.path, arm64);
    const build = await readFile(new URL('../tools/build-production.mjs', import.meta.url), 'utf8');
    assert.match(build, /assertStepFunctionFfmpeg\(fileURLToPath\(stepFunction\)/);
    assert.match(build, /ffmpeg-linux-/);
  });
});

test('resolution skips a foreign ELF and smoke-tests the matching binary', async () => {
  await withDir(async directory => {
    const foreign = join(directory, 'ffmpeg');
    const matched = join(directory, 'ffmpeg-linux-x64');
    const tmpRoot = join(directory, 'tmp');
    await mkdir(tmpRoot);
    await writeFile(foreign, elf(0xb7));
    await chmod(foreign, 0o755);
    await writeFile(matched, elf(0x3e));
    await chmod(matched, 0o755);
    const logs = [];
    const resolved = await resolveEnrollmentFfmpeg({
      ...resolverFor(directory, matched, { tmpRoot, arch: 'x64' }),
      spawnImpl: async () => ({ code: 0, stderr: '' }),
      log: (event, fields) => logs.push({ event, fields }),
    });
    assert.equal(resolved, matched);
    assert.equal(logs.some(item => item.event === 'enrollment.ffmpeg.ready' && item.fields.elfMachine === '3e00' && item.fields.processArch === 'x64'), true);
    await rm(matched);
    assert.equal(await resolveEnrollmentFfmpeg({
      ...resolverFor(directory, foreign, { tmpRoot, arch: 'x64' }),
      spawnImpl: async () => ({ code: 0, stderr: '' }),
      log() {},
    }), undefined);
  });
});

test('a smoke test that exits 126 stays FFMPEG_UNAVAILABLE', async () => {
  await withDir(async directory => {
    const binary = join(directory, 'ffmpeg-linux-x64');
    const tmpRoot = join(directory, 'tmp');
    await mkdir(tmpRoot);
    await writeFile(binary, elf(0x3e));
    await chmod(binary, 0o755);
    const logs = [];
    await assert.rejects(resolveEnrollmentFfmpeg({
      ...resolverFor(directory, binary, { tmpRoot, arch: 'x64' }),
      spawnImpl: async () => ({ code: 126, stderr: 'cannot execute binary file: Exec format error' }),
      log: (event, fields) => logs.push({ event, ...fields }),
    }), error => error.code === 'FFMPEG_UNAVAILABLE' && !/[\\/]/.test(error.message));
    const event = logs.find(item => item.event === 'enrollment.ffmpeg.spawn_failed');
    assert.equal(event.exitCode, 126);
    assert.equal(event.elfMachine, '3e00');
    assert.equal(event.processArch, 'x64');
    assert.equal(enrollmentFailureIsRetryable(event.code), true);
  });
});
