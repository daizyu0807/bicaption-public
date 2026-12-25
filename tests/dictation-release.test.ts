import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDictationRelease, DICTATION_SHORT_TAP_MS } from '../electron/dictation-release.js';

test('release shorter than the short-tap threshold is discarded', () => {
  assert.equal(classifyDictationRelease({ pressedAtMs: 1000, releasedAtMs: 1000 + DICTATION_SHORT_TAP_MS - 1, cancelled: false }), 'discard');
  assert.equal(classifyDictationRelease({ pressedAtMs: 1000, releasedAtMs: 1000 + DICTATION_SHORT_TAP_MS, cancelled: false }), 'finish');
});

test('a cancelled release is always discarded and an unknown press time finishes', () => {
  assert.equal(classifyDictationRelease({ pressedAtMs: 0, releasedAtMs: 60_000, cancelled: true }), 'discard');
  assert.equal(classifyDictationRelease({ pressedAtMs: null, releasedAtMs: 5, cancelled: false }), 'finish');
});
