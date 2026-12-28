import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

// Drives the real electron/main.ts against fakes (see the helper). Each test loads its own copy of main.ts.
register('./helpers/main-process-stub.mjs', import.meta.url);

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
let copy = 0;

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

const LONG = '我們明天下午要一起開會討論這個專案接下來的進度還有預算要怎麼分配才會比較合理';

async function launch(settings: Record<string, unknown> = {}) {
  const h: any = {
    windows: [], sent: [], clipboard: [], pastes: 0, ipc: new Map(), focusGate: Promise.resolve(), focusGates: [], polishGate: Promise.resolve(),
    settings: {
      dictationEnabled: true, dictationHotkey: { keyCode: 49, modifiers: ['ctrl'] }, dictationOutputAction: 'copy-and-paste',
      dictationAppleIntelligenceEnabled: false, dictationSttModel: 'tea-asr', meetingOverlayEnabled: false,
      outputDeviceId: '', overlayX: 0, overlayY: 0, ...settings,
    },
  };
  (globalThis as any).__harness = h;
  await import(`../electron/main.ts?copy=${++copy}`);
  await sleep(10);
  const overlay = () => h.windows[1];
  const session = () => h.sidecar.sessions.at(-1);
  const emit = (type: string, extra: Record<string, unknown> = {}, config = session()) =>
    h.sidecar.emit(type, { type, mode: config.mode, sessionId: config.sessionId, ...extra });
  return {
    h, overlay, session, emit,
    down: async () => { h.hotkey.emit('event', { type: 'hotkey_down' }); await sleep(30); },
    /** Releases after a hold long enough not to count as an accidental tap. */
    up: async () => { await sleep(320); h.hotkey.emit('event', { type: 'hotkey_up' }); await sleep(150); },
    cancel: () => h.ipc.get('dictation:cancel')() as Promise<{ ok: boolean }>,
    final: (config = session(), text = '你好', extra: Record<string, unknown> = {}) => emit('dictation_final', { literalTranscript: text, finalText: text, dictionaryText: text, latencyMs: 1, ...extra }, config),
    finishStop: async (config = session()) => {
      emit('session_stopped_ack', {}, config);
      h.sidecar.finishStop();
      await sleep(30);
    },
    /** Lets whatever is still finishing run out, then reports what reached the user. */
    settle: async () => { for (let i = 0; i < 4; i += 1) { h.sidecar.finishStop(); await sleep(150); } },
    dictationSessions: () => h.sidecar.sessions.filter((config: any) => config.mode === 'dictation'),
  };
}

function assertNothingDelivered(app: Awaited<ReturnType<typeof launch>>) {
  assert.equal(app.h.pastes, 0, 'nothing is pasted');
  assert.deepEqual(app.h.clipboard, [], 'the clipboard is left alone');
  assert.equal(app.overlay().visible, false, 'the overlay stays closed');
}

test('a finished take is pasted (the harness delivers when nothing is cancelled)', async () => {
  const app = await launch();
  await app.down();
  await app.up();
  app.final();
  await app.finishStop();
  await sleep(200);
  assert.equal(app.h.pastes, 1);
});

test('X while recording closes the overlay at once and drops the late result', async () => {
  const app = await launch();
  await app.down();
  const cancelled = app.cancel();
  assert.equal(app.overlay().visible, false);
  await sleep(30);
  app.final();
  app.final();
  app.emit('dictation_state', { state: 'processing' });
  await app.settle();
  await cancelled;
  assert.equal(app.h.sidecar.stops, 1, 'the microphone is stopped');
  assertNothingDelivered(app);
});

test('X while the microphone and model are still getting ready stops them', async () => {
  const app = await launch();
  await app.down();
  app.emit('session_state', { state: 'connecting', detail: 'Loading model' });
  const cancelled = app.cancel();
  assert.equal(app.overlay().visible, false);
  await sleep(30);
  app.emit('dictation_state', { state: 'recording' });
  app.final();
  await app.settle();
  await cancelled;
  assert.equal(app.h.sidecar.stops, 1);
  assertNothingDelivered(app);
});

