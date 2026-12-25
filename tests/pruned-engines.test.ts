import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { migratePrunedEngine, planEngineMigration } from '../electron/pruned-engines.js';
import { isRetranscribeLanguageUnsupported, pickRetranscribeEngine } from '../electron/meeting-retranscribe.js';

register(new URL('./helpers/electron-store-stub.mjs', import.meta.url));
register(new URL('./helpers/electron-app-stub.mjs', import.meta.url));
const memory = globalThis as unknown as { __storedSettings?: Record<string, unknown>; __settingsWrites: unknown[] };
memory.__settingsWrites = [];
const { loadSettings, migratePrunedEngineSettings, saveSettings } = await import('../electron/settings.js');
const { ModelDownloader } = await import('../electron/model-downloader.js');

test('each removed engine is replaced according to the feature, the language and whether TEA-ASR is there', () => {
  const table: Array<[Parameters<typeof migratePrunedEngine>[0], string, string, boolean, string]> = [
    ['dictation', 'breeze-asr-25', 'zh-TW', false, 'breeze-gguf'],
    ['dictation', 'breeze-asr-25', 'auto', true, 'breeze-gguf'],
    ['dictation', 'breeze-asr-25', 'ja', true, 'sensevoice'],
    ['dictation', 'qwen3-asr', 'zh-TW', false, 'tea-asr'],
    ['dictation', 'qwen3-asr', 'auto', true, 'tea-asr'],
    ['dictation', 'qwen3-asr', 'ko', true, 'sensevoice'],
    ['meeting', 'breeze-asr-25', 'zh-TW', true, 'tea-asr'],
    ['meeting', 'breeze-asr-25', 'en', true, 'tea-asr'],
    ['meeting', 'breeze-asr-25', 'zh-TW', false, 'sensevoice'],
    ['meeting', 'breeze-asr-25', 'auto', true, 'sensevoice'],
    ['meeting', 'breeze-asr-25', 'ja', true, 'sensevoice'],
    ['subtitle', 'qwen3-asr', 'en', true, 'sensevoice'],
  ];
  for (const [feature, from, lang, tea, to] of table) assert.equal(migratePrunedEngine(feature, from, lang, tea), to, `${feature} ${from} ${lang} ${tea}`);
  for (const kept of ['tea-asr', 'breeze-gguf', 'sensevoice', 'apple-stt', 'groq-whisper']) assert.equal(migratePrunedEngine('dictation', kept, 'ja', false), kept);
});

test('the settings file is rewritten once, with what changed, and other choices stay', () => {
  memory.__storedSettings = { dictationSttModel: 'qwen3-asr', dictationSourceLang: 'zh-TW', meetingSttModel: 'breeze-asr-25', meetingSourceLang: 'zh-TW', sttModel: 'sensevoice' };
  memory.__settingsWrites = [];
  migratePrunedEngineSettings(true);
  assert.equal(memory.__settingsWrites.length, 1);
  assert.deepEqual(memory.__storedSettings, {
    dictationSttModel: 'tea-asr', dictationSourceLang: 'zh-TW', meetingSttModel: 'tea-asr', meetingSourceLang: 'zh-TW', sttModel: 'sensevoice',
    engineMigrationNotice: [{ feature: 'dictation', from: 'qwen3-asr', to: 'tea-asr' }, { feature: 'meeting', from: 'breeze-asr-25', to: 'tea-asr' }],
  });
  assert.equal(loadSettings().engineMigrationNotice.length, 2);
  migratePrunedEngineSettings(true);
  assert.equal(memory.__settingsWrites.length, 1, 'nothing left to move: the notice is not raised again');
  assert.deepEqual(saveSettings({ engineMigrationNotice: [] }).engineMigrationNotice, []);
  assert.deepEqual(planEngineMigration(memory.__storedSettings!, true).changes, []);
});

test('a removed engine never reaches the recogniser even before the file is rewritten', () => {
  memory.__storedSettings = { dictationSttModel: 'breeze-asr-25', dictationSourceLang: 'zh-TW', meetingSttModel: 'breeze-asr-25', meetingSourceLang: 'auto' };
  assert.deepEqual([loadSettings().dictationSttModel, loadSettings().meetingSttModel], ['breeze-gguf', 'sensevoice']);
});

