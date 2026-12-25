import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const app = read('src/App.tsx');
const downloader = read('electron/model-downloader.ts');
const types = read('electron/types.ts');
const sidecar = read('python/sidecar.py');

test('TEA-ASR is offered for dictation and meetings, never for subtitles, and stays disabled until downloaded', () => {
  assert.match(app, /\{ key: 'tea-asr' \},/);
  assert.match(app, /if \(modelKey === 'tea-asr'\) \{\s*return mode === 'subtitle';/);
  assert.match(app, /option\.key === 'tea-asr' \|\| option\.key === 'sensevoice' \|\|/, 'listed for meetings');
  assert.match(app, /option\.key === 'tea-asr' && !localModelStatus\?\.teaAsr\);/, 'dictation');
  assert.match(app, /const needsTeaModel = option\.key === 'tea-asr' && !localModelStatus\?\.teaAsr;/, 'meeting');
  assert.match(app, /case 'tea-asr':\s*return status\?\.teaAsr \?\? false;/);
  assert.match(app, /entry\.key !== 'tea-asr' \|\| Boolean\(localModelStatus\?\.teaAsrRuntime\)/);
});

test('the download is pinned to one revision and verified by hash, under the file name the sidecar loads', () => {
  assert.match(downloader, /mukiwu\/TEA-ASR-1\.1-transcribe-gguf\/resolve\/[0-9a-f]{40}\/TEA-ASR-1\.1-Q6_K\.gguf/);
  assert.match(downloader, /const TEA_ASR_MODEL_SHA256 = '2417fa52d49f852bfc11704190e10ddb681c343a661a3a3d1bb213876c780b68';/);
  assert.match(downloader, /'tea-asr': \{[^}]*sha256: TEA_ASR_MODEL_SHA256 \}/);
  const file = downloader.match(/const TEA_ASR_MODEL_FILE = '([^']+)';/)![1];
  assert.match(sidecar, new RegExp(`TEA_ASR_MODEL_FILE = "${file.replace(/\./g, '\\.')}"`));
  assert.match(types, /teaAsr: boolean;\s*teaAsrRuntime: boolean;/);
  assert.match(types, /'tea-asr'/);
});

test('the dictation and meeting descriptions say Japanese and Korean are not supported', () => {
  assert.equal(app.match(/不支援日語、韓語/g)?.length, 3);
});

test('the engine hints do not claim downloads are development-only', () => {
  assert.doesNotMatch(app, /僅開發版/);
  assert.doesNotMatch(app, /最準/, 'accuracy claims name what was measured');
});