test('X while transcribing drops the result that arrives afterwards', async () => {
  const app = await launch();
  await app.down();
  await app.up();
  const cancelled = app.cancel();
  assert.equal(app.overlay().visible, false);
  app.final();
  await app.settle();
  await cancelled;
  assertNothingDelivered(app);
});

test('X while polishing drops the take and frees the hotkey at once', async () => {
  const polish = gate();
  const app = await launch({ dictationAppleIntelligenceEnabled: true });
  app.h.polishGate = polish.promise;
  await app.down();
  await app.up();
  app.final(app.session(), LONG);
  await app.finishStop();
  await app.cancel();
  assert.equal(app.overlay().visible, false);
  await app.down();
  assert.equal(app.dictationSessions().length, 2, 'the next press records straight away');
  polish.open();
  await sleep(100);
  assert.equal(app.h.pastes, 0);
  assert.deepEqual(app.h.clipboard, []);
  assert.equal(app.overlay().visible, true, 'the new take keeps its overlay');
  await sleep(2000);
  assert.equal(app.overlay().visible, true);
});

test('X while the paste is being prepared stops the paste', async () => {
  const focus = gate();
  const app = await launch();
  await app.down();
  await app.up();
  app.h.focusGate = focus.promise;
  app.final();
  await app.finishStop();
  await app.cancel();
  focus.open();
  await sleep(400);
  assertNothingDelivered(app);
});

test('X closes an overlay even when no session exists any more', async () => {
  const app = await launch();
  await app.down();
  await app.up();
  app.emit('error', { message: 'boom', recoverable: false });
  await app.settle();
  app.overlay().showInactive();
  await app.cancel();
  assert.equal(app.overlay().visible, false);
});

async function meetingWindingDown(app: Awaited<ReturnType<typeof launch>>) {
  await app.h.ipc.get('session:start')({}, { mode: 'meeting', sessionId: 'meeting-1', outputDeviceId: '' });
  const stopping = app.h.ipc.get('session:stop')();
  await sleep(10);
  return { stopping, finish: async () => { await app.finishStop({ mode: 'meeting', sessionId: 'meeting-1' }); await stopping; await sleep(50); } };
}

test('pressing the hotkey while a meeting is still winding down records once it has finished', async () => {
  const app = await launch();
  const meeting = await meetingWindingDown(app);
  await app.down();
  await meeting.finish();
  assert.equal(app.dictationSessions().length, 1, 'the press is not silently lost');
  assert.equal(app.overlay().visible, true);
  await app.up();
  app.final();
  await app.finishStop();
  await sleep(200);
  assert.equal(app.h.pastes, 1);
});

test('releasing before the meeting has wound down says so and leaves no stuck overlay', async () => {
  const app = await launch();
  const meeting = await meetingWindingDown(app);
  await app.down();
  await app.up();
  await meeting.finish();
  assert.equal(app.dictationSessions().length, 0);
  assert.ok(app.h.sent.some((m: any) => m.channel === 'sidecar:event' && m.payload.type === 'error' && m.payload.mode === 'dictation'), 'the user is told');
  await sleep(2800);
  assert.equal(app.overlay().visible, false);
});

test('X while waiting for a meeting to wind down closes the overlay and never starts recording', async () => {
  const app = await launch();
  const meeting = await meetingWindingDown(app);
  await app.down();
  await sleep(800);
  const cancelled = app.cancel();
  assert.equal(app.overlay().visible, false);
  await meeting.finish();
  await cancelled;
  assert.equal(app.dictationSessions().length, 0);
  assert.equal(app.overlay().visible, false);
});

test('a second press while the first take is still being transcribed is ignored and the first is still pasted', async () => {
  const app = await launch();
  await app.down();
  const first = app.session();
  await app.up();
  await app.down();
  await app.up();
  app.final(first);
  await app.finishStop(first);
  await sleep(2100);
  assert.equal(app.dictationSessions().length, 1);
  assert.equal(app.h.pastes, 1);
  assert.equal(app.overlay().visible, false, 'no overlay is left behind');
  await app.down();
  assert.equal(app.dictationSessions().length, 2, 'the next press works');
});

