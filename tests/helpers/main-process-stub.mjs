// Loader hook: runs electron/main.ts in Node with a fake Electron, sidecar, hotkey helper and AppleScript, so the
// dictation session lifecycle can be driven event by event. Nothing here opens a window, a microphone or a hotkey.
// The fakes report into globalThis.__harness, which the test owns.
const modules = {
  electron: `
    const h = () => globalThis.__harness;
    const noop = () => {};
    export const app = {
      isPackaged: false, dock: { show: noop, hide: noop }, getPath: () => '/nonexistent', getAppPath: () => '/nonexistent',
      getVersion: () => '0.0.0', getName: () => 'BiCaption', on: (name, fn) => globalThis.__harness.appHandlers?.set(name, fn), quit: noop, whenReady: () => Promise.resolve(),
      requestSingleInstanceLock: () => true, setActivationPolicy: noop,
    };
    export class BrowserWindow {
      constructor(options) {
        this.visible = false; this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
        this.webContents = { send: (channel, payload) => h().sent.push({ window: this, channel, payload }), on: noop, setWindowOpenHandler: noop };
        h().windows.push(this);
      }
      on() {} once() {} loadURL() { return Promise.resolve(); } setVisibleOnAllWorkspaces() {} setFocusable() {}
      show() { this.visible = true; } showInactive() { this.visible = true; } hide() { this.visible = false; } focus() {}
      isVisible() { return this.visible; } isDestroyed() { return false; } isMinimized() { return false; }
      setBounds(next) { this.bounds = { ...this.bounds, ...next }; } getBounds() { return this.bounds; }
      setPosition() {} getPosition() { return [0, 0]; }
    }
    export const ipcMain = { handle: (name, fn) => h().ipc.set(name, fn), on: noop };
    const display = { id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } };
    export const screen = { getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display, getDisplayMatching: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) };
    export const clipboard = { writeText: text => h().clipboard.push(text), readText: () => '', availableFormats: () => [], write: noop, clear: noop, readBuffer: () => Buffer.alloc(0), writeBuffer: noop };
    export const systemPreferences = { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => 'granted', askForMediaAccess: async () => true };
    const image = { setTemplateImage: noop, resize: () => image, isEmpty: () => false, isTemplateImage: () => true, getSize: () => ({ width: 18, height: 18 }), addRepresentation: noop };
    export const nativeImage = { createFromDataURL: () => image, createFromPath: () => image };
    export class Tray { setContextMenu() {} setToolTip() {} on() {} setImage() {} setTitle() {} }
    export const Menu = { buildFromTemplate: () => ({}), setApplicationMenu: noop };
    export const dialog = { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
    export const shell = { openExternal: async () => {}, openPath: async () => '' };
  `,
  'node:child_process': `
    export function execFile(command, args, options, callback) {
      const script = args.join(' ');
      setImmediate(async () => {
        if (script.includes('key code 9')) { globalThis.__harness.pastes += 1; callback(null, ''); return; }
        await (globalThis.__harness.focusGates.shift() ?? globalThis.__harness.focusGate);
        callback(null, ['Editor', 'Doc', '0', '0', '800', '600', '', '', '', '', '1'].join('\\n'));
      });
    }
    export const execFileSync = () => ''; export const execSync = () => '';
  `,
  './sidecar.js': `
    import { EventEmitter } from 'node:events';
    export class SidecarBridge extends EventEmitter {
      constructor() { super(); globalThis.__harness.sidecar = this; this.sessions = []; this.pending = null; this.resolve = null; this.stops = 0; }
      start() {} dispose() {} setWarmMic() {} preloadModel() {} hurryStop() {} pauseSession() {} resumeSession() {} updateSession() {}
      startSession(config) { this.sessions.push(config); }
      stopSession() {
        if (!this.pending) { this.stops += 1; this.pending = new Promise(resolve => { this.resolve = resolve; }); }
        return this.pending;
      }
      finishStop() { const resolve = this.resolve; this.pending = null; this.resolve = null; resolve?.(); }
    }
  `,
  './native-hotkey.js': `
    import { EventEmitter } from 'node:events';
    export class NativeHotkeyBridge extends EventEmitter {
      constructor() { super(); globalThis.__harness.hotkey = this; }
      startListening() {} stopListening() {}
    }
  `,
  './system-audio-capture.js': `
    export const SYSTEM_AUDIO_SAMPLE_RATE = 48000;
    export class SystemAudioCapture {
      start() {
        const h = globalThis.__harness;
        if (!h.sck) return Promise.resolve(48000);
        if (h.sck.running) return Promise.reject(new Error('System audio capture already running'));
        h.sck.running = true;
        return new Promise((resolve, reject) => h.sck.starts.push({ resolve, reject }));
      }
      stop() { const sck = globalThis.__harness.sck; if (sck) sck.running = false; }
    }
  `,
  './settings.js': `
    export const loadSettings = () => globalThis.__harness.settings;
    export const saveSettings = partial => Object.assign(globalThis.__harness.settings, partial);
    export const migratePrunedEngineSettings = () => {};
  `,
  './paths.js': `
    const none = () => '/nonexistent';
    export const getAppleSttCommand = none, getAppleSttHelperAppPath = none, getDebugTracePath = none, getDictationCorrectionsPath = none,
      getDictationLearningHistoryPath = none, getGlobalHotkeyCommand = none, getManagedHuggingFaceHome = none, getModelDir = none,
      getSpawnCwd = none, getAppleIntelligencePath = none;
    export const getSidecarCommand = () => ({ command: '/nonexistent', args: [] });
  `,
  './trace-log.js': `export const appendTrace = () => {}; export const privateText = text => '<' + text.length + ' chars>';`,
  './dictation-native-window.js': `export const readNativeFocusWindow = async () => null; export const resolveNativeFocusGeometry = () => ({ input: null });`,
  './apple-intelligence.js': `
    export const prewarmAppleIntelligence = async () => true;
    // The real polish logic runs (electron/dictation-polish.ts); only the on-device model is faked.
    export const runAppleIntelligence = async (_helper, request) => {
      await globalThis.__harness.polishGate;
      return { status: 'ok', text: request?.text ?? '' };
    };
  `,
  './model-downloader.js': `
    import { EventEmitter } from 'node:events';
    export const SPEAKER_MODEL_FILE = 'speaker.onnx';
    export class ModelDownloader extends EventEmitter { checkStatus() { return {}; } }
  `,
  './dictation-learning.js': `
    export const appendDictationLearningRecord = () => {}; export const listDictationLearningRecords = () => [];
    export const setDictationLearningCorrectedText = () => {};
  `,
};

