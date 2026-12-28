import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildDictationVocabularyFields, buildMeetingDictionaryField } from '../electron/dictation-session-fields.js';

const settings = {
  dictationInitialPromptText: 'Claude, Linear',
  dictationDictionaryEnabled: true,
  dictationDictionaryText: '智慧潤飾 <= 智慧論士',
  dictationHotwords: 'BiCaption',
};

test('dictation sessions carry the initial prompt, dictionary and hotwords', () => {
  assert.deepEqual(buildDictationVocabularyFields(settings, 'dictation'), {
    dictationInitialPromptText: 'Claude, Linear',
    dictationDictionaryText: '智慧潤飾 <= 智慧論士',
    dictationHotwords: 'BiCaption',
  });
});

test('a disabled dictionary is dropped but the other terms stay', () => {
  const fields = buildDictationVocabularyFields({ ...settings, dictationDictionaryEnabled: false }, 'dictation');
  assert.equal(fields.dictationDictionaryText, undefined);
  assert.equal(fields.dictationHotwords, 'BiCaption');
});

test('subtitle and meeting sessions never receive dictation vocabulary', () => {
  for (const mode of ['subtitle', 'meeting'] as const) {
    assert.deepEqual(buildDictationVocabularyFields(settings, mode), {
      dictationInitialPromptText: undefined,
      dictationDictionaryText: undefined,
      dictationHotwords: undefined,
    });
  }
});

test('both the main-process and renderer builders spread the shared vocabulary fields', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(main, /\.\.\.buildDictationVocabularyFields\(settings, mode\)/);
  assert.match(app, /\.\.\.buildDictationVocabularyFields\(settings, mode\)/);
  assert.doesNotMatch(app, /dictationInitialPromptText: isDictation/);
});

test('without the Apple polish the final text gets the local corrections and rule-based question marks', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /if \(!polished \|\| \(polished\.fallbackReason && polished\.text === recognised\)\) \{[\s\S]*?applyQuestionMarks\(event\.localText \?\? recognised\)/);
});

test('the meeting dictionary needs the dictionary and the meeting toggle, and has its own field', () => {
  const on = { dictationDictionaryEnabled: true, dictationDictionaryText: '預算 <= 日算', meetingApplyDictionary: true };
  assert.equal(buildMeetingDictionaryField(on), '預算 <= 日算');
  assert.equal(buildMeetingDictionaryField({ ...on, meetingApplyDictionary: false }), undefined);
  assert.equal(buildMeetingDictionaryField({ ...on, dictationDictionaryEnabled: false }), undefined);
  assert.equal(buildMeetingDictionaryField({ ...on, dictationDictionaryText: '  \n ' }), undefined);
  // The dictation vocabulary fields stay empty for meetings: the dictionary must not leak into recognition hints.
  assert.equal(buildDictationVocabularyFields({ ...on, dictationInitialPromptText: '', dictationHotwords: '' }, 'meeting').dictationDictionaryText, undefined);
});

test('both session builders send the meeting dictionary only for meeting sessions', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  for (const source of [main, app]) {
    assert.match(source, /meetingDictionaryText: isMeeting \? buildMeetingDictionaryField\(settings\) : undefined/);
  }
});
