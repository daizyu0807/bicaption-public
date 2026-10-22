import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const card = readFileSync(new URL('../src/MeetingTranscriptCard.tsx', import.meta.url), 'utf8');

test('every button role defines the same interaction states', () => {
  for (const state of [':hover:not(:disabled)', ':active:not(:disabled)', ':focus-visible', ':disabled']) {
    assert.ok(css.includes(`.bc-btn.bc-btn${state} {`), `base button needs ${state}`);
  }
  for (const role of ['primary', 'danger', 'danger-outline']) {
    assert.ok(css.includes(`.bc-btn.bc-btn--${role}:hover:not(:disabled) {`), `${role} needs a hover state`);
  }
  for (const control of ['select.bc-select.bc-select', 'input.bc-input.bc-input', '.bc-segmented button.bc-segmented-option']) {
    assert.ok(css.includes(`${control}:focus-visible {`), `${control} needs a focus ring`);
  }
});

test('buttons, menus and the search box share one height', () => {
  const height = (selector: string) => new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{[^}]*?height: (\\d+)px;`).exec(css)?.[1];
  assert.equal(height('.bc-btn.bc-btn'), '38');
  assert.equal(height('select.bc-select.bc-select'), '38');
  assert.equal(height('input.bc-input.bc-input'), '38');
});

test('the meeting tab no longer mixes the older button classes', () => {
  const meetingTab = app.slice(app.indexOf("activeSettingsTab === 'meeting' && ("), app.indexOf("activeSettingsTab === 'models' && ("));
  assert.doesNotMatch(meetingTab, /button-secondary|button-danger|button-primary|className="secondary"/);
  assert.doesNotMatch(card, /button-secondary|button-danger|button-primary|className="secondary"/);
  const footerStart = app.indexOf("activeSettingsTab === 'meeting' ? (", app.indexOf('va-footer-actions'));
  const footer = app.slice(footerStart, app.indexOf("activeSettingsTab === 'dictation' ? (", footerStart));
  assert.doesNotMatch(footer, /button-secondary|button-danger|button-primary/);
  assert.match(footer, /bc-btn bc-btn--primary/);
  assert.match(footer, /bc-btn bc-btn--danger/);
});

test('the 回到最新 button floats over its text area instead of taking its own row', () => {
  assert.match(css, /\.va-meeting-follow-wrap \{\s*position: relative;/);
  assert.match(css, /\.va-meeting-follow-button \{\s*position: absolute;/);
  assert.match(card, /va-meeting-follow-wrap[\s\S]*bc-btn bc-btn--primary va-meeting-follow-button[\s\S]*onClick=\{live\.jump\}/);
  assert.match(card, /bc-btn bc-btn--primary va-meeting-follow-button[\s\S]*onClick=\{log\.jump\}/);
});

test('the meeting tab lays out transcript and insights full width, then two settings columns grouped by purpose', () => {
  const tab = app.slice(app.indexOf("activeSettingsTab === 'meeting' && ("), app.indexOf("activeSettingsTab === 'models' && ("));
  const title = (name: string) => tab.indexOf(`<h3 className="bc-card-title">${name}</h3>`);
  const [left, right] = tab.split('va-meeting-settings-column">').slice(1);
  assert.ok(left && right, 'two settings columns');
  for (const name of ['收音來源', '發言者標籤']) assert.ok(left.includes(`>${name}<`) && !right.includes(`>${name}<`), `${name} in the left column`);
  for (const name of ['語言與辨識', '即時字幕與翻譯', '儲存']) assert.ok(right.includes(`>${name}<`) && !left.includes(`>${name}<`), `${name} in the right column`);
  // Transcript card, then the insights card, both before the settings columns.
  assert.ok(tab.indexOf('MeetingTranscriptCard') < title('會議洞察') && title('會議洞察') < tab.indexOf('va-meeting-settings-columns'));
  assert.match(css, /\.va-meeting-insights-card \{\s*grid-column: 1 \/ -1;/);
  assert.match(css, /\.va-meeting-settings-columns \{[^}]*align-items: start;/);
});

test('the correction memory card spans the width and splits recent dictations from learned corrections', () => {
  const memory = readFileSync(new URL('../src/DictationCorrectionCard.tsx', import.meta.url), 'utf8');
  assert.match(memory, /va-card va-card-bodyless va-card-feature dictation-memory-card/);
  assert.match(memory, /dictation-memory-grid[\s\S]*最近的聽寫[\s\S]*已學到的修正/);
  assert.match(css, /\.dictation-memory-grid \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1\.35fr\) minmax\(0, 1fr\);/);
});

test('a missing input-monitoring permission is announced across the dictation tab and in the top status, not left to a one-line hint', () => {
  const banner = app.slice(app.indexOf('va-permission-banner'), app.indexOf('va-hero-card'));
  assert.match(banner, /role="alert"/);
  assert.match(banner, /快捷鍵目前不會觸發：缺少「輸入監控」權限/);
  assert.match(banner, /openInputMonitoringSettings/);
  assert.match(banner, /openAccessibilitySettings/);
  assert.match(banner, /refreshDictationPermissions/);
  assert.match(app, /if \(options\.dictationBlocked === 'hotkey'\) return '快捷鍵未授權';/);
  assert.match(app, /!inputMonitoringPermission\.trusted \? 'hotkey'/);
});

test('the permission banner names the exact programs to allow and can show them in Finder', () => {
  const banner = app.slice(app.indexOf('va-permission-banner'), app.indexOf('va-hero-card'));
  assert.match(banner, /設定裡看起來已開啟、這裡卻說沒授權/);
  assert.match(banner, /輸入監控 → <code>\{permissionTargetPaths\.helper\.path\}/);
  assert.match(banner, /輔助使用 → <code>\{permissionTargetPaths\.app\.path\}/);
  assert.match(banner, /revealPermissionTarget\('helper'\)/);
  assert.match(banner, /revealPermissionTarget\('app'\)/);
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /ipcMain\.handle\('permissions:targets', \(\) => permissionTargets\(process\.execPath, getGlobalHotkeyCommand\(\)\.command\)\)/);
  assert.match(main, /shell\.showItemInFolder\(chosen\.path\)/);
});