test('double tap leaves nothing behind', async () => {
  const app = await launch();
  await app.down();
  app.h.hotkey.emit('event', { type: 'hotkey_up' });
  await app.down();
  app.h.hotkey.emit('event', { type: 'hotkey_up' });
  await app.settle();
  assertNothingDelivered(app);
  assert.equal(app.h.sidecar.stops >= 1, true);
});

test('a Ctrl+C style tap of a modifier-only hotkey does not drop the take being transcribed', async () => {
  const app = await launch({ dictationHotkey: { keyCode: 59, modifiers: [] } });
  await app.down();
  await app.up();
  app.h.hotkey.emit('event', { type: 'hotkey_down' });
  app.h.hotkey.emit('event', { type: 'hotkey_up', cancelled: true });
  app.final();
  await app.finishStop();
  await sleep(200);
  assert.equal(app.h.pastes, 1);
});

test('a hotkey helper that exits mid-hold ends the recording', async () => {
  const app = await launch();
  await app.down();
  await sleep(320);
  app.h.hotkey.emit('event', { type: 'listener_stopped' });
  await sleep(200);
  assert.equal(app.h.sidecar.stops, 1);
});

test('pressing again right after X keeps the new take', async () => {
  const app = await launch();
  await app.down();
  const first = app.session();
  const cancelled = app.cancel();
  await app.down();
  await app.finishStop(first);
  await cancelled;
  await sleep(100);
  assert.equal(app.dictationSessions().length, 2);
  assert.equal(app.h.sidecar.stops, 1, 'only the cancelled take was stopped');
  assert.equal(app.overlay().visible, true);
});

test('a release that arrives while the previous result is being polished still ends the hold', async () => {
  const polish = gate();
  const app = await launch({ dictationAppleIntelligenceEnabled: true });
  app.h.polishGate = polish.promise;
  await app.down();
  const first = app.session();
  app.h.ipc.get('dictation:confirm')();
  await sleep(200);
  app.final(first, LONG);
  await app.finishStop(first);
  app.h.hotkey.emit('event', { type: 'hotkey_up' });
  polish.open();
  await sleep(100);
  await app.down();
  assert.equal(app.dictationSessions().length, 2);
});

// A tap has to end cleanly whenever the release lands, including when macOS answers the focus query late.
const tapPhases: [string, string[]][] = [
  ['right after the press', []],
  ['while connecting', ['connecting']],
  ['while the model is still loading', ['connecting', 'loading']],
  ['just as audio starts streaming', ['connecting', 'loading', 'streaming']],
];
for (const [phase, states] of tapPhases) {
  for (const slow of [false, true]) {
    test(`a quick tap released ${phase}${slow ? ', with a late focus query,' : ''} closes the overlay and records nothing`, async () => {
      const app = await launch();
      const focus = gate();
      if (slow) app.h.focusGates.push(focus.promise);
      await app.down();
      for (const state of states) {
        app.emit('session_state', state === 'streaming' ? { state: 'streaming' } : { state: 'connecting', detail: state });
      }
      app.h.hotkey.emit('event', { type: 'hotkey_up' });
      await sleep(900);
      focus.open();
      app.emit('dictation_state', { state: 'recording' });
      app.final();
      await app.settle();
      assertNothingDelivered(app);
      assert.equal(app.h.sidecar.stops, 1, 'the microphone is stopped');
    });
  }
}

