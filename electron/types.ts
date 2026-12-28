import type { EngineChange } from './pruned-engines.js';
/** `paused`: a meeting that is still open but not listening. */
export type SessionState = 'idle' | 'connecting' | 'streaming' | 'paused' | 'error' | 'stopped';
export type SessionMode = 'subtitle' | 'dictation' | 'meeting';
export type DictationOutputAction = 'copy' | 'paste' | 'copy-and-paste';

export interface DictationHotkeyBinding {
  keyCode: number;
  modifiers: string[];
}

export interface DictationHotkeyEvent {
  type: 'listener_ready' | 'hotkey_down' | 'hotkey_up' | 'permission_status' | 'error' | 'listener_stopped';
  keyCode?: number;
  modifiers?: Record<string, boolean>;
  cancelled?: boolean;
  /** A release the helper worked out from the key state because the event itself never came. */
  recovered?: boolean;
  trusted?: boolean;
  message?: string;
}

export interface CaptionConfig {
  mode: SessionMode;
  sessionId: string;
  deviceId: string;
  outputDeviceId: string;
  sourceLang: string;
  targetLang: string;
  sttModel: string;
  translateModel: string;
  chunkMs: number;
  partialStableMs: number;
  beamSize: number;
  bestOf: number;
  vadFilter: boolean;
  conditionOnPrev: boolean;
  dictationRewriteMode?: 'disabled' | 'rules' | 'rules-and-cloud' | 'rules-and-local-llm';
  dictationCloudEnhancementEnabled?: boolean;
  dictationOutputStyle?: 'literal' | 'polished';
  dictationInitialPromptText?: string;
  dictationDictionaryText?: string;
  dictationHotwords?: string;
  dictationVocabularyContext?: string;
  dictationProperNounCorrectionEnabled?: boolean;
  dictationPersonalGlossary?: string;
  dictationCloudApiKey?: string;
  dictationCloudModel?: string;
  dictationCloudLlmPrompt?: string;
  dictationMaxRewriteExpansionRatio?: number;
  dictationLocalLlmModel?: string;
  dictationLocalLlmRunner?: string;
  dictationLocalLlmPrompt?: string;
  meetingSourceMode?: 'system-audio' | 'microphone' | 'dual';
  meetingSpeakerLabelsEnabled?: boolean;
  meetingMicrophoneLabel?: string;
  meetingSystemLabel?: string;
  meetingLocalSpeakerVerificationEnabled?: boolean;
  meetingLocalSpeakerProfileId?: string;
  meetingLocalSpeakerFingerprint?: string;
  meetingNotesPrompt?: string;
  meetingSaveTranscript?: boolean;
  /** Personal dictionary the sidecar applies to meeting text (see buildMeetingDictionaryField). */
  meetingDictionaryText?: string;
  /** Tell apart voices inside one source (needs the speaker model; the main process resolves its path). */
  meetingDiarizationEnabled?: boolean;
  /** Cosine threshold for starting a new speaker: higher splits more readily. */
  meetingDiarizationThreshold?: number;
  /** How many people are in the meeting, when the user knows: an upper bound for the speaker count. Empty/null = automatic. */
  meetingExpectedSpeakers?: number | null;
  meetingSpeakerModelPath?: string;
  meetingTranscriptDirectory?: string;
  /** Named pipe path for Electron-driven system audio capture (SCK via desktopCapturer). */
  sckPipePath?: string;
  /** Sample rate of the system audio capture (e.g. 48000). Sidecar resamples to 16kHz. */
  sckSampleRate?: number;
}

export interface SessionUpdatePayload {
  mode: SessionMode;
  sourceLang?: string;
  targetLang?: string;
  translateModel?: string;
  partialStableMs?: number;
  meetingSpeakerLabelsEnabled?: boolean;
}

interface SessionScopedEvent {
  mode: SessionMode;
  sessionId: string;
}

export interface PartialCaptionEvent extends SessionScopedEvent {
  type: 'partial_caption';
  segmentId: string;
  sourceText: string;
  startedAtMs: number;
  updatedAtMs: number;
  /** Meetings with two sources: whose live words these are (each source has its own recognizer). */
  source?: 'microphone' | 'system';
}

export interface FinalCaptionEvent extends SessionScopedEvent {
  type: 'final_caption';
  segmentId: string;
  sourceText: string;
  translatedText: string;
  startedAtMs: number;
  endedAtMs: number;
  latencyMs: number;
  confidence?: number;
  detectedLang?: string;
}

