import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isMeetingSetupCollapsed, type MeetingSetupChoice } from '../src/meeting-setup-collapse.js';
import { initialMeetingViewState, reduceMeetingEvent, type MeetingViewState } from '../src/meeting-state.js';
import { SessionSetup, type EngineStatus } from '../src/SessionSetup.js';
import type { SidecarEvent } from '../electron/types.js';

const send = (state: MeetingViewState, sessionState: string, sessionId = 'one') => reduceMeetingEvent(state, {
  type: 'session_state', mode: 'meeting', sessionId, state: sessionState,
} as SidecarEvent);

test('a meeting folds the settings once it is running and opens them when it ends', () => {
  let meeting = send(initialMeetingViewState, 'connecting');
  assert.equal(isMeetingSetupCollapsed(meeting, null), false);
  meeting = send(meeting, 'streaming');
  assert.equal(isMeetingSetupCollapsed(meeting, null), true);
  meeting = send(meeting, 'paused');
  assert.equal(isMeetingSetupCollapsed(meeting, null), true);
  meeting = send(meeting, 'stopped');
  assert.equal(isMeetingSetupCollapsed(meeting, null), false);
});

test('opening the settings by hand survives later state updates of the same meeting', () => {
  let meeting = send(send(initialMeetingViewState, 'connecting'), 'streaming');
  const choice: MeetingSetupChoice = { sessionId: meeting.activeSessionId, expanded: true };
  for (const state of ['paused', 'streaming', 'streaming']) {
    meeting = send(meeting, state);
    assert.equal(isMeetingSetupCollapsed(meeting, choice), false, state);
  }
  assert.equal(isMeetingSetupCollapsed(meeting, { ...choice, expanded: false }), true);
});

test('a start that fails leaves the settings open', () => {
  const failed = send(send(initialMeetingViewState, 'connecting'), 'error');
  assert.equal(isMeetingSetupCollapsed(failed, null), false);
});

test('the next meeting folds again whatever was chosen in the last one', () => {
  let meeting = send(send(initialMeetingViewState, 'connecting'), 'streaming');
  const choice: MeetingSetupChoice = { sessionId: meeting.activeSessionId, expanded: true };
  meeting = send(send(send(meeting, 'stopped'), 'connecting', 'two'), 'streaming', 'two');
  assert.equal(isMeetingSetupCollapsed(meeting, choice), true);
});

const field = { value: 'a', options: [{ value: 'a', label: 'a' }], onChange: () => {} };
const render = (collapsed: boolean, status: EngineStatus = { state: 'ready' }) => renderToStaticMarkup(createElement(SessionSetup, {
  source: { microphone: field },
  engine: { ...field, status, onOpenModels: () => {} },
  collapse: { collapsed, onToggle: () => {}, summary: ['麥克風甲', '引擎乙'], alerts: createElement('p', null, '螢幕錄製未授權') },
}));

test('folded, the block is one summary line with its warnings and no reachable fields', () => {
  const html = render(true, { state: 'missing' });
  const [, id] = /aria-expanded="false" aria-controls="([^"]+)"/.exec(html)!;
  assert.match(html, new RegExp(`<div[^>]*id="${id}"[^>]*hidden=""`));
  assert.match(html, /麥克風甲[\s\S]*引擎乙[\s\S]*展開設定[\s\S]*模型尚未下載[\s\S]*螢幕錄製未授權/);
});

test('opened during a meeting, the fields are back and can be folded again', () => {
  const html = render(false);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, />收合設定</);
  assert.doesNotMatch(html, /hidden=""/);
  assert.doesNotMatch(html, /麥克風甲/);
});
