import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { app } from 'electron';
import { fileURLToPath } from 'node:url';
import { appendTrace } from './trace-log.js';
import type { CaptionConfig, SessionUpdatePayload, SidecarEvent } from './types.js';
import { getAppleTranslationPath, getDebugTracePath, getManagedHuggingFaceHome, getSidecarCommand, getModelDir, getSpawnCwd } from './paths.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ignoredStderrPatterns = [
  'Disabling PyTorch because PyTorch >= 2.4 is required but found 2.2.2',
  'PyTorch was not found. Models won\'t be available',
  // The experimental GGUF SenseVoice backend (ggml-metal) prints its start-up log straight to stderr; it is only noise.
  'ggml_metal_',
];
const ignoredStdoutPatterns = [
  'Intel MKL',
  'OMP:',
  'OpenMP',
  'MKL_VERBOSE',
];
const tracePath = getDebugTracePath();

/** The sidecar ends itself with this code when a native audio stop never returned (python/sidecar.py). */
const AUDIO_HUNG_EXIT_CODE = 75;

/**
 * How long a stop may take before the sidecar is considered stuck and replaced. Each limit covers a different wait:
 * - microphone: dictation, engine loaded, until the sidecar says the microphone is closed. Normally well under a
 *   second, and the sidecar gives up on a hung stream by itself after 3 s; 10 s leaves it room to do that.
 * - loading: the stop is queued behind a cold model load (7 s seen, mostly Metal shader compilation); a swapping
 *   machine can take several times that.
 * - hurried / hurriedLoading: the same two after the X, when the take is unwanted.
 * - finishing: recognising and rewriting a long take, or closing a meeting (flush, speaker regrouping, audio file).
 * Mutable so tests can shorten them.
 */
export const STOP_LIMITS = { microphone: 10_000, hurried: 4_000, loading: 60_000, hurriedLoading: 20_000, finishing: 180_000 };
const tracedEventTypes = new Set<SidecarEvent['type']>([
  'session_state',
  'session_stopped_ack',
  'dictation_final',
  'error',
]);

function traceSidecar(message: string) {
  appendTrace(tracePath, `${new Date().toISOString()} [electron-sidecar] ${message}`);
}

function formatTraceEvent(event: SidecarEvent): string {
  const base = `stdout event=${event.type} session=${event.sessionId} mode=${event.mode}`;
  if (event.type === 'error') {
    return `${base} code=${event.code} recoverable=${String(event.recoverable)} message=${JSON.stringify(event.message)}`;
  }
  if (event.type === 'session_state') {
    return `${base} state=${event.state} detail=${JSON.stringify(event.detail ?? '')}`;
  }
  return base;
}

function shouldTraceEvent(event: SidecarEvent): boolean {
  return tracedEventTypes.has(event.type);
}

interface SidecarCommand {
  command: 'start_session' | 'stop_session' | 'pause_session' | 'resume_session' | 'ping' | 'update_session' | 'set_warm_mic' | 'preload_model';
  payload: Record<string, unknown> | CaptionConfig | SessionUpdatePayload;
}