export interface MetricsEvent extends SessionScopedEvent {
  type: 'metrics';
  inputLevel: number;
  processingLagMs: number;
  queueDepth: number;
}

export interface SessionStateEvent extends SessionScopedEvent {
  type: 'session_state';
  state: SessionState;
  detail?: string;
}

export interface DictationStateEvent extends SessionScopedEvent {
  type: 'dictation_state';
  state: 'idle' | 'recording' | 'capturing' | 'processing' | 'done' | 'stopped' | 'error';
  detail?: string;
}

export interface DictationFinalEvent extends SessionScopedEvent {
  type: 'dictation_final';
  literalTranscript: string;
  dictionaryText: string;
  finalText: string;
  /** Local punctuation and number formatting of finalText, used when the take is not polished. */
  localText?: string;
  initialPromptText?: string;
  matchedCorrections?: string[];
  rewriteBackend: 'disabled' | 'rules' | 'cloud-llm' | 'local-llm' | 'apple-intelligence';
  rewriteApplied: boolean;
  fallbackReason?: string;
  chunkCount?: number;
  startedAtMs: number;
  endedAtMs: number;
  latencyMs: number;
}

export interface DictationLearningCandidate {
  id: string;
  term: string;
  kind: 'initial-prompt' | 'dictionary-entry';
  source: 'final-text' | 'transcript-diff';
  incorrect?: string;
  correct?: string;
}

export interface DictationLearningRecord {
  id: string;
  sessionId: string;
  createdAtMs: number;
  sourceLang: string;
  literalTranscript: string;
  dictionaryText: string;
  finalText: string;
  rewriteBackend: 'disabled' | 'rules' | 'cloud-llm' | 'local-llm' | 'apple-intelligence';
  rewriteApplied: boolean;
  latencyMs: number;
  candidates: DictationLearningCandidate[];
  correctedText?: string;
}

export type MeetingSpeakerKind = 'source-default' | 'verified-local' | 'unverified-local' | 'remote-default';

export interface MeetingCaptionEvent extends SessionScopedEvent {
  type: 'meeting_caption';
  segmentId: string;
  turnId?: string;
  speakerId: string;
  speakerLabel?: string;
  speakerKind?: MeetingSpeakerKind;
  speakerProfileId?: string;
  speakerMatchConfidence?: number;
  source: 'microphone' | 'system';
  sourceLang?: string;
  targetLang: string;
  text: string;
  translatedText?: string;
  tsStartMs: number;
  tsEndMs: number;
}

/** Sent once when a meeting ends: every segment's speaker after the whole meeting was grouped again. */
export interface MeetingSpeakersRelabeledEvent extends SessionScopedEvent {
  type: 'meeting_speakers_relabeled';
  entries: Array<{ segmentId: string; speakerId: string; speakerLabel: string; turnId: string }>;
}

export interface MeetingNotesRequest {
  transcriptId: string;
  targetLang: string;
  promptTemplate: string;
  includeActionItems: boolean;
  includeRisks: boolean;
  includeSpeakerNames: boolean;
  transcriptText?: string;
}

export interface MeetingNotesResult {
  summary: string;
  actionItems: string[];
  risks: string[];
  decisions: string[];
  rawPrompt: string;
}

export interface MeetingCopilotInsightsRequest {
  transcriptText: string;
  targetLang: string;
  /** 'recent' (default) reads the last 2000 characters; 'full' reads windows across the whole meeting. */
  scope?: 'recent' | 'full';
}

export interface MeetingCopilotInsightsResult {
  summary: string;
  topics: string[];
  reminders: string[];
  /** The transcript quote behind each reminder, aligned by index with `reminders`. */
  reminderEvidence: string[];
  /**
   * The model's content check refused the version that quotes the transcript, so some or all of the text was summarized
   * without reminders; the window shows a note instead of an empty list.
   */
  remindersSkipped?: boolean;
  /** Whole-meeting runs only: how much of the transcript the windows covered. */
  coverage?: { analyzedChars: number; totalChars: number; windows: number; failedWindows: number };
  /** Whole-meeting runs only: some windows or the final merge failed, so the result is incomplete. */
  partial?: boolean;
}

export interface MeetingFullNotesRequest {
  transcriptText: string;
  targetLang: string;
}

