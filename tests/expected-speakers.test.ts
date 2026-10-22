import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeExpectedSpeakers } from '../electron/expected-speakers.js';

test('the expected number of speakers is optional and empty by default', () => {
  assert.equal(normalizeExpectedSpeakers(undefined), null);
  assert.equal(normalizeExpectedSpeakers(null), null);
  assert.equal(normalizeExpectedSpeakers(''), null);
  assert.equal(normalizeExpectedSpeakers('  '), null);
  assert.match(readFileSync('electron/settings.ts', 'utf-8'), /meetingExpectedSpeakers: null,/);
});

test('it accepts whole numbers from 1 to 8 (also typed as text) and nothing else', () => {
  assert.equal(normalizeExpectedSpeakers(2), 2);
  assert.equal(normalizeExpectedSpeakers('3'), 3);
  assert.equal(normalizeExpectedSpeakers(8), 8);
  for (const bad of [0, 9, -1, 2.5, 'abc', NaN, {}, [], true]) {
    assert.equal(normalizeExpectedSpeakers(bad), null, String(bad));
  }
});

test('the setting reaches the sidecar and the settings screen offers an empty-by-default field', () => {
  const main = readFileSync('electron/main.ts', 'utf-8');
  const app = readFileSync('src/App.tsx', 'utf-8');
  assert.match(main, /meetingExpectedSpeakers: isMeeting \? settings\.meetingExpectedSpeakers : undefined/);
  assert.match(app, /meetingExpectedSpeakers: isMeeting \? settings\.meetingExpectedSpeakers : undefined/);
  assert.match(app, /value=\{draft\.meetingExpectedSpeakers \?\? ''\}/);
  assert.match(readFileSync('python/sidecar.py', 'utf-8'), /meeting_expected_speakers=max\(0, min\(MEETING_SPEAKER_MAX_SPEAKERS, int\(payload\.get\("meetingExpectedSpeakers"\) or 0\)\)\)/);
});
