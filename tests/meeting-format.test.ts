import assert from 'node:assert/strict';
import test from 'node:test';
import { filterMeetingTurns, getMeetingSpeakerLabel, meetingAvatarText } from '../src/meeting-format.js';
import type { MeetingTurnRecord } from '../src/meeting-turns.js';

function turn(id: string, sourceText: string, translatedText = '', source: 'microphone' | 'system' = 'system'): MeetingTurnRecord {
  return { id, segmentIds: [id], sourceText, translatedText, source, startedAtMs: 1, isFinal: true };
}

const labels = { meetingMicrophoneLabel: 'Dave', meetingSystemLabel: '遠端' };
const labelFor = (t: MeetingTurnRecord) => getMeetingSpeakerLabel(labels, undefined, t.source);

test('an empty query keeps every turn', () => {
  const turns = [turn('a', 'one'), turn('b', 'two')];
  assert.equal(filterMeetingTurns(turns, '   ', labelFor).length, 2);
});

test('the query matches source text, translation and speaker label, ignoring case and width', () => {
  const turns = [turn('a', 'Budget review', '預算檢討'), turn('b', 'Hello', '你好', 'microphone')];
  assert.deepEqual(filterMeetingTurns(turns, 'BUDGET', labelFor).map((t) => t.id), ['a']);
  assert.deepEqual(filterMeetingTurns(turns, '你好', labelFor).map((t) => t.id), ['b']);
  assert.deepEqual(filterMeetingTurns(turns, 'dave', labelFor).map((t) => t.id), ['b']);
  assert.deepEqual(filterMeetingTurns(turns, 'ＢＵＤＧＥＴ', labelFor).map((t) => t.id), ['a']);
});

test('every word of the query must match', () => {
  const turns = [turn('a', 'Budget review today'), turn('b', 'Budget only')];
  assert.deepEqual(filterMeetingTurns(turns, 'budget review', labelFor).map((t) => t.id), ['a']);
});

test('speaker labels fall back by source', () => {
  assert.equal(getMeetingSpeakerLabel(labels, undefined, 'microphone'), 'Dave');
  assert.equal(getMeetingSpeakerLabel(labels, undefined, 'system'), '遠端');
  assert.equal(getMeetingSpeakerLabel(labels, undefined, undefined), '未標記');
});

test('a voice number added by the sidecar is kept, and a different custom label still wins', () => {
  assert.equal(getMeetingSpeakerLabel(labels, undefined, 'system', '遠端 2'), '遠端 2');
  assert.equal(getMeetingSpeakerLabel(labels, undefined, 'microphone', 'Dave 3'), 'Dave 3');
  // The user renamed the source after the line was produced: the new name is used, not the stale one.
  assert.equal(getMeetingSpeakerLabel({ meetingMicrophoneLabel: 'Alex', meetingSystemLabel: '客戶' }, undefined, 'system', '遠端 2'), '客戶');
  assert.equal(getMeetingSpeakerLabel(labels, undefined, 'system', '遠端'), '遠端');
});

test('the avatar shows the voice number when there is one', () => {
  assert.equal(meetingAvatarText('遠端 2'), '2');
  assert.equal(meetingAvatarText('遠端'), '遠');
  assert.equal(meetingAvatarText('Dave'), 'D');
});

test('a name the user gave a voice beats every automatic label, including the numbered ones', () => {
  const named = { ...labels, meetingSpeakerNames: { 'system-2': 'Alex', microphone: '小明' } };
  assert.equal(getMeetingSpeakerLabel(named, undefined, 'system', '遠端 2', 'system-2'), 'Alex');
  assert.equal(getMeetingSpeakerLabel(named, 'verified-local', 'microphone', '我方', 'microphone'), '小明');
  // Other voices keep their automatic labels, and a blank name counts as no name.
  assert.equal(getMeetingSpeakerLabel(named, undefined, 'system', '遠端', 'system'), '遠端');
  assert.equal(getMeetingSpeakerLabel({ ...labels, meetingSpeakerNames: { system: '  ' } }, undefined, 'system', '遠端', 'system'), '遠端');
});
