import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isScriptedPhotoRequest, renderTierForJob } from '../lib/scripted-photo-contract.js';
import { assText, assTime, subtitleMaxChars, wrapCue } from './luxify-local-overlays.js';
import { ffFilterPath } from './ffmpeg-filter-path.js';

export const PRESENTER_FONT_ASSET = 'public/assets/fonts/geist-bold.ttf';

const captionSegments = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function captionDocument(script, width, height, seconds) {
  const cues = [];
  for (const { segment } of captionSegments.segment(script)) {
    const lines = wrapCue(assText(segment.replace(/\s+/gu, ' ')), subtitleMaxChars(width, height));
    for (let i = 0; i < lines.length; i += 2) {
      const group = lines.slice(i, i + 2);
      if (group[0]) cues.push({ text: group.join('\\N'), weight: group.join(' ').length });
    }
  }
  if (!cues.length) throw Object.assign(new Error('Premium script has no caption text.'), { failureCategory: 'FINISH_FFMPEG' });

  const totalWeight = cues.reduce((total, cue) => total + cue.weight, 0);
  const size = Math.round(Math.min(width, height) * 0.046);
  const marginX = Math.round(width * 0.09);
  const marginY = Math.round(height * (height > width ? 0.16 : 0.09));
  let elapsedWeight = 0;
  // Approximate cue timing from the spoken script and the decoded audio length.
  const events = cues.map(({ text, weight }) => {
    const start = assTime(seconds * elapsedWeight / totalWeight);
    elapsedWeight += weight;
    return `Dialogue: 0,${start},${assTime(seconds * elapsedWeight / totalWeight)},Caption,,0,0,0,,${text}`;
  });
  return [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,Geist,${size},&H00FFFFFF,&H00FFFFFF,&H28101827,&H28101827,-1,0,0,0,100,100,0,0,3,${Math.round(size / 4)},0,2,${marginX},${marginX},${marginY},1`, '',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events, '',
  ].join('\n');
}

// Original instrumental loop. A soft arpeggio and a bass note in each bar
// leave room for speech and avoid any stock music licensing dependency.
function instrumentalLoop() {
  const sampleRate = 24_000;
  const beat = 0.375;
  const chords = [[50, 57, 61, 66], [49, 57, 61, 64], [47, 54, 57, 62], [43, 55, 59, 66]];
  const pattern = [1, 2, 3, 2, 1, 3, 2, 1];
  const samples = new Float32Array(sampleRate * beat * pattern.length * chords.length);

  function addNote(note, start, duration, gain) {
    const angularFrequency = 2 * Math.PI * 440 * 2 ** ((note - 69) / 12) / sampleRate;
    const offset = Math.round(start * sampleRate);
    const length = Math.round(duration * sampleRate);
    for (let i = 0; i < length; i++) {
      const seconds = i / sampleRate;
      const envelope = Math.min(seconds / 0.04, 1) * (1 - i / length) ** 2;
      const phase = i * angularFrequency;
      samples[(offset + i) % samples.length] += gain * envelope * (Math.sin(phase) + 0.16 * Math.sin(2 * phase));
    }
  }

  for (const [index, chord] of chords.entries()) {
    const start = index * pattern.length * beat;
    addNote(chord[0] - 12, start, 2.8, 0.13);
    for (const [step, note] of pattern.entries()) addNote(chord[note], start + step * beat, 0.95, 0.12);
  }

  const wav = Buffer.alloc(44 + 2 * samples.length);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (const [index, sample] of samples.entries()) wav.writeInt16LE(Math.round(sample * 32767), 44 + 2 * index);
  return wav;
}

export async function preparePremiumPresenterFinish(job, { width, height, source, workdir }) {
  if (!isScriptedPhotoRequest(job.input) || job.input.tier !== 'PREMIUM') return null;
  renderTierForJob(job);
  const seconds = Math.min(source.audioDurationMs, source.videoDurationMs) / 1000;
  const captions = captionDocument(job.input.script, width, height, seconds);
  const captionFile = join(workdir, 'captions.ass');
  const fonts = join(workdir, 'caption-fonts');
  await mkdir(fonts);
  await copyFile(join(process.cwd(), PRESENTER_FONT_ASSET), join(fonts, 'geist-bold.ttf'));
  await writeFile(captionFile, captions);
  await writeFile(join(workdir, 'music.wav'), instrumentalLoop());

  const fade = Math.min(0.45, seconds / 2);
  return {
    inputs: ['-stream_loop', '-1', '-i', join(workdir, 'music.wav')],
    videoFilter: `ass=filename=${ffFilterPath(captionFile)}:fontsdir=${ffFilterPath(fonts)}`,
    audioFilter: [
      '[0:a]aformat=sample_rates=48000:channel_layouts=stereo,asplit=2[voice][key]',
      `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=0.34,afade=d=${fade},afade=t=out:st=${seconds - fade}:d=${fade}[bed]`,
      '[bed][key]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=350[ducked]',
      '[voice][ducked]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95:level=0:latency=1[aout]',
    ].join(';'),
  };
}