// Here the press itself has to close the meeting or captions, which is the ordinary case.
for (const mode of ['meeting', 'subtitle']) {
  const actions: [string, (app: Awaited<ReturnType<typeof launch>>) => Promise<void>][] = [
    ['a quick tap', async app => { app.h.hotkey.emit('event', { type: 'hotkey_up' }); await sleep(100); }],
    ['X', async app => { await sleep(320); void app.cancel(); await sleep(50); }],
    ['an ordinary release', async app => { await app.up(); }],
    ['✓', async app => { await sleep(320); void app.h.ipc.get('dictation:confirm')(); await sleep(150); }],
  ];
  for (const [name, act] of actions) {
    test(`${name} while the press is still closing a ${mode} never starts dictation, and the next press works`, async () => {
      const app = await launch();
      const running = { mode, sessionId: `${mode}-1`, outputDeviceId: '' };
      await app.h.ipc.get('session:start')({}, running);
      await app.down();
      assert.equal(app.h.sidecar.stops, 1, 'the press is closing it');
      await act(app);
      app.emit('session_state', { state: 'stopped' }, running); // the engine says so before it acknowledges
      await app.finishStop(running);
      await sleep(2800);
      assert.equal(app.dictationSessions().length, 0, 'no unseen recording');
      assert.equal(app.overlay().visible, false);
      assert.equal(app.h.pastes, 0);
      assert.deepEqual(app.h.clipboard, []);
      app.h.hotkey.emit('event', { type: 'hotkey_up' });
      await app.down();
      await app.up();
      assert.equal(app.dictationSessions().length, 1, 'the next press records');
      app.final();
      await app.finishStop();
      await sleep(200);
      assert.equal(app.h.pastes, 1);
    });
  }
}

test('a dictation whose overlay is gone stops recording and pastes nothing', async () => {
  const app = await launch();
  await app.down();
  await app.h.ipc.get('dictation:dismiss')();
  app.emit('metrics', { inputLevel: 0.2, processingLagMs: 0, queueDepth: 0 });
  await sleep(30);
  assert.equal(app.h.sidecar.stops, 1, 'the microphone is stopped');
  app.final();
  await app.settle();
  assert.equal(app.h.pastes, 0);
  assert.deepEqual(app.h.clipboard, []);
});

test('a result for a take whose overlay is gone is not pasted even if it is the first thing the engine sends', async () => {
  const app = await launch();
  await app.down();
  await app.h.ipc.get('dictation:dismiss')();
  app.final();
  await app.settle();
  assert.equal(app.h.sidecar.stops, 1, 'the microphone is stopped');
  assert.equal(app.h.pastes, 0);
  assert.deepEqual(app.h.clipboard, []);
});

const caption = (app: Awaited<ReturnType<typeof launch>>, type: string, config: any) =>
  app.h.sidecar.emit(type, { type, mode: 'subtitle', sessionId: config.sessionId, segmentId: 'seg-1', sourceText: '天氣很好', translatedText: 'Nice weather', startedAtMs: 0, endedAtMs: 1 });

// The ordinary case: hold the key while the press itself closes the meeting or captions, then speak and let go.
for (const mode of ['meeting', 'subtitle']) {
  for (const slowFocus of [false, true]) {
    test(`holding through the end of a ${mode}${slowFocus ? ' with a late focus query' : ''}, then speaking, pastes exactly once`, async () => {
      const app = await launch();
      const running = { mode, sessionId: `${mode}-1`, outputDeviceId: '' };
      await app.h.ipc.get('session:start')({}, running);
      const focus = gate();
      if (slowFocus) app.h.focusGates.push(focus.promise);
      await app.down();
      await sleep(800); // the overlay is up (answered or timed out) before the earlier session finishes closing
      app.emit('session_state', { state: 'stopped' }, running);
      await app.finishStop(running);
      focus.open();
      await sleep(50);
      app.emit('session_state', { state: 'streaming' });
      app.emit('dictation_state', { state: 'recording' });
      app.emit('metrics', { inputLevel: 0.3, processingLagMs: 0, queueDepth: 0 });
      assert.equal(app.overlay().visible, true);
      await app.up();
      app.final();
      await app.finishStop();
      await sleep(200);
      assert.equal(app.h.pastes, 1);
    });
  }
}

for (const [when, arrive] of [['while the captions are closing', false], ['after the captions have stopped', true]] as const) {
  test(`a subtitle translation that arrives late, pressed ${when}, does not take the overlay or lose the take`, async () => {
    const app = await launch();
    const running = { mode: 'subtitle', sessionId: 'subtitle-1', outputDeviceId: '' };
    await app.h.ipc.get('session:start')({}, running);
    if (arrive) {
      const stopping = app.h.ipc.get('session:stop')();
      await sleep(20);
      app.emit('session_state', { state: 'stopped' }, running);
      await app.finishStop(running);
      await stopping;
    }
    await app.down();
    if (!arrive) {
      app.emit('session_state', { state: 'stopped' }, running);
      await app.finishStop(running);
    }
    caption(app, 'final_caption', running);
    caption(app, 'partial_caption', running);
    app.emit('metrics', { inputLevel: 0.3, processingLagMs: 0, queueDepth: 0 });
    await app.up();
    app.final();
    await app.finishStop();
    await sleep(200);
    assert.equal(app.h.pastes, 1);
  });
}

