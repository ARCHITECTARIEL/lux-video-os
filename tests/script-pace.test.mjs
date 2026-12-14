import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ENROLLMENT_SCRIPT_LINES,
  PREVIOUS_SCRIPT_SECONDS_PER_LINE,
  SCRIPT_SPEAKING_WORDS_PER_MINUTE,
  countScriptWords,
  fixedIntervalWordsPerMinute,
  nextScriptLineIndex,
  scriptDurationSeconds,
  scriptLineDurationSeconds,
  scriptLineIndexAt,
} from '../public/script-pace.js';

const lines = ENROLLMENT_SCRIPT_LINES;

test('the previous fixed interval was 60 words per minute', () => {
  assert.equal(lines.reduce((sum, line) => sum + countScriptWords(line), 0), 20);
  assert.equal(fixedIntervalWordsPerMinute(lines, PREVIOUS_SCRIPT_SECONDS_PER_LINE), 60);
});

test('each line is timed from its word count at 160 words per minute', () => {
  assert.equal(SCRIPT_SPEAKING_WORDS_PER_MINUTE, 160);
  assert.equal(countScriptWords(lines[0]), 5);
  assert.equal(countScriptWords(lines[1]), 4);
  assert.equal(countScriptWords(lines[2]), 5);
  assert.equal(countScriptWords(lines[3]), 3);
  assert.equal(countScriptWords(lines[4]), 3);
  assert.equal(scriptLineDurationSeconds(lines[0]), 1.875);
  assert.equal(scriptLineDurationSeconds(lines[1]), 1.5);
  assert.equal(scriptLineDurationSeconds(lines[2]), 1.875);
  assert.equal(scriptLineDurationSeconds(lines[3]), 1.125);
  assert.equal(scriptLineDurationSeconds(lines[4]), 1.125);
  assert.equal(scriptDurationSeconds(lines), 7.5);
  assert.ok(scriptDurationSeconds(lines) > 5);
  assert.ok(scriptDurationSeconds(lines) < 60);
  assert.equal(scriptLineIndexAt(0, lines), 0);
  assert.equal(scriptLineIndexAt(1.874, lines), 0);
  assert.equal(scriptLineIndexAt(1.875, lines), 1);
  assert.equal(scriptLineIndexAt(3.374, lines), 1);
  assert.equal(scriptLineIndexAt(3.375, lines), 2);
  assert.equal(scriptLineIndexAt(5.25, lines), 3);
  assert.equal(scriptLineIndexAt(6.375, lines), 4);
});

test('a finished script holds the last line instead of repeating', () => {
  assert.equal(scriptLineIndexAt(7.5, lines), 4);
  assert.equal(scriptLineIndexAt(30, lines), 4);
  assert.equal(scriptLineIndexAt(60, lines), 4);
  const short = ['Hi there.'];
  assert.equal(scriptDurationSeconds(short) < 5, true);
  assert.equal(scriptLineIndexAt(0, short), 0);
  assert.equal(scriptLineIndexAt(0.75, short), 0);
  assert.equal(scriptLineIndexAt(4, short), 0);
  assert.equal(nextScriptLineIndex(0, 1), 0);
});

test('a jump moves one line and stops on the last line', () => {
  assert.equal(nextScriptLineIndex(0, lines.length), 1);
  assert.equal(nextScriptLineIndex(3, lines.length), 4);
  assert.equal(nextScriptLineIndex(4, lines.length), 4);
  assert.equal(nextScriptLineIndex(9, lines.length), 4);
  assert.equal(nextScriptLineIndex(-2, lines.length), 1);
});
