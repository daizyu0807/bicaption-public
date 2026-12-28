import { readNativeFocusWindow, resolveNativeFocusGeometry } from './dictation-native-window.js';
import { prepareAppleTranslation } from './apple-translation.js';
import { mergeCommaSeparatedTerms } from './dictation-terms.js';
import { prewarmAppleIntelligence, runAppleIntelligence } from './apple-intelligence.js';
import { polishWithinLimits } from './dictation-polish.js';
import { generateNativeMeetingInsights } from './meeting-insights.js';
import { cancelRetranscribe, isRetranscribing, pickRetranscribeEngine, retranscribeMeeting, RETRANSCRIBE_NEEDS_MODEL, type RetranscribeCommand } from './meeting-retranscribe.js';
import { FALLBACK_CONTEXT, generateMeetingNotes, NOTES_CALL_TIMEOUT_MS, warmNotesParts, type CachedPart } from './meeting-notes.js';
import { getAppleIntelligencePath } from './paths.js';
import { appendTrace, privateText } from './trace-log.js';
import { compareVersions, decideInstall, normalizeVersion, pickUpdateAssets, resolveReleaseApiUrl, RELEASE_API_URL, type ReleaseAsset } from './update-core.js';
import { appBundleFromExecPath, canWriteInstallDir, prepareUpdate, readLeafHash, startReplacement } from './updater.js';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Tray, nativeImage, screen, shell, systemPreferences } from 'electron';
import type { MenuItemConstructorOptions, MessageBoxOptions } from 'electron';
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, constants as fsConstants, existsSync, mkdirSync, open as fsOpenAsync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { SidecarBridge } from './sidecar.js';
import { SYSTEM_AUDIO_SAMPLE_RATE, SystemAudioCapture } from './system-audio-capture.js';
import { NativeHotkeyBridge } from './native-hotkey.js';
import { getActivateBehavior } from './activate-behavior.js';
import { permissionTargets } from './permission-targets.js';
import { getTrayImagePreferenceOrder } from './tray-strategy.js';
import { shouldHideDockForTray, shouldKeepDockVisibleWithoutTray } from './tray-startup.js';
import { loadSettings, migratePrunedEngineSettings, saveSettings } from './settings.js';
import { buildDictationVocabularyFields, buildMeetingDictionaryField } from './dictation-session-fields.js';
import { applyQuestionMarks } from './dictation-punctuation.js';
import { deliverDictationOutput, type PasteBlockReason } from './dictation-output.js';
import { buildRecentDictationItems } from './dictation-recent.js';
import { classifyDictationRelease, DICTATION_RELEASE_TAIL_MS } from './dictation-release.js';
import { ModelDownloader, SPEAKER_MODEL_FILE } from './model-downloader.js';
import { appendDictationLearningRecord, listDictationLearningRecords, setDictationLearningCorrectedText } from './dictation-learning.js';
import { confirmCorrection, forgetCorrection, listCorrections, removeDictionaryRule, submitCorrection } from './dictation-corrections.js';
import { getAppleSttCommand, getAppleSttHelperAppPath, getDebugTracePath, getDictationCorrectionsPath, getDictationLearningHistoryPath, getSidecarCommand, getGlobalHotkeyCommand, getManagedHuggingFaceHome, getModelDir, getSpawnCwd } from './paths.js';
import type { AppSettings, CaptionConfig, DictationCorrectionOutcome, DictationCorrectionPair, DictationFinalEvent, DictationHotkeyBinding, DictationHotkeyEvent, DictationLearningRecord, DictationOutputAction, DictationOutputStatusEvent, MeetingCopilotInsightsRequest, MeetingCopilotInsightsResult, MeetingEnrollSpeakerRequest, MeetingEnrollSpeakerResult, MeetingFullNotesRequest, MeetingFullNotesResult, MeetingNotesRequest, MeetingRetranscribeResult, MeetingNotesResult, MeetingReportRequest, MeetingReportResult, ModelDownloadProgress, OverlayBounds, SessionMode, SidecarEvent } from './types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
const isPackaged = app.isPackaged;
const rendererEntry = process.env.VITE_DEV_SERVER_URL ?? `file://${join(__dirname, '../renderer/index.html')}`;
const projectRoot = join(__dirname, '../..');
const preloadPath = isPackaged
  ? join(app.getAppPath(), 'electron', 'preload.cjs')
  : join(projectRoot, 'electron', 'preload.cjs');

let settingsWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let overlaySuppressed = false;
let dictationPreviewShown = false;
let saveFilePath: string | null = null;
let meetingTranscriptFilePath: string | null = null;
let isQuitting = false;
let activeSessionMode: SessionMode | null = null;
let activeSessionId: string | null = null;
let sessionTransitionPromise: Promise<void> | null = null;
let hotkeyListenerMode: 'dictation' | 'test' | 'idle' = 'idle';
let pendingDictationStop = false;
let dictationHotkeyPressed = false;
/** The press (its start token) that has been let go or confirmed; a session not yet started for it must not start. */
let dictationReleasedToken = 0;
// The take whose final result is being polished or pasted; the hotkey waits for it unless the X drops it.
let finalizingDictationSessionId: string | null = null;
// The take that was released and is waiting for the recogniser to finish.
let stoppingDictationSessionId: string | null = null;
const deliveredDictationFinalSessions = new Set<string>();
let dictationResultNeedsReading = false;
// Sessions the user discarded with the on-screen X; late events from them must not bring the overlay back or paste.
const cancelledDictationSessions = new Set<string>();
const orphanedDictationSessions = new Set<string>();
let dictationOverlaySuppressed = false;
let dictationStartToken = 0;
// Presses up to this token were dropped (X or accidental tap): they must not record or reopen the overlay.
let dictationCancelledToken = 0;
// The press that started the active dictation session.
let activeDictationToken = 0;
let dictationSnapshotPending = false;
const DICTATION_SNAPSHOT_OVERLAY_TIMEOUT_MS = 700;
let dictationHotkeyDownAtMs: number | null = null;
// Physical key times, kept until the release is handled: hotkey-to-streaming latency clears the one above.
let dictationPhysicalDownAtMs: number | null = null;
let dictationPhysicalUpAtMs: number | null = null;
let dictationStartedByHotkeyAtMs: number | null = null;
let dictationModifierOnlyStartTimeout: NodeJS.Timeout | null = null;
let dictationStartedAtMs: number | null = null;
let pendingDictationCancel = false;
let pendingDictationPasteTarget: FocusSnapshot | null = null;
let dictationOverlayTarget: FocusSnapshot | null = null;
let dictationOverlayHideTimeout: NodeJS.Timeout | null = null;
let overlayMode: 'hidden' | 'subtitle' | 'meeting' | 'dictation' | 'preview' = 'hidden';
let subtitleOverlayBoundsCache: OverlayBounds | null = null;
let dictationOverlayBoundsCache: OverlayBounds | null = null;
let tray: Tray | null = null;
let trayAvailable = false;
let updateStatus: 'idle' | 'checking' | 'updating' = 'idle';

type FocusSnapshot = {
  inputBounds: OverlayBounds | null;
  appName: string;
  windowTitle: string | null;
  windowX: number | null;
  windowY: number | null;
  windowWidth: number | null;
  windowHeight: number | null;
};

const GITHUB_RELEASES_URL = 'https://github.com/daizyu0807/bicaption-public/releases';

const DEFAULT_SUBTITLE_OVERLAY_WIDTH = 900;
const DEFAULT_SUBTITLE_OVERLAY_HEIGHT = 220;
const MIN_SUBTITLE_OVERLAY_WIDTH = 420;
const MIN_SUBTITLE_OVERLAY_HEIGHT = 140;
const DICTATION_OVERLAY_SIZE = 56;
const DICTATION_OVERLAY_WIDTH = 288;
// Once there are live words to show, the window grows upwards; the pill stays where it was. It must stay narrower than
// MIN_SUBTITLE_OVERLAY_WIDTH, or it is remembered as the size of the subtitle window.
const DICTATION_PREVIEW_OVERLAY_WIDTH = 400;
const DICTATION_PREVIEW_OVERLAY_HEIGHT = 160;
const DICTATION_WARNING_VISIBLE_MS = 2500;
// A modifier-only hotkey (Ctrl, Fn) waits this long to tell dictation apart from a shortcut such as Ctrl+C. Speech before
// the microphone opens is lost, so keep it short; override for tuning with BICAPTION_DICTATION_MODIFIER_START_MS.
const DICTATION_MODIFIER_ONLY_START_DELAY_MS = Math.max(0, Number(process.env.BICAPTION_DICTATION_MODIFIER_START_MS ?? 30) || 0);
const TRAY_ICON_SIZE = 20;

const bridge = new SidecarBridge();
const nativeHotkeyBridge = new NativeHotkeyBridge();
const systemAudioCapture = new SystemAudioCapture();
let sckPipePath: string | null = null;
let sckPipeFd: number | null = null;
const modelDownloader = new ModelDownloader(getModelDir(), getManagedHuggingFaceHome());
const tracePath = getDebugTracePath();
const verboseMainTracing = process.env.BICAPTION_VERBOSE_TRACE === '1';

function isRecoverableGroqWhisperQuotaError(event: SidecarEvent): event is Extract<SidecarEvent, { type: 'error' }> {
  return event.type === 'error'
    && event.mode === 'dictation'
    && event.code === 'groq_whisper_quota_exceeded';
}

function fallbackDictationSttToAppleStt(expectedModel: 'groq-whisper') {
  const settings = loadSettings();
  if (settings.dictationSttModel !== expectedModel) {
    return false;
  }
  const nextSettings = saveSettings({
    dictationSttModel: 'apple-stt',
  } satisfies Partial<AppSettings>);
  sendToWindows('settings:changed', nextSettings);
  rebuildTrayMenu();
  return true;
}

function traceMain(message: string) {
  appendTrace(tracePath, `${new Date().toISOString()} [electron-main] ${message}`);
}

function traceMainVerbose(message: string) {
  if (!verboseMainTracing) {
    return;
  }
  traceMain(message);
}

traceMain(`module_loaded pid=${process.pid} packaged=${String(app.isPackaged)} cwd=${process.cwd()}`);

function getTrayIconPath() {
  if (isPackaged) {
    return join(process.resourcesPath, 'icon_1024_norm.png');
  }
  return join(projectRoot, 'build', 'icon.icns');
}

function getTrayAppIconPath() {
  if (isPackaged) {
    return join(process.resourcesPath, 'icon_1024_norm.png');
  }
  return join(projectRoot, 'build', 'icon_1024_norm.png');
}

function createTrayTemplateImage() {
  const svg = `
    <svg width="18" height="18" viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg">
      <g fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="3" width="12" height="12" rx="2.75" stroke-width="1.5"/>
        <path d="M1.8 9h2.1c.34 0 .63-.21.86-.73l.82-1.88c.2-.45.48-.69.83-.69.35 0 .63.24.83.69l1.14 4.76c.2.45.48.69.83.69.35 0 .63-.24.83-.69l1.15-4.17c.2-.45.48-.69.83-.69.35 0 .64.24.84.69l.6 1.63c.2.52.49.73.83.73H16.2" stroke-width="1.35"/>
      </g>
    </svg>
  `.trim();
  const image = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
  const resized = image.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
  resized.setTemplateImage(true);
  return resized;
}

function describeNativeImage(image: Electron.NativeImage) {
  const size = image.getSize();
  return `empty=${String(image.isEmpty())} size=${size.width}x${size.height} template=${String(image.isTemplateImage())}`;
}

function createNamedTrayImage() {
  const image = nativeImage.createFromNamedImage('NSImageNameActionTemplate');
  const resized = image.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
  resized.setTemplateImage(true);
  return resized;
}

function getTrayTemplatePath() {
  if (isPackaged) {
    return join(process.resourcesPath, 'trayTemplate.png');
  }
  return join(projectRoot, 'build', 'trayTemplate.png');
}

function createTrayImage() {
  for (const source of getTrayImagePreferenceOrder({ isPackaged })) {
    if (source === 'app-icon') {
      const appImage = nativeImage.createFromPath(getTrayAppIconPath()).resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
      if (!appImage.isEmpty()) {
        traceMain(`createTrayImage source=app-icon path=${getTrayAppIconPath()} ${describeNativeImage(appImage)}`);
        return appImage;
      }
      continue;
    }
    if (source === 'template-file') {
      const templatePath = getTrayTemplatePath();
      const templateImage = nativeImage.createFromPath(templatePath);
      if (!templateImage.isEmpty()) {
        const resized = templateImage.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
        resized.setTemplateImage(true);
        traceMain(`createTrayImage source=template path=${templatePath} ${describeNativeImage(resized)}`);
        return resized;
      }
      continue;
    }
    if (source === 'inline-template') {
      const inlineImage = createTrayTemplateImage();
      if (!inlineImage.isEmpty()) {
        traceMain(`createTrayImage source=inline ${describeNativeImage(inlineImage)}`);
        return inlineImage;
      }
      continue;
    }
    if (source === 'named-template') {
      const namedImage = createNamedTrayImage();
      if (!namedImage.isEmpty()) {
        traceMain(`createTrayImage source=named ${describeNativeImage(namedImage)}`);
        return namedImage;
      }
    }
  }
  const fallbackInline = createTrayTemplateImage();
  traceMain(`createTrayImage source=fallback-inline ${describeNativeImage(fallbackInline)}`);
  return fallbackInline;
}

function formatSaveFilename(date: Date): string {
  const yy = String(date.getFullYear()).slice(2);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${yy}${mm}${dd}_${hh}${min}.txt`;
}

function formatMeetingTranscriptFilename(date: Date) {
  const yy = String(date.getFullYear()).slice(2);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${yy}${mm}${dd}_${hh}${min}_meeting.md`;
}

function initSaveFile() {
  const settings = loadSettings();
  if (!settings.saveEnabled || !settings.saveDirectory) {
    saveFilePath = null;
    return;
  }
  if (!existsSync(settings.saveDirectory)) {
    mkdirSync(settings.saveDirectory, { recursive: true });
  }
  saveFilePath = join(settings.saveDirectory, formatSaveFilename(new Date()));
}

function initMeetingTranscriptFile() {
  const settings = loadSettings();
  if (!settings.meetingSaveTranscript || !settings.meetingTranscriptDirectory) {
    meetingTranscriptFilePath = null;
    return;
  }
  if (!existsSync(settings.meetingTranscriptDirectory)) {
    mkdirSync(settings.meetingTranscriptDirectory, { recursive: true });
  }
  meetingTranscriptFilePath = join(settings.meetingTranscriptDirectory, formatMeetingTranscriptFilename(new Date()));
  appendFileSync(meetingTranscriptFilePath, `# Meeting Transcript\n\nStarted: ${new Date().toISOString()}\n\n`, 'utf-8');
}

function appendCaption(event: SidecarEvent) {
  if (!saveFilePath || event.type !== 'final_caption' || event.mode !== 'subtitle') {
    return;
  }
  const settings = loadSettings();
  const translationEnabled = settings.translateModel !== 'disabled'
    && (settings.sourceLang === 'auto' || settings.targetLang !== settings.sourceLang);
  // When translation is enabled, wait for the second emit that carries
  // translatedText — skip the first emit (sourceText only) to avoid
  // duplicate English lines in the saved file.
  if (translationEnabled && !event.translatedText) {
    return;
  }
  let line = event.sourceText;
  if (event.translatedText) {
    line += `\n${event.translatedText}`;
  }
  appendFileSync(saveFilePath, line + '\n\n', 'utf-8');
}

