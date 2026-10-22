import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('the speaker model download is pinned to the file that was benchmarked and verified after download', () => {
  const downloader = read('../electron/model-downloader.ts');
  assert.match(downloader, /SPEAKER_MODEL_FILE = '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced\.onnx'/);
  assert.match(downloader, /SPEAKER_MODEL_SHA256 = 'aa3cfc16963a10586a9393f5035d6d6b57e98d358b347f80c2a30bf4f00ceba2'/);
  assert.match(downloader, /speaker: \{[^}]*sha256: SPEAKER_MODEL_SHA256/);
  // A mismatching file must be deleted and reported, never kept.
  assert.match(downloader, /actual !== entry\.sha256\) \{\s*rmSync\(target, \{ force: true \}\);\s*throw new Error/);
  assert.match(downloader, /speakerEmbedding = existsSync\(join\(this\.pythonDir, SPEAKER_MODEL_FILE\)\)/);
});

test('a meeting session gets the model path only when diarization is on and the file exists', () => {
  const main = read('../electron/main.ts');
  assert.match(main, /if \(config\.mode !== 'meeting' \|\| !config\.meetingDiarizationEnabled\) return undefined;/);
  assert.match(main, /return existsSync\(path\) \? path : undefined;/);
  assert.match(main, /config\.meetingSpeakerModelPath = resolveMeetingSpeakerModelPath\(config\);/);
});

test('both session builders pass the diarization switch only for meetings', () => {
  for (const source of [read('../electron/main.ts'), read('../src/App.tsx')]) {
    assert.match(source, /meetingDiarizationEnabled: isMeeting \? settings\.meetingDiarizationEnabled : undefined/);
    assert.match(source, /meetingDiarizationThreshold: isMeeting \? settings\.meetingDiarizationThreshold : undefined/);
  }
});

test('the sidecar reads both session fields', () => {
  const sidecar = read('../python/sidecar.py');
  assert.match(sidecar, /meeting_diarization_enabled=bool\(payload\.get\("meetingDiarizationEnabled", False\)\)/);
  assert.match(sidecar, /meeting_diarization_threshold=float\(payload\.get\("meetingDiarizationThreshold"/);
  assert.match(sidecar, /meeting_speaker_model_path=str\(payload\.get\("meetingSpeakerModelPath", ""\) or ""\)/);
});
