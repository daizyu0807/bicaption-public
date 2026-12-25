import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

register(new URL('./helpers/electron-store-stub.mjs', import.meta.url));

const memory = globalThis as unknown as { __storedSettings?: Record<string, unknown>; __settingsWrites: unknown[] };
memory.__settingsWrites = [];
const { loadSettings } = await import('../electron/settings.js');

// Made-up settings in the shape the 0.1.14 app saves, every engine-related value set to something other than the default.
const saved = {
  sourceLang: 'zh-TW',
  targetLang: 'en',
  sttModel: 'sensevoice',
  translateModel: 'disabled',
  dictationEnabled: true,
  dictationSourceLang: 'zh-TW',
  dictationSttModel: 'breeze-gguf',
  dictationRewriteMode: 'rules-and-cloud',
  dictationOutputStyle: 'literal',
  dictationOutputAction: 'copy-only',
  dictationAppleIntelligenceEnabled: false,
  dictationWarmMicEnabled: true,
  dictationDictionaryText: '範例詞 <= 范例词',
  dictationHotwords: 'ExampleTerm',
  meetingSourceLang: 'zh-TW',
  meetingTargetLang: 'en',
  meetingSttModel: 'tea-asr',
  meetingTranslateModel: 'apple-translation',
  meetingSourceMode: 'microphone',
  meetingApplyDictionary: false,
  meetingDiarizationEnabled: false,
  meetingDiarizationThreshold: 0.72,
  meetingOverlayEnabled: false,
};

function load(stored: Record<string, unknown>) {
  memory.__storedSettings = structuredClone(stored);
  memory.__settingsWrites = [];
  const loaded = loadSettings() as unknown as Record<string, unknown>;
  assert.deepEqual(memory.__settingsWrites, [], 'loading must not write settings back');
  assert.deepEqual(memory.__storedSettings, stored, 'loading must not change what is stored');
  return loaded;
}

test('settings saved by the previous version keep every engine, translation, dictation and meeting choice', () => {
  const loaded = load(saved);
  for (const [key, value] of Object.entries(saved)) {
    assert.deepEqual(loaded[key], value, key);
  }
});

test('each engine an existing user may have saved stays selected, and none becomes TEA-ASR by itself', () => {
  for (const dictationSttModel of ['apple-stt', 'sensevoice', 'breeze-gguf', 'groq-whisper']) {
    assert.equal(load({ ...saved, dictationSttModel }).dictationSttModel, dictationSttModel);
  }
  for (const meetingSttModel of ['apple-stt', 'sensevoice']) {
    assert.equal(load({ ...saved, meetingSttModel }).meetingSttModel, meetingSttModel);
  }
  for (const sttModel of ['apple-stt', 'sensevoice']) {
    assert.equal(load({ ...saved, sttModel }).sttModel, sttModel);
  }
});

test('subtitles never inherit TEA-ASR', () => {
  assert.equal(load({ ...saved, sourceLang: 'en', sttModel: 'tea-asr' }).sttModel, 'apple-stt');
  assert.equal(load({ ...saved, sourceLang: 'auto', sttModel: 'tea-asr' }).sttModel, 'sensevoice');
});

test('a saved TEA-ASR choice survives a reload for dictation and meetings', () => {
  const loaded = load({ ...saved, dictationSttModel: 'tea-asr', meetingSttModel: 'tea-asr' });
  assert.equal(loaded.dictationSttModel, 'tea-asr');
  assert.equal(loaded.meetingSttModel, 'tea-asr');
});
