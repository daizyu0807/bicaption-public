import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_ENGINES, type EngineFeature } from '../electron/default-engines.js';
import { fallbackEngine } from '../src/engine-fallback.js';
import { DefaultTags, EngineFacts, ModelComparison } from '../src/ModelFacts.js';
import { ENGINE_METRICS, engineMetrics, engineSupports, formatCer, NOT_MEASURED, summarizeEngine } from '../src/model-metrics.js';
import { SessionSetup } from '../src/SessionSetup.js';

register(new URL('./helpers/electron-store-stub.mjs', import.meta.url));
const memory = globalThis as unknown as { __storedSettings?: Record<string, unknown>; __settingsWrites: unknown[] };
memory.__settingsWrites = [];
const { loadSettings } = await import('../electron/settings.js');

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const app = read('src/App.tsx');
const FEATURES: EngineFeature[] = ['subtitle', 'meeting', 'dictation'];
const SETTING = { subtitle: 'sttModel', meeting: 'meetingSttModel', dictation: 'dictationSttModel' } as const;

test('every engine that can be picked has an entry, unmeasured ones say so', () => {
  const block = app.slice(app.indexOf('const ASR_MODEL_OPTIONS'), app.indexOf('const MEETING_ASR_MODEL_OPTIONS'));
  const offered = [...block.matchAll(/key: '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual([...offered].sort(), Object.keys(ENGINE_METRICS).sort());
  for (const key of offered) assert.ok(summarizeEngine(key), key);
  for (const key of ['apple-stt', 'groq-whisper']) {
    assert.match(summarizeEngine(key), new RegExp(NOT_MEASURED));
    assert.doesNotMatch(renderToStaticMarkup(createElement(EngineFacts, { engine: key })), /\d%/);
  }
});

test('the features listed for each engine are the ones the app actually offers it in', () => {
  const body = app.match(/function isAsrModelUnavailableInMode\(modelKey: string, mode: SessionMode\) \{([\s\S]*?)\n\}/)![1];
  const unavailable = new Function('modelKey', 'mode', body) as (key: string, mode: string) => boolean;
  const listed = (name: string, next: string) => app.slice(app.indexOf(`const ${name}`), app.indexOf(next));
  const lists = {
    subtitle: listed('SUBTITLE_ASR_MODEL_OPTIONS', 'type AppGlyphName'),
    meeting: listed('MEETING_ASR_MODEL_OPTIONS', 'const SUBTITLE_ASR_MODEL_OPTIONS'),
  };
  for (const key of Object.keys(ENGINE_METRICS)) {
    for (const feature of FEATURES) {
      const offered = !unavailable(key, feature) && (feature === 'dictation' || lists[feature].includes(`option.key === '${key}'`));
      assert.equal(engineSupports(key, feature), offered, `${key} in ${feature}`);
    }
  }
});

test('every feature has one default that it can actually select, defined in one place', () => {
  for (const feature of FEATURES) assert.ok(engineSupports(DEFAULT_ENGINES[feature], feature), feature);
  const settings = read('electron/settings.ts');
  for (const feature of FEATURES) assert.match(settings, new RegExp(`\\b${SETTING[feature]}: DEFAULT_ENGINES\\.${feature},`));
  memory.__storedSettings = {};
  const fresh = loadSettings() as unknown as Record<string, string>;
  for (const feature of FEATURES) assert.equal(fresh[SETTING[feature]], DEFAULT_ENGINES[feature], `fresh ${feature}`);
});

test('a stored choice survives, whatever the default is', () => {
  memory.__storedSettings = { sttModel: 'sensevoice', meetingSttModel: 'apple-stt', dictationSttModel: 'breeze-gguf' };
  const loaded = loadSettings();
  assert.deepEqual([loaded.sttModel, loaded.meetingSttModel, loaded.dictationSttModel], ['sensevoice', 'apple-stt', 'breeze-gguf']);
});

test('dictation now starts on TEA-ASR; meetings and subtitles keep their engines', () => {
  assert.deepEqual(DEFAULT_ENGINES, { subtitle: 'apple-stt', meeting: 'sensevoice', dictation: 'tea-asr' });
  memory.__storedSettings = {};
  assert.equal(loadSettings().dictationSttModel, 'tea-asr');
  // An older settings file holds the previous default as a value, which cannot be told apart from a choice: kept.
  memory.__storedSettings = { dictationSttModel: 'breeze-gguf', dictationSourceLang: 'zh-TW' };
  assert.equal(loadSettings().dictationSttModel, 'breeze-gguf');
  assert.match(app, /只支援中文與英文，不支援日語、韓語（請改選其他引擎）/);
  assert.doesNotMatch(read('electron/main.ts'), /downloadOne\(settings|downloadOne\('tea-asr'\)/, 'no automatic download');
});

test('restoring the default writes that page’s own setting with the one defined default', () => {
  for (const feature of FEATURES) {
    const key = SETTING[feature];
    assert.ok(app.includes(`engineExtras('${feature}', draft.${key}, `), feature);
    assert.match(app, new RegExp(`engineExtras\\('${feature}',[^\\n]*setDraft\\(\\{ \\.\\.\\.draft, ${key}: value \\}\\)`), feature);
    assert.ok(app.includes(`toEngineOptions('${feature}',`), `${feature} marks its default`);
  }
  assert.match(app, /selected === DEFAULT_ENGINES\[feature\] \? undefined : \(\) => restore\(DEFAULT_ENGINES\[feature\]\)/);
  assert.match(app, /option\.key === DEFAULT_ENGINES\[feature\] \? '［預設］' : ''/);
});

test('the engine block offers the way back only off the default and always keeps the figures line', () => {
  const field = { value: 'a', options: [{ value: 'a', label: 'a' }], onChange: () => {} };
  const render = (onRestoreDefault?: () => void) => renderToStaticMarkup(createElement(SessionSetup, {
    source: { microphone: field },
    engine: { ...field, status: { state: 'missing' }, onOpenModels: () => {}, metrics: '字錯率 1.0%', fallbackNote: '尚未下載，目前用 X', onRestoreDefault },
  }));
  assert.match(render(() => {}), /恢復預設/);
  assert.doesNotMatch(render(), /恢復預設/);
  assert.match(render(), /<span class="session-engine-metrics"[^>]*>字錯率 1\.0%<\/span>/);
  assert.match(render(), /尚未下載，目前用 X<button/);
});

test('a missing model names the engine that runs instead, as the sidecar chooses it', () => {
  const ready = { sensevoice: true };
  const none = { sensevoice: false };
  assert.equal(fallbackEngine('tea-asr', 'dictation', ready, 'zh-TW'), 'sensevoice');
  assert.equal(fallbackEngine('tea-asr', 'dictation', none, 'zh-TW'), 'apple-stt');
  assert.equal(fallbackEngine('tea-asr', 'dictation', none, 'auto'), null);
  assert.equal(fallbackEngine('breeze-gguf', 'dictation', ready, 'zh-TW'), 'sensevoice');
  assert.equal(fallbackEngine('sensevoice', 'meeting', ready, 'auto'), null);
  const sidecar = read('python/sidecar.py');
  assert.match(sidecar, /"code": "tea_asr_unavailable"[\s\S]{0,300}_apple_stt_fallback_for_missing_models/);
  assert.match(sidecar, /config\.mode != "dictation" or config\.source_lang == "auto"/);
});

test('defaults are tagged in words and the plain-language rate rounds the measured one', () => {
  for (const feature of FEATURES) {
    assert.match(renderToStaticMarkup(createElement(DefaultTags, { engine: DEFAULT_ENGINES[feature] })), /預設/);
    assert.ok(engineMetrics(DEFAULT_ENGINES[feature]));
  }
  assert.equal(formatCer(8.1), '每 100 字約錯 8 字');
  assert.equal(summarizeEngine('sensevoice', 'SenseVoice'), 'SenseVoice：字錯率 19.8%・0.1 秒・1.0 GB');
  assert.match(summarizeEngine('tea-asr', '下載後'), /^下載後：字錯率 8\.1%/);
  const table = renderToStaticMarkup(createElement(ModelComparison));
  assert.match(table, /中英夾雜只有 12 段，樣本小/);
  assert.match(table, /英文準確度沒有量過/);
});
