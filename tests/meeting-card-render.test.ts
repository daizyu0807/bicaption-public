import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MeetingTranscriptCard } from '../src/MeetingTranscriptCard.js';
import { buildMeetingTurns } from '../src/meeting-turns.js';
import type { MeetingCaptionRecord } from '../src/meeting-state.js';

const entries: MeetingCaptionRecord[] = [
  { id: 's1', turnId: 's1', sourceText: 'Budget review today', translatedText: '今天檢討預算', source: 'system', startedAtMs: 1000, endedAtMs: 2000, isFinal: true },
  { id: 's2', turnId: 's2', sourceText: 'Agreed', translatedText: '', source: 'microphone', startedAtMs: 3000, endedAtMs: 4000, isFinal: true },
];

function render(overrides: Record<string, unknown> = {}) {
  return renderToStaticMarkup(createElement(MeetingTranscriptCard, {
    settings: { meetingMicrophoneLabel: 'Dave', meetingSystemLabel: '遠端', meetingSpeakerLabelsEnabled: true },
    entries,
    turns: buildMeetingTurns(entries),
    partial: null,
    translationOn: true,
    sessionState: 'streaming',
    isStreaming: true,
    hasTranscript: true,
    actionPending: false,
    actionError: null,
    sessionError: null,
    onCopy: () => {},
    onExport: () => {},
    onClear: () => {},
    onRenameSpeaker: () => {},
    overlayShown: true,
    onToggleOverlay: () => {},
    jumpRequest: null,
    ...overrides,
  }));
}

test('the live stage shows speaker chips, source, translation and a translating hint for the newest line', () => {
  const html = render();
  assert.match(html, /va-meeting-live-speaker-remote">遠端</);
  assert.match(html, /Budget review today/);
  assert.match(html, /今天檢討預算/);
  assert.match(html, /va-meeting-live-speaker">Dave</);
  assert.match(html, /翻譯中…/);
});

test('the log view is kept in the DOM but hidden while the live stage is shown', () => {
  assert.match(render(), /<div class="va-meeting-thread"[^>]*hidden=""/);
});

test('without a transcript the live stage explains where captions will appear', () => {
  const html = render({ entries: [], turns: [], hasTranscript: false, isStreaming: false, sessionState: 'idle' });
  assert.match(html, /同時也會出現在浮動字幕視窗/);
  assert.match(html, /尚未開始會議字幕/);
});

test('the card has no end button (start and end live in one toggle in the page footer) and clear is disabled while streaming', () => {
  const live = render();
  assert.doesNotMatch(live, /button-danger/);
  assert.doesNotMatch(live, /結束|匯入檔案/);
  assert.match(live, /<button class="bc-btn bc-btn--danger-outline va-meeting-clear" type="button" disabled="">清空/);
  const stopped = render({ isStreaming: false, sessionState: 'stopped' });
  assert.doesNotMatch(stopped, /disabled="">清空/);
});

test('the export format menu offers every supported format and sits with the export button', () => {
  const html = render();
  for (const label of ['TXT', 'Markdown', 'SRT', 'VTT']) assert.ok(html.includes(label), label);
  assert.match(html, /bc-btn-group[^>]*>\s*<select[^>]*bc-select[\s\S]*?<\/select><button class="bc-btn"[^>]*>匯出<\/button>/);
});

test('the toolbar orders copy, export, then a separated clear; the caption toggle is with the status', () => {
  const html = render({ isStreaming: false, sessionState: 'stopped' });
  const copy = html.indexOf('>複製<');
  const exportGroup = html.indexOf('va-meeting-export-group');
  const clear = html.indexOf('va-meeting-clear');
  assert.ok(copy > 0 && exportGroup > copy && clear > exportGroup, 'copy, then export, then clear');
  const live = render();
  assert.ok(live.indexOf('va-meeting-overlay-toggle') < live.indexOf('va-meeting-toolbar'), 'toggle sits above the toolbar, with the status');
});

test('a paused meeting says listening stopped and uses the paused dot', () => {
  const html = render({ isStreaming: true, isPaused: true, sessionState: 'paused' });
  assert.match(html, /收音已停止，會議仍開著/);
  assert.match(html, /va-meeting-status-dot paused/);
  assert.doesNotMatch(html, /會議進行中/);
});

test('the caption window toggle only exists while the meeting is open and says what it will do', () => {
  assert.match(render({ overlayShown: true }), /隱藏字幕視窗/);
  assert.match(render({ overlayShown: false }), /顯示字幕視窗/);
  const ended = render({ isStreaming: false, sessionState: 'stopped' });
  assert.doesNotMatch(ended, /字幕視窗/);
});

test('every control in the card uses the shared button system, not the older mixed classes', () => {
  const html = render({ isStreaming: false, sessionState: 'stopped' });
  assert.doesNotMatch(html, /button-secondary|button-danger|button-primary/);
  assert.match(html, /bc-segmented[\s\S]*bc-segmented-option active/);
  assert.match(html, /<button class="bc-btn" type="button">複製</);
});

test('the speakers heard so far are listed as chips with their line counts, using any name given', () => {
  const two: MeetingCaptionRecord[] = [
    { id: 'a', turnId: 'ta', speakerId: 'system', speakerLabel: '遠端', sourceText: '一', translatedText: '', source: 'system', startedAtMs: 1000, endedAtMs: 2000, isFinal: true },
    { id: 'b', turnId: 'tb', speakerId: 'system-2', speakerLabel: '遠端 2', sourceText: '二', translatedText: '', source: 'system', startedAtMs: 3000, endedAtMs: 4000, isFinal: true },
    { id: 'c', turnId: 'tb', speakerId: 'system-2', speakerLabel: '遠端 2', sourceText: '三', translatedText: '', source: 'system', startedAtMs: 4100, endedAtMs: 5000, isFinal: true },
  ];
  const html = render({
    entries: two, turns: buildMeetingTurns(two),
    settings: { meetingMicrophoneLabel: '我方', meetingSystemLabel: '遠端', meetingSpeakerLabelsEnabled: true, meetingSpeakerNames: { 'system-2': 'Alex' } },
  });
  assert.match(html, /va-meeting-speakers/);
  assert.match(html, /va-meeting-speaker-chip[^>]*>遠端<span class="va-meeting-speaker-chip-count">1</);
  assert.match(html, />Alex<span class="va-meeting-speaker-chip-count">2</);
  assert.doesNotMatch(html, />遠端 2</);
  assert.doesNotMatch(render({ settings: { meetingMicrophoneLabel: '我方', meetingSystemLabel: '遠端', meetingSpeakerLabelsEnabled: false } }), /va-meeting-speakers"/);
});
