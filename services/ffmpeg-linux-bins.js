// Pinned ffmpeg-static release b6.1.1 (package 5.3.0).
// linux-x64 and linux-arm64 static builds. The build refuses any other bytes.
export const FFMPEG_LINUX_RELEASE = 'b6.1.1';

export const FFMPEG_LINUX_BINS = Object.freeze({
  x64: Object.freeze({
    file: 'ffmpeg-linux-x64',
    sha256: 'e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99',
    bytes: 79826272,
    machine: 0x3e,
    machineBytes: '3e00',
  }),
  arm64: Object.freeze({
    file: 'ffmpeg-linux-arm64',
    sha256: '6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce',
    bytes: 51134160,
    machine: 0xb7,
    machineBytes: 'b700',
  }),
});

export const FFMPEG_LINUX_ARCHES = Object.freeze(['x64', 'arm64']);
