import test from 'node:test';
import assert from 'node:assert/strict';
import { initialMeetingViewState, reduceMeetingEvent } from '../src/meeting-state.js';

test('meeting reducer upserts translated captions by segment id', () => {
  const connecting = reduceMeetingEvent(initialMeetingViewState, {
    type: 'session_state',
    mode: 'meeting',
    sessionId: 'meeting-1',
    state: 'connecting',
  });

  const withSource = reduceMeetingEvent(connecting, {
    type: 'meeting_caption',
    mode: 'meeting',
    sessionId: 'meeting-1',
    segmentId: 'seg-1',
    turnId: 'turn-1',
    speakerId: 'microphone',
    speakerLabel: '我方',
    speakerKind: 'source-default',
    speakerProfileId: '',
    speakerMatchConfidence: 0,
    source: 'microphone',
    sourceLang: 'en',
    targetLang: 'zh-TW',
    text: 'hello team',
    translatedText: '',
    tsStartMs: 10,
    tsEndMs: 30,
  });

  const withTranslation = reduceMeetingEvent(withSource, {
    type: 'meeting_caption',
    mode: 'meeting',
    sessionId: 'meeting-1',
    segmentId: 'seg-1',
    turnId: 'turn-1',
    speakerId: 'microphone',
    speakerLabel: '我方',
    speakerKind: 'source-default',
    speakerProfileId: '',
    speakerMatchConfidence: 0,
    source: 'microphone',
    sourceLang: 'en',
    targetLang: 'zh-TW',
    text: 'hello team',
    translatedText: '大家好',
    tsStartMs: 10,
    tsEndMs: 30,
  });

  assert.equal(withTranslation.entries.length, 1);
  assert.equal(withTranslation.entries[0]?.turnId, 'turn-1');
  assert.equal(withTranslation.entries[0]?.speakerKind, 'source-default');
  assert.equal(withTranslation.entries[0]?.translatedText, '大家好');
});

test('meeting reducer clears active session after stop ack', () => {
  const connecting = reduceMeetingEvent(initialMeetingViewState, {
    type: 'session_state',
    mode: 'meeting',
    sessionId: 'meeting-1',
    state: 'connecting',
  });

  const stopped = reduceMeetingEvent(connecting, {
    type: 'session_stopped_ack',
    mode: 'meeting',
    sessionId: 'meeting-1',
  });

  assert.equal(stopped.sessionState, 'stopped');
  assert.equal(stopped.activeSessionId, null);
  assert.equal(stopped.partial, null);
});

test('stopping preserves unfinished words for review and next meeting starts clean', () => {
  const state = { ...initialMeetingViewState, activeSessionId: 'm1', sessionState: 'streaming', partial: { id: 'p1', sourceText: 'last unfinished words', startedAtMs: 10, isFinal: false } };
  const stopped = reduceMeetingEvent(state, { type: 'session_stopped_ack', mode: 'meeting', sessionId: 'm1' });
  assert.equal(stopped.entries[0]?.sourceText, 'last unfinished words');
  assert.equal(stopped.entries[0]?.isFinal, false);
  assert.equal(stopped.partial, null);
  const next = reduceMeetingEvent(stopped, { type: 'session_state', mode: 'meeting', sessionId: 'm2', state: 'connecting' });
  assert.equal(next.entries.length, 0);
});

test('a recovered translation clears its stale warning without hiding other errors', () => {
  const active = { ...initialMeetingViewState, activeSessionId:'m', sessionState:'streaming' };
  const failed = reduceMeetingEvent(active,{type:'error',mode:'meeting',sessionId:'m',code:'translation_failed',message:'temporary translation warning',recoverable:true});
  const caption = {type:'meeting_caption' as const,mode:'meeting' as const,sessionId:'m',segmentId:'s',text:'Hello',translatedText:'你好',tsStartMs:1,tsEndMs:2};
  assert.equal(reduceMeetingEvent(failed,caption).lastError,null);
  const audioError = reduceMeetingEvent(active,{type:'error',mode:'meeting',sessionId:'m',code:'capture_failed',message:'audio problem',recoverable:true});
  assert.equal(reduceMeetingEvent(audioError,caption).lastError,'audio problem');
});

