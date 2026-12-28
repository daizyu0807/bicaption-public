import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

// Drives the real electron/main.ts against fakes (see the helper). Each test loads its own copy of main.ts.
register('./helpers/main-process-stub.mjs', import.meta.url);

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
let copy = 0;

async function launch() {
  const h: any = {
    windows: [], sent: [], clipboard: [], pastes: 0, ipc: new Map(), focusGate: Promise.resolve(), focusGates: [], polishGate: Promise.resolve(),
    sck: { running: false, starts: [] },
    settings: { dictationEnabled: false, meetingOverlayEnabled: false, outputDeviceId: '', overlayX: 0, overlayY: 0 },
  };
  (globalThis as any).__harness = h;
  await import(`../electron/main.ts?sck=${++copy}`);
  await sleep(10);
  let next = 0;
  const start = async (mode = 'subtitle') => {
    const config = { mode, sessionId: `s${++next}`, outputDeviceId: '__screencapturekit__' };
    const started = h.ipc.get('session:start')({}, config);
    await sleep(10);
    h.sidecar.finishStop(); // switching from a running session waits for the engine to confirm the stop
    await started;
    await sleep(10);
    return config;
  };
  const emit = async (type: string, config: { mode: string; sessionId: string }, extra: Record<string, unknown> = {}) => {
    h.sidecar.emit(type, { type, mode: config.mode, sessionId: config.sessionId, ...extra });
    await sleep(10);
  };
  return { h, start, emit };
}

test('a caption session that fails to start leaves no capture behind, even if the capture is ready later', async () => {
  const app = await launch();
  const config = await app.start();
  assert.equal(app.h.sck.running, true);
  await app.emit('error', config, { code: 'session_start_failed', message: 'x', recoverable: true });
  await app.emit('session_state', config, { state: 'error' });
  assert.equal(app.h.sck.running, false);
  app.h.sck.starts[0].resolve(48000);
  await sleep(10);
  assert.equal(app.h.sck.running, false);
  await app.start('meeting');
  assert.equal(app.h.sck.running, true, 'the meeting gets its own capture');
});

test('switching sessions hands the capture over instead of refusing the new one', async () => {
  const app = await launch();
  await app.start();
  await app.start('meeting');
  assert.equal(app.h.sck.starts.length, 2, 'not refused as already running');
  assert.equal(app.h.sck.running, true);
});

test('a late failure of a replaced capture does not stop the current one', async () => {
  const app = await launch();
  await app.start();
  await app.start('meeting');
  app.h.sck.starts[0].reject(new Error('System audio capture timed out'));
  await sleep(10);
  assert.equal(app.h.sck.running, true);
});

test('the capture stops when the engine reports the session stopped', async () => {
  const app = await launch();
  const config = await app.start('meeting');
  await app.emit('session_stopped_ack', config);
  assert.equal(app.h.sck.running, false);
});

test('a stale report about an earlier session leaves the current capture alone', async () => {
  const app = await launch();
  const earlier = await app.start();
  await app.start('meeting');
  await app.emit('session_state', earlier, { state: 'error' });
  assert.equal(app.h.sck.running, true);
});