// With `?real-sidecar` on main.ts the real SidecarBridge runs, against the child process named in the harness.
const bridgePaths = `
  export const getSidecarCommand = () => globalThis.__harness.sidecarCommand;
  export const getDebugTracePath = () => globalThis.__harness.tracePath;
  export const getSpawnCwd = () => process.cwd();
  export const getAppleTranslationPath = () => '', getManagedHuggingFaceHome = () => '/nonexistent', getModelDir = () => '/nonexistent';
`;

export async function resolve(specifier, context, nextResolve) {
  // Newer tsx versions rewrite './x.js' to './x.ts' before this hook sees it.
  const name = specifier.startsWith('./') ? specifier.replace(/\.ts$/, '.js') : specifier;
  const fromMain = context.parentURL?.includes('/electron/main.ts');
  if (context.parentURL?.includes('/electron/sidecar.ts') && name === './paths.js') {
    return { url: `data:text/javascript,${encodeURIComponent(bridgePaths)}`, shortCircuit: true };
  }
  if (name === './sidecar.js' && context.parentURL?.includes('real-sidecar')) return nextResolve(specifier, context);
  if (name === 'electron' || (fromMain && Object.hasOwn(modules, name))) {
    return { url: `data:text/javascript,${encodeURIComponent(modules[name])}`, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
