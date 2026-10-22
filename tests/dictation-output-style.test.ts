import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { resolveDictationOutputStyle } from '../electron/dictation-output-style.js';

test('a stored 忠實修正 (literal) is kept, so the setting can actually be changed', () => {
  assert.equal(resolveDictationOutputStyle('literal', 'polished'), 'literal');
  assert.equal(resolveDictationOutputStyle('polished', 'literal'), 'polished');
});

test('nothing stored, or something that is not a known style, falls back to the default', () => {
  assert.equal(resolveDictationOutputStyle(undefined, 'polished'), 'polished');
  assert.equal(resolveDictationOutputStyle('faithful', 'polished'), 'polished');
  assert.equal(resolveDictationOutputStyle(null, 'literal'), 'literal');
});

test('loading settings no longer turns a stored literal back into polished', () => {
  const settings = readFileSync(new URL('../electron/settings.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(settings, /shouldUpgradeDictationOutputStyle/);
  assert.match(settings, /resolveDictationOutputStyle\(stored\.dictationOutputStyle, defaultSettings\.dictationOutputStyle\)/);
});