test('the end-of-meeting regrouping replaces speakers and turns, and keeps the translations', () => {
  const base = { mode: 'meeting' as const, sessionId: 'meeting-2', source: 'system' as const, targetLang: 'zh-TW', speakerKind: 'remote-default' as const };
  let state = reduceMeetingEvent(initialMeetingViewState, { type: 'session_state', mode: 'meeting', sessionId: 'meeting-2', state: 'connecting' });
  const live = [
    ['seg-1', 'system', '遠端', 'turn-1', 0],
    ['seg-2', 'system-2', '遠端 2', 'turn-2', 5000],
    ['seg-3', 'system-3', '遠端 3', 'turn-3', 10000],
  ] as const;
  for (const [segmentId, speakerId, speakerLabel, turnId, tsStartMs] of live) {
    state = reduceMeetingEvent(state, {
      type: 'meeting_caption', ...base, segmentId, speakerId, speakerLabel, turnId,
      text: `line ${segmentId}`, translatedText: `譯 ${segmentId}`, tsStartMs, tsEndMs: tsStartMs + 3000,
    });
  }
  const relabeled = reduceMeetingEvent(state, {
    type: 'meeting_speakers_relabeled', mode: 'meeting', sessionId: 'meeting-2',
    entries: [
      { segmentId: 'seg-1', speakerId: 'system', speakerLabel: '遠端', turnId: 'turn-r1' },
      { segmentId: 'seg-2', speakerId: 'system-2', speakerLabel: '遠端 2', turnId: 'turn-r2' },
      { segmentId: 'seg-3', speakerId: 'system', speakerLabel: '遠端', turnId: 'turn-r3' },
    ],
  });
  assert.deepEqual(relabeled.entries.map((entry) => [entry.speakerId, entry.speakerLabel, entry.turnId]), [
    ['system', '遠端', 'turn-r1'], ['system-2', '遠端 2', 'turn-r2'], ['system', '遠端', 'turn-r3'],
  ]);
  assert.deepEqual(relabeled.entries.map((entry) => entry.translatedText), ['譯 seg-1', '譯 seg-2', '譯 seg-3']);
  // Another session's relabel is ignored.
  assert.equal(reduceMeetingEvent(state, { type: 'meeting_speakers_relabeled', mode: 'meeting', sessionId: 'other', entries: [] }), state);
});

import { currentPartials } from '../src/meeting-state.js';

const liveStart = () => reduceMeetingEvent(initialMeetingViewState, { type: 'session_state', mode: 'meeting', sessionId: 'p1', state: 'connecting' } as never);
const live = (source: 'microphone' | 'system', sourceText: string, startedAtMs: number) => ({ type: 'partial_caption', mode: 'meeting', sessionId: 'p1', segmentId: `${source}-seg`, sourceText, startedAtMs, updatedAtMs: startedAtMs + 50, source }) as never;
const saved = (source: 'microphone' | 'system', text: string) => ({ type: 'meeting_caption', mode: 'meeting', sessionId: 'p1', segmentId: `${source}-f1`, turnId: 't1', speakerId: source, speakerLabel: '遠端', speakerKind: 'remote-default', speakerProfileId: '', speakerMatchConfidence: 0, source, sourceLang: 'zh', targetLang: '', text, translatedText: '', tsStartMs: 900, tsEndMs: 2000 }) as never;

test('live words of two sources live side by side and one does not replace the other', () => {
  let state = reduceMeetingEvent(liveStart(), live('system', '今天我們討論報表', 1000));
  state = reduceMeetingEvent(state, live('microphone', 'ok sure', 1100));
  state = reduceMeetingEvent(state, live('system', '今天我們討論報表更新', 1200));
  assert.deepEqual(currentPartials(state).map((item) => [item.source, item.sourceText]), [['system', '今天我們討論報表更新'], ['microphone', 'ok sure']]);
});

test('a saved line clears the live words of its own source only', () => {
  let state = reduceMeetingEvent(liveStart(), live('system', '今天我們討論報表', 1000));
  state = reduceMeetingEvent(state, live('microphone', 'ok sure', 1100));
  state = reduceMeetingEvent(state, saved('microphone', 'OK sure'));
  assert.deepEqual(currentPartials(state).map((item) => item.source), ['system']);
});

test('words that never became a saved line are kept when the meeting stops', () => {
  let state = reduceMeetingEvent(liveStart(), live('system', '最後一句沒說完', 1000));
  state = reduceMeetingEvent(state, { type: 'session_state', mode: 'meeting', sessionId: 'p1', state: 'stopped' } as never);
  assert.equal(state.entries.some((entry) => entry.sourceText === '最後一句沒說完'), true);
  assert.deepEqual(currentPartials(state), []);
});

test('a partial without a source still works as before (one recognizer)', () => {
  const state = reduceMeetingEvent(liveStart(), { type: 'partial_caption', mode: 'meeting', sessionId: 'p1', segmentId: 'a', sourceText: 'hello', startedAtMs: 1, updatedAtMs: 2 } as never);
  assert.deepEqual(currentPartials(state).map((item) => item.sourceText), ['hello']);
});