export interface MeetingFullNotesResult {
  /** The notes, as Markdown: one "## " section per topic, and a "## 下一步" section when someone committed to something. */
  markdown: string;
  /** How the transcript was read: parts summarised, then merged. `reducedLevels` counts the extra merge rounds. */
  coverage: { totalChars: number; analyzedChars: number; parts: number; failedParts: number; reducedLevels: number };
  /** Some part failed, so the notes do not cover the whole meeting. */
  partial: boolean;
  /** Numbers in the notes that appear nowhere in the transcript: a sign the model made something up. */
  unverifiedNumbers: string[];
}

export interface MeetingRetranscribeMeta {
  /** The candidate is only a proposal: the original transcript is never changed. */
  status: 'CANDIDATE';
  transcriptFile: string;
  audioFile: string;
  engine: string;
  /** 'aligned', or why the old transcript's clock and the recording disagree (labels are then only a guess). */
  alignment: string;
  segments: number;
  /** Segments whose speaker label is 未定 or 混合. */
  undecidedLabels: number;
  oldSegments: number;
  audioSeconds: number;
  elapsedSeconds: number;
  peakRssMb: number;
  createdAt: string;
}

export interface MeetingRetranscribeResult {
  candidatePath: string;
  meta: MeetingRetranscribeMeta;
  /** The candidate as `[HH:MM:SS] label: text` lines, ready for the notes feature. */
  transcriptText: string;
}

export interface MeetingReportRequest {
  transcriptId: string;
  transcriptText?: string;
  notes?: MeetingNotesResult | null;
  title?: string;
}

export interface MeetingReportResult {
  path: string;
}

export interface MeetingEnrollSpeakerRequest {
  deviceId: string;
  durationSec?: number;
}

export interface MeetingEnrollSpeakerResult {
  profileId: string;
  fingerprint: string;
  sampleDurationMs: number;
  enrolledAtMs: number;
  speechRatio?: number;
  qualityScore?: number;
}

export interface DictationOutputStatusEvent {
  type: 'dictation_output_status';
  action: DictationOutputAction;
  status: 'copied' | 'pasted' | 'fallback';
  detail?: string;
}

export interface SessionStoppedAckEvent extends SessionScopedEvent {
  type: 'session_stopped_ack';
}

export interface ErrorEvent extends SessionScopedEvent {
  type: 'error';
  code: string;
  message: string;
  recoverable: boolean;
}

/** Words recognised so far in a dictation that is still recording. Display only: never copied or pasted. */
export interface DictationPartialEvent extends SessionScopedEvent {
  type: 'dictation_partial';
  text: string;
}

export type SidecarEvent =
  | PartialCaptionEvent
  | FinalCaptionEvent
  | MetricsEvent
  | SessionStateEvent
  | DictationStateEvent
  | DictationFinalEvent
  | DictationPartialEvent
  | MeetingCaptionEvent
  | MeetingSpeakersRelabeledEvent
  | SessionStoppedAckEvent
  | ErrorEvent;

export interface CaptionRecord {
  segmentId: string;
  sourceText: string;
  translatedText?: string;
  startedAtMs: number;
  endedAtMs?: number;
  isFinal: boolean;
}

