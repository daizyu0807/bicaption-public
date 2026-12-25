import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OverlayView } from '../src/App.js';
import { initialViewState } from '../src/caption-state.js';
import { initialDictationViewState } from '../src/dictation-state.js';
import type { MeetingCaptionRecord } from '../src/meeting-state.js';
import type { AppSettings } from '../electron/types.js';

const entries: MeetingCaptionRecord[] = [
  { id: 's1', turnId: 's1', sourceText: 'Budget review today', translatedText: '今天檢討預算', source: 'system', startedAtMs: 1000, endedAtMs: 2000, isFinal: true },
  { id: 's2', turnId: 's2', sourceText: 'Agreed', translatedText: '', source: 'microphone', startedAtMs: 3000, endedAtMs: 4000, isFinal: true },
];

const settings = {
  meetingOverlayContent: 'both',
  meetingTranslateModel: 'apple-translation',
  meetingSpeakerLabelsEnabled: true,
  meetingMicrophoneLabel: 'Dave',
  meetingSystemLabel: '遠端',
  overlayOpacity: 0.9,
  overlayFontScale: 1,
  overlayPosition: 'bottom',
} as unknown as AppSettings;

function render(overlayMode: 'meeting' | 'hidden', overrides: Partial<AppSettings> = {}, meeting: Partial<{ entries: MeetingCaptionRecord[]; partial: MeetingCaptionRecord | null }> = {}) {
  return renderToStaticMarkup(createElement(OverlayView, {
    viewState: initialViewState,
    meetingViewState: {
      entries: meeting.entries ?? entries, partial: meeting.partial ?? null, partials: {}, sessionState: 'streaming', activeSessionId: 'm1',
      lastError: null, lastErrorCode: null, clearEntries: () => {},
    },
    dictationState: initialDictationViewState,
    settings: { ...settings, ...overrides },
    overlayMode,
  }));
}

test('the meeting overlay shows the title, speaker chips, source, translation and the translating hint', () => {
  const html = render('meeting');
  assert.match(html, /BiCaption・會議字幕/);
  assert.match(html, /meeting-overlay-speaker meeting-overlay-speaker-remote">遠端</);
  assert.match(html, /meeting-overlay-speaker">Dave</);
  assert.match(html, /Budget review today/);
  assert.match(html, /caption-translation">今天檢討預算</);
  assert.match(html, /翻譯中…/);
});

test('translation-only drops the source of translated lines but keeps a line that has no translation yet', () => {
  const html = render('meeting', { meetingOverlayContent: 'translation-only' });
  assert.doesNotMatch(html, /Budget review today/);
  assert.match(html, /今天檢討預算/);
  assert.match(html, />Agreed</);
});

test('with translation disabled no translation or hint is shown', () => {
  const html = render('meeting', { meetingTranslateModel: 'disabled' });
  assert.doesNotMatch(html, /今天檢討預算/);
  assert.doesNotMatch(html, /翻譯中…/);
  assert.match(html, /Budget review today/);
});

test('a partial caption is shown dimmed under the finished lines', () => {
  const partial: MeetingCaptionRecord = { id: 'p1', sourceText: 'still talking', source: 'system', startedAtMs: 5000, isFinal: false };
  const html = render('meeting', {}, { partial });
  assert.match(html, /meeting-overlay-row-partial/);
  assert.match(html, /caption-partial">still talking</);
  assert.doesNotMatch(html, /翻譯中…/);
});

test('an empty meeting overlay says it is listening, and a hidden overlay renders nothing visible', () => {
  assert.match(render('meeting', {}, { entries: [] }), /正在聆聽會議/);
  assert.match(render('hidden', {}, { entries: [] }), /overlay-hidden/);
});

test('the overlay renders the whole meeting history so it can be scrolled back, not just the newest lines', () => {
  const many: MeetingCaptionRecord[] = Array.from({ length: 30 }, (_, i) => ({
    id: `s${i + 1}`, turnId: `t${i + 1}`, sourceText: `第${i + 1}句`, translatedText: '', source: 'system', startedAtMs: i * 2000, endedAtMs: i * 2000 + 1500, isFinal: true,
  }));
  const html = render('meeting', { meetingTranslateModel: 'disabled' }, { entries: many });
  assert.equal((html.match(/meeting-overlay-row /g) ?? []).length, 30);
  assert.match(html, /第1句/);
  assert.match(html, /第30句/);
});
