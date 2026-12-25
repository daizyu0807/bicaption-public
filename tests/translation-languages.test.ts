import test from 'node:test';
import assert from 'node:assert/strict';
import { getTranslationPairs } from '../electron/translation-languages.js';
test('TEA-ASR prepares only its Chinese and English pairs with automatic recognition', () => {
  assert.deepEqual(getTranslationPairs('auto','en','tea-asr'), [['zh-TW','en']]);
  assert.deepEqual(getTranslationPairs('auto','zh-TW','tea-asr'), [['en','zh-TW']]);
  assert.deepEqual(getTranslationPairs('zh','en','tea-asr'), [['zh-TW','en']]);
});
test('unsupported target is still rejected and ordinary auto keeps all supported sources', () => {
  assert.equal(getTranslationPairs('auto','fr','tea-asr'), null);
  assert.equal(getTranslationPairs('invalid','en','apple-stt'), null);
  assert.equal(getTranslationPairs('auto','en','sensevoice')?.length,3);
});
test('a Japanese source changes nothing for TEA-ASR, which reads only Chinese and English', () => {
  assert.deepEqual(getTranslationPairs('ja', 'en', 'tea-asr'), [['zh-TW', 'en']]);
  assert.deepEqual(getTranslationPairs('ja', 'zh-TW', 'tea-asr'), [['en', 'zh-TW']]);
});
