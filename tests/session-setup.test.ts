import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getEngineStatus, isEngineUsable, SessionSetup, type EngineStatus, type SetupSelect } from '../src/SessionSetup.js';
import type { ModelStatus } from '../electron/types.js';

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');

const select = (value = 'a'): SetupSelect => ({ value, options: [{ value, label: value }], onChange: () => {} });

function render(page: 'subtitle' | 'meeting' | 'dictation', engine: { status?: EngineStatus; runningNote?: string; disabled?: boolean } = {}) {
  return renderToStaticMarkup(createElement(SessionSetup, {
    source: {
      microphone: select(),
      systemAudio: page === 'dictation' ? undefined : select(),
      mode: page === 'meeting' ? select() : undefined,
    },
    engine: { ...select(), status: { state: 'ready' }, onOpenModels: () => {}, ...engine },
    language: page === 'dictation' ? undefined : select(),
    translation: page === 'dictation' ? undefined : { enabled: false, onToggle: () => {}, target: select() },
  }));
}

const labels = (html: string) => [...html.matchAll(/<label[^>]*>([^<]+)<\/label>/g)].map((match) => match[1]);
const ORDER = ['麥克風', '系統音訊', '收音模式', '辨識引擎', '來源語言', '啟用翻譯', '翻譯成'];

test('every page shows the same field names in the same order, leaving out only what does not apply', () => {
  assert.deepEqual(labels(render('meeting')), ORDER);
  assert.deepEqual(labels(render('subtitle')), ORDER.filter((name) => name !== '收音模式'));
  assert.deepEqual(labels(render('dictation')), ['麥克風', '辨識引擎']);
});

test('every label points at its own control and translation locks the target language when off', () => {
  const html = render('meeting');
  for (const [, id] of html.matchAll(/<label for="([^"]+)"/g)) assert.ok(html.includes(` id="${id}"`), id);
  assert.match(html, /<select[^>]*disabled=""[^>]*>(?:(?!<\/select>).)*<\/select><div class="session-field-note"[^>]*>開啟翻譯後可選擇<\/div><\/div><\/section><\/div>/);
});

test('model states read the same everywhere and only a fixable state links to the models page', () => {
  assert.match(render('dictation', { status: { state: 'ready' } }), /模型已就緒/);
  assert.doesNotMatch(render('dictation', { status: { state: 'ready' } }), /session-link/);
  assert.match(render('subtitle', { status: { state: 'missing' } }), /模型尚未下載<button[^>]*session-link/);
  assert.match(render('meeting', { status: { state: 'failed' } }), /模型下載失敗<button/);
  assert.match(render('meeting', { status: { state: 'downloading', percent: 40 } }), /模型下載中 40%/);
  const running = render('meeting', { status: { state: 'missing' }, runningNote: '會議進行中無法更換，結束後可選', disabled: true });
  assert.match(running, /會議進行中無法更換/);
  assert.doesNotMatch(running, /session-link/);
});

test('engine status follows the model files, the bundled runtime and the current download', () => {
  const none = { sensevoice: false, vad: false, teaAsr: false, teaAsrRuntime: true, breezeGguf: false, breezeGgufRuntime: false } as ModelStatus;
  assert.equal(getEngineStatus('apple-stt', null, null, null).state, 'builtin');
  assert.equal(getEngineStatus('tea-asr', null, null, null).state, 'checking');
  assert.equal(getEngineStatus('tea-asr', none, null, null).state, 'missing');
  assert.equal(getEngineStatus('tea-asr', none, null, 'network').state, 'failed');
  assert.equal(getEngineStatus('breeze-gguf', none, null, null).state, 'unavailable');
  assert.equal(getEngineStatus('sensevoice', { ...none, sensevoice: true }, null, null).state, 'missing', 'needs the VAD model too');
  assert.equal(getEngineStatus('sensevoice', { ...none, sensevoice: true, vad: true }, null, null).state, 'ready');
  const progress = { stage: 'tea-asr' as const, percent: 12.4, downloadedMB: 1, totalMB: 8 };
  assert.deepEqual(getEngineStatus('tea-asr', none, progress, null), { state: 'downloading', percent: 12 });
  assert.ok(!isEngineUsable({ state: 'checking' }) && isEngineUsable({ state: 'cloud' }));
});

test('the block is mounted once, ahead of every page body, so it sits at the same place on each', () => {
  assert.match(app, /hidden=\{activeSettingsTab === 'permissions'\}>\s*\{activeSettingsTab === 'subtitle' \? renderSubtitleSetup\(\) : activeSettingsTab === 'meeting' \? renderMeetingSetup\(\) : activeSettingsTab === 'dictation' \? renderDictationSetup\(\) : null\}/);
  assert.equal(app.match(/<SessionSetup\b/g)?.length, 3);
  assert.match(app, /contentRef\.current\?\.scrollTo\(0, 0\); \}, \[activeSettingsTab\]\)/);
});

test('each page still writes its own settings keys', () => {
  const body = (name: string, next: string) => app.slice(app.indexOf(`function ${name}()`), app.indexOf(next));
  const pages: Array<[string, string]> = [
    [body('renderSubtitleSetup', 'function renderMeetingSetup'), 'subtitleDeviceId outputDeviceId sttModel sourceLang targetLang translateModel'],
    [body('renderMeetingSetup', 'function renderDictationSetup'), 'meetingMicDeviceId meetingSystemAudioDeviceId meetingSourceMode meetingSttModel meetingSourceLang meetingTargetLang meetingTranslateModel'],
    [body('renderDictationSetup', 'const sidebarStatuses'), 'dictationDeviceId dictationSttModel'],
  ];
  for (const [source, keys] of pages) {
    for (const key of keys.split(' ')) assert.match(source, new RegExp(`\\b${key}: `), key);
  }
});