function formatTimeLabel(timestampMs: number) {
  return new Date(timestampMs).toLocaleTimeString('zh-TW', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function appendMeetingCaption(event: SidecarEvent) {
  if (!meetingTranscriptFilePath || event.type !== 'meeting_caption' || event.mode !== 'meeting') {
    return;
  }
  const settings = loadSettings();
  const label = event.speakerKind === 'verified-local'
    ? settings.meetingMicrophoneLabel || event.speakerLabel || '我方'
    : event.source === 'microphone'
      ? settings.meetingMicrophoneLabel
      : settings.meetingSystemLabel;
  const startedAt = formatTimeLabel(event.tsStartMs);
  const endedAt = formatTimeLabel(event.tsEndMs);

  if (event.translatedText) {
    // Second emission: translation arrived — append translation only.
    appendFileSync(meetingTranscriptFilePath, `> [${startedAt}] ${event.translatedText}\n\n`, 'utf-8');
  } else {
    // First emission: always save the original text immediately.
    const block = `## [${startedAt} - ${endedAt}] ${label}\n\n${event.text}`;
    appendFileSync(meetingTranscriptFilePath, block + '\n\n', 'utf-8');
  }
}

function getLatestMeetingTranscriptPath() {
  const settings = loadSettings();
  const baseDir = settings.meetingTranscriptDirectory;
  if (!baseDir || !existsSync(baseDir)) {
    return null;
  }
  const candidates = readdirSync(baseDir)
    .filter((entry) => entry.endsWith('_meeting.md'))
    .map((entry) => {
      const path = join(baseDir, entry);
      return {
        path,
        mtimeMs: statSync(path).mtimeMs,
      };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  return candidates[0]?.path ?? null;
}

function buildMeetingNotesPrompt(transcript: string, request: MeetingNotesRequest) {
  return [
    'You are a deterministic meeting notes generator.',
    `Target language: ${request.targetLang}.`,
    'Return a minified JSON object with this exact shape:',
    '{"summary":"string","decisions":["string"],"actionItems":["string"],"risks":["string"]}',
    'Rules:',
    '1. Base everything strictly on the transcript.',
    '2. Do not invent owners, dates, or decisions that are not supported by the transcript.',
    `3. ${request.includeActionItems ? 'Include concrete action items when present.' : 'Leave actionItems empty.'}`,
    `4. ${request.includeRisks ? 'Include open risks or unresolved questions when present.' : 'Leave risks empty.'}`,
    `5. ${request.includeSpeakerNames ? 'Preserve speaker labels when they help clarity.' : 'Do not emphasize speaker labels.'}`,
    '6. Keep the summary concise but useful.',
    'Additional instructions:',
    request.promptTemplate.trim() || 'Summarize the meeting into an executive summary with decisions and follow-ups.',
    'Transcript:',
    transcript.trim(),
  ].join('\n');
}

async function runMeetingCopilotInsights(request: MeetingCopilotInsightsRequest): Promise<MeetingCopilotInsightsResult> {
  return generateNativeMeetingInsights(request,
    nativeRequest => runAppleIntelligence(getAppleIntelligencePath(), nativeRequest, 20_000));
}

function retranscribeCommand(): RetranscribeCommand {
  // The same environment the live sidecar gets: without the model directory a packaged build cannot find its models.
  const env: Record<string, string> = { PYTHONUNBUFFERED: '1', BICAPTION_MODEL_DIR: getModelDir() };
  const cwd = getSpawnCwd();
  // The offline pass converts to Traditional Chinese under the same language settings as a live meeting.
  const { meetingSourceLang, meetingTargetLang } = loadSettings();
  const { teaAsr, breezeGguf } = modelDownloader.checkStatus();
  const engine = pickRetranscribeEngine({ teaAsr, breezeGguf });
  if (!engine) throw new Error(RETRANSCRIBE_NEEDS_MODEL);
  const languages = ['--source-lang', meetingSourceLang, '--target-lang', meetingTargetLang, '--engine', engine];
  if (isPackaged) return { command: join(process.resourcesPath!, 'sidecar', 'bicaption-sidecar'), args: languages, env, cwd, engine, sourceLang: meetingSourceLang };
  const venvPython = join(projectRoot, '.venv', 'bin', 'python');
  const experimental = join(app.getPath('home'), 'sandbox', 'asr-bench', 'pp');
  // The dev venv does not carry transcribe-cpp (the packaged sidecar bundles it); the sandbox copy stands in when present.
  return {
    command: '/usr/bin/arch',
    args: ['-arm64', existsSync(venvPython) ? venvPython : 'python3', join(projectRoot, 'python', 'sidecar.py'), ...languages],
    env: { ...env, ...(existsSync(experimental) ? { PYTHONPATH: experimental } : {}) },
    cwd,
    engine,
    sourceLang: meetingSourceLang,
  };
}

async function runMeetingRetranscribe(requestedPath?: string): Promise<MeetingRetranscribeResult> {
  if (activeSessionMode || finalizingDictationSessionId) throw new Error('錄音進行中，等這一場結束後再重轉（兩者共用運算資源）。');
  if (isRetranscribing()) throw new Error('已有一份重轉進行中。');
  const transcriptPath = requestedPath && requestedPath.endsWith('_meeting.md') && existsSync(requestedPath) ? requestedPath : getLatestMeetingTranscriptPath();
  if (!transcriptPath) throw new Error('找不到會議逐字稿。請先開啟「儲存逐字稿」並完成一場會議。');
  return retranscribeMeeting(transcriptPath, retranscribeCommand(), fraction => sendToWindows('meeting:retranscribe-progress', fraction));
}

let appleContextSize: number | null = null;
/** Parts of the running meeting summarised ahead of time (settings.meetingLiveNotes); reused by the final notes. */
const notesPartCache: CachedPart[] = [];
let notesBusy = false;

async function notesRun() {
  const helper = getAppleIntelligencePath();
  if (appleContextSize === null) {
    const status = await runAppleIntelligence(helper, undefined, 10_000);
    // Only a real answer is remembered; a failed status must not pin the small fallback for the whole run.
    if (status.status === 'available' && status.contextSize) appleContextSize = status.contextSize;
  }
  return {
    contextSize: appleContextSize ?? FALLBACK_CONTEXT,
    cache: notesPartCache,
    generate: (nativeRequest: Parameters<typeof runAppleIntelligence>[1]) => runAppleIntelligence(helper, nativeRequest, NOTES_CALL_TIMEOUT_MS),
  };
}

async function runMeetingFullNotes(request: MeetingFullNotesRequest): Promise<MeetingFullNotesResult> {
  if (notesBusy) throw new Error('會議記錄正在整理中，請稍候。');
  notesBusy = true;
  try { return await generateMeetingNotes(request, await notesRun()); } finally { notesBusy = false; }
}

/** One part at a time, and never while the notes themselves are being written: the meeting's own work comes first. */
async function warmMeetingNotes(request: MeetingFullNotesRequest): Promise<number> {
  if (notesBusy || !loadSettings().meetingLiveNotes) return 0;
  notesBusy = true;
  try { return await warmNotesParts(request.transcriptText ?? '', request.targetLang, await notesRun(), 1); } catch { return 0; } finally { notesBusy = false; }
}

function formatMeetingNotesMarkdown(result: MeetingNotesResult) {
  const sections = [
    '# Meeting Notes',
    '',
    '## Summary',
    result.summary || 'No summary generated.',
    '',
    '## Decisions',
    ...(result.decisions.length > 0 ? result.decisions.map((item) => `- ${item}`) : ['- None']),
    '',
    '## Action Items',
    ...(result.actionItems.length > 0 ? result.actionItems.map((item) => `- ${item}`) : ['- None']),
    '',
    '## Risks',
    ...(result.risks.length > 0 ? result.risks.map((item) => `- ${item}`) : ['- None']),
    '',
  ];
  return sections.join('\n');
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildMeetingReportHtml(title: string, transcript: string, notes: MeetingNotesResult | null) {
  const transcriptBlocks = transcript
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<article class="transcript-block"><pre>${escapeHtml(block)}</pre></article>`)
    .join('\n');

  const renderList = (items: string[]) => (
    items.length > 0
      ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
      : '<p class="muted">None</p>'
  );

  const notesSection = notes ? `
    <section class="card">
      <h2>Summary</h2>
      <p>${escapeHtml(notes.summary || 'No summary generated.')}</p>
      <h3>Decisions</h3>
      ${renderList(notes.decisions)}
      <h3>Action Items</h3>
      ${renderList(notes.actionItems)}
      <h3>Risks</h3>
      ${renderList(notes.risks)}
    </section>
  ` : `
    <section class="card">
      <h2>Summary</h2>
      <p class="muted">No meeting notes were generated.</p>
    </section>
  `;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      :root { color-scheme: light; }
      body { margin: 0; font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f5f1e8; color: #1f1d1a; }
      main { max-width: 980px; margin: 0 auto; padding: 40px 24px 80px; }
      h1, h2, h3 { margin: 0 0 12px; }
      .hero { margin-bottom: 24px; padding: 28px; border-radius: 24px; background: linear-gradient(135deg, #fff9ef, #efe1c6); border: 1px solid #d8c8a7; }
      .grid { display: grid; gap: 20px; }
      .card { padding: 24px; border-radius: 20px; background: rgba(255,255,255,0.8); border: 1px solid #d8c8a7; box-shadow: 0 10px 30px rgba(78, 57, 24, 0.08); }
      .muted { color: #6b6256; }
      pre { margin: 0; white-space: pre-wrap; word-break: break-word; font: inherit; }
      ul { margin: 0; padding-left: 20px; }
      .transcript-list { display: grid; gap: 12px; }
      .transcript-block { padding: 16px; border-radius: 14px; background: #fffdf8; border: 1px solid #e4d7bd; }
    </style>
  </head>
  <body>
    <main>
      <section class="hero">
        <h1>${escapeHtml(title)}</h1>
        <p class="muted">Exported from BiCaption meeting mode.</p>
      </section>
      <div class="grid">
        ${notesSection}
        <section class="card">
          <h2>Transcript</h2>
          <div class="transcript-list">
            ${transcriptBlocks || '<p class="muted">No transcript available.</p>'}
          </div>
        </section>
      </div>
    </main>
  </body>
</html>`;
}

function runMeetingNotesGeneration(request: MeetingNotesRequest): MeetingNotesResult {
  const transcriptPath = meetingTranscriptFilePath ?? getLatestMeetingTranscriptPath();
  const transcript = (request.transcriptText ?? '').trim() || (
    transcriptPath && existsSync(transcriptPath) ? readFileSync(transcriptPath, 'utf-8').trim() : ''
  );
  if (!transcript) {
    throw new Error('No meeting transcript is available yet.');
  }

  const prompt = buildMeetingNotesPrompt(transcript, request);
  const localLlmScript = isPackaged
    ? join(process.resourcesPath!, 'sidecar', '_internal', 'local-llm-rewrite.py')
    : join(projectRoot, 'python', 'local-llm-rewrite.py');
  if (!existsSync(localLlmScript)) {
    throw new Error('Meeting notes generator script is unavailable.');
  }

  const venvPython = join(projectRoot, '.venv', 'bin', 'python');
  const pythonBin = existsSync(venvPython) ? venvPython : 'python3';
  const sidecarBin = isPackaged ? join(process.resourcesPath!, 'sidecar', 'bicaption-sidecar') : null;
  const command = isPackaged ? sidecarBin! : '/usr/bin/arch';
  const args = isPackaged ? ['--run-script', localLlmScript] : ['-arm64', pythonBin, localLlmScript];
  const settings = loadSettings();
  const rawOutput = execFileSync(command, args, {
    cwd: getSpawnCwd(),
    encoding: 'utf-8',
    input: JSON.stringify({
      prompt,
      model: settings.dictationLocalLlmModel,
      runner: settings.dictationLocalLlmRunner,
    }),
  }).trim();

  let payloadText = '';
  try {
    const wrapped = JSON.parse(rawOutput) as { text?: string };
    payloadText = String(wrapped.text ?? '').trim();
  } catch {
    payloadText = rawOutput;
  }

  let result: MeetingNotesResult;
  try {
    const parsed = JSON.parse(payloadText) as Partial<MeetingNotesResult>;
    result = {
      summary: String(parsed.summary ?? '').trim(),
      decisions: Array.isArray(parsed.decisions) ? parsed.decisions.map((item) => String(item).trim()).filter(Boolean) : [],
      actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems.map((item) => String(item).trim()).filter(Boolean) : [],
      risks: Array.isArray(parsed.risks) ? parsed.risks.map((item) => String(item).trim()).filter(Boolean) : [],
      rawPrompt: prompt,
    };
  } catch {
    result = {
      summary: payloadText || 'No summary generated.',
      decisions: [],
      actionItems: [],
      risks: [],
      rawPrompt: prompt,
    };
  }

  const notesBasePath = transcriptPath && existsSync(transcriptPath)
    ? transcriptPath
    : join(loadSettings().meetingTranscriptDirectory || getSpawnCwd(), 'latest_meeting.md');
  const notesPath = join(dirname(notesBasePath), `${basename(notesBasePath, extname(notesBasePath))}-notes.md`);
  writeFileSync(notesPath, formatMeetingNotesMarkdown(result), 'utf-8');
  return result;
}

function runMeetingReportExport(request: MeetingReportRequest): MeetingReportResult {
  const transcriptPath = meetingTranscriptFilePath ?? getLatestMeetingTranscriptPath();
  const transcript = (request.transcriptText ?? '').trim() || (
    transcriptPath && existsSync(transcriptPath) ? readFileSync(transcriptPath, 'utf-8').trim() : ''
  );
  if (!transcript) {
    throw new Error('No meeting transcript is available yet.');
  }

  const title = request.title?.trim() || `Meeting Report ${new Date().toLocaleString('sv-SE').replace(' ', '_').replaceAll(':', '-')}`;
  const notes = request.notes ?? null;
  const reportBasePath = transcriptPath && existsSync(transcriptPath)
    ? transcriptPath
    : join(loadSettings().meetingTranscriptDirectory || getSpawnCwd(), 'latest_meeting.md');
  const reportPath = join(dirname(reportBasePath), `${basename(reportBasePath, extname(reportBasePath))}-report.html`);
  writeFileSync(reportPath, buildMeetingReportHtml(title, transcript, notes), 'utf-8');
  return { path: reportPath };
}

function sendToWindows(channel: string, payload: unknown) {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send(channel, payload);
  }
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send(channel, payload);
  }
}

function setOverlayMode(mode: 'hidden' | 'subtitle' | 'meeting' | 'dictation' | 'preview') {
  if (overlayMode === mode) {
    return;
  }
  overlayMode = mode;
  overlayWindow?.setFocusable(mode !== 'dictation');
  sendToWindows('overlay:mode', { mode });
}

function isSubtitleSizedBounds(bounds: OverlayBounds | Electron.Rectangle) {
  return bounds.width >= MIN_SUBTITLE_OVERLAY_WIDTH && bounds.height >= MIN_SUBTITLE_OVERLAY_HEIGHT;
}

function getDefaultSubtitleOverlayBounds() {
  const primary = screen.getPrimaryDisplay();
  const settings = loadSettings();
  const width = Math.max(MIN_SUBTITLE_OVERLAY_WIDTH, settings.overlayWidth || DEFAULT_SUBTITLE_OVERLAY_WIDTH);
  const height = Math.max(MIN_SUBTITLE_OVERLAY_HEIGHT, settings.overlayHeight || DEFAULT_SUBTITLE_OVERLAY_HEIGHT);
  const defaultX = Math.round((primary.workArea.width - width) / 2);
  const defaultY = primary.workArea.height - height - 40;
  const hasStoredPosition = Number.isFinite(settings.overlayX)
    && Number.isFinite(settings.overlayY)
    && !(settings.overlayX === 0 && settings.overlayY === 0);
  return {
    x: hasStoredPosition ? settings.overlayX : defaultX,
    y: hasStoredPosition ? settings.overlayY : defaultY,
    width,
    height,
  } satisfies OverlayBounds;
}

function getSubtitleOverlayBounds() {
  if (subtitleOverlayBoundsCache && isSubtitleSizedBounds(subtitleOverlayBoundsCache)) {
    return subtitleOverlayBoundsCache;
  }
  return getDefaultSubtitleOverlayBounds();
}

function getDictationTargetDisplay() {
  const target = dictationOverlayTarget ?? pendingDictationPasteTarget;
  if (target?.inputBounds) return screen.getDisplayNearestPoint({ x: Math.round(target.inputBounds.x + target.inputBounds.width / 2), y: Math.round(target.inputBounds.y + target.inputBounds.height / 2) });
  if (
    target
    && target.windowX !== null
    && target.windowY !== null
    && target.windowWidth !== null
    && target.windowHeight !== null
  ) {
    return screen.getDisplayMatching({
      x: target.windowX,
      y: target.windowY,
      width: Math.max(1, target.windowWidth),
      height: Math.max(1, target.windowHeight),
    });
  }
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

function getDefaultDictationOverlayBounds(targetDisplay = getDictationTargetDisplay()) {
  const workArea = targetDisplay.workArea;
  const x = Math.round(workArea.x + (workArea.width - DICTATION_OVERLAY_WIDTH) / 2);
  const y = Math.round(workArea.y + workArea.height - DICTATION_OVERLAY_SIZE - 128);
  return {
    x,
    y,
    width: DICTATION_OVERLAY_WIDTH,
    height: DICTATION_OVERLAY_SIZE,
  } satisfies OverlayBounds;
}

function withDictationPreviewRoom(bounds: OverlayBounds): OverlayBounds {
  if (!dictationPreviewShown) return bounds;
  return {
    x: bounds.x - Math.round((DICTATION_PREVIEW_OVERLAY_WIDTH - bounds.width) / 2),
    y: bounds.y + bounds.height - DICTATION_PREVIEW_OVERLAY_HEIGHT,
    width: DICTATION_PREVIEW_OVERLAY_WIDTH,
    height: DICTATION_PREVIEW_OVERLAY_HEIGHT,
  };
}

function getDictationOverlayBounds() {
  return getDefaultDictationOverlayBounds(getDictationTargetDisplay());
}

function restoreSubtitleOverlayBounds() {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    return;
  }
  const nextBounds = getSubtitleOverlayBounds();
  subtitleOverlayBoundsCache = nextBounds;
  overlayWindow.setBounds(nextBounds);
}

async function handleDictationFinal(event: SidecarEvent) {
  if (event.type !== 'dictation_final') {
    return;
  }
  if (deliveredDictationFinalSessions.has(event.sessionId)) {
    traceMain(`dictation final ignored because session=${event.sessionId} was already delivered`);
    return;
  }
  deliveredDictationFinalSessions.add(event.sessionId);
  if (deliveredDictationFinalSessions.size > 50) {
    deliveredDictationFinalSessions.delete(deliveredDictationFinalSessions.values().next().value as string);
  }
  traceMainVerbose(`dictation_final session=${event.sessionId} literal=${event.literalTranscript.length} final=${event.finalText.length}`);
  const isCancelled = () => cancelledDictationSessions.has(event.sessionId);
  const settings = loadSettings();
  const pasteTarget = pendingDictationPasteTarget;
  const polishingStarted = Date.now();
  const recognised = event.finalText || event.literalTranscript;
  const polishing = settings.dictationAppleIntelligenceEnabled;
  if (polishing) {
    sendToWindows('sidecar:event', {type: 'dictation_state', mode: 'dictation', sessionId: event.sessionId,
      state: 'processing', detail: 'Apple 智慧潤飾中'} satisfies SidecarEvent);
  }
  const polished = polishing ? await polishWithinLimits(recognised, {
    enabled: true,
    language: settings.dictationSourceLang,
    style: settings.dictationOutputStyle,
    glossary: settings.dictationProperNounCorrectionEnabled ? settings.dictationPersonalGlossary : '',
    maxExpansionRatio: settings.dictationMaxRewriteExpansionRatio,
  }, (request, timeoutMs) => runAppleIntelligence(getAppleIntelligencePath(), request, timeoutMs)) : null;
  if (polished) {
    traceMain(`dictation apple_intelligence result=${polished.fallbackReason ?? 'ok'} latencyMs=${Date.now() - polishingStarted}`);
    event = { ...event, finalText: polished.text,
      rewriteBackend: polished.fallbackReason ? event.rewriteBackend : 'apple-intelligence',
      rewriteApplied: event.rewriteApplied || polished.applied,
      fallbackReason: polished.fallbackReason,
      latencyMs: event.latencyMs + Date.now() - polishingStarted };
  }
  // Not polished (off, or the polish gave the text back): local punctuation and numbers instead.
  if (!polished || (polished.fallbackReason && polished.text === recognised)) {
    // Without the Apple polish nothing else marks questions, and the sidecar rules cannot tell them from statements.
    const marked = applyQuestionMarks(event.localText ?? recognised);
    if (marked !== recognised) event = { ...event, finalText: marked };
  }
  if (isCancelled()) return;
  // The polish above can take a while; a newer session may have started meanwhile. Its paste target and hotkey
  // state are not ours, so a result from an earlier session is only copied.
  const sessionIsStale = Boolean(activeSessionId) && event.sessionId !== activeSessionId;
  appendDictationLearningRecord(
    getDictationLearningHistoryPath(),
    event as DictationFinalEvent,
    settings.dictationSourceLang,
  );
  rebuildTrayMenu();
  // Tell the overlay the text is ready now, not after the paste: from here until the output status arrives the user
  // is waiting on the paste, which is the real 'outputting' stage.
  sendToWindows('sidecar:event', event);
  const outputAction = settings.dictationOutputAction;
  const outputText = event.finalText || event.literalTranscript;
  dictationResultNeedsReading = !outputText.trim();
  if (outputText.trim()) {
    const result = await deliverDictationOutput({
      clipboard,
      checkPasteAllowed: () => checkPasteAllowed(pasteTarget),
      sendPasteShortcut,
      describeFallback: (reason) => reason === 'stale_session'
        ? Promise.resolve('Late result from an earlier dictation, kept clipboard copy.')
        : reason === 'accessibility_denied'
          ? Promise.resolve('Accessibility permission missing, kept clipboard copy.')
          : getPasteFallbackDetail(),
      sleep,
      trace: traceMain,
    }, outputAction, outputText, { stale: sessionIsStale, isCancelled });
    if (result.status === 'cancelled' || isCancelled()) return;
    sendToWindows('dictation:output-status', {
      type: 'dictation_output_status',
      action: outputAction,
      status: result.status,
      detail: result.detail,
    } satisfies DictationOutputStatusEvent);
    dictationResultNeedsReading = result.status === 'fallback';
  }
  if (sessionIsStale) {
    // A newer dictation owns the paste target, hotkey state and active session; leave them alone.
    return;
  }
  pendingDictationPasteTarget = null;
  clearActiveSession(event.sessionId);
  dictationHotkeyPressed = false;
  pendingDictationStop = false;
}

function runAppleScript(lines: string[]) {
  return new Promise<string>((resolve, reject) => {
    const args = lines.flatMap((line) => ['-e', line]);
    execFile('osascript', args, {
      cwd: getSpawnCwd(),
      encoding: 'utf-8',
    }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

/** `input` also asks where the focused text field is; only the overlay placement uses that, and it costs ~0.2 s. */
async function getFrontmostFocusSnapshot({ input = true } = {}): Promise<FocusSnapshot | null> {
  const nativeWindowTask = readNativeFocusWindow();
  try {
    const output = (await runAppleScript([
      'tell application "System Events"',
      'set frontApp to first application process whose frontmost is true',
      'set appName to name of frontApp',
      'set windowTitle to ""',
      'set windowX to ""',
      'set windowY to ""',
      'set windowWidth to ""',
      'set windowHeight to ""',
      'set inputX to ""', 'set inputY to ""', 'set inputWidth to ""', 'set inputHeight to ""',
      'set focusWindow to front window of frontApp',
      'try',
      'set focusWindow to value of attribute "AXFocusedWindow" of frontApp',
      'end try',
      'try',
      'set windowTitle to name of focusWindow',
      'end try',
      'try',
      'set {windowX, windowY} to position of focusWindow',
      'end try',
      'try',
      'set {windowWidth, windowHeight} to size of focusWindow',
      'end try',
      ...(input ? [
      'try',
      'set inputElement to value of attribute "AXFocusedUIElement" of frontApp',
      'set inputRole to value of attribute "AXRole" of inputElement',
      'if inputRole is in {"AXTextArea", "AXTextField", "AXComboBox"} then',
      'set {inputX, inputY} to position of inputElement',
      'set {inputWidth, inputHeight} to size of inputElement',
      'end if',
      'end try',
      ] : []),
      'return appName & linefeed & windowTitle & linefeed & windowX & linefeed & windowY & linefeed & windowWidth & linefeed & windowHeight & linefeed & inputX & linefeed & inputY & linefeed & inputWidth & linefeed & inputHeight & linefeed & unix id of frontApp',
      'end tell',
    ])).trimEnd();
    const [appName, windowTitle, windowX, windowY, windowWidth, windowHeight, inputX, inputY, inputWidth, inputHeight, processId] = output.split('\n');
    if (!appName) {
      return null;
    }
    const parseCoordinate = (value: string | undefined) => {
      if (!value) {
        return null;
      }
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const inputCoordinates = [inputX, inputY, inputWidth, inputHeight].map(parseCoordinate);
    let inputBounds = inputCoordinates.every(value => value !== null)
      ? { x: inputCoordinates[0]!, y: inputCoordinates[1]!, width: inputCoordinates[2]!, height: inputCoordinates[3]! } : null;
    const native = await nativeWindowTask;
    if (native && native.pid !== Number(processId)) return null;
    if (native) inputBounds = resolveNativeFocusGeometry(native.bounds, inputBounds).input;
    return {
      inputBounds,
      appName,
      windowTitle: windowTitle || null,
      windowX: native?.bounds.x ?? parseCoordinate(windowX),
      windowY: native?.bounds.y ?? parseCoordinate(windowY),
      windowWidth: native?.bounds.width ?? parseCoordinate(windowWidth),
      windowHeight: native?.bounds.height ?? parseCoordinate(windowHeight),
    };
  } catch {
    return null;
  }
}

function focusSnapshotsMatch(expected: FocusSnapshot, current: FocusSnapshot) {
  if (current.appName !== expected.appName) {
    return false;
  }
  if (
    expected.windowTitle
    && current.windowTitle
    && current.windowTitle !== expected.windowTitle
  ) {
    return false;
  }
  const hasExpectedGeometry = [
    expected.windowX,
    expected.windowY,
    expected.windowWidth,
    expected.windowHeight,
  ].every((value) => value !== null);
  const hasCurrentGeometry = [
    current.windowX,
    current.windowY,
    current.windowWidth,
    current.windowHeight,
  ].every((value) => value !== null);
  if (hasExpectedGeometry && hasCurrentGeometry) {
    const xDiff = Math.abs((current.windowX ?? 0) - (expected.windowX ?? 0));
    const yDiff = Math.abs((current.windowY ?? 0) - (expected.windowY ?? 0));
    const widthDiff = Math.abs((current.windowWidth ?? 0) - (expected.windowWidth ?? 0));
    const heightDiff = Math.abs((current.windowHeight ?? 0) - (expected.windowHeight ?? 0));
    if (xDiff > 24 || yDiff > 24 || widthDiff > 48 || heightDiff > 48) {
      return false;
    }
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFrontmostFocusSnapshotWithRetry(attempts = 3, delayMs = 80, options?: { input: boolean }): Promise<FocusSnapshot | null> {
  for (let index = 0; index < attempts; index += 1) {
    const snapshot = await getFrontmostFocusSnapshot(options);
    if (snapshot?.appName) {
      return snapshot;
    }
    if (index < attempts - 1) {
      await sleep(delayMs);
    }
  }
  return null;
}

async function getPasteFallbackDetail() {
  if (!pendingDictationPasteTarget) {
    return 'Paste unavailable, kept clipboard copy.';
  }
  const currentFocus = await getFrontmostFocusSnapshot();
  if (currentFocus && currentFocus.appName !== pendingDictationPasteTarget.appName) {
    return `Focus changed from ${pendingDictationPasteTarget.appName} to ${currentFocus.appName}, kept clipboard copy.`;
  }
  if (
    currentFocus
    && pendingDictationPasteTarget.windowTitle
    && currentFocus.windowTitle
    && currentFocus.windowTitle !== pendingDictationPasteTarget.windowTitle
  ) {
    return `Window changed from ${pendingDictationPasteTarget.windowTitle} to ${currentFocus.windowTitle}, kept clipboard copy.`;
  }
  if (currentFocus && !focusSnapshotsMatch(pendingDictationPasteTarget, currentFocus)) {
    return 'Focused window moved or changed on another screen, kept clipboard copy.';
  }
  return 'Paste unavailable, kept clipboard copy.';
}

async function checkPasteAllowed(expectedTarget: FocusSnapshot | null): Promise<{ ok: true } | { ok: false; reason: PasteBlockReason }> {
  const accessibility = checkAccessibilityPermission();
  if (!accessibility.trusted) {
    return { ok: false, reason: 'accessibility_denied' };
  }
  if (expectedTarget) {
    const started = Date.now();
    let currentFocus = await getFrontmostFocusSnapshotWithRetry(3, 80, { input: false });
    if (!currentFocus || !focusSnapshotsMatch(expectedTarget, currentFocus)) {
      await sleep(120);
      currentFocus = await getFrontmostFocusSnapshotWithRetry(2, 60, { input: false });
    }
    traceMain(`dictation paste_check ms=${Date.now() - started}`);
    if (!currentFocus || !focusSnapshotsMatch(expectedTarget, currentFocus)) {
      return { ok: false, reason: currentFocus ? 'target_changed' : 'focus_unavailable' };
    }
  }
  return { ok: true };
}

async function sendPasteShortcut() {
  const started = Date.now();
  try {
    await runAppleScript([
      'tell application "System Events" to key code 9 using command down',
    ]);
    traceMain(`dictation paste_send ms=${Date.now() - started}`);
    return true;
  } catch (error) {
    const code = error instanceof Error ? error.message.match(/\((-?\d+)\)/)?.[1] ?? 'unknown' : 'unknown';
    traceMain(`dictation paste_failed applescript_code=${code}`);
    return false;
  }
}

function buildSessionConfig(settings: AppSettings, mode: SessionMode): CaptionConfig {
  const isDictation = mode === 'dictation';
  const isMeeting = mode === 'meeting';
  const subtitleTranslateModel = settings.translateModel;
  const meetingPrimaryDeviceId = settings.meetingSourceMode === 'system-audio'
    ? settings.meetingSystemAudioDeviceId
    : settings.meetingMicDeviceId;
  const meetingSecondaryDeviceId = settings.meetingSourceMode === 'dual'
    ? settings.meetingSystemAudioDeviceId
    : '';
  return {
    mode,
    sessionId: randomUUID(),
    deviceId: isMeeting ? meetingPrimaryDeviceId : isDictation ? settings.dictationDeviceId : settings.subtitleDeviceId,
    outputDeviceId: isMeeting ? meetingSecondaryDeviceId : isDictation ? '' : settings.outputDeviceId,
    sourceLang: isMeeting ? settings.meetingSourceLang : isDictation ? settings.dictationSourceLang : settings.sourceLang,
    targetLang: isMeeting ? settings.meetingTargetLang : settings.targetLang,
    sttModel: isMeeting ? settings.meetingSttModel : isDictation ? settings.dictationSttModel : settings.sttModel,
    translateModel: isMeeting ? settings.meetingTranslateModel : isDictation ? settings.translateModel : subtitleTranslateModel,
    chunkMs: isDictation ? settings.dictationChunkMs : settings.subtitleChunkMs,
    partialStableMs: isMeeting ? settings.meetingPartialStableMs : isDictation ? settings.dictationEndpointMs : settings.subtitlePartialStableMs,
    beamSize: settings.beamSize,
    bestOf: settings.bestOf,
    vadFilter: settings.vadFilter,
    conditionOnPrev: settings.conditionOnPrev,
    dictationRewriteMode: isDictation ? (settings.dictationAppleIntelligenceEnabled ? 'rules' : settings.dictationRewriteMode) : undefined,
    dictationCloudEnhancementEnabled: isDictation ? settings.dictationCloudEnhancementEnabled : undefined,
    dictationOutputStyle: isDictation ? settings.dictationOutputStyle : undefined,
    ...buildDictationVocabularyFields(settings, mode),
    dictationVocabularyContext: isDictation ? settings.dictationVocabularyContext : undefined,
    dictationProperNounCorrectionEnabled: isDictation ? settings.dictationProperNounCorrectionEnabled : undefined,
    dictationPersonalGlossary: isDictation ? settings.dictationPersonalGlossary : undefined,
    dictationCloudApiKey: isDictation ? settings.dictationCloudApiKey : undefined,
    dictationCloudModel: isDictation ? settings.dictationCloudModel : undefined,
    dictationCloudLlmPrompt: isDictation ? settings.dictationCloudLlmPrompt : undefined,
    dictationMaxRewriteExpansionRatio: isDictation ? settings.dictationMaxRewriteExpansionRatio : undefined,
    dictationLocalLlmModel: isDictation ? settings.dictationLocalLlmModel : undefined,
    dictationLocalLlmRunner: isDictation ? settings.dictationLocalLlmRunner : undefined,
    dictationLocalLlmPrompt: isDictation ? settings.dictationLocalLlmPrompt : undefined,
    meetingSourceMode: isMeeting ? settings.meetingSourceMode : undefined,
    meetingSpeakerLabelsEnabled: isMeeting ? settings.meetingSpeakerLabelsEnabled : undefined,
    meetingMicrophoneLabel: isMeeting ? settings.meetingMicrophoneLabel : undefined,
    meetingSystemLabel: isMeeting ? settings.meetingSystemLabel : undefined,
    meetingNotesPrompt: isMeeting ? settings.meetingNotesPrompt : undefined,
    meetingSaveTranscript: isMeeting ? settings.meetingSaveTranscript : undefined,
    meetingDictionaryText: isMeeting ? buildMeetingDictionaryField(settings) : undefined,
    meetingDiarizationEnabled: isMeeting ? settings.meetingDiarizationEnabled : undefined,
    meetingDiarizationThreshold: isMeeting ? settings.meetingDiarizationThreshold : undefined,
    meetingExpectedSpeakers: isMeeting ? settings.meetingExpectedSpeakers : undefined,
    meetingTranscriptDirectory: isMeeting ? settings.meetingTranscriptDirectory : undefined,
  };
}

function runMeetingLocalSpeakerEnrollment(request: MeetingEnrollSpeakerRequest): MeetingEnrollSpeakerResult {
  const { command: sidecarCmd, args: sidecarArgs } = getSidecarCommand();
  const output = execFileSync(sidecarCmd, [
    ...sidecarArgs,
    '--enroll-speaker',
    '--device-id',
    request.deviceId,
    '--duration-sec',
    String(request.durationSec ?? 8),
  ], {
    cwd: getSpawnCwd(),
    encoding: 'utf-8',
  }).trim();
  const parsed = JSON.parse(output) as Partial<MeetingEnrollSpeakerResult>;
  if (!parsed.profileId || !parsed.fingerprint) {
    throw new Error('Speaker enrollment returned an invalid result.');
  }
  return {
    profileId: String(parsed.profileId),
    fingerprint: String(parsed.fingerprint),
    sampleDurationMs: Number(parsed.sampleDurationMs ?? 0),
    enrolledAtMs: Number(parsed.enrolledAtMs ?? Date.now()),
    speechRatio: parsed.speechRatio == null ? undefined : Number(parsed.speechRatio),
    qualityScore: parsed.qualityScore == null ? undefined : Number(parsed.qualityScore),
  };
}

/** The speaker model path for a meeting, only when the feature is on and the file has been downloaded. */
function resolveMeetingSpeakerModelPath(config: CaptionConfig) {
  if (config.mode !== 'meeting' || !config.meetingDiarizationEnabled) return undefined;
  const path = join(getModelDir(), SPEAKER_MODEL_FILE);
  return existsSync(path) ? path : undefined;
}

async function prepareSession(config: CaptionConfig) {
  config.meetingSpeakerModelPath = resolveMeetingSpeakerModelPath(config);
  // A meeting starts with the caption window as the user chose in settings; closing it later keeps the meeting running.
  if (config.mode === 'subtitle') overlaySuppressed = false;
  else if (config.mode === 'meeting') {
    overlaySuppressed = !loadSettings().meetingOverlayEnabled;
    // Speaker numbers mean different people in a new meeting, so the names given to the last one are dropped.
    sendToWindows('settings:changed', saveSettings({ meetingSpeakerNames: {} } satisfies Partial<AppSettings>));
  }
  if (config.mode === 'subtitle') {
    setOverlayMode('subtitle');
    initSaveFile();
    meetingTranscriptFilePath = null;
  } else if (config.mode === 'meeting') {
    saveFilePath = null;
    initMeetingTranscriptFile();
  } else {
    saveFilePath = null;
    meetingTranscriptFilePath = null;
  }
  activeSessionMode = config.mode;
  activeSessionId = config.sessionId;

  // Start Electron-side system audio capture if SCK is selected (non-blocking).
  startSystemAudioCapture(config);
}

const SCK_DEVICE_ID = '__screencapturekit__';
// Bumped by every stop, so that a capture that becomes ready or fails late cannot touch what replaced it.
let sckGeneration = 0;

function startSystemAudioCapture(config: CaptionConfig): void {
  if (sckPipePath) stopSystemAudioCapture(); // a leftover would keep recording, and would block this capture
  if (config.outputDeviceId !== SCK_DEVICE_ID) return;

  // In packaged mode, skip Electron's desktopCapturer-based SCK capture entirely.
  // Electron's getDisplayMedia requires "Screen & System Audio Recording" permission,
  // but BiCaption only needs system audio. The sidecar's native fallback uses
  // apple-stt --audio-tap (via AppleSTTHelper.app) which already has the correct
  // "System Audio Recording Only" permission. By NOT setting config.sckPipePath,
  // the sidecar will automatically use the native fallback path.
  if (app.isPackaged) {
    traceMain('startSystemAudioCapture: packaged mode — delegating to sidecar native apple-stt --audio-tap');
    return;
  }

  // Dev mode: use Electron desktopCapturer via named pipe (inherits terminal TCC).
  // Create a named pipe for PCM data transfer to the sidecar.
  const pipePath = join(app.getPath('temp'), `bicaption-sck-${config.sessionId}`);
  try { unlinkSync(pipePath); } catch { /* ignore */ }
  execSync(`mkfifo "${pipePath}"`);
  sckPipePath = pipePath;
  config.sckPipePath = pipePath;
  config.sckSampleRate = SYSTEM_AUDIO_SAMPLE_RATE;

  traceMain(`startSystemAudioCapture pipe=${pipePath}`);

  const generation = sckGeneration;
  // Fire-and-forget: capture starts in background while sidecar also starts.
  // Sidecar opens pipe read end (blocks) → capture ready → opens write end → unblocks.
  systemAudioCapture.start((pcmBuffer) => {
    if (sckPipeFd !== null) {
      try { writeSync(sckPipeFd, pcmBuffer); } catch { /* pipe closed */ }
    }
  }).then((sampleRate) => {
    if (generation !== sckGeneration) return; // stopped while starting: the session failed or ended
    traceMain(`startSystemAudioCapture ready sampleRate=${sampleRate}`);
    // Open write end of pipe via callback-based fs.open (non-blocking via libuv).
    // This blocks in the libuv thread pool until sidecar opens the read end.
    if (sckPipePath) {
      fsOpenAsync(sckPipePath, 'w', (err, fd) => {
        if (err) {
          traceMain(`startSystemAudioCapture pipe open error: ${err}`);
          return;
        }
        if (generation !== sckGeneration) {
          closeSync(fd);
          return;
        }
        sckPipeFd = fd;
        traceMain(`startSystemAudioCapture pipe fd=${fd} opened`);
      });
    }
  }).catch((err) => {
    if (generation !== sckGeneration) return;
    traceMain(`startSystemAudioCapture failed: ${err}`);
    stopSystemAudioCapture();
  });
}

function stopSystemAudioCapture(): void {
  sckGeneration += 1;
  systemAudioCapture.stop();
  if (sckPipeFd !== null) {
    try { closeSync(sckPipeFd); } catch { /* ignore */ }
    sckPipeFd = null;
  }
  if (sckPipePath) {
    // Whoever is still blocked opening the pipe (our writer or the sidecar's reader) is let go before it disappears.
    try { closeSync(openSync(sckPipePath, fsConstants.O_RDWR | fsConstants.O_NONBLOCK)); } catch { /* ignore */ }
    try { unlinkSync(sckPipePath); } catch { /* ignore */ }
    sckPipePath = null;
  }
  traceMain('stopSystemAudioCapture done');
}

function clearActiveSession(sessionId?: string) {
  if (!sessionId || !activeSessionId || sessionId === activeSessionId) {
    traceMain(`clearActiveSession target=${sessionId ?? 'none'} active=${activeSessionId ?? 'none'}`);
    activeSessionMode = null;
    activeSessionId = null;
    pendingDictationStop = false;
    pendingDictationPasteTarget = null;
    // Every way a session ends passes here, including a failed start: nothing may keep capturing after it.
    if (sckPipePath) stopSystemAudioCapture();
  }
}

async function stopActiveSession() {
  if (!activeSessionMode) {
    traceMain('stopActiveSession skipped because activeSessionMode is null');
    return;
  }
  traceMain(`stopActiveSession mode=${activeSessionMode} session=${activeSessionId ?? 'none'}`);
  stopSystemAudioCapture();
  await bridge.stopSession();
  traceMain(`stopActiveSession resolved session=${activeSessionId ?? 'none'}`);
}

function runSessionTransition(task: () => Promise<void>) {
  if (sessionTransitionPromise) {
    return sessionTransitionPromise;
  }
  sessionTransitionPromise = (async () => {
    try {
      await task();
    } finally {
      sessionTransitionPromise = null;
    }
  })();
  return sessionTransitionPromise;
}

/** Runs a session change after the ones already in flight, instead of being dropped by runSessionTransition. */
async function runAfterSessionTransitions(task: () => Promise<void>) {
  while (sessionTransitionPromise) {
    await sessionTransitionPromise.catch(() => {});
  }
  await runSessionTransition(task);
}

/**
 * Throws away the current take (the X, or an accidental tap) at any stage: the overlay closes now, nothing of this
 * take is pasted or shown later, and the session it started is stopped as soon as it can be.
 */
async function abandonDictationTake() {
  const token = dictationStartToken;
  const sessionId = activeSessionMode === 'dictation' && activeDictationToken === token ? activeSessionId : null;
  const taken = stoppingDictationSessionId;
  for (const id of [sessionId, stoppingDictationSessionId, finalizingDictationSessionId]) {
    if (id) cancelledDictationSessions.add(id);
  }
  stoppingDictationSessionId = null;
  finalizingDictationSessionId = null;
  dictationCancelledToken = token;
  dictationStartToken += 1;
  clearDictationModifierOnlyStartTimeout();
  dictationHotkeyPressed = false;
  dictationOverlaySuppressed = true;
  dictationSnapshotPending = false;
  pendingDictationPasteTarget = null;
  pendingDictationStop = false;
  pendingDictationCancel = false;
  dictationPhysicalDownAtMs = null;
  dictationPhysicalUpAtMs = null;
  hideDictationOverlayNow();
  // The X must release the microphone even if the engine is stuck.
  if (sessionId || taken) bridge.hurryStop();
  if (!sessionId) return;
  await runAfterSessionTransitions(async () => {
    if (activeSessionId !== sessionId) return;
    await stopActiveSession();
    clearActiveSession(sessionId);
  });
}

/** Recording with no overlay to show for it, or after the take was thrown away. */
function isOrphanedDictation(sessionId: string) {
  if (activeSessionMode !== 'dictation' || activeSessionId !== sessionId) return false;
  if (cancelledDictationSessions.has(sessionId)) return true;
  // Until the paste target is known the overlay is deliberately not up yet. The app's own record of what the window
  // shows is used: the system can report a covered window as invisible.
  return !dictationSnapshotPending && overlayMode !== 'dictation';
}

/** A dictation nobody can see must not keep the microphone, and its text goes nowhere. */
function stopOrphanedDictation(sessionId: string) {
  if (!isOrphanedDictation(sessionId)) return false;
  if (!orphanedDictationSessions.has(sessionId)) {
    orphanedDictationSessions.add(sessionId);
    const wasThrownAway = cancelledDictationSessions.has(sessionId);
    cancelledDictationSessions.add(sessionId);
    traceMain(`dictation orphaned session=${sessionId}`);
    if (!wasThrownAway) { // the user did not ask for this, so say that what they said was not kept
      dictationHotkeyPressed = false;
      reportDictationNotStarted(sessionId);
    }
    bridge.hurryStop();
    void runAfterSessionTransitions(async () => {
      if (activeSessionId !== sessionId) return;
      await stopActiveSession();
      clearActiveSession(sessionId);
    });
  }
  return true;
}

/** True when a caption or meeting event comes from the session that is running now, not one already closed. */
function isCurrentCaptionSession(mode: 'subtitle' | 'meeting', sessionId: string) {
  return activeSessionMode === mode && sessionId === activeSessionId;
}

/** Only the running session may take the window over from a dictation; anything older must leave it alone. */
function mayHideCaptionWindow(mode: 'subtitle' | 'meeting', sessionId: string) {
  return overlayMode !== 'dictation' || isCurrentCaptionSession(mode, sessionId);
}

/** The session that just finished closing hid the overlay window; bring this take's overlay back. */
function restoreDictationOverlayAfterWait() {
  if (!dictationSnapshotPending && !dictationOverlaySuppressed) showDictationOverlay();
}

/** Says that this take was not recorded: the key was let go while an earlier session was still closing, or the
 *  safeguard above stopped it. */
function reportDictationNotStarted(sessionId: string = randomUUID()) {
  showDictationOverlay();
  sendToWindows('sidecar:event', {
    type: 'error',
    mode: 'dictation',
    sessionId,
    code: 'dictation_not_started',
    message: '沒錄到，請再按一次',
    recoverable: true,
  } satisfies SidecarEvent);
  hideDictationOverlaySoon(DICTATION_WARNING_VISIBLE_MS);
}

async function startDictationFromHotkey() {
  dictationOverlaySuppressed = false;
  dictationPreviewShown = false;
  // Speaking takes seconds; use that time to load the on-device polish model so releasing the key does not wait for it.
  if (loadSettings().dictationAppleIntelligenceEnabled) {
    void prewarmAppleIntelligence(getAppleIntelligencePath()).then(ok => traceMainVerbose(`dictation apple_intelligence prewarm=${ok}`));
  }
  // Clear the previous result in the renderer before the overlay can be shown with it.
  sendToWindows('dictation:starting', {});
  traceMainVerbose(`startDictationFromHotkey enter pressed=${String(dictationHotkeyPressed)} activeMode=${activeSessionMode ?? 'none'} pendingStop=${String(pendingDictationStop)} transition=${String(Boolean(sessionTransitionPromise))}`);
  // The focus snapshot (AppleScript, ~0.3s and occasionally seconds) used to be awaited here, which delayed the
  // microphone and swallowed the first word. It now runs alongside the session start. The overlay is still only
  // shown once the paste target is recorded (or after a short timeout), because showing it first could change focus.
  const startToken = ++dictationStartToken;
  pendingDictationStop = false;
  dictationStartedByHotkeyAtMs = dictationHotkeyDownAtMs ?? Date.now();
  pendingDictationPasteTarget = null;
  dictationOverlayTarget = null;
  dictationOverlayBoundsCache = null;
  dictationSnapshotPending = true;
  const revealOverlay = () => {
    if (startToken !== dictationStartToken || !dictationSnapshotPending) return;
    dictationSnapshotPending = false;
    if (!dictationOverlaySuppressed) showDictationOverlay();
  };
  setTimeout(revealOverlay, DICTATION_SNAPSHOT_OVERLAY_TIMEOUT_MS);
  void getFrontmostFocusSnapshotWithRetry().then((snapshot) => {
    if (startToken !== dictationStartToken) return; // a newer press (or a cancel) owns the target now
    pendingDictationPasteTarget = snapshot;
    dictationOverlayTarget = snapshot;
    traceMain(`dictation focus_snapshot ms=${Date.now() - dictationStartedByHotkeyAtMs!} window=${JSON.stringify(snapshot ? [snapshot.windowX, snapshot.windowY, snapshot.windowWidth, snapshot.windowHeight] : null)} input=${JSON.stringify(snapshot?.inputBounds ?? null)}`);
    traceMainVerbose(`startDictationFromHotkey captured paste target app=${snapshot?.appName ?? 'none'} window=${privateText(snapshot?.windowTitle ?? 'none')}`);
    if (dictationSnapshotPending) {
      revealOverlay();
    } else if (!dictationOverlaySuppressed && overlayMode === 'dictation' && overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.setBounds(withDictationPreviewRoom(getDictationOverlayBounds())); // the timeout already showed it; re-anchor on the real target
    }
  });
  // A meeting or an earlier take may still be closing (seconds); this press has to wait for it, not vanish.
  const waited = Boolean(sessionTransitionPromise);
  // Closing an earlier session takes seconds and the press can be cancelled or released meanwhile, so this is asked
  // again after every wait: nothing may start recording for a press that is over.
  const isPressOver = () => {
    if (startToken <= dictationCancelledToken || startToken !== dictationStartToken) return true;
    if (dictationReleasedToken !== startToken) return false;
    pendingDictationStop = false;
    dictationSnapshotPending = false;
    reportDictationNotStarted();
    return true;
  };
  await runAfterSessionTransitions(async () => {
    if (isPressOver()) return;
    if (activeSessionMode) {
      traceMainVerbose(`startDictationFromHotkey stopping active session=${activeSessionId ?? 'none'}`);
      await stopActiveSession();
      if (isPressOver()) return;
    }
    const settings = loadSettings();
    const config = buildSessionConfig(settings, 'dictation');
    pendingDictationCancel = false;
    await prepareSession(config);
    if (isPressOver()) {
      stopSystemAudioCapture();
      if (activeSessionId === config.sessionId) clearActiveSession(config.sessionId);
      return;
    }
    activeDictationToken = startToken;
    pendingDictationPasteTarget ??= dictationOverlayTarget;
    // Closing the earlier session hides the window, whether this press started the closing or only waited for it.
    restoreDictationOverlayAfterWait();
    traceMainVerbose(`startDictationFromHotkey startSession session=${config.sessionId}`);
    bridge.startSession(config);
    dictationStartedAtMs = Date.now();
  });
  if (pendingDictationStop && activeSessionMode === 'dictation') {
    traceMainVerbose(`startDictationFromHotkey detected pending stop for session=${activeSessionId ?? 'none'}`);
    pendingDictationStop = false;
    await stopDictationFromHotkey();
  }
  traceMainVerbose(`startDictationFromHotkey exit activeMode=${activeSessionMode ?? 'none'} activeSession=${activeSessionId ?? 'none'}`);
}

function emitLocalDictationProcessingState() {
  if (activeSessionMode !== 'dictation' || !activeSessionId || cancelledDictationSessions.has(activeSessionId)) {
    return;
  }
  const event: SidecarEvent = {
    type: 'dictation_state',
    mode: 'dictation',
    sessionId: activeSessionId,
    state: 'processing',
    detail: 'Finalizing dictation output',
  };
  showDictationOverlay();
  sendToWindows('sidecar:event', event);
}

async function stopDictationFromHotkey() {
  traceMainVerbose(`stopDictationFromHotkey enter pressed=${String(dictationHotkeyPressed)} activeMode=${activeSessionMode ?? 'none'} transition=${String(Boolean(sessionTransitionPromise))}`);
  const token = dictationStartToken;
  dictationReleasedToken = token;
  // An accidental tap closes at once, without waiting for the focus query: its late answer used to reopen the
  // overlay with no session behind it.
  if (classifyDictationRelease({
    pressedAtMs: dictationPhysicalDownAtMs,
    releasedAtMs: dictationPhysicalUpAtMs ?? Date.now(),
    cancelled: pendingDictationCancel,
  }) === 'discard') {
    traceMain(`dictation discard_short_press session=${activeSessionId ?? 'none'}`);
    await abandonDictationTake();
    return;
  }
  if (sessionTransitionPromise) {
    if (!pendingDictationPasteTarget) {
      pendingDictationPasteTarget = await getFrontmostFocusSnapshotWithRetry();
      traceMainVerbose(
        `stopDictationFromHotkey captured deferred paste target app=${pendingDictationPasteTarget?.appName ?? 'none'} `
        + `window=${privateText(pendingDictationPasteTarget?.windowTitle ?? 'none')} `
        + `x=${String(pendingDictationPasteTarget?.windowX ?? 'none')} `
        + `y=${String(pendingDictationPasteTarget?.windowY ?? 'none')} `
        + `w=${String(pendingDictationPasteTarget?.windowWidth ?? 'none')} `
        + `h=${String(pendingDictationPasteTarget?.windowHeight ?? 'none')}`,
      );
    }
    if (token !== dictationStartToken) return; // cancelled, or a newer press, while the focus query ran
    // Still changing sessions: the press's own start picks this up. Otherwise carry on and stop it here.
    if (sessionTransitionPromise !== null) {
      traceMainVerbose('stopDictationFromHotkey deferred via pendingDictationStop');
      pendingDictationStop = true;
      return;
    }
  }
  const currentFocus = pendingDictationPasteTarget ?? await getFrontmostFocusSnapshotWithRetry();
  if (token !== dictationStartToken) return; // cancelled, or a newer press, while the focus query ran
  pendingDictationPasteTarget = currentFocus;
  await runSessionTransition(async () => {
    if (activeSessionMode !== 'dictation') {
      traceMainVerbose(`stopDictationFromHotkey skipped because activeMode=${activeSessionMode ?? 'none'}`);
      return;
    }
    const releasedAtMs = dictationPhysicalUpAtMs ?? Date.now();
    dictationPhysicalDownAtMs = null;
    dictationPhysicalUpAtMs = null;
    // Keep recording a moment past the physical release so the end of the last word is not clipped.
    const tailLeftMs = DICTATION_RELEASE_TAIL_MS - (Date.now() - releasedAtMs);
    if (tailLeftMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, tailLeftMs));
    }
    emitLocalDictationProcessingState();
    const sessionId = activeSessionId;
    if (sessionId && !cancelledDictationSessions.has(sessionId)) stoppingDictationSessionId = sessionId;
    try {
      await stopActiveSession();
    } finally {
      if (stoppingDictationSessionId === sessionId) stoppingDictationSessionId = null;
    }
  });
  dictationStartedAtMs = null;
  pendingDictationCancel = false;
  pendingDictationStop = false;
  traceMainVerbose(`stopDictationFromHotkey exit activeMode=${activeSessionMode ?? 'none'} activeSession=${activeSessionId ?? 'none'}`);
}

function clearDictationModifierOnlyStartTimeout() {
  if (!dictationModifierOnlyStartTimeout) {
    return;
  }
  clearTimeout(dictationModifierOnlyStartTimeout);
  dictationModifierOnlyStartTimeout = null;
}

function isModifierOnlyDictationBinding(binding: DictationHotkeyBinding) {
  return binding.modifiers.length === 0 && [59, 63].includes(binding.keyCode);
}

function isModifierOnlyBindingActive() {
  return isModifierOnlyDictationBinding(loadSettings().dictationHotkey);
}

function restartDictationHotkeyListener() {
  const settings = loadSettings();
  bridge.setWarmMic(settings.dictationEnabled && settings.dictationWarmMicEnabled, settings.dictationDeviceId);
  const isLocalModel = ['tea-asr', 'breeze-gguf', 'sensevoice'].includes(settings.dictationSttModel);
  bridge.preloadModel(settings.dictationEnabled && isLocalModel ? settings.dictationSttModel : null);
  if (!settings.dictationEnabled) {
    hotkeyListenerMode = 'idle';
    nativeHotkeyBridge.stopListening();
    return;
  }
  hotkeyListenerMode = 'dictation';
  nativeHotkeyBridge.startListening(settings.dictationHotkey);
}

function setOverlayVisible(visible: boolean, mode: 'subtitle' | 'meeting' = 'subtitle') {
  if (visible) {
    setOverlayMode(mode);
    if (overlaySuppressed) {
      return;
    }
    if (!overlayWindow || overlayWindow.isDestroyed()) {
      createOverlayWindow();
    }
    restoreSubtitleOverlayBounds();
    overlayWindow?.showInactive();
  } else {
    setOverlayMode('hidden');
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.hide();
    }
  }
}

async function hideSubtitleOverlayAndStopSessionIfNeeded() {
  overlaySuppressed = true;
  setOverlayMode('hidden');
  overlayWindow?.hide();
  if (activeSessionMode === 'subtitle') {
    await runSessionTransition(async () => {
      await stopActiveSession();
    });
  }
  rebuildTrayMenu();
}

function clearDictationOverlayHideTimeout() {
  if (dictationOverlayHideTimeout) {
    clearTimeout(dictationOverlayHideTimeout);
    dictationOverlayHideTimeout = null;
  }
}

function showDictationOverlay() {
  clearDictationOverlayHideTimeout();
  setOverlayMode('dictation');
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    createOverlayWindow();
  }
  if (overlayWindow) {
    const currentBounds = overlayWindow.getBounds();
    if (isSubtitleSizedBounds(currentBounds)) {
      subtitleOverlayBoundsCache = currentBounds;
    }
    const bounds = withDictationPreviewRoom(getDictationOverlayBounds());
    traceMain(`dictation overlay_bounds=${JSON.stringify(bounds)} display=${getDictationTargetDisplay().id}`);
    overlayWindow.setBounds(bounds);
  }
  overlayWindow?.showInactive();
}

function hideDictationOverlayNow() {
  clearDictationOverlayHideTimeout();
  dictationOverlayTarget = null;
  if (activeSessionMode === 'subtitle' || (activeSessionMode === 'meeting' && !overlaySuppressed)) {
    restoreSubtitleOverlayBounds();
    setOverlayMode(activeSessionMode === 'meeting' ? 'meeting' : 'subtitle');
    return;
  }
  setOverlayMode('hidden');
  overlayWindow?.hide();
}

function hideDictationOverlaySoon(delayMs = 1800) {
  clearDictationOverlayHideTimeout();
  dictationOverlayHideTimeout = setTimeout(() => {
    dictationOverlayHideTimeout = null;
    hideDictationOverlayNow();
  }, delayMs);
}

function createSettingsWindow() {
  settingsWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 1120,
    minHeight: 720,
    title: 'BiCaption',
    show: false,
    frame: false,
    backgroundColor: '#fbf5ea',
    webPreferences: {
      preload: preloadPath,
    },
  });

  settingsWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      settingsWindow?.hide();
      if (shouldHideDockForTray({
        trayCreated: trayAvailable,
        isPackaged,
        platform: process.platform,
      })) {
        app.dock?.hide();
      } else {
        app.dock?.show();
      }
    }
  });

  settingsWindow.once('ready-to-show', () => showSettingsWindow());
  void settingsWindow.loadURL(rendererEntry);
  if (isDev && process.env.OPEN_DEVTOOLS === '1') {
    settingsWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

function showSettingsWindow() {
  if (!settingsWindow || settingsWindow.isDestroyed()) {
    createSettingsWindow();
  }
  app.dock?.show();
  if (settingsWindow?.isMinimized()) {
    settingsWindow.restore();
  }
  settingsWindow?.show();
  settingsWindow?.focus();
}

function isWindowVisible(window: BrowserWindow | null) {
  return Boolean(window && !window.isDestroyed() && window.isVisible());
}

async function toggleSessionFromTray(mode: SessionMode) {
  if (activeSessionMode === mode) {
    await runSessionTransition(async () => {
      await stopActiveSession();
    });
    rebuildTrayMenu();
    return;
  }
  const settings = loadSettings();
  const config = buildSessionConfig(settings, mode);
  await runSessionTransition(async () => {
    if (activeSessionMode) {
      await stopActiveSession();
    }
    await prepareSession(config);
    bridge.startSession(config);
  });
  rebuildTrayMenu();
}

async function toggleDictationEnabledFromTray() {
  const currentSettings = loadSettings();
  const nextSettings = saveSettings({
    dictationEnabled: !currentSettings.dictationEnabled,
  } satisfies Partial<AppSettings>);
  if (!nextSettings.dictationEnabled && activeSessionMode === 'dictation') {
    await runSessionTransition(async () => {
      await stopActiveSession();
    });
    clearActiveSession(activeSessionId ?? undefined);
    setOverlayMode('hidden');
  }
  if (hotkeyListenerMode !== 'test') {
    restartDictationHotkeyListener();
  }
  sendToWindows('settings:changed', nextSettings);
  rebuildTrayMenu();
}

function buildRecentDictationMenuItem(): MenuItemConstructorOptions {
  const items = buildRecentDictationItems(listDictationLearningRecords(getDictationLearningHistoryPath()));
  return {
    label: '複製最近的語音輸入',
    enabled: items.length > 0,
    submenu: items.map(item => ({
      label: item.label,
      click: () => {
        // Look the record up again by id: the text may have been corrected since the menu was built.
        const latest = buildRecentDictationItems(listDictationLearningRecords(getDictationLearningHistoryPath()), 20)
          .find(candidate => candidate.id === item.id);
        clipboard.writeText((latest ?? item).text);
      },
    })),
  };
}

function rebuildTrayMenu() {
  if (!tray) {
    return;
  }
  const settings = loadSettings();
  const updateMenuLabel = updateStatus === 'updating' ? '更新中…' : updateStatus === 'checking' ? '檢查更新中…' : '檢查更新';
  const contextMenu = Menu.buildFromTemplate([
    {
      label: '打開設定',
      click: () => showSettingsWindow(),
    },
    {
      label: activeSessionMode === 'subtitle' ? '停止雙語字幕' : '開始雙語字幕',
      click: () => {
        void toggleSessionFromTray('subtitle');
      },
    },
    {
      label: activeSessionMode === 'meeting' ? '停止會議字幕' : '開始會議字幕',
      click: () => {
        void toggleSessionFromTray('meeting');
      },
    },
    {
      label: settings.dictationEnabled ? '關閉語音輸入' : '開啟語音輸入',
      click: () => {
        void toggleDictationEnabledFromTray();
      },
    },
    { type: 'separator' },
    buildRecentDictationMenuItem(),
    { type: 'separator' },
    {
      label: updateMenuLabel,
      enabled: updateStatus === 'idle',
      click: () => {
        void checkForAppUpdates(true);
      },
    },
    { type: 'separator' },
    {
      label: '結束 BiCaption',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
}

function createTray() {
  if (tray) {
    trayAvailable = true;
    return true;
  }
  const trayIconPath = getTrayIconPath();
  const fileImage = nativeImage.createFromPath(trayIconPath);
  const trayImage = createTrayImage();
  traceMain(`createTray iconPath=${trayIconPath} file=${describeNativeImage(fileImage)} tray=${describeNativeImage(trayImage)}`);
  try {
    tray = new Tray(trayImage);
    tray.setToolTip('BiCaption');
    tray.on('click', () => showSettingsWindow());
    rebuildTrayMenu();
    trayAvailable = true;
    traceMain('createTray success');
    return true;
  } catch (error) {
    tray = null;
    trayAvailable = false;
    traceMain(`createTray failed=${String(error)}`);
    return false;
  }
}

/** Tells the settings window whether the floating caption window is on screen, so its toggle shows the truth. */
function notifyOverlayVisibility() {
  sendToWindows('overlay:visible', { visible: Boolean(overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) });
}

function createOverlayWindow() {
  const subtitleBounds = getDefaultSubtitleOverlayBounds();
  overlayWindow = new BrowserWindow({
    width: subtitleBounds.width,
    height: subtitleBounds.height,
    x: subtitleBounds.x,
    y: subtitleBounds.y,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    hasShadow: false,
    skipTaskbar: true,
    focusable: true,
    acceptFirstMouse: true,
    webPreferences: {
      preload: preloadPath,
    },
  });
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.hide();
  overlayWindow.on('move', persistOverlayBounds);
  overlayWindow.on('resize', persistOverlayBounds);
  overlayWindow.on('show', notifyOverlayVisibility);
  overlayWindow.on('hide', notifyOverlayVisibility);
  overlayWindow.on('closed', () => {
    overlayWindow = null;
    sendToWindows('overlay:visible', { visible: false });
  });
  void overlayWindow.loadURL(`${rendererEntry}#overlay`);
}

function persistOverlayBounds() {
  if (!overlayWindow) {
    return;
  }
  const bounds = overlayWindow.getBounds();
  if (overlayMode === 'dictation') {
    dictationOverlayBoundsCache = bounds;
    return;
  }
  subtitleOverlayBoundsCache = bounds;
  saveSettings({
    overlayX: bounds.x,
    overlayY: bounds.y,
    overlayWidth: bounds.width,
    overlayHeight: bounds.height,
  } satisfies Partial<AppSettings>);
}

function bindBridge() {
  traceMain('bindBridge called');
  bridge.on('partial_caption', (event: SidecarEvent) => {
    // A translation can arrive after its session has closed.
    if (event.type === 'partial_caption' && event.mode === 'subtitle' && isCurrentCaptionSession('subtitle', event.sessionId)) {
      setOverlayVisible(true);
    }
    sendToWindows('sidecar:event', event);
  });
  bridge.on('final_caption', (event: SidecarEvent) => {
    // A translation can arrive after its session has closed.
    if (event.type === 'final_caption' && event.mode === 'subtitle' && isCurrentCaptionSession('subtitle', event.sessionId)) {
      setOverlayVisible(true);
    }
    appendCaption(event);
    sendToWindows('sidecar:event', event);
  });
  bridge.on('meeting_caption', (event: SidecarEvent) => {
    appendMeetingCaption(event);
    sendToWindows('sidecar:event', event);
  });
  bridge.on('meeting_speakers_relabeled', forwardEvent);
  bridge.on('metrics', (event: SidecarEvent) => {
    if (event.type === 'metrics' && stopOrphanedDictation(event.sessionId)) return;
    forwardEvent(event);
  });
  bridge.on('session_state', (event: SidecarEvent) => {
    if (event.type === 'session_state' && event.mode === 'dictation' && event.state === 'streaming'
      && stopOrphanedDictation(event.sessionId)) return;
    if (event.type === 'session_state' && (event.mode === 'meeting' || event.mode === 'subtitle')) {
      // The overlay stays up while a meeting is paused so the transcript so far remains readable.
      const visible = event.state === 'streaming' || (event.mode === 'meeting' && event.state === 'paused');
      const allowed = visible ? isCurrentCaptionSession(event.mode, event.sessionId) : mayHideCaptionWindow(event.mode, event.sessionId);
      if (allowed) setOverlayVisible(visible, event.mode);
    }
    if (event.type === 'session_state' && event.state === 'error') {
      clearActiveSession(event.sessionId);
    }
    if (event.type === 'session_state' && event.mode === 'dictation' && event.state === 'streaming' && dictationHotkeyDownAtMs !== null) {
      // Everything the user says before this point is lost, so it is the number to watch.
      traceMain(`dictation hotkey_to_streaming_ms=${Date.now() - dictationHotkeyDownAtMs}`);
      dictationHotkeyDownAtMs = null;
    }
    rebuildTrayMenu();
    sendToWindows('sidecar:event', event);
  });
  bridge.on('dictation_state', (event: SidecarEvent) => {
    if (event.type === 'dictation_state' && (dictationOverlaySuppressed || cancelledDictationSessions.has(event.sessionId))) {
      return;
    }
    if (event.type === 'dictation_state') {
      if (event.state === 'recording' && stopOrphanedDictation(event.sessionId)) return;
      if (!dictationSnapshotPending) showDictationOverlay();
      if (event.state === 'stopped' || event.state === 'error') {
        dictationHotkeyPressed = false;
      }
    }
    forwardEvent(event);
  });
  // Live words only go to BiCaption's own windows. Delivery (clipboard, paste, history) reads dictation_final alone.
  bridge.on('dictation_partial', (event: SidecarEvent) => {
    if (event.type !== 'dictation_partial' || activeSessionMode !== 'dictation' || event.sessionId !== activeSessionId
      || dictationOverlaySuppressed || cancelledDictationSessions.has(event.sessionId)) {
      return;
    }
    if (event.text && !dictationPreviewShown) {
      dictationPreviewShown = true;
      if (!dictationSnapshotPending && overlayMode === 'dictation') showDictationOverlay();
    }
    sendToWindows('sidecar:event', event);
  });
  bridge.on('dictation_final', (event: SidecarEvent) => {
    if (event.type === 'dictation_final' && cancelledDictationSessions.has(event.sessionId)) {
      traceMain(`dictation final dropped because the user cancelled session=${event.sessionId}`);
      return;
    }
    if (event.type !== 'dictation_final') return;
    const { sessionId } = event;
    if (stopOrphanedDictation(sessionId)) {
      traceMain(`dictation final dropped because nothing shows this take session=${sessionId}`);
      return;
    }
    finalizingDictationSessionId = sessionId;
    void handleDictationFinal(event).catch(() => {
      traceMain('dictation final output failed');
    }).finally(() => {
      if (finalizingDictationSessionId === sessionId) finalizingDictationSessionId = null;
      // The X already closed this take, and the overlay may belong to the next one by now.
      if (cancelledDictationSessions.has(sessionId)) return;
      // A blocked paste or an empty result carries a message the user has to be able to read.
      // A newer session that is still active owns the overlay; only hide it when nothing else is running.
      if (!activeSessionId) hideDictationOverlaySoon(dictationResultNeedsReading ? DICTATION_WARNING_VISIBLE_MS : 1800);
      dictationResultNeedsReading = false;
    });
  });
  // The sidecar was replaced or died: whatever it was doing is gone, and nothing more will arrive for it.
  bridge.on('lost', ({ reason }: { reason: string }) => {
    const takeId = stoppingDictationSessionId ?? (activeSessionMode === 'dictation' ? activeSessionId : null);
    // Only a take the user is still waiting for is worth a message: not one they dropped or already received.
    const isUnreported = takeId !== null && !cancelledDictationSessions.has(takeId)
      && !deliveredDictationFinalSessions.has(takeId) && activeDictationToken === dictationStartToken;
    // With no engine to replace it, say so as long as a dictation overlay is up.
    const isUnrecoverable = reason === 'spawn_failed' && (takeId !== null || overlayMode === 'dictation');
    traceMain(`sidecar_lost reason=${reason} session=${takeId ?? 'none'}`);
    stoppingDictationSessionId = null;
    if (activeSessionId && (activeSessionMode === 'meeting' || activeSessionMode === 'subtitle')) {
      // The settings window would otherwise keep showing a session that no longer exists.
      sendToWindows('sidecar:event', { type: 'session_state', mode: activeSessionMode, sessionId: activeSessionId,
        state: 'error', detail: '語音引擎沒有回應，已重新啟動' } satisfies SidecarEvent);
      setOverlayVisible(false);
    }
    if (activeSessionMode) clearActiveSession();
    if (!isUnreported && !isUnrecoverable) return;
    if (takeId) cancelledDictationSessions.add(takeId);
    dictationHotkeyPressed = false;
    showDictationOverlay();
    sendToWindows('sidecar:event', {
      type: 'error',
      mode: 'dictation',
      sessionId: takeId ?? randomUUID(),
      code: 'sidecar_lost',
      message: reason === 'spawn_failed' ? '語音引擎無法啟動，請重開 App' : '沒有辨識到，請再說一次',
      recoverable: true,
    } satisfies SidecarEvent);
    hideDictationOverlaySoon(DICTATION_WARNING_VISIBLE_MS);
  });
  bridge.on('session_stopped_ack', (event: SidecarEvent) => {
    if (event.type === 'session_stopped_ack') {
      traceMain(`session_stopped_ack session=${event.sessionId}`);
      clearActiveSession(event.sessionId);
    }
    rebuildTrayMenu();
    forwardEvent(event);
  });
  bridge.on('error', (event: SidecarEvent) => {
    if (event.type === 'error' && event.sessionId && cancelledDictationSessions.has(event.sessionId)) return;
    let nextEvent = event;
    if (isRecoverableGroqWhisperQuotaError(event) && fallbackDictationSttToAppleStt('groq-whisper')) {
      nextEvent = {
        ...event,
        message: 'Groq Whisper 額度已用完，已自動切換為 Apple 原生語音。',
      };
    }
    if (event.type === 'error' && (event.mode === 'subtitle' || event.mode === 'meeting') && !event.recoverable
      && mayHideCaptionWindow(event.mode, event.sessionId)) {
      setOverlayVisible(false);
    }
    if (nextEvent.type === 'error' && !nextEvent.recoverable) {
      // The engine is still capturing for this session until it is told to stop.
      if (activeSessionMode && nextEvent.sessionId === activeSessionId) {
        if (activeSessionMode === 'dictation') cancelledDictationSessions.add(activeSessionId);
        void stopActiveSession();
      }
      clearActiveSession(nextEvent.sessionId);
    }
    rebuildTrayMenu();
    sendToWindows('sidecar:event', nextEvent);
  });
  bridge.start();
}

function forwardEvent(event: SidecarEvent) {
  sendToWindows('sidecar:event', event);
}

function shouldEnableAutoUpdater() {
  return isPackaged && !isDev;
}

async function showUpdateInfo(message: string, detail?: string) {
  const options: MessageBoxOptions = {
    type: 'info',
    message,
    detail,
    buttons: ['知道了'],
    defaultId: 0,
  };
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    await dialog.showMessageBox(settingsWindow, options);
    return;
  }
  await dialog.showMessageBox(options);
}

async function fetchLatestRelease() {
  const apiUrl = resolveReleaseApiUrl(process.env.BICAPTION_UPDATE_API_URL);
  const response = await fetch(apiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'BiCaption',
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub release check failed (${response.status})`);
  }
  const payload = await response.json() as { tag_name?: string; html_url?: string; assets?: ReleaseAsset[] };
  if (!payload.tag_name) {
    throw new Error('GitHub release payload did not include tag_name');
  }
  return {
    version: normalizeVersion(payload.tag_name),
    url: payload.html_url || GITHUB_RELEASES_URL,
    assets: payload.assets ?? [],
    // A test server on this machine may serve the assets; the real release host is the only other accepted source.
    allowLoopbackAssets: apiUrl !== RELEASE_API_URL,
  };
}

function showUpdateBox(options: MessageBoxOptions) {
  return settingsWindow && !settingsWindow.isDestroyed()
    ? dialog.showMessageBox(settingsWindow, options)
    : dialog.showMessageBox(options);
}

async function installUpdateInApp(latest: Awaited<ReturnType<typeof fetchLatestRelease>>, currentApp: string, currentLeaf: string | null) {
  const assets = pickUpdateAssets(latest.assets, latest.version, latest.allowLoopbackAssets);
  if (!assets) throw new Error('這個 Release 沒有可驗證的安裝檔與校驗檔。');
  updateStatus = 'updating';
  rebuildTrayMenu();
  let lastLogged = -1;
  try {
    const prepared = await prepareUpdate({
      assets,
      version: latest.version,
      currentApp,
      currentVersion: app.getVersion(),
      currentLeaf,
      workRoot: join(app.getPath('userData'), 'updates'),
      onProgress: (fraction) => {
        const step = Math.floor(fraction * 10);
        if (step !== lastLogged) {
          lastLogged = step;
          traceMain(`update download ${step * 10}%`);
        }
      },
    });
    traceMain(`update verified version=${prepared.version}; handing over to the replacement script`);
    startReplacement(prepared, currentApp, process.pid);
    isQuitting = true;
    app.quit();
  } catch (error) {
    updateStatus = 'idle';
    rebuildTrayMenu();
    throw error;
  }
}

/** Looks for a newer release once a day, a little after start-up. It only speaks up when there is one. */
function scheduleStartupUpdateCheck() {
  if (!shouldEnableAutoUpdater()) return;
  const stampPath = join(app.getPath('userData'), 'last-update-check');
  let last = 0;
  try { last = Number(readFileSync(stampPath, 'utf-8')) || 0; } catch { /* first run */ }
  if (Date.now() - last < 24 * 60 * 60 * 1000) return;
  setTimeout(() => {
    try { writeFileSync(stampPath, String(Date.now())); } catch { /* the check still runs */ }
    void checkForAppUpdates(false);
  }, 20_000);
}

async function checkForAppUpdates(manual = false) {
  if (!shouldEnableAutoUpdater()) {
    if (manual) {
      await showUpdateInfo('目前是開發模式或未打包版本。', '請直接到 GitHub Releases 頁面下載最新版本。');
    }
    return;
  }

  updateStatus = 'checking';
  rebuildTrayMenu();
  try {
    const latest = await fetchLatestRelease();
    const currentVersion = app.getVersion();
    const comparison = compareVersions(latest.version, currentVersion);
    updateStatus = 'idle';
    rebuildTrayMenu();
    traceMain(`releaseCheck current=${currentVersion} latest=${latest.version} comparison=${comparison}`);
    if (comparison > 0) {
      const currentApp = appBundleFromExecPath(process.execPath);
      const currentLeaf = currentApp ? await readLeafHash(currentApp) : null;
      const decision = decideInstall({
        packaged: Boolean(currentApp),
        currentLeaf,
        assets: pickUpdateAssets(latest.assets, latest.version, latest.allowLoopbackAssets),
        installDirWritable: currentApp ? canWriteInstallDir(currentApp) : false,
        sessionActive: Boolean(activeSessionMode || finalizingDictationSessionId),
      });
      const canInstall = decision.mode === 'auto' && currentApp !== null;
      const result = await showUpdateBox({
        type: 'info',
        message: `發現新版本 ${latest.version}`,
        detail: canInstall
          ? '可以直接在 app 內更新：會下載安裝檔、驗證 SHA-256 與簽章，通過後才安裝並自動重新啟動；若新版無法啟動，會自動還原目前的版本。'
          : `將前往 GitHub Releases 下載最新安裝包。\n\n${decision.mode === 'manual' ? decision.reason : ''}`,
        buttons: canInstall ? ['稍後', '前往下載', '立即更新'] : ['稍後', '前往下載'],
        defaultId: canInstall ? 2 : 1,
        cancelId: 0,
      });
      if (result.response === 1) {
        await shell.openExternal(latest.url);
      } else if (result.response === 2 && canInstall && currentApp) {
        try {
          await installUpdateInApp(latest, currentApp, currentLeaf);
        } catch (error) {
          traceMain(`update install failed=${String(error)}`);
          const failure = await showUpdateBox({
            type: 'warning',
            message: '更新失敗，已保留目前的版本',
            detail: `${error instanceof Error ? error.message : String(error)}\n\n可以前往 GitHub Releases 手動下載。`,
            buttons: ['知道了', '前往下載頁'],
            defaultId: 1,
            cancelId: 0,
          });
          if (failure.response === 1) await shell.openExternal(latest.url);
        }
      }
      return;
    }
    if (manual) {
      await showUpdateInfo('目前已是最新版本');
    }
  } catch (error) {
    updateStatus = 'idle';
    rebuildTrayMenu();
    traceMain(`releaseCheck failed=${String(error)}`);
    const detail = error instanceof Error ? error.message : String(error);
    if (manual) {
      const options: MessageBoxOptions = {
        type: 'warning',
        message: '檢查更新失敗',
        detail: `${detail}\n\n可直接前往 GitHub Releases 頁面手動下載最新版本。`,
        buttons: ['知道了', '前往下載頁'],
        defaultId: 1,
        cancelId: 0,
      };
      const result = settingsWindow && !settingsWindow.isDestroyed()
        ? await dialog.showMessageBox(settingsWindow, options)
        : await dialog.showMessageBox(options);
      if (result.response === 1) {
        await shell.openExternal(GITHUB_RELEASES_URL);
      }
    }
  }
}

function forwardHotkeyEvent(event: DictationHotkeyEvent) {
  traceMainVerbose(`hotkey event=${event.type} keyCode=${String(event.keyCode)} pressed=${String(dictationHotkeyPressed)} mode=${hotkeyListenerMode}`);
  sendToWindows('dictation:hotkey-event', event);
  if (hotkeyListenerMode !== 'dictation') {
    return;
  }
  if (event.type === 'hotkey_down') {
    // While the previous take is still being turned into text, a new press is ignored; the X frees the key.
    if (dictationHotkeyPressed || finalizingDictationSessionId || stoppingDictationSessionId) {
      return;
    }
    dictationHotkeyPressed = true;
    dictationHotkeyDownAtMs = Date.now();
    dictationPhysicalDownAtMs = dictationHotkeyDownAtMs;
    dictationPhysicalUpAtMs = null;
    if (isModifierOnlyBindingActive()) {
      clearDictationModifierOnlyStartTimeout();
      dictationModifierOnlyStartTimeout = setTimeout(() => {
        dictationModifierOnlyStartTimeout = null;
        if (!dictationHotkeyPressed) {
          return;
        }
        void startDictationFromHotkey();
      }, DICTATION_MODIFIER_ONLY_START_DELAY_MS);
      return;
    }
    void startDictationFromHotkey();
  } else if (event.type === 'hotkey_up') {
    // Nothing to release after the X, ✓ or an ignored press.
    if (!dictationHotkeyPressed) return;
    // A modifier let go before recording was even started (Ctrl+C) has no take to end.
    if (dictationModifierOnlyStartTimeout) {
      clearDictationModifierOnlyStartTimeout();
      dictationHotkeyPressed = false;
      return;
    }
    if (event.recovered) traceMain('dictation hotkey_release_recovered');
    pendingDictationCancel = Boolean(event.cancelled);
    dictationPhysicalUpAtMs = Date.now();
    dictationHotkeyPressed = false;
    void stopDictationFromHotkey();
  } else if (event.type === 'listener_stopped' || event.type === 'error') {
    clearDictationModifierOnlyStartTimeout();
    // A helper that is gone can never report the release, so end the hold now.
    if (event.type === 'listener_stopped' && dictationHotkeyPressed) {
      dictationPhysicalUpAtMs = Date.now();
      void stopDictationFromHotkey();
    }
    dictationHotkeyPressed = false;
    dictationStartedAtMs = null;
    pendingDictationCancel = false;
  }
}

async function ensureMicrophoneAccess() {
  if (process.platform !== 'darwin') {
    return true;
  }
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') {
    return true;
  }
  return systemPreferences.askForMediaAccess('microphone');
}

function checkAccessibilityPermission() {
  if (process.platform !== 'darwin') {
    return { trusted: true, status: 'not-applicable' };
  }
  const trusted = systemPreferences.isTrustedAccessibilityClient(false);
  return {
    trusted,
    status: trusted ? 'granted' : 'denied',
  };
}

function requestAccessibilityPermission() {
  if (process.platform !== 'darwin') {
    return { trusted: true, status: 'not-applicable' };
  }
  const trusted = systemPreferences.isTrustedAccessibilityClient(true);
  return {
    trusted,
    status: trusted ? 'granted' : 'denied',
  };
}

function checkInputMonitoringPermission() {
  if (process.platform !== 'darwin') {
    return { trusted: true, available: true, detail: 'not-applicable' };
  }

  const { command, args } = getGlobalHotkeyCommand();
  if (!existsSync(command)) {
    return {
      trusted: false,
      available: false,
      detail: `Missing global-hotkey helper at ${command}`,
    };
  }
  try {
    const output = execFileSync(command, [...args, '--check-access'], {
      cwd: getSpawnCwd(),
      encoding: 'utf-8',
      timeout: 4_000,
    }).trim();
    const parsed = JSON.parse(output) as { trusted?: boolean; identifier?: string; executablePath?: string };
    const helperIdentity = [parsed.identifier, parsed.executablePath].filter(Boolean).join(' @ ');
    return {
      trusted: Boolean(parsed.trusted),
      available: true,
      detail: helperIdentity || undefined,
    };
  } catch (error) {
    return {
      trusted: false,
      available: false,
      detail: error instanceof Error ? error.message : 'Unknown global-hotkey helper error',
    };
  }
}

function requestInputMonitoringPermission() {
  if (process.platform !== 'darwin') {
    return { trusted: true, available: true, detail: 'not-applicable' };
  }

  const { command, args } = getGlobalHotkeyCommand();
  if (!existsSync(command)) {
    return {
      trusted: false,
      available: false,
      detail: `Missing global-hotkey helper at ${command}`,
    };
  }
  try {
    const output = execFileSync(command, [...args, '--request-access'], {
      cwd: getSpawnCwd(),
      encoding: 'utf-8',
      timeout: 4_000,
    }).trim();
    const parsed = JSON.parse(output) as { trusted?: boolean; identifier?: string; executablePath?: string };
    const helperIdentity = [parsed.identifier, parsed.executablePath].filter(Boolean).join(' @ ');
    return {
      trusted: Boolean(parsed.trusted),
      available: true,
      detail: helperIdentity || undefined,
    };
  } catch (error) {
    return {
      trusted: false,
      available: false,
      detail: error instanceof Error ? error.message : 'Unknown global-hotkey helper error',
    };
  }
}

function usesScreenCapturePermission(config: CaptionConfig) {
  return config.deviceId === SCK_DEVICE_ID || config.outputDeviceId === SCK_DEVICE_ID;
}

function shouldPreflightScreenCapturePermission(config: CaptionConfig) {
  if (!usesScreenCapturePermission(config)) {
    return false;
  }
  // Packaged builds delegate system audio capture to AppleSTTHelper through the
  // sidecar. Preflighting here can disagree with macOS TCC and block a valid
  // authorized session before the actual capture path has a chance to run.
  return !app.isPackaged;
}

function requiresMicrophonePermission(config: CaptionConfig) {
  if (config.mode === 'dictation') {
    return true;
  }
  if (config.mode === 'meeting') {
    return config.meetingSourceMode !== 'system-audio';
  }
  return config.deviceId !== '__disabled__';
}

async function openInputMonitoringSettings() {
  if (process.platform !== 'darwin') {
    return { ok: false };
  }
  await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent');
  return { ok: true };
}

async function openAccessibilitySettings() {
  if (process.platform !== 'darwin') {
    return { ok: false };
  }
  await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  return { ok: true };
}

function checkScreenRecordingPermission(): { granted: boolean; detail?: string } {
  if (process.platform !== 'darwin') {
    return { granted: true };
  }
  if (app.isPackaged) {
    const { command, args } = getAppleSttCommand();
    if (!existsSync(command)) {
      return {
        granted: false,
        detail: '螢幕錄製 helper 缺失，請重新安裝 BiCaption。',
      };
    }
    try {
      const output = execFileSync(command, [...args, '--check-screen-capture'], {
        cwd: getSpawnCwd(),
        encoding: 'utf-8',
        timeout: 4_000,
      }).trim();
      const parsed = JSON.parse(output) as { granted?: boolean };
      return {
        granted: Boolean(parsed.granted),
        detail: parsed.granted ? undefined : '請在系統設定允許 BiCaption 的螢幕錄製權限，完成後回到 BiCaption 再試一次。',
      };
    } catch (error) {
      return {
        granted: false,
        detail: '無法檢查螢幕錄製權限，請打開系統設定確認。',
      };
    }
  }
  // Dev mode uses Electron's own desktopCapturer path, so this TCC status is
  // the correct source of truth.
  const status = systemPreferences.getMediaAccessStatus('screen');
  return {
    granted: status === 'granted',
    detail: status !== 'granted' ? `Screen recording status: ${status}` : undefined,
  };
}

function runAppleSttHelperAppForScreenCapture(action: '--check-screen-capture' | '--request-screen-capture'): { granted: boolean; detail?: string } {
  const helperAppPath = getAppleSttHelperAppPath();
  if (!existsSync(helperAppPath)) {
    return {
      granted: false,
      detail: '螢幕錄製 helper 缺失，請重新安裝 BiCaption。',
    };
  }

  const outputPath = join(app.getPath('temp'), `bicaption-screen-capture-${process.pid}-${Date.now()}.json`);
  const errorPath = join(app.getPath('temp'), `bicaption-screen-capture-${process.pid}-${Date.now()}.err`);
  const openArgs = action === '--request-screen-capture'
    ? ['-n', '-a', helperAppPath]
    : ['-n', '-g', '-a', helperAppPath];
  try {
    execFileSync('/usr/bin/open', [
      ...openArgs,
      '--stdout',
      outputPath,
      '--stderr',
      errorPath,
      '--args',
      action,
    ], {
      cwd: getSpawnCwd(),
      encoding: 'utf-8',
      timeout: 8_000,
    });
  } catch {
    // `open` can warn for short-lived helpers while still writing stdout.
  }

  try {
    const output = readFileSync(outputPath, 'utf-8').trim();
    const parsed = JSON.parse(output) as { granted?: boolean };
    return {
      granted: Boolean(parsed.granted),
      detail: parsed.granted ? undefined : '請允許 BiCaption 的螢幕與系統音訊錄製權限，完成後回到 BiCaption 再試一次。',
    };
  } catch {
    const stderr = existsSync(errorPath) ? readFileSync(errorPath, 'utf-8').trim() : '';
    return {
      granted: false,
      detail: stderr || '無法觸發螢幕錄製授權，請打開系統設定確認。',
    };
  } finally {
    try { unlinkSync(outputPath); } catch { /* ignore */ }
    try { unlinkSync(errorPath); } catch { /* ignore */ }
  }
}

function requestScreenRecordingPermission(): { granted: boolean; detail?: string } {
  if (process.platform !== 'darwin') {
    return { granted: true };
  }
  if (!app.isPackaged) {
    return checkScreenRecordingPermission();
  }

  return runAppleSttHelperAppForScreenCapture('--request-screen-capture');
}

async function openScreenRecordingSettings() {
  if (process.platform !== 'darwin') {
    return { ok: false };
  }
  await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  return { ok: true };
}

function logEnvironmentReport() {
  const { command: sidecarCmd } = getSidecarCommand();
  const { command: hotkeyCmd } = getGlobalHotkeyCommand();
  const mic = systemPreferences.getMediaAccessStatus('microphone');
  const screenRec = systemPreferences.getMediaAccessStatus('screen');
  const accessibility = systemPreferences.isTrustedAccessibilityClient(false);
  const report = [
    '=== BiCaption Environment Report ===',
    `packaged=${String(app.isPackaged)}`,
    `pid=${process.pid}`,
    `arch=${process.arch}`,
    `electron=${process.versions.electron}`,
    `appPath=${app.getAppPath()}`,
    `resourcesPath=${process.resourcesPath ?? 'N/A'}`,
    `userData=${app.getPath('userData')}`,
    `cwd=${process.cwd()}`,
    `sidecar=${sidecarCmd} exists=${String(existsSync(sidecarCmd))}`,
    `globalHotkey=${hotkeyCmd} exists=${String(existsSync(hotkeyCmd))}`,
    `perm.microphone=${mic}`,
    `perm.screenRecording=${screenRec}`,
    `perm.accessibility=${String(accessibility)}`,
    '=== End Environment Report ===',
  ];
  for (const line of report) {
    traceMain(line);
  }
}

app.whenReady().then(() => {
  traceMain('app.whenReady entered');
  traceMain('dictation focus_revision=4');
  logEnvironmentReport();
  // Before any window reads the settings: a removed engine is replaced once, with a notice.
  migratePrunedEngineSettings(modelDownloader.checkStatus().teaAsr);

  createSettingsWindow();
  createOverlayWindow();
  const trayCreated = createTray();
  scheduleStartupUpdateCheck();
  if (shouldHideDockForTray({
    trayCreated,
    isPackaged,
    platform: process.platform,
  })) {
    app.dock?.hide();
  } else {
    const shouldKeepDockVisible = shouldKeepDockVisibleWithoutTray({
      trayCreated,
      isPackaged,
      platform: process.platform,
    });
    if (!shouldKeepDockVisible) {
      traceMain('dock visibility fallback skipped unexpectedly');
      return;
    }
    app.dock?.show();
    if (!trayCreated) {
      traceMain('tray unavailable; keeping dock visible as fallback');
    } else if (!isPackaged && process.platform === 'darwin') {
      traceMain('dev mode; keeping dock visible');
    } else {
      traceMain('dock remains visible on this platform');
    }
  }

  ipcMain.handle('settings:load', () => loadSettings());
  ipcMain.handle('settings:save', (_event, partial) => {
    const settings = saveSettings(partial);
    if (hotkeyListenerMode !== 'test') {
      restartDictationHotkeyListener();
    }
    sendToWindows('settings:changed', settings);
    rebuildTrayMenu();
    return settings;
  });
  ipcMain.handle('dictation-learning:list', () => {
    return listDictationLearningRecords(getDictationLearningHistoryPath()) as DictationLearningRecord[];
  });
  ipcMain.handle('dictation-corrections:submit', (_event, recordId: string, correctedText: string): DictationCorrectionOutcome => {
    const historyPath = getDictationLearningHistoryPath();
    const settings = loadSettings();
    const outcome: DictationCorrectionOutcome = { pairs: [], ready: [], skipped: [], dictionaryEnabled: settings.dictationDictionaryEnabled };
    const record = listDictationLearningRecords(historyPath).find((item) => item.id === recordId);
    const corrected = typeof correctedText === 'string' ? correctedText.trim() : '';
    if (!record || !corrected) return outcome;
    setDictationLearningCorrectedText(historyPath, recordId, corrected);
    rebuildTrayMenu();
    const submission = submitCorrection({
      correctionsPath: getDictationCorrectionsPath(),
      finalText: record.finalText,
      correctedText: corrected,
      previousCorrectedText: record.correctedText,
      dictionaryText: settings.dictationDictionaryText ?? '',
      nowMs: Date.now(),
    });
    outcome.pairs = submission.pairs;
    outcome.ready = submission.ready;
    outcome.skipped = submission.skipped;
    return outcome;
  });
  ipcMain.handle('dictation-corrections:confirm', (_event, pair: DictationCorrectionPair) => {
    const settings = loadSettings();
    const rule = confirmCorrection({ correctionsPath: getDictationCorrectionsPath(), pair, dictionaryText: settings.dictationDictionaryText ?? '' });
    const nextSettings = rule.added ? saveSettings({ dictationDictionaryText: rule.text }) : settings;
    if (rule.added) sendToWindows('settings:changed', nextSettings);
    return { added: rule.added, reason: rule.added ? undefined : rule.reason, corrections: listCorrections(getDictationCorrectionsPath()), settings: nextSettings };
  });
  ipcMain.handle('dictation-corrections:list', () => listCorrections(getDictationCorrectionsPath()));
  ipcMain.handle('dictation-corrections:remove', (_event, pair: DictationCorrectionPair) => {
    const nextSettings = saveSettings({ dictationDictionaryText: removeDictionaryRule(loadSettings().dictationDictionaryText ?? '', pair) });
    const corrections = forgetCorrection(getDictationCorrectionsPath(), pair);
    sendToWindows('settings:changed', nextSettings);
    return { corrections, settings: nextSettings };
  });
  ipcMain.handle('dictation-learning:add-initial-prompt-term', (_event, term: string) => {
    const settings = loadSettings();
    const nextSettings = saveSettings({
      dictationInitialPromptText: mergeCommaSeparatedTerms(settings.dictationInitialPromptText, term),
    });
    sendToWindows('settings:changed', nextSettings);
    return nextSettings;
  });
  ipcMain.handle('permissions:check-speech', async () => {
    const { command } = getAppleSttCommand();
    if (!existsSync(command) || !readFileSync(command).includes(Buffer.from('--check-speech-permission'))) {
      return { granted: false, available: false };
    }
    return new Promise((resolve) => execFile(command, ['--check-speech-permission'], { timeout: 5_000 }, (error, stdout) => {
      try { resolve({ granted: !error && JSON.parse(stdout).granted === true, available: true }); }
      catch { resolve({ granted: false, available: true }); }
    }));
  });
  ipcMain.handle('permissions:request-speech', async () => {
    const { command } = getAppleSttCommand();
    if (!existsSync(command) || !readFileSync(command).includes(Buffer.from('--request-speech-permission'))) {
      return { granted: false, available: false };
    }
    return new Promise((resolve) => execFile(command, ['--request-speech-permission'], { timeout: 60_000 }, (error, stdout) => {
      try { resolve({ granted: !error && JSON.parse(stdout).granted === true, available: true }); }
      catch { resolve({ granted: false, available: true }); }
    }));
  });
  ipcMain.handle('permissions:targets', () => permissionTargets(process.execPath, getGlobalHotkeyCommand().command));
  ipcMain.handle('permissions:reveal', (_event, which: 'app' | 'helper') => {
    const targets = permissionTargets(process.execPath, getGlobalHotkeyCommand().command);
    const chosen = which === 'helper' ? targets.helper : targets.app;
    if (chosen && existsSync(chosen.path)) shell.showItemInFolder(chosen.path);
    return { ok: Boolean(chosen) };
  });
  ipcMain.handle('permissions:check-accessibility', () => checkAccessibilityPermission());
  ipcMain.handle('permissions:request-accessibility', () => requestAccessibilityPermission());
  ipcMain.handle('permissions:open-accessibility', () => openAccessibilitySettings());
  ipcMain.handle('permissions:check-input-monitoring', () => checkInputMonitoringPermission());
  ipcMain.handle('permissions:request-input-monitoring', () => requestInputMonitoringPermission());
  ipcMain.handle('permissions:open-input-monitoring', () => openInputMonitoringSettings());
  ipcMain.handle('permissions:check-screen-recording', () => checkScreenRecordingPermission());
  ipcMain.handle('permissions:request-screen-recording', () => requestScreenRecordingPermission());
  ipcMain.handle('permissions:open-screen-recording', () => openScreenRecordingSettings());
  ipcMain.handle('dictation:test-hotkey', (_event, binding: DictationHotkeyBinding) => {
    hotkeyListenerMode = 'test';
    nativeHotkeyBridge.startListening(binding);
    return { ok: true };
  });
  // The on-screen check ends the recording at once (same as releasing the hotkey); the X throws the take away and
  // closes the whole overlay immediately, whatever stage the session is in.
  ipcMain.handle('dictation:confirm', async () => {
    if (activeSessionMode !== 'dictation' && !sessionTransitionPromise) return { ok: false };
    emitLocalDictationProcessingState();
    dictationHotkeyPressed = false;
    await stopDictationFromHotkey();
    return { ok: true };
  });
  // A finished warning or error can be closed by hand instead of waiting for its timeout.
  ipcMain.handle('dictation:dismiss', () => {
    hideDictationOverlayNow();
    return { ok: true };
  });
  // The X always closes, whatever stage the take is in and even if no session is behind the overlay any more.
  ipcMain.handle('dictation:cancel', async () => {
    await abandonDictationTake();
    return { ok: true };
  });
  ipcMain.handle('dictation:stop-hotkey-test', () => {
    nativeHotkeyBridge.stopListening();
    restartDictationHotkeyListener();
    return { ok: true };
  });
  ipcMain.handle('session:start', async (_event, config: CaptionConfig) => {
    if (isRetranscribing()) throw new Error('重轉錄音進行中，等它完成（或先取消）再開始，兩者共用運算資源。');
    await runSessionTransition(async () => {
      if (activeSessionMode) {
        await stopActiveSession();
      }
      if (requiresMicrophonePermission(config)) {
        const hasMicAccess = await ensureMicrophoneAccess();
        if (!hasMicAccess) {
          throw new Error('Microphone permission was denied. Allow microphone access in the system prompt or System Settings, then try again.');
        }
      }
      if (shouldPreflightScreenCapturePermission(config)) {
        const screenAccess = requestScreenRecordingPermission();
        if (!screenAccess.granted) {
          throw new Error('Screen recording permission was denied. Allow access in the system prompt or System Settings, then try again.');
        }
      }
      if (config.mode !== 'dictation' && config.translateModel === 'apple-translation') {
        const translation = await prepareAppleTranslation(config.sourceLang, config.targetLang, false, config.sttModel);
        if (translation.status !== 'installed') {
          throw new Error(translation.message ?? '請先在「使用準備」下載 Apple 翻譯語言包。');
        }
      }
      await prepareSession(config);
      bridge.startSession(config);
    });
    rebuildTrayMenu();
    return { ok: true };
  });
  ipcMain.handle('session:update', async (_event, payload) => {
    if (!activeSessionMode || activeSessionMode !== payload?.mode) {
      return { ok: false };
    }
    bridge.updateSession(payload);
    return { ok: true };
  });
  ipcMain.handle('session:stop', async () => {
    await runSessionTransition(async () => {
      await stopActiveSession();
    });
    rebuildTrayMenu();
    return { ok: true };
  });
  ipcMain.handle('session:pause', () => {
    if (activeSessionMode !== 'meeting') throw new Error('只有進行中的會議可以停止收音。');
    bridge.pauseSession();
    return { ok: true };
  });
  ipcMain.handle('session:resume', () => {
    if (activeSessionMode !== 'meeting') throw new Error('目前沒有進行中的會議。');
    bridge.resumeSession();
    return { ok: true };
  });
  ipcMain.handle('session:devices', async () => {
    const { command: sidecarCmd, args: sidecarArgs } = getSidecarCommand();
    const output = execFileSync(sidecarCmd, [...sidecarArgs, '--list-devices'], {
      cwd: getSpawnCwd(),
      encoding: 'utf-8',
    });
    const devices = JSON.parse(output) as Array<{ id: string; label: string; kind: string }>;
    if (devices.length === 0) {
      throw new Error('No audio devices were detected. Check microphone permission and connected audio devices, then restart the app.');
    }
    return devices;
  });
  ipcMain.handle('meeting:enroll-local-speaker', async (_event, request: MeetingEnrollSpeakerRequest) => {
    const hasAccess = await ensureMicrophoneAccess();
    if (!hasAccess) {
      throw new Error('Microphone permission was denied. Allow microphone access in System Settings and restart the app.');
    }
    if (!request?.deviceId) {
      throw new Error('A microphone device must be selected before speaker enrollment.');
    }
    return runMeetingLocalSpeakerEnrollment(request);
  });
  ipcMain.handle('app:show-settings', () => {
    showSettingsWindow();
    return { ok: true };
  });
  ipcMain.handle('app:hide-settings', () => {
    settingsWindow?.hide();
    return { ok: true };
  });
  ipcMain.handle('app:minimize-settings', () => {
    settingsWindow?.minimize();
    return { ok: true };
  });
  ipcMain.handle('app:toggle-settings-maximize', () => {
    if (!settingsWindow || settingsWindow.isDestroyed()) {
      return { ok: false };
    }
    if (settingsWindow.isMaximized()) {
      settingsWindow.unmaximize();
    } else {
      settingsWindow.maximize();
    }
    return { ok: true };
  });
  ipcMain.handle('app:relaunch', () => {
    isQuitting = true;
    app.relaunch();
    app.quit();
    return { ok: true };
  });
  ipcMain.handle('overlay:get-position', () => {
    return overlayWindow?.getPosition() ?? [0, 0];
  });
  ipcMain.handle('overlay:set-position', (_event, x: number, y: number) => {
    overlayWindow?.setPosition(Math.round(x), Math.round(y));
  });
  ipcMain.handle('overlay:get-bounds', () => {
    return overlayWindow?.getBounds() ?? getDefaultSubtitleOverlayBounds();
  });
  ipcMain.handle('overlay:set-bounds', (_event, partial: Partial<OverlayBounds>) => {
    if (!overlayWindow) {
      return getDefaultSubtitleOverlayBounds();
    }
    const current = overlayWindow.getBounds();
    const next = {
      x: partial.x ?? current.x,
      y: partial.y ?? current.y,
      width: Math.max(MIN_SUBTITLE_OVERLAY_WIDTH, partial.width ?? current.width),
      height: Math.max(MIN_SUBTITLE_OVERLAY_HEIGHT, partial.height ?? current.height),
    };
    overlayWindow.setBounds(next);
    persistOverlayBounds();
    return overlayWindow.getBounds();
  });
  ipcMain.handle('save:choose-directory', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '選擇字幕保存位置',
    });
    if (result.canceled || !result.filePaths[0]) {
      return null;
    }
    return result.filePaths[0];
  });
  ipcMain.handle('save:open-directory', (_event, directory?: string) => {
    const settings = loadSettings();
    const targetDirectory = (directory && directory.trim()) || settings.saveDirectory;
    if (targetDirectory && existsSync(targetDirectory)) {
      shell.openPath(targetDirectory);
    }
    return { ok: true };
  });
  ipcMain.handle('meeting:generate-copilot-insights', (_event, request: MeetingCopilotInsightsRequest) => {
    return runMeetingCopilotInsights(request);
  });
  ipcMain.handle('meeting:retranscribe', (_event, transcriptPath?: string) => runMeetingRetranscribe(transcriptPath));
  ipcMain.handle('meeting:retranscribe-cancel', () => { cancelRetranscribe(); });
  ipcMain.handle('meeting:warm-notes', (_event, request: MeetingFullNotesRequest) => warmMeetingNotes(request));
  ipcMain.handle('meeting:generate-full-notes', (_event, request: MeetingFullNotesRequest) => {
    return runMeetingFullNotes(request);
  });
  ipcMain.handle('meeting:generate-notes', (_event, request: MeetingNotesRequest) => {
    return runMeetingNotesGeneration(request);
  });
  ipcMain.handle('meeting:export-report', (_event, request: MeetingReportRequest) => {
    return runMeetingReportExport(request);
  });
  ipcMain.handle('translation:status', (_event, source: string, target: string, model: string) => prepareAppleTranslation(source, target, false, model));
  ipcMain.handle('intelligence:status', () => runAppleIntelligence(getAppleIntelligencePath()));
  ipcMain.handle('translation:prepare', (_event, source: string, target: string, model: string) => prepareAppleTranslation(source, target, true, model));
  ipcMain.handle('permissions:check-microphone', () => ({ granted: systemPreferences.getMediaAccessStatus('microphone') === 'granted' }));
  ipcMain.handle('permissions:request-microphone', async () => {
    const granted = await systemPreferences.askForMediaAccess('microphone');
    return { granted };
  });
  ipcMain.handle('models:check', () => {
    return modelDownloader.checkStatus();
  });
  ipcMain.handle('models:download', () => {
    modelDownloader.downloadAll().catch((err: Error) => {
      sendToWindows('models:error', err.message);
    });
    return { ok: true };
  });
  ipcMain.handle('models:download-one', (_event, modelKey: string) => {
    modelDownloader.downloadOne(modelKey).catch((err: Error) => {
      sendToWindows('models:error', err.message);
    });
    return { ok: true };
  });

  ipcMain.handle('models:delete-retired', () => {
    modelDownloader.deleteRetiredModels();
    return modelDownloader.checkStatus();
  });
  ipcMain.handle('models:delete', (_event, modelKey: string) => {
    modelDownloader.deleteModel(modelKey);
    return modelDownloader.checkStatus();
  });
  modelDownloader.on('progress', (progress: ModelDownloadProgress) => {
    sendToWindows('models:progress', progress);
  });
  modelDownloader.on('done', (status: unknown) => {
    sendToWindows('models:done', status);
  });
  nativeHotkeyBridge.on('event', forwardHotkeyEvent);
  restartDictationHotkeyListener();

  ipcMain.handle('overlay:get-mode', () => ({ mode: overlayMode }));
  ipcMain.handle('overlay:get-visible', () => ({ visible: Boolean(overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) }));
  ipcMain.handle('overlay:show', () => {
    if (activeSessionMode === 'dictation') throw new Error('請先完成這次聽寫，再開啟字幕預覽。');
    overlaySuppressed = false;
    setOverlayMode(activeSessionMode === 'subtitle' || activeSessionMode === 'meeting' ? activeSessionMode : 'preview');
    if (!overlayWindow || overlayWindow.isDestroyed()) {
      createOverlayWindow();
    }
    restoreSubtitleOverlayBounds();
    overlayWindow?.showInactive();
    rebuildTrayMenu();
    return { ok: true };
  });
  ipcMain.handle('overlay:hide', () => {
    // The animated icon calls this before opening settings. While a dictation is being recorded or transcribed its
    // overlay stays: it is the only sign the microphone is on, and hiding it would discard the take.
    if (overlayMode === 'dictation'
      && (activeSessionMode === 'dictation' || stoppingDictationSessionId || finalizingDictationSessionId)) {
      return { ok: true };
    }
    return hideSubtitleOverlayAndStopSessionIfNeeded().then(() => ({ ok: true }));
  });

  // Start sidecar AFTER all IPC handlers are registered
  try {
    bindBridge();
  } catch (err) {
    console.error('Failed to start sidecar bridge:', err);
  }

});

app.on('activate', () => {
  // Clicking the always-on-top subtitle overlay can activate the app on macOS.
  // When the overlay is visible, avoid forcing the settings window to the front.
  const behavior = getActivateBehavior({
    settingsVisible: isWindowVisible(settingsWindow),
    overlayVisible: isWindowVisible(overlayWindow),
  });
  if (behavior === 'noop') {
    return;
  }
  showSettingsWindow();
});

app.on('before-quit', () => {
  isQuitting = true;
  cancelRetranscribe();
  nativeHotkeyBridge.stopListening();
  bridge.dispose();
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});
