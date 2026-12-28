import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getDictationPreviewText, getDictationProgress, initialDictationViewState, reduceDictationEvent } from '../src/dictation-state.js';
import type { SidecarEvent } from '../electron/types.js';

const recording = { ...initialDictationViewState, activeSessionId: 'a', dictationState: 'recording' };
const partial = (sessionId: string, text: string) => ({ type: 'dictation_partial', mode: 'dictation', sessionId, text }) satisfies SidecarEvent;

test('live words show for the running take only and never become the result', () => {
  const state = reduceDictationEvent(recording, partial('a', '我們明天'));
  assert.equal(getDictationPreviewText(state), '我們明天');
  assert.equal(state.finalText, '');
  assert.equal(getDictationProgress(state, { polishEnabled: false })?.detail, '放開快捷鍵後定稿');
  assert.equal(reduceDictationEvent(state, partial('old', '上一次')).previewText, '我們明天');
});

test('the result replaces the live words, and a new take starts clean', () => {
  const live = reduceDictationEvent(recording, partial('a', '我們明天'));
  assert.equal(getDictationPreviewText({ ...live, dictationState: 'done', finalText: '我們明天開會。' }), '我們明天開會。');
  assert.equal(getDictationPreviewText({ ...live, dictationState: 'done', finalText: '' }), '');
  const next = reduceDictationEvent(live, { type: 'session_state', mode: 'dictation', sessionId: 'b', state: 'connecting' });
  assert.equal(next.previewText, '');
});

test('the enlarged dictation window is never taken for the subtitle window', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  const size = (name: string) => Number(new RegExp(`const ${name} = (\\d+);`).exec(main)?.[1]);
  assert.ok(size('DICTATION_PREVIEW_OVERLAY_WIDTH') < size('MIN_SUBTITLE_OVERLAY_WIDTH'));
});
