// The read-aloud sample used to advance every 4 seconds. That is 60 words per
// minute for its 20 words. 160 wpm is the middle of a natural conversational
// range, about 150 to 165. Each line lasts for its own word count at that rate.
// When the elapsed time passes the last line, the highlight stays there.
export const SCRIPT_SPEAKING_WORDS_PER_MINUTE = 160;
export const PREVIOUS_SCRIPT_SECONDS_PER_LINE = 4;

export const ENROLLMENT_SCRIPT_LINES = Object.freeze([
  'Welcome to my Video OS.',
  'I’m recording this sample',
  'in my natural speaking voice,',
  'with clear pacing',
  'and steady volume.',
]);

export function countScriptWords(line) {
  return String(line || '').trim().split(/\s+/).filter(Boolean).length;
}

export function scriptLineDurationSeconds(line, wordsPerMinute = SCRIPT_SPEAKING_WORDS_PER_MINUTE) {
  const words = countScriptWords(line);
  const rate = Number(wordsPerMinute);
  if (!words || !Number.isFinite(rate) || rate <= 0) return 0;
  return (words * 60) / rate;
}

export function scriptDurationSeconds(lines, wordsPerMinute = SCRIPT_SPEAKING_WORDS_PER_MINUTE) {
  return lines.reduce((sum, line) => sum + scriptLineDurationSeconds(line, wordsPerMinute), 0);
}

export function fixedIntervalWordsPerMinute(lines, secondsPerLine) {
  const words = lines.reduce((sum, line) => sum + countScriptWords(line), 0);
  const seconds = lines.length * Number(secondsPerLine);
  if (!words || !Number.isFinite(seconds) || seconds <= 0) return 0;
  return words / (seconds / 60);
}

// Elapsed time at or past the end of a line moves to the next one. Past the
// final line, the index stays there so a short read holds until recording ends.
export function scriptLineIndexAt(elapsedSeconds, lines, wordsPerMinute = SCRIPT_SPEAKING_WORDS_PER_MINUTE) {
  const count = lines?.length || 0;
  if (!count) return 0;
  const elapsed = Math.max(0, Number(elapsedSeconds) || 0);
  let cursor = 0;
  for (let index = 0; index < count; index += 1) {
    cursor += scriptLineDurationSeconds(lines[index], wordsPerMinute);
    if (elapsed < cursor) return index;
  }
  return count - 1;
}

export function nextScriptLineIndex(index, lineCount) {
  const count = Math.max(0, Number(lineCount) || 0);
  if (!count) return 0;
  const current = Math.min(count - 1, Math.max(0, Math.floor(Number(index) || 0)));
  return Math.min(count - 1, current + 1);
}
