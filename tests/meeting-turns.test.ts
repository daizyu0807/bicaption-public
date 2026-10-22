import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMeetingTurns, splitSentences, turnLines } from '../src/meeting-turns.js';

test('buildMeetingTurns merges consecutive entries with the same turn id', () => {
  const turns = buildMeetingTurns([
    {
      id: 'seg-1',
      turnId: 'turn-1',
      speakerId: 'microphone',
      speakerLabel: 'Dave',
      speakerKind: 'verified-local',
      source: 'microphone',
      sourceText: 'hello',
      translatedText: '你好',
      startedAtMs: 10,
      endedAtMs: 20,
      isFinal: true,
    },
    {
      id: 'seg-2',
      turnId: 'turn-1',
      speakerId: 'microphone',
      speakerLabel: 'Dave',
      speakerKind: 'verified-local',
      source: 'microphone',
      sourceText: 'team',
      translatedText: '團隊',
      startedAtMs: 21,
      endedAtMs: 30,
      isFinal: true,
    },
    {
      id: 'seg-3',
      turnId: 'turn-2',
      speakerId: 'system',
      speakerLabel: 'Client',
      speakerKind: 'remote-default',
      source: 'system',
      sourceText: 'thanks',
      translatedText: '謝謝',
      startedAtMs: 40,
      endedAtMs: 55,
      isFinal: true,
    },
  ]);

  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0]?.segmentIds, ['seg-1', 'seg-2']);
  assert.equal(turns[0]?.sourceText, 'hello team');
  assert.equal(turns[0]?.translatedText, '你好 團隊');
  assert.equal(turns[1]?.id, 'turn-2');
});

test('buildMeetingTurns does not merge entries from different sources even with the same turn id', () => {
  const turns = buildMeetingTurns([
    {
      id: 'seg-local',
      turnId: 'turn-shared',
      speakerId: 'microphone',
      speakerLabel: '我方',
      speakerKind: 'verified-local',
      source: 'microphone',
      sourceText: '我們先看這個',
      translatedText: '',
      startedAtMs: 10,
      endedAtMs: 20,
      isFinal: true,
    },
    {
      id: 'seg-remote',
      turnId: 'turn-shared',
      speakerId: 'system',
      speakerLabel: '遠端',
      speakerKind: 'remote-default',
      source: 'system',
      sourceText: '我這邊有另一個想法',
      translatedText: '',
      startedAtMs: 21,
      endedAtMs: 30,
      isFinal: true,
    },
  ]);

  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.source, 'microphone');
  assert.equal(turns[0]?.sourceText, '我們先看這個');
  assert.equal(turns[1]?.source, 'system');
  assert.equal(turns[1]?.sourceText, '我這邊有另一個想法');
});

test('a merged turn keeps one line per segment with its own translation and time', () => {
  const turns = buildMeetingTurns([
    { id: 'a', turnId: 't', source: 'system', sourceText: '各位早安。', translatedText: 'Good morning.', startedAtMs: 100, endedAtMs: 900, isFinal: true },
    { id: 'b', turnId: 't', source: 'system', sourceText: '我們先看預算。', translatedText: '', startedAtMs: 1200, endedAtMs: 2500, isFinal: true },
  ]);
  assert.equal(turns.length, 1);
  assert.deepEqual(turnLines(turns[0]).map((line) => [line.id, line.sourceText, line.translatedText, line.startedAtMs]), [
    ['a', '各位早安。', 'Good morning.', 100],
    ['b', '我們先看預算。', '', 1200],
  ]);
  assert.equal(turns[0].sourceText, '各位早安。 我們先看預算。');
});

test('a turn built without lines counts as one line', () => {
  const [line, ...rest] = turnLines({ id: 'x', segmentIds: ['x'], sourceText: 'hello', translatedText: '你好', startedAtMs: 5, isFinal: true });
  assert.equal(rest.length, 0);
  assert.deepEqual([line.id, line.sourceText, line.translatedText, line.startedAtMs], ['x', 'hello', '你好', 5]);
});

test('sentences split after Chinese and Latin sentence marks and keep their marks', () => {
  assert.deepEqual(splitSentences('各位早安。我們先看預算！可以嗎？好'), ['各位早安。', '我們先看預算！', '可以嗎？', '好']);
  assert.deepEqual(splitSentences('Hello there. How are you? Fine!'), ['Hello there.', 'How are you?', 'Fine!']);
  assert.deepEqual(splitSentences('version 1.2 is out'), ['version 1.2 is out']);
  assert.deepEqual(splitSentences('沒有標點的一長串話'), ['沒有標點的一長串話']);
  assert.deepEqual(splitSentences('  '), []);
});
