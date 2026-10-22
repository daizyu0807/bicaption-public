import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMeetingExport, formatCueTime } from '../src/meeting-export.js';
import { buildMeetingTurns } from '../src/meeting-turns.js';
import type { MeetingTurnRecord } from '../src/meeting-turns.js';

const base = 1_700_000_000_000;
function turn(id: string, startOffset: number, endOffset: number | undefined, sourceText: string, translatedText = ''): MeetingTurnRecord {
  return { id, segmentIds: [id], sourceText, translatedText, source: 'system', startedAtMs: base + startOffset, endedAtMs: endOffset === undefined ? undefined : base + endOffset, isFinal: true };
}
const options = { speakerLabelFor: () => '遠端', includeTranslation: true, clockLabel: (ms?: number) => (ms === undefined ? '--' : `T${ms - base}`) };

test('cue times are relative, zero padded and use the right separator', () => {
  assert.equal(formatCueTime(3_723_004, ','), '01:02:03,004');
  assert.equal(formatCueTime(-5, '.'), '00:00:00.000');
});

test('srt numbers cues from zero and includes speaker and translation', () => {
  const out = buildMeetingExport('srt', [turn('a', 5000, 7000, 'Hello', '你好'), turn('b', 8000, 9500, 'Bye')], options);
  assert.equal(out, '1\n00:00:00,000 --> 00:00:02,000\n遠端: Hello\n你好\n\n2\n00:00:03,000 --> 00:00:04,500\n遠端: Bye\n');
});

test('vtt has a header and dot separators; a missing end uses the next start', () => {
  const out = buildMeetingExport('vtt', [turn('a', 0, undefined, 'One'), turn('b', 4000, 5000, 'Two')], { ...options, includeTranslation: false });
  assert.equal(out, 'WEBVTT\n\n00:00:00.000 --> 00:00:04.000\n遠端: One\n\n00:00:04.000 --> 00:00:05.000\n遠端: Two\n');
});

test('a cue whose end is not after its start is widened', () => {
  const out = buildMeetingExport('vtt', [turn('a', 1000, 1000, 'x')], options);
  assert.match(out, /00:00:00\.000 --> 00:00:00\.500/);
});

test('markdown puts the title first and the translation in a quote', () => {
  const out = buildMeetingExport('md', [turn('a', 0, 1000, 'Hello', '你好')], { ...options, title: '週會' });
  assert.equal(out, '# 週會\n\n**T0 遠端**\nHello\n> 你好\n');
});

test('plain text keeps the copy format with an unfinished marker', () => {
  const unfinished = { ...turn('a', 0, 1000, 'Hi'), isFinal: false };
  assert.equal(buildMeetingExport('txt', [unfinished], { ...options, includeTranslation: false }), '[T0 / 未定稿] 遠端: Hi');
});

test('a turn with several segments exports one cue per segment with its own times', () => {
  const merged = buildMeetingTurns([
    { id: 'a', turnId: 't', source: 'system', sourceText: '各位早安。', translatedText: 'Good morning.', startedAtMs: base, endedAtMs: base + 800, isFinal: true },
    { id: 'b', turnId: 't', source: 'system', sourceText: '我們先看預算。', translatedText: '', startedAtMs: base + 2000, endedAtMs: base + 3500, isFinal: true },
  ]);
  assert.equal(buildMeetingExport('srt', merged, options),
    '1\n00:00:00,000 --> 00:00:00,800\n遠端: 各位早安。\nGood morning.\n\n2\n00:00:02,000 --> 00:00:03,500\n遠端: 我們先看預算。\n');
  assert.equal(buildMeetingExport('md', merged, options),
    '# 會議逐字稿\n\n**T0 遠端**\n各位早安。\n> Good morning.  \n我們先看預算。\n');
  assert.equal(buildMeetingExport('txt', merged, options),
    '[T0] 遠端: 各位早安。\nGood morning.\n[T2000] 遠端: 我們先看預算。');
});