test('a late state or failure from an earlier meeting does not hide a dictation', async () => {
  const app = await launch();
  await app.down();
  const gone = { mode: 'meeting', sessionId: 'meeting-gone' };
  app.emit('session_state', { state: 'stopped' }, gone);
  app.emit('error', { message: 'gone', recoverable: false }, gone);
  app.h.sidecar.emit('session_state', { type: 'session_state', mode: 'subtitle', sessionId: 'sidecar-exit', state: 'error', detail: 'x' });
  app.emit('metrics', { inputLevel: 0.3, processingLagMs: 0, queueDepth: 0 });
  assert.equal(app.overlay().visible, true);
  await app.up();
  app.final();
  await app.finishStop();
  await sleep(200);
  assert.equal(app.h.pastes, 1);
});

test('pressing the animated icon during a dictation keeps the recording and its overlay', async () => {
  const app = await launch();
  await app.down();
  await app.h.ipc.get('overlay:hide')(); // what the icon does before opening the settings window
  app.emit('metrics', { inputLevel: 0.3, processingLagMs: 0, queueDepth: 0 });
  assert.equal(app.overlay().visible, true);
  assert.equal(app.h.sidecar.stops, 0);
  await app.up();
  await app.h.ipc.get('overlay:hide')(); // again while it is being transcribed
  app.final();
  await app.finishStop();
  await sleep(200);
  assert.equal(app.h.pastes, 1);
});

test('when the hidden-overlay safeguard stops a take the user is told nothing was recorded', async () => {
  const app = await launch();
  await app.down();
  await app.h.ipc.get('dictation:dismiss')();
  app.emit('metrics', { inputLevel: 0.3, processingLagMs: 0, queueDepth: 0 });
  await sleep(30);
  const notice = app.h.sent.find((m: any) => m.channel === 'sidecar:event' && m.payload.code === 'dictation_not_started');
  assert.equal(notice?.payload.sessionId, app.session().sessionId, 'addressed to the take the overlay is showing');
  assert.equal(app.overlay().visible, true);
  await app.settle();
  app.h.hotkey.emit('event', { type: 'hotkey_up' });
  assert.equal(app.h.pastes, 0);
  await app.down();
  assert.equal(app.dictationSessions().length, 2, 'the next press records');
});

test('a short take is polished too', async () => {
  const polish = gate();
  const app = await launch({ dictationAppleIntelligenceEnabled: true });
  app.h.polishGate = polish.promise;
  await app.down();
  await app.up();
  app.final(app.session(), '三個人', { localText: '3個人' });
  await app.finishStop();
  await sleep(1500);
  assert.equal(app.h.pastes, 0, 'still waiting for the polish');
  polish.open();
  await sleep(200);
  assert.equal(app.h.pastes, 1);
  assert.equal(app.h.clipboard.at(-1), '三個人');
});

test('a polish that runs past its limit pastes once, and its late answer changes nothing', async () => {
  const polish = gate();
  const app = await launch({ dictationAppleIntelligenceEnabled: true });
  app.h.polishGate = polish.promise;
  await app.down();
  await app.up();
  app.final(app.session(), LONG, { localText: `${LONG}？` });
  await app.finishStop();
  await sleep(5000);
  assert.equal(app.h.pastes, 0, 'still waiting for the polish');
  await sleep(1400);
  assert.equal(app.h.pastes, 1);
  const written = [...app.h.clipboard];
  assert.equal(written.at(-1), `${LONG}？`);
  polish.open();
  await sleep(200);
  assert.equal(app.h.pastes, 1);
  assert.deepEqual(app.h.clipboard, written);
});
