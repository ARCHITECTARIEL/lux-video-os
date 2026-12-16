import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import ffmpegPath from 'ffmpeg-static';
import { inspectMedia } from '../services/final-media-validation.js';
import { finishMedia } from '../services/media-finisher.js';
import { finishMediaWithRemotion } from '../services/remotion-finisher.js';

function ffmpeg(args) {
  const result = spawnSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...args], { maxBuffer: 16 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

function presenterJob(tier, format) {
  return {
    id: 'presenter-fixture', accountId: 'fixture-account', provider: 'heygen', format, title: 'Customer welcome',
    input: {
      contractVersion: 'scripted-photo-v1', tier: tier.toUpperCase(),
      script: 'Welcome to our shop! {\\pos(0,0)} Ask us about same-day pickup.',
      renderAuthorization: { version: 1, jobId: 'presenter-fixture', accountId: 'fixture-account', tier, entitlementKey: 'ownerAccess' },
    },
  };
}

function brightPixels(file) {
  const frame = ffmpeg(['-ss', '0.5', '-i', file, '-frames:v', '1', '-vf', 'scale=320:-2,format=gray', '-f', 'rawvideo', 'pipe:1']);
  return frame.filter(pixel => pixel > 200).length;
}

function frequencyLevel(file, frequency, start) {
  const sampleRate = 8000;
  const pcm = ffmpeg(['-ss', String(start), '-i', file, '-t', '0.16', '-map', '0:a', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', 'pipe:1']);
  let inPhase = 0;
  let quadrature = 0;
  for (let i = 0; i < pcm.length / 2; i++) {
    const sample = pcm.readInt16LE(i * 2) / 32768;
    const angle = 2 * Math.PI * frequency * i / sampleRate;
    inPhase += sample * Math.cos(angle);
    quadrature += sample * Math.sin(angle);
  }
  return 4 * Math.hypot(inPhase, quadrature) / pcm.length;
}

test('Premium presenter exports contain visible subtitles and music with narration in both finishers', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lux-premium-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = join(directory, 'source.mp4');
  ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x203550:size=320x240:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=2', '-af', 'volume=0:enable=gte(t\\,1)', '-c:v', 'libx264', '-c:a', 'aac', fixture]);

  for (const [name, finisher, format, tier] of [
    ['Standard control', finishMedia, 'vertical', 'standard'],
    ['Premium FFmpeg', finishMedia, 'vertical', 'premium'],
    ['Premium Remotion', finishMediaWithRemotion, 'square', 'premium'],
  ]) {
    await t.test(name, async () => {
      const output = join(directory, `${name}.mp4`);
      await finisher(presenterJob(tier, format), 'https://example.test/source.mp4', {
        downloadProviderMedia: async (_url, target) => {
          await copyFile(fixture, target);
          return (await stat(target)).size;
        },
        putPrivateBlob: async (_classification, pathname, stream) => {
          await pipeline(stream, createWriteStream(output));
          return { pathname };
        },
      });
      const media = await inspectMedia(output);
      assert.deepEqual([media.width, media.height], [1080, format === 'vertical' ? 1920 : 1080]);
      assert.deepEqual([media.videoStreams, media.audioStreams], [1, 1]);
      assert.ok(frequencyLevel(output, 1000, 0.2) >= 0.03, 'presenter narration remains audible');
      if (tier === 'premium') {
        assert.ok(Math.abs(media.durationMs - 2000) <= 150, `output duration was ${media.durationMs} ms`);
        assert.ok(brightPixels(output) > 50, 'captions are visible in the video pixels');
        assert.ok(frequencyLevel(output, 277.18, 1.26) > 0.001, 'music is audible during a narration pause');
      } else {
        assert.ok(brightPixels(output) < 5, 'Standard does not get the Premium caption treatment');
        assert.ok(frequencyLevel(output, 277.18, 1.26) < 0.001, 'Standard does not get the Premium music bed');
      }
    });
  }
});
