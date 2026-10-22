import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SPEAKER_NAME_LENGTH, MAX_SPEAKER_NAMES, sanitizeSpeakerNames, withSpeakerName } from '../electron/speaker-names.js';

test('stored names are cleaned: only speaker-id keys, trimmed, capped in length and number', () => {
  assert.deepEqual(sanitizeSpeakerNames({ system: ' Alex ', 'system-2': '', 'microphone-3': 'Dave', 'bad key': 'x', __proto__: 'x', other: 5 }), { system: 'Alex', 'microphone-3': 'Dave' });
  assert.deepEqual(sanitizeSpeakerNames(null), {});
  assert.deepEqual(sanitizeSpeakerNames(['system']), {});
  assert.equal(sanitizeSpeakerNames({ system: 'x'.repeat(100) }).system.length, MAX_SPEAKER_NAME_LENGTH);
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`system-${i + 2}`, `n${i}`]));
  assert.equal(Object.keys(sanitizeSpeakerNames(many)).length, MAX_SPEAKER_NAMES);
});

test('renaming sets, replaces or clears one voice without touching the others', () => {
  const start = { system: 'Alex' };
  assert.deepEqual(withSpeakerName(start, 'system-2', ' Bo '), { system: 'Alex', 'system-2': 'Bo' });
  assert.deepEqual(withSpeakerName(start, 'system', 'Alexander'), { system: 'Alexander' });
  assert.deepEqual(withSpeakerName(start, 'system', '   '), {});
  assert.deepEqual(withSpeakerName(undefined, 'microphone', 'Dave'), { microphone: 'Dave' });
  assert.deepEqual(start, { system: 'Alex' }, 'the input is not mutated');
});
