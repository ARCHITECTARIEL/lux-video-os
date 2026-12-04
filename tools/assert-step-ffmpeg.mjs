import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FFMPEG_LINUX_ARCHES, FFMPEG_LINUX_BINS } from '../services/ffmpeg-linux-bins.js';

const ELF_MAGIC = '7f454c46';

export function elfMachineFrom(header) {
  if (!header || header.length < 20 || header.subarray(0, 4).toString('hex') !== ELF_MAGIC) return undefined;
  return header.readUInt16LE(18);
}

export function elfMachineBytes(machine) {
  if (!Number.isInteger(machine)) return undefined;
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(machine);
  return bytes.toString('hex');
}

async function assertOneBinary(stepFunctionDirectory, arch, { platform, warn, verifyFingerprint }) {
  const pin = FFMPEG_LINUX_BINS[arch];
  const binary = join(stepFunctionDirectory, pin.file);
  let info;
  try { info = await lstat(binary); } catch {
    throw new Error(`Step function is missing ${pin.file}.`);
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Step function ${pin.file} must be a regular file, not a link.`);
  if ((info.mode & 0o111) === 0) {
    if (platform === 'win32') warn(`Step function ${pin.file} has no POSIX exec bit. Windows NTFS does not store one; runtime copies it under tmp and chmods the copy. This check is not on Release's pinned path.`);
    else throw new Error(`Step function ${pin.file} is not executable.`);
  }
  const header = await readFile(binary);
  const machine = elfMachineFrom(header);
  if (machine !== pin.machine) throw new Error(`Step function ${pin.file} is not a Linux ${arch} ELF binary.`);
  const sha256 = createHash('sha256').update(header).digest('hex');
  if (verifyFingerprint && (header.length !== pin.bytes || sha256 !== pin.sha256)) {
    throw new Error(`Step function ${pin.file} does not match the pinned ${arch} ffmpeg.`);
  }
  return {
    arch,
    path: binary,
    bytes: header.length,
    sha256,
    machine,
    machineBytes: elfMachineBytes(machine),
    mode: (info.mode & 0o777).toString(8).padStart(4, '0'),
  };
}

export async function assertStepFunctionFfmpeg(stepFunctionDirectory, { platform = process.platform, warn = console.warn, verifyFingerprint = false } = {}) {
  const found = {};
  for (const arch of FFMPEG_LINUX_ARCHES) {
    found[arch] = await assertOneBinary(stepFunctionDirectory, arch, { platform, warn, verifyFingerprint });
  }
  return found;
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  const directory = process.argv[2];
  if (!directory) {
    console.error('Usage: node tools/assert-step-ffmpeg.mjs <step-function-dir>');
    process.exitCode = 1;
  } else {
    const found = await assertStepFunctionFfmpeg(directory, { verifyFingerprint: true });
    console.log(JSON.stringify(found));
  }
}
