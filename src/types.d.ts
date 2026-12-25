import type { AppSettings, CaptionConfig, DictationCorrectionOutcome, DictationCorrectionPair, DictationHotkeyBinding, DictationHotkeyEvent, DictationLearningRecord, DictationOutputStatusEvent, DictationStoredCorrection, MeetingCopilotInsightsRequest, MeetingCopilotInsightsResult, MeetingEnrollSpeakerRequest, MeetingEnrollSpeakerResult, MeetingFullNotesRequest, MeetingFullNotesResult, MeetingNotesRequest, MeetingNotesResult, MeetingRetranscribeResult, MeetingReportRequest, MeetingReportResult, ModelDownloadProgress, ModelStatus, OverlayBounds, SessionUpdatePayload, SidecarEvent } from '../electron/types.js';

type SubscribeMap = {
  'sidecar:event': SidecarEvent;
  'dictation:hotkey-event': DictationHotkeyEvent;
  'dictation:output-status': DictationOutputStatusEvent;
  'dictation:starting': Record<string, never>;
  'overlay:mode': { mode: 'hidden' | 'subtitle' | 'meeting' | 'dictation' | 'preview' };
  'overlay:visible': { visible: boolean };
  'settings:changed': AppSettings;
  'models:progress': ModelDownloadProgress;
  'models:done': ModelStatus;
  'models:error': string;
  'meeting:retranscribe-progress': number;
};

declare global {
  interface Window {
    app: {
      loadSettings(): Promise<AppSettings>;
      saveSettings(partial: Partial<AppSettings>): Promise<AppSettings>;
      listDictationLearningRecords(): Promise<DictationLearningRecord[]>;
      submitDictationCorrection(recordId: string, correctedText: string): Promise<DictationCorrectionOutcome>;
      listDictationCorrections(): Promise<DictationStoredCorrection[]>;
      confirmDictationCorrection(pair: DictationCorrectionPair): Promise<{ added: boolean; reason?: 'duplicate' | 'conflict'; corrections: DictationStoredCorrection[]; settings: AppSettings }>;
      removeDictationCorrection(pair: DictationCorrectionPair): Promise<{ corrections: DictationStoredCorrection[]; settings: AppSettings }>;
      addDictationInitialPromptTerm(term: string): Promise<AppSettings>;
      startSession(config: CaptionConfig): Promise<{ ok: boolean }>;
      updateSession(payload: SessionUpdatePayload): Promise<{ ok: boolean }>;
      pauseSession(): Promise<{ ok: boolean }>;
      resumeSession(): Promise<{ ok: boolean }>;
      stopSession(): Promise<{ ok: boolean }>;
      listDevices(): Promise<Array<{ id: string; label: string; kind: string }>>;
      showSettings(): Promise<{ ok: boolean }>;
      hideSettings(): Promise<{ ok: boolean }>;
      minimizeSettings(): Promise<{ ok: boolean }>;
      toggleSettingsMaximize(): Promise<{ ok: boolean }>;
      relaunchApp(): Promise<{ ok: boolean }>;
      getOverlayPosition(): Promise<[number, number]>;
      setOverlayPosition(x: number, y: number): Promise<void>;
      getOverlayBounds(): Promise<OverlayBounds>;
      setOverlayBounds(bounds: Partial<OverlayBounds>): Promise<OverlayBounds>;
      getOverlayMode(): Promise<{ mode: 'hidden' | 'subtitle' | 'meeting' | 'dictation' | 'preview' }>;
      getOverlayVisible(): Promise<{ visible: boolean }>;
      showOverlay(): Promise<{ ok: boolean }>;
      hideOverlay(): Promise<{ ok: boolean }>;
      chooseSaveDirectory(): Promise<string | null>;
      openSaveDirectory(directory?: string): Promise<{ ok: boolean }>;
      checkAppleTranslation(source: string, target: string, model?: string): Promise<import('../electron/types.js').AppleTranslationStatus>;
      checkAppleIntelligence(): Promise<import('../electron/types.js').AppleIntelligenceReply>;
      prepareAppleTranslation(source: string, target: string, model?: string): Promise<import('../electron/types.js').AppleTranslationStatus>;
      checkMicrophonePermission(): Promise<{ granted: boolean }>;
      requestMicrophonePermission(): Promise<{ granted: boolean }>;
      checkModels(): Promise<ModelStatus>;
      downloadModels(): Promise<{ ok: boolean }>;
      downloadModel(modelKey: string): Promise<{ ok: boolean }>;
      checkSpeechPermission(): Promise<{ granted: boolean; available: boolean }>;
      requestSpeechPermission(): Promise<{ granted: boolean; available: boolean }>;
      checkAccessibilityPermission(): Promise<{ trusted: boolean; status: string }>;
      requestAccessibilityPermission(): Promise<{ trusted: boolean; status: string }>;
      openAccessibilitySettings(): Promise<{ ok: boolean }>;
      getPermissionTargets(): Promise<{ app: { name: string; path: string } | null; helper: { name: string; path: string } | null }>;
      revealPermissionTarget(which: 'app' | 'helper'): Promise<{ ok: boolean }>;
      checkInputMonitoringPermission(): Promise<{ trusted: boolean; available: boolean; detail?: string }>;
      requestInputMonitoringPermission(): Promise<{ trusted: boolean; available: boolean; detail?: string }>;
      openInputMonitoringSettings(): Promise<{ ok: boolean }>;
      checkScreenRecordingPermission(): Promise<{ granted: boolean; detail?: string }>;
      requestScreenRecordingPermission(): Promise<{ granted: boolean; detail?: string }>;
      openScreenRecordingSettings(): Promise<{ ok: boolean }>;
      testDictationHotkey(binding: DictationHotkeyBinding): Promise<{ ok: boolean }>;
      stopDictationHotkeyTest(): Promise<{ ok: boolean }>;
      confirmDictation(): Promise<{ ok: boolean }>;
      cancelDictation(): Promise<{ ok: boolean }>;
      dismissDictation(): Promise<{ ok: boolean }>;
      deleteModel(modelKey: string): Promise<ModelStatus>;
      deleteRetiredModels(): Promise<ModelStatus>;
      enrollMeetingLocalSpeaker(request: MeetingEnrollSpeakerRequest): Promise<MeetingEnrollSpeakerResult>;
      generateMeetingCopilotInsights(request: MeetingCopilotInsightsRequest): Promise<MeetingCopilotInsightsResult>;
      retranscribeMeeting(transcriptPath?: string): Promise<MeetingRetranscribeResult>;
      cancelRetranscribeMeeting(): Promise<void>;
      warmMeetingNotes(request: MeetingFullNotesRequest): Promise<number>;
      generateMeetingFullNotes(request: MeetingFullNotesRequest): Promise<MeetingFullNotesResult>;
      generateMeetingNotes(request: MeetingNotesRequest): Promise<MeetingNotesResult>;
      exportMeetingReport(request: MeetingReportRequest): Promise<MeetingReportResult>;
      subscribe<K extends keyof SubscribeMap>(
        eventName: K,
        handler: (payload: SubscribeMap[K]) => void,
      ): () => void;
    };
  }
}

export {};
