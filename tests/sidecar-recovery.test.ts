import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

// The real main.ts and SidecarBridge against a fake sidecar process whose first instance never answers stop.
register('./helpers/main-process-stub.mjs', import.meta.url);

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const fake = fileURLToPath(new URL('./helpers/fake-sidecar.mjs', import.meta.url));
const directories: string[] = [];
const apps: any[] = [];
let copy = 0;

async function until(check: () => boolean, ms = 4000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
  return check();
}

after(() => {
  for (const app of apps) app.h.quit();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

async function launch(behaviour: string[], settings: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-recovery-'));
  directories.push(dir);
  writeFileSync(join(dir, 'behaviour'), JSON.stringify(behaviour));
  const h: any = {
    windows: [], sent: [], clipboard: [], pastes: 0, ipc: new Map(), focusGate: Promise.resolve(), focusGates: [], polishGate: Promise.resolve(),
    appHandlers: new Map(),
    sidecarCommand: { command: process.execPath, args: [fake, dir] }, tracePath: join(dir, 'trace.log'),
    settings: {
      dictationEnabled: true, dictationHotkey: { keyCode: 49, modifiers: ['ctrl'] }, dictationOutputAction: 'copy-and-paste',
      dictationAppleIntelligenceEnabled: false, dictationSttModel: 'tea-asr', meetingOverlayEnabled: false,
      outputDeviceId: '', overlayX: 0, overlayY: 0, dictationWarmMicEnabled: true, dictationDeviceId: 'default', ...settings,
    },
  };
  h.quit = () => h.appHandlers.get('before-quit')?.();
  (globalThis as any).__harness = h;
  const bridge = await import('../electron/sidecar.js') as any;
  // Short deadlines; absent before the fix, which is what makes the first tests fail there.
  if (bridge.STOP_LIMITS) Object.assign(bridge.STOP_LIMITS, { microphone: 500, hurried: 200, loading: 3000, hurriedLoading: 1500, finishing: 3000 });
  await import(`../electron/main.ts?real-sidecar=${++copy}`);
  await sleep(150);
  const log = () => readFileSync(join(dir, 'log'), 'utf8').trim().split('\n').map(line => line.split(' '));
  const count = (entry: string) => { try { return log().filter(line => line[1] === entry).length; } catch { return 0; } };
  const errors = () => h.sent.filter((m: any) => m.channel === 'sidecar:event' && m.payload.type === 'error' && m.payload.mode === 'dictation' && m.window === h.windows[1]).map((m: any) => m.payload.message as string);
  const payloads = (command: string) => {
    try { return readFileSync(join(dir, `${command === 'preload_model' ? 'preloads' : command}`), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; }
  };
  const app = {
    h, count, errors, payloads, overlay: () => h.windows[1],
    down: async () => { h.hotkey.emit('event', { type: 'hotkey_down' }); await sleep(80); },
    up: async () => { await sleep(330); h.hotkey.emit('event', { type: 'hotkey_up' }); await sleep(150); },
    cancel: () => h.ipc.get('dictation:cancel')(),
  };
  apps.push(app);
  return app;
}

async function takeSucceeds(app: Awaited<ReturnType<typeof launch>>) {
  const pasted = app.h.pastes;
  await app.down();
  await app.up();
  assert.ok(await until(() => app.h.pastes === pasted + 1), 'the next press records and pastes');
}

test('a stop that never returns restarts the engine, says the take was lost, and the next press works', async () => {
  const app = await launch(['hang', 'ok']);
  await app.down();
  await app.up();
  assert.ok(await until(() => app.count('spawned') === 2), 'the sidecar is replaced');
  assert.ok(await until(() => app.errors().some((message: string) => message.includes('沒有辨識到'))), 'the user is told');
  assert.equal(app.h.settings.dictationSttModel, 'tea-asr', 'settings are untouched');
  await takeSucceeds(app);
  assert.equal(app.count('set_warm_mic'), 2, 'the warm microphone is asked for once per engine');
});

test('X during a hung stop takes the same way out and shows no error', async () => {
  const app = await launch(['hang', 'ok']);
  await app.down();
  await app.up();
  await app.cancel();
  assert.equal(app.overlay().visible, false);
  assert.ok(await until(() => app.count('spawned') === 2, 400), 'X does not wait for the ordinary deadline');
  await sleep(100);
  assert.deepEqual(app.errors(), []);
  assert.equal(app.overlay().visible, false);
  await takeSucceeds(app);
});

test('X while still recording on an engine that then hangs also recovers', async () => {
  const app = await launch(['hang', 'ok']);
  await app.down();
  await app.cancel();
  assert.ok(await until(() => app.count('spawned') === 2, 600));
  await takeSucceeds(app);
});

test('a press waiting behind a hung stop is released by the restart, not left waiting', async () => {
  const app = await launch(['hang', 'ok']);
  await app.down();
  await app.up();
  await app.cancel();
  await app.down();
  assert.ok(await until(() => app.count('start_session') === 2), 'the held press records on the new engine');
  await app.up();
  assert.ok(await until(() => app.h.pastes === 1));
});

test('an engine that ends itself after a hung microphone is started again', async () => {
  const app = await launch(['exit-75', 'ok']);
  await app.down();
  await app.up();
  assert.ok(await until(() => app.count('spawned') === 2));
  assert.ok(await until(() => app.errors().some((message: string) => message.includes('沒有辨識到'))));
  await takeSucceeds(app);
});

test('a slow model load is not mistaken for a hang', async () => {
  const app = await launch(['slow-load']);
  await app.down();
  await app.up();
  assert.ok(await until(() => app.h.pastes === 1));
  assert.equal(app.count('spawned'), 1);
});

test('a long transcription after the microphone closed is not mistaken for a hang', async () => {
  const app = await launch(['slow-transcribe']);
  await app.down();
  await app.up();
  assert.ok(await until(() => app.h.pastes === 1));
  assert.equal(app.count('spawned'), 1);
});

test('an engine that cannot be started again is reported, and X still closes', async () => {
  const app = await launch(['hang']);
  await app.down();
  app.h.sidecarCommand = { command: '/nonexistent/sidecar', args: [] };
  await app.up();
  assert.ok(await until(() => app.errors().some((message: string) => message.includes('無法啟動'))), 'a readable message');
  await app.cancel();
  assert.equal(app.overlay().visible, false);
});

test('the configured local model is preloaded at app start and again by a replacement engine', async () => {
  const app = await launch(['hang', 'ok']);
  assert.ok(await until(() => app.count('preload_model') === 1), 'asked for at start');
  await app.down();
  await app.up();
  assert.ok(await until(() => app.count('spawned') === 2 && app.count('preload_model') === 2), 'asked for again after the restart');
});

test('a cloud engine or disabled dictation preloads nothing', async () => {
  const cloud = await launch(['ok'], { dictationSttModel: 'groq-whisper' });
  const off = await launch(['ok'], { dictationEnabled: false });
  await sleep(200);
  assert.equal(cloud.count('preload_model') + off.count('preload_model'), 0);
});

test('a meeting that is slow to finish is not cut off by the dictation microphone limit', async () => {
  const app = await launch(['slow-finish']);
  await app.h.ipc.get('session:start')({}, { mode: 'meeting', sessionId: 'meeting-1', outputDeviceId: '' });
  await app.h.ipc.get('session:stop')();
  assert.equal(app.count('spawned'), 1, 'the engine was left to finish');
});

test('the preloaded model follows the current settings, also for a replacement engine', async () => {
  const app = await launch(['ok']);
  const save = (partial: Record<string, unknown>) => app.h.ipc.get('settings:save')({}, partial);
  const preloads = () => app.payloads('preload_model').map((payload: any) => payload.sttModel);
  await save({ overlayX: 1 });
  await save({ dictationSttModel: 'sensevoice' });
  await save({ dictationEnabled: false });
  await sleep(100);
  assert.deepEqual(preloads(), ['tea-asr', 'sensevoice', ''], 'only changes are sent, and nothing once disabled');
});

test('an error that ends the session also stops the engine capturing for it', async () => {
  const app = await launch(['fatal']);
  await app.h.ipc.get('session:start')({}, { mode: 'meeting', sessionId: 'meeting-2', outputDeviceId: '' });
  assert.ok(await until(() => app.count('stop_session') === 1));
});