export interface AppSettings {
  deviceId?: string;
  subtitleDeviceId: string;
  dictationDeviceId: string;
  dictationEnabled: boolean;
  dictationWarmMicEnabled: boolean;
  outputDeviceId: string;
  dictationSttModel: string;
  dictationSourceLang: string;
  dictationHotkey: DictationHotkeyBinding;
  sourceLang: string;
  targetLang: string;
  sttModel: string;
  translateModel: string;
  subtitleChunkMs: number;
  subtitlePartialStableMs: number;
  subtitleVadMode: 'aggressive' | 'balanced';
  meetingPartialStableMs: number;
  dictationChunkMs: number;
  dictationEndpointMs: number;
  dictationVadMode: 'conservative' | 'balanced';
  chunkMs: number;
  partialStableMs: number;
  beamSize: number;
  bestOf: number;
  vadFilter: boolean;
  conditionOnPrev: boolean;
  dictationOutputAction: DictationOutputAction;
  dictationRewriteMode: 'disabled' | 'rules' | 'rules-and-cloud' | 'rules-and-local-llm';
  dictationAppleIntelligenceEnabled: boolean;
  dictationCloudEnhancementEnabled: boolean;
  dictationOutputStyle: 'literal' | 'polished';
  dictationMaxRewriteExpansionRatio: number;
  dictationInitialPromptText: string;
  dictationDictionaryEnabled: boolean;
  dictationDictionaryText: string;
  /** Words only the Qwen3-ASR hot-word list uses (most important first); the initial prompt also feeds Whisper engines. */
  dictationHotwords: string;
  dictationVocabularyContext: string;
  dictationProperNounCorrectionEnabled: boolean;
  dictationPersonalGlossary: string;
  dictationCloudApiKey: string;
  dictationCloudModel: string;
  dictationCloudLlmPrompt: string;
  dictationLocalLlmModel: string;
  dictationLocalLlmRunner: string;
  dictationLocalLlmPrompt: string;
  meetingMicDeviceId: string;
  meetingSystemAudioDeviceId: string;
  meetingSourceMode: 'system-audio' | 'microphone' | 'dual';
  meetingSourceLang: string;
  meetingTargetLang: string;
  meetingSttModel: string;
  /** Engines that replaced removed ones, shown once until the user dismisses it. */
  engineMigrationNotice: EngineChange[];
  meetingTranslateModel: string;
  meetingSpeakerLabelsEnabled: boolean;
  /** Apply the personal dictionary (dictation settings) to live meeting text and imported audio. */
  meetingApplyDictionary: boolean;
  /** Names given to the speakers of the current meeting, keyed by speaker id; cleared when a new meeting starts. */
  meetingSpeakerNames: Record<string, string>;
  /** Open the floating caption window when a meeting starts (it can still be closed or reopened during the meeting). */
  meetingOverlayEnabled: boolean;
  /** Label different voices inside the same source (我方 / 我方 2, 遠端 / 遠端 2); needs the speaker model download. */
  meetingDiarizationEnabled: boolean;
  /** How readily a different voice becomes a new speaker: 0.45 low, 0.6 medium, 0.72 high. */
  meetingDiarizationThreshold: number;
  /** Optional number of people in the meeting (1-8); null leaves it to the app. It caps the speakers and the final regrouping. */
  meetingExpectedSpeakers: number | null;
  /** What the floating meeting overlay shows for each line. */
  meetingOverlayContent: 'both' | 'translation-only';
  meetingMicrophoneLabel: string;
  meetingSystemLabel: string;
  meetingLocalSpeakerVerificationEnabled: boolean;
  meetingLocalSpeakerProfileId: string;
  meetingLocalSpeakerFingerprint: string;
  meetingLocalSpeakerEnrolledAtMs: number;
  meetingNotesPrompt: string;
  meetingSaveTranscript: boolean;
  /** While a meeting runs, summarise its finished parts in the background so the final notes are quick. */
  meetingLiveNotes: boolean;
  meetingTranscriptDirectory: string;
  saveEnabled: boolean;
  saveDirectory: string;
  overlayOpacity: number;
  overlayFontScale: number;
  overlayPosition: 'top' | 'bottom';
  overlayX: number;
  overlayY: number;
  overlayWidth: number;
  overlayHeight: number;
}

export interface OverlayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A downloaded model of a removed engine that is still on disk. */
export interface RetiredModel { key: string; name: string; bytes: number }

export interface ModelStatus {
  sensevoice: boolean;
  breezeGguf: boolean;
  breezeGgufRuntime: boolean;
  teaAsr: boolean;
  teaAsrRuntime: boolean;
  vad: boolean;
  speakerEmbedding: boolean;
  punctuation: boolean;
  ffmpeg: boolean;
  ready: boolean;
  retired: RetiredModel[];
}

export interface ModelDownloadProgress {
  stage: 'sensevoice' | 'breeze-gguf' | 'tea-asr' | 'vad' | 'speaker' | 'punctuation' | 'extracting';
  percent: number;
  downloadedMB: number;
  totalMB: number;
}

export interface AppleIntelligenceReply {
  status: 'ok' | 'available' | 'unavailable' | 'error';
  text?: string;
  reason?: string;
  supportsChinese?: boolean;
  supportsEnglish?: boolean;
  /** Tokens the system model reads and writes at once (reported by `--status`). */
  contextSize?: number;
}

export interface AppleTranslationStatus {
  status: 'installed' | 'supported' | 'unsupported' | 'error';
  message?: string;
}

export interface DictationCorrectionPair {
  wrong: string;
  right: string;
}

export interface DictationStoredCorrection extends DictationCorrectionPair {
  count: number;
  firstAtMs: number;
  lastAtMs: number;
  promoted: boolean;
  pending?: boolean;
}

export interface DictationCorrectionOutcome {
  pairs: DictationCorrectionPair[];
  ready: DictationCorrectionPair[];
  skipped: Array<DictationCorrectionPair & { reason: 'duplicate' | 'conflict' }>;
  dictionaryEnabled: boolean;
}