test('a fresh or already current settings file raises no notice', () => {
  memory.__storedSettings = {};
  memory.__settingsWrites = [];
  migratePrunedEngineSettings(false);
  assert.deepEqual(memory.__settingsWrites, []);
  assert.deepEqual(loadSettings().engineMigrationNotice, []);
});

test('only the removed engines’ own files are listed and deleted; the shared cache and other models stay', () => {
  const root = mkdtempSync(join(tmpdir(), 'bicaption-retired-'));
  try {
    const models = join(root, 'models');
    const shared = join(root, 'shared-hub');
    const home = join(root, 'hf');
    mkdirSync(models); mkdirSync(home);
    const repo = join(shared, 'models--Kenji8000--Breeze-ASR-25-mlx');
    mkdirSync(join(repo, 'blobs'), { recursive: true });
    mkdirSync(join(repo, 'snapshots', 'rev'), { recursive: true });
    writeFileSync(join(repo, 'blobs', 'weights'), Buffer.alloc(3000));
    symlinkSync('../../blobs/weights', join(repo, 'snapshots', 'rev', 'weights.safetensors'));
    const others = [join(shared, 'models--mlx-community--Qwen2.5-3B-Instruct-4bit'), join(shared, 'models--Qwen--Qwen3-ASR-0.6B')];
    for (const other of others) { mkdirSync(other, { recursive: true }); writeFileSync(join(other, 'weights'), 'keep'); }
    symlinkSync(shared, join(home, 'hub'), 'dir'); // as on the user's machine
    const kept = ['Breeze-ASR-25-Q4_K_M.gguf', 'TEA-ASR-1.1-Q6_K.gguf', 'silero_vad.onnx'].map((name) => join(models, name));
    for (const path of kept) writeFileSync(path, 'keep');
    writeFileSync(join(models, 'Qwen3-ASR-0.6B-Q4_K_M.gguf'), Buffer.alloc(500));
    writeFileSync(join(models, 'Qwen3-ASR-0.6B-Q4_K_M.gguf.tmp'), Buffer.alloc(20));

    const downloader = new ModelDownloader(models, home);
    assert.deepEqual(downloader.checkStatus().retired.map((model) => [model.key, model.bytes]), [['breeze-asr-25', 3000], ['qwen3-asr', 520]]);
    assert.ok(existsSync(repo), 'checking deletes nothing');
    downloader.deleteRetiredModels();
    assert.deepEqual(downloader.checkStatus().retired, []);
    assert.ok(!existsSync(repo) && !existsSync(join(models, 'Qwen3-ASR-0.6B-Q4_K_M.gguf')));
    for (const path of [...kept, ...others.map((other) => join(other, 'weights'))]) assert.ok(existsSync(path), path);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('re-transcription uses TEA-ASR, else Breeze, else nothing, and refuses Japanese and Korean', () => {
  assert.equal(pickRetranscribeEngine({ teaAsr: true, breezeGguf: true }), 'tea-asr');
  assert.equal(pickRetranscribeEngine({ teaAsr: false, breezeGguf: true }), 'breeze-gguf');
  assert.equal(pickRetranscribeEngine({ teaAsr: false, breezeGguf: false }), null);
  for (const lang of ['ja', 'ko', 'yue']) assert.ok(isRetranscribeLanguageUnsupported(lang, '今天開會'), lang);
  assert.ok(isRetranscribeLanguageUnsupported('auto', '今日は会議の資料を確認します'));
  assert.ok(isRetranscribeLanguageUnsupported('auto', '오늘 회의를 시작하겠습니다'));
  assert.ok(!isRetranscribeLanguageUnsupported('auto', '今天用 TypeScript 開會'));
  assert.ok(!isRetranscribeLanguageUnsupported('zh-TW', ''));
});

test('the standard packaging no longer carries the MLX Whisper runtime', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const { scripts } = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
  for (const name of ['dist', 'dist:unsigned']) assert.match(scripts[name], /npm run build:sidecar && /);
  assert.doesNotMatch(read('scripts/build-sidecar.sh'), /mlx_whisper --collect|--hidden-import mlx_whisper|BREEZE/);
});
