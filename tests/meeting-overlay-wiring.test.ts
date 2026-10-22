import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');

test('a meeting session opens and closes the shared overlay window', () => {
  assert.match(main, /event\.mode === 'meeting'\) \{[^}]*setOverlayVisible\(event\.state === 'streaming' \|\| event\.state === 'paused', 'meeting'\);/);
  assert.match(main, /event\.mode === 'subtitle' \|\| event\.mode === 'meeting'\) && !event\.recoverable/);
});

test('the overlay renders meeting rows from the meeting state, not the subtitle state', () => {
  assert.match(app, /<OverlayView viewState=\{captionState\} meetingViewState=\{meetingState\}/);
  assert.match(app, /overlayMode === 'meeting'/);
});

test('starting and ending a meeting is one toggle in the page footer, not two buttons in two places', () => {
  const footerStart = app.indexOf("activeSettingsTab === 'meeting' ? (", app.indexOf('va-footer-actions'));
  const footer = app.slice(footerStart, app.indexOf("activeSettingsTab === 'dictation' ? (", footerStart));
  assert.match(footer, /isMeetingStreaming \? \(/);
  assert.match(footer, /isMeetingPaused \? handleMeetingResume : handleMeetingPause/);
  assert.match(footer, /isMeetingPaused \? '繼續收音' : '停止收音'/);
  assert.match(footer, /onClick=\{handleMeetingEnd\}[\s\S]*結束會議/);
  assert.match(footer, /onClick=\{handleMeetingStart\}[\s\S]*開始會議/);
  assert.match(footer, /onClick=\{handleMeetingApply\}/);
  // 停止收音 is the independent third control; the old bare 停止 button is gone.
  assert.doesNotMatch(footer, />\s*停止\s*</);
  assert.doesNotMatch(readFileSync(new URL('../src/MeetingTranscriptCard.tsx', import.meta.url), 'utf8'), /onEnd|結束/);
});

test('pause and resume travel from the window to the sidecar, and a paused meeting keeps its overlay', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /ipcMain\.handle\('session:pause'/);
  assert.match(main, /ipcMain\.handle\('session:resume'/);
  assert.match(main, /setOverlayVisible\(event\.state === 'streaming' \|\| event\.state === 'paused', 'meeting'\)/);
  assert.match(readFileSync(new URL('../electron/sidecar.ts', import.meta.url), 'utf8'), /pause_session[\s\S]*resume_session/);
  assert.match(readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8'), /pauseSession[\s\S]*resumeSession/);
  assert.match(readFileSync(new URL('../python/sidecar.py', import.meta.url), 'utf8'), /command == "pause_session"[\s\S]*command == "resume_session"/);
});

test('closing the caption window keeps the meeting running, and a meeting starts with the chosen caption setting', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  // Only a subtitle session is stopped when its window is closed.
  assert.match(main, /if \(activeSessionMode === 'subtitle'\) \{\s*await runSessionTransition/);
  assert.match(main, /else if \(config\.mode === 'meeting'\) \{\s*overlaySuppressed = !loadSettings\(\)\.meetingOverlayEnabled;/);
  // Names given to the last meeting's voices are dropped when a new meeting starts.
  assert.match(main, /saveSettings\(\{ meetingSpeakerNames: \{\} \}/);
  // The window reports its visibility so the settings toggle matches reality.
  assert.match(main, /overlayWindow\.on\('show', notifyOverlayVisibility\)/);
  assert.match(main, /overlayWindow\.on\('hide', notifyOverlayVisibility\)/);
  assert.match(main, /ipcMain\.handle\('overlay:get-visible'/);
});

test('the caption window drops its captions when the meeting ends, the settings window keeps the transcript', () => {
  assert.match(app, /useMeetingState\(overlayRoute\)/);
  assert.match(app, /clearOnEnd && \(viewState\.sessionState === 'stopped' \|\| viewState\.sessionState === 'error'\)/);
  assert.match(app, /meetingOverlayShown=\{overlayVisible && overlayMode === 'meeting'\}/);
});
