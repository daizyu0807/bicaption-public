import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

const electron = `
  const h = () => globalThis.__capture;
  export const app = { isPackaged: false, getPath: () => h().dir, getAppPath: () => h().dir };
  export class BrowserWindow {
    constructor() { this.destroyed = false; this.webContents = { on() {} }; h().windows.push(this); }
    loadFile() { return h().load; }
    destroy() { this.destroyed = true; }
    isDestroyed() { return this.destroyed; }
  }
  export const ipcMain = {
    on: (name, fn) => h().listeners.set(name, fn), once: (name, fn) => h().listeners.set(name, fn),
    removeListener: name => h().listeners.delete(name), removeAllListeners: name => h().listeners.delete(name),
  };
  export const desktopCapturer = { getSources: async () => [] };
  export const session = { defaultSession: { setDisplayMediaRequestHandler() {} } };
`;
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    return specifier === 'electron'
      ? { url: 'data:text/javascript,' + ${JSON.stringify(encodeURIComponent(electron))}, shortCircuit: true }
      : next(specifier, context);
  }
`)}`);

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function setup(load: Promise<void>) {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const state = { dir: mkdtempSync(join((await import('node:os')).tmpdir(), 'bicaption-sck-test-')), windows: [] as any[], listeners: new Map<string, Function>(), load };
  (globalThis as any).__capture = state;
  const { SystemAudioCapture } = await import('../electron/system-audio-capture.ts');
  return { state, capture: new SystemAudioCapture() };
}

test('stop while waiting for the audio stream ends that start at once', async () => {
  const { state, capture } = await setup(Promise.resolve());
  const started = capture.start(() => {});
  await sleep(10);
  capture.stop();
  await assert.rejects(started, /stopped/);
  assert.equal(state.windows[0].destroyed, true);
});

test('a start stopped while its page loads takes over nothing', async () => {
  let loaded!: () => void;
  const { state, capture } = await setup(new Promise<void>(resolve => { loaded = resolve; }));
  const first = capture.start(() => {});
  const firstFailed = assert.rejects(first, /stopped/);
  capture.stop();
  const second = capture.start(() => {});
  loaded();
  await firstFailed;
  await sleep(10);
  state.listeners.get('system-audio:ready')!({}, 16000);
  assert.equal(await second, 16000);
  assert.equal(state.windows[1].destroyed, false);
  capture.stop();
});

test('audio is captured at the rate the sidecar is told, not at the output device rate', async () => {
  const { state, capture } = await setup(Promise.resolve());
  const { readFileSync } = await import('node:fs');
  const { SYSTEM_AUDIO_SAMPLE_RATE } = await import('../electron/system-audio-capture.ts');
  const started = capture.start(() => {});
  await sleep(10);
  assert.match(readFileSync(`${state.dir}/bicaption-sck-capture.html`, 'utf8'), /new AudioContext\(\{ sampleRate: 48000 \}\)/);
  assert.equal(SYSTEM_AUDIO_SAMPLE_RATE, 48000);
  capture.stop();
  await assert.rejects(started, /stopped/);
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /config\.sckSampleRate = SYSTEM_AUDIO_SAMPLE_RATE;/);
});