export class SidecarBridge extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pendingStopPromise: Promise<void> | null = null;
  private resolvePendingStop: (() => void) | null = null;
  private stopTimer: NodeJS.Timeout | null = null;
  private sessionMode = '';
  private sessionStreaming = false;
  private captureStopped = false;
  private hurried = false;
  // Remembered so a restarted sidecar reopens the always-ready microphone the user asked for.
  private warmMic: { enabled: boolean; deviceId: string } = { enabled: false, deviceId: '' };
  private preloadSttModel: string | null = null;

  start() {
    if (this.child) {
      return;
    }

    const { command, args: spawnArgs } = getSidecarCommand();
    const huggingFaceHome = getManagedHuggingFaceHome();
    traceSidecar(`spawn command=${command} args=${spawnArgs.join(' ')}`);
    const child = spawn(command, spawnArgs, {
      cwd: getSpawnCwd(),
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        USE_TORCH: '0',
        KMP_WARNINGS: '0',
        MKL_VERBOSE: '0',
        BICAPTION_MODEL_DIR: getModelDir(),
        BICAPTION_APPLE_TRANSLATION_HELPER: getAppleTranslationPath(),
        BICAPTION_TRACE_PATH: tracePath,
        BICAPTION_APP_VERSION: app.getVersion(),
        HF_HOME: huggingFaceHome,
        HUGGINGFACE_HUB_CACHE: join(huggingFaceHome, 'hub'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    // A process that is gone rejects writes; its exit or error event does the recovery.
    child.stdin.on('error', (error) => traceSidecar(`stdin error ${error.message}`));
    child.on('error', (error) => {
      if (this.child !== child) return;
      traceSidecar(`child error ${error.message}`);
      this.child = null;
      this.emit('lost', { reason: 'spawn_failed' });
      this.finishPendingStop();
    });
    if (this.warmMic.enabled) {
      child.stdin.write(`${JSON.stringify({ command: 'set_warm_mic', payload: this.warmMic })}\n`);
    }
    if (this.preloadSttModel) {
      child.stdin.write(`${JSON.stringify({ command: 'preload_model', payload: { sttModel: this.preloadSttModel } })}\n`);
    }

    const lineReader = createInterface({ input: child.stdout });
    lineReader.on('line', (line) => {
      if (this.child !== child) return; // output of an engine that was already replaced
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      if (ignoredStdoutPatterns.some((pattern) => trimmed.includes(pattern))) {
        return;
      }
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        this.emit('error', {
          type: 'error',
          mode: 'subtitle',
          sessionId: 'sidecar-bridge',
          code: 'sidecar_stdout',
          message: trimmed,
          recoverable: true,
        } satisfies SidecarEvent);
        return;
      }
      try {
        const event = JSON.parse(trimmed) as SidecarEvent;
        if ((event as { type: string }).type === 'capture_stopped') {
          this.captureStopped = true;
          this.armStopTimer();
          return;
        }
        if (event.type === 'session_state' && event.state === 'streaming' && !this.sessionStreaming) {
          this.sessionStreaming = true;
          this.armStopTimer();
        }
        if (shouldTraceEvent(event)) {
          traceSidecar(formatTraceEvent(event));
        }
        if (event.type === 'session_stopped_ack') {
          traceSidecar(`resolving pending stop for session=${event.sessionId}`);
          this.finishPendingStop();
        }
        this.emit(event.type, event);
        this.emit('event', event);
      } catch (error) {
        this.emit('error', {
          type: 'error',
          mode: 'subtitle',
          sessionId: 'sidecar-bridge',
          code: 'sidecar_parse_error',
          message: `${error instanceof Error ? error.message : 'Unknown sidecar parse error'}: ${trimmed.slice(0, 160)}`,
          recoverable: true,
        } satisfies SidecarEvent);
      }
    });

    const errorReader = createInterface({ input: child.stderr });
    errorReader.on('line', (line) => {
      if (!line.trim()) {
        return;
      }
      traceSidecar(`stderr ${line.trimEnd()}`);
      if (ignoredStderrPatterns.some((pattern) => line.includes(pattern))) {
        return;
      }
      this.emit('error', {
        type: 'error',
        mode: 'subtitle',
        sessionId: 'sidecar-bridge',
        code: 'sidecar_stderr',
        message: line,
        recoverable: true,
      } satisfies SidecarEvent);
    });

    child.on('exit', (code, signal) => {
      traceSidecar(`child exit code=${String(code)} signal=${String(signal)}`);
      if (this.child !== child) return; // replaced or disposed; whoever did that has cleaned up
      this.child = null;
      this.emit('lost', { reason: code === AUDIO_HUNG_EXIT_CODE ? 'audio_hung' : 'exited' });
      this.finishPendingStop();
      this.emit('session_state', {
        type: 'session_state',
        mode: 'subtitle',
        sessionId: 'sidecar-exit',
        state: code === 0 ? 'stopped' : 'error',
        detail: signal ? `Exited via ${signal}` : `Exited with code ${String(code)}`,
      } satisfies SidecarEvent);
      // Back at once, so the warm microphone is ready for the next press. Other crashes restart on the next command.
      if (code === AUDIO_HUNG_EXIT_CODE) this.start();
    });
  }

  private armStopTimer() {
    this.clearStopTimer();
    if (!this.pendingStopPromise) return;
    let limit = STOP_LIMITS.finishing;
    if (this.sessionMode === 'dictation' && !this.captureStopped) {
      limit = this.sessionStreaming
        ? (this.hurried ? STOP_LIMITS.hurried : STOP_LIMITS.microphone)
        : (this.hurried ? STOP_LIMITS.hurriedLoading : STOP_LIMITS.loading);
    }
    this.stopTimer = setTimeout(() => this.restart(`stop_timeout after ${limit}ms`), limit);
  }

  private clearStopTimer() {
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = null;
  }

  /** The take is being thrown away: do not wait as long for a stop that is, or is about to be, pending. */
  hurryStop() {
    if (this.hurried) return;
    this.hurried = true;
    this.armStopTimer();
  }

  /** A sidecar stuck in native code cannot be talked to or recovered from inside; end it and start another. */
  private restart(reason: string) {
    traceSidecar(`restarting sidecar reason=${reason}`);
    const stuck = this.child;
    this.child = null;
    stuck?.kill('SIGKILL');
    this.emit('lost', { reason });
    this.finishPendingStop();
    this.start();
  }

  send(command: SidecarCommand) {
    if (!this.child) {
      this.start();
    }
    traceSidecar(`send command=${command.command} session=${String((command.payload as CaptionConfig)?.sessionId ?? '')}`);
    this.child?.stdin.write(`${JSON.stringify(command)}\n`);
  }

  startSession(config: CaptionConfig) {
    this.sessionMode = config.mode;
    this.sessionStreaming = false;
    this.captureStopped = false;
    this.hurried = false;
    this.send({ command: 'start_session', payload: config });
  }

  stopSession() {
    if (!this.child) {
      traceSidecar('stopSession skipped because child is null');
      return Promise.resolve();
    }
    if (this.pendingStopPromise) {
      traceSidecar('stopSession reused existing pendingStopPromise');
      return this.pendingStopPromise;
    }
    traceSidecar('stopSession created pendingStopPromise');
    this.pendingStopPromise = new Promise<void>((resolve) => {
      this.resolvePendingStop = resolve;
    });
    const pending = this.pendingStopPromise;
    this.send({ command: 'stop_session', payload: {} });
    this.armStopTimer();
    return pending;
  }

  /** Keeps the dictation microphone open so the first words after a key press are not lost; off closes it. */
  setWarmMic(enabled: boolean, deviceId: string) {
    this.warmMic = { enabled, deviceId };
    if (!this.child) {
      // Starting the sidecar already asks for it; turning it off must not start one.
      if (enabled) this.start();
      return;
    }
    this.send({ command: 'set_warm_mic', payload: this.warmMic });
  }

  /**
   * Loads the dictation model in the background, now and in any engine that replaces this one. Called with the current
   * choice whenever settings are applied; null means nothing should be preloaded.
   */
  preloadModel(sttModel: string | null) {
    if (sttModel === this.preloadSttModel) return;
    this.preloadSttModel = sttModel;
    if (!this.child) {
      if (sttModel) this.start();
      return;
    }
    this.send({ command: 'preload_model', payload: { sttModel: sttModel ?? '' } });
  }

  pauseSession() {
    this.send({ command: 'pause_session', payload: {} });
  }

  resumeSession() {
    this.send({ command: 'resume_session', payload: {} });
  }

  ping() {
    this.send({ command: 'ping', payload: {} });
  }

  updateSession(payload: SessionUpdatePayload) {
    this.send({ command: 'update_session', payload });
  }

  dispose() {
    void this.stopSession();
    this.child?.kill('SIGTERM');
    this.child = null;
    this.finishPendingStop();
  }

  private finishPendingStop() {
    traceSidecar('finishPendingStop invoked');
    this.clearStopTimer();
    this.resolvePendingStop?.();
    this.resolvePendingStop = null;
    this.pendingStopPromise = null;
  }
}
