import { shouldRenderSubtitleOverlay, getSubtitlePreview, type OverlayMode } from './overlay-preview.js';
import { createSettingsSaveQueue, type SettingsSaveQueue, type SettingsSaveStatus } from './settings-save-queue.js';
import { buildDictationVocabularyFields, buildMeetingDictionaryField } from '../electron/dictation-session-fields.js';
import { SetupPanel } from './SetupPanel.js';
import { isMeetingSetupCollapsed, isMeetingSetupCollapsible, type MeetingSetupChoice } from './meeting-setup-collapse.js';
import { Switch } from './Switch.js';
import { getEngineStatus, isEngineUsable, SessionSetup } from './SessionSetup.js';
import { DefaultTags, EngineFacts, ModelComparison } from './ModelFacts.js';
import { RetiredModelsCard, runRetiredCleanup } from './RetiredModelsCard.js';
import { ENGINE_METRICS, engineMetrics, formatDownload, summarizeEngine } from './model-metrics.js';
import { fallbackEngine } from './engine-fallback.js';
import { PRUNED_ENGINES } from '../electron/pruned-engines.js';
import { DEFAULT_ENGINES, type EngineFeature } from '../electron/default-engines.js';
import { DictationCorrectionCard } from './DictationCorrectionCard.js';
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppSettings,
  CaptionConfig,
  DictationHotkeyBinding,
  DictationOutputAction,
  MeetingCopilotInsightsResult,
  MeetingFullNotesResult,
  MeetingRetranscribeResult,
  MeetingSpeakerKind,
  ModelDownloadProgress,
  ModelStatus,
  SessionMode,
  SidecarEvent,
} from '../electron/types.js';
import { applySettingsOverlayStyle, initialViewState, reduceSidecarEvent } from './caption-state.js';
import { defaultDurationsForEngine, learnStageDuration, progressFraction, stageIsRunningLong, type StageDurations, type TimedStage } from './dictation-progress-model.js';
import { getDictationPreviewText, getDictationProgress, initialDictationViewState, reduceDictationEvent, reduceDictationOutputStatus, reduceDictationStarting } from './dictation-state.js';
import { pickPreferredInputDevice, resolveDictationDeviceId, SYSTEM_DEFAULT_DEVICE_ID } from './device-preferences.js';
import { getDictationHotkeyLabel, isModifierOnlyHotkey, validateDictationHotkey } from './dictation-hotkey.js';
import { currentPartials, initialMeetingViewState, reduceMeetingEvent } from './meeting-state.js';
import { buildMeetingTurns, turnLines } from './meeting-turns.js';
import { buildMeetingOverlayRows } from './meeting-overlay.js';
import { formatMeetingTimestamp, getMeetingSpeakerLabel } from './meeting-format.js';
import { withSpeakerName } from '../electron/speaker-names.js';
import { MAX_EXPECTED_SPEAKERS, normalizeExpectedSpeakers } from '../electron/expected-speakers.js';
import { MeetingTranscriptCard } from './MeetingTranscriptCard.js';
import { buildMeetingExport, type MeetingExportFormat } from './meeting-export.js';
import {
  getDefaultSubtitleTargetLang,
  isTranslationEnabled,
  resolveSttModelForSourceLang,
  resolveTargetLangForSourceLang,
} from './session-settings-logic.js';

const GROQ_MODEL_OPTIONS = [
  { value: 'auto', label: '自動選擇（推薦）' },
  { value: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B' },
  { value: 'custom', label: '自訂模型' },
] as const;

function isOverlayRoute() {
  return window.location.hash === '#overlay';
}

const stageDurationStorageKey = (engine: string) => `bicaption.dictationStageMs.v2.${engine}`;

function loadStageDurations(engine: string): StageDurations {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(stageDurationStorageKey(engine)) ?? 'null');
    if (parsed && ['transcribing', 'transcribingPerSecond', 'polishing', 'outputting'].every((key) => Number.isFinite(parsed[key]) && parsed[key] >= 0)) {
      return parsed as StageDurations;
    }
  } catch {
    // storage can be unavailable or hold junk; fall back to the measured defaults
  }
  return defaultDurationsForEngine(engine);
}

function saveStageDurations(engine: string, durations: StageDurations) {
  try {
    window.localStorage.setItem(stageDurationStorageKey(engine), JSON.stringify(durations));
  } catch {
    // best effort
  }
}

/**
 * Bar position for the work after the key is released. The stage comes from real events; within it the bar advances
 * against how long that stage has really taken here for this engine (recognition scaled by how long you spoke), and it
 * only reaches 100% when the output is actually done.
 */
function useDictationBar(stageName: string | undefined, polishEnabled: boolean, engine: string): { fraction: number | null; runningLong: boolean } {
  const [state, setState] = useState<{ fraction: number | null; runningLong: boolean }>({ fraction: null, runningLong: false });
  const durationsRef = useRef<StageDurations>(defaultDurationsForEngine(engine));
  const loadedEngineRef = useRef<string | null>(null);
  const currentRef = useRef<{ stage: TimedStage | null; startedAt: number }>({ stage: null, startedAt: 0 });
  const listeningStartedRef = useRef<number | null>(null);
  const recordedMsRef = useRef(0);
  const timedStage: TimedStage | null = stageName === 'transcribing' || stageName === 'polishing' || stageName === 'outputting' ? stageName : null;
  const finished = stageName === 'finished';

  useEffect(() => {
    if (loadedEngineRef.current !== engine) {
      durationsRef.current = loadStageDurations(engine);
      loadedEngineRef.current = engine;
    }
    const now = Date.now();
    if (stageName === 'listening' && listeningStartedRef.current === null) {
      listeningStartedRef.current = now;
    } else if (stageName !== 'listening' && !timedStage) {
      listeningStartedRef.current = null; // a cancelled or finished take must not lengthen the next one
    }
    if (timedStage === 'transcribing' && listeningStartedRef.current !== null) {
      recordedMsRef.current = now - listeningStartedRef.current;
      listeningStartedRef.current = null;
    }
    const previous = currentRef.current;
    if (previous.stage && previous.stage !== timedStage && (timedStage !== null || finished)) {
      durationsRef.current = learnStageDuration(durationsRef.current, previous.stage, now - previous.startedAt, recordedMsRef.current);
      saveStageDurations(engine, durationsRef.current);
    }
    if (previous.stage !== timedStage) {
      currentRef.current = { stage: timedStage, startedAt: now };
    }
    if (!timedStage) {
      setState({ fraction: finished ? 1 : null, runningLong: false });
      return undefined;
    }
    const tick = () => {
      const elapsedMs = Date.now() - currentRef.current.startedAt;
      setState({
        fraction: progressFraction({ stage: timedStage, elapsedMs, recordedMs: recordedMsRef.current, polishEnabled, durations: durationsRef.current }),
        runningLong: stageIsRunningLong(timedStage, elapsedMs, durationsRef.current, recordedMsRef.current),
      });
    };
    tick();
    const timer = window.setInterval(tick, 50);
    return () => window.clearInterval(timer);
  }, [stageName, timedStage, finished, polishEnabled, engine]);

  return state;
}

export function OverlayView({
  viewState,
  meetingViewState,
  dictationState,
  settings,
  overlayMode,
}: {
  viewState: ReturnType<typeof useCaptionState>;
  meetingViewState: ReturnType<typeof useMeetingState>;
  dictationState: ReturnType<typeof useDictationState>;
  settings: AppSettings;
  overlayMode: OverlayMode;
}) {
  const overlayStyle = applySettingsOverlayStyle(settings);
  const isMeetingOverlay = overlayMode === 'meeting';
  const meetingRows = useMemo(() => (isMeetingOverlay
    ? buildMeetingOverlayRows(meetingViewState.entries, currentPartials(meetingViewState), {
      content: settings.meetingOverlayContent,
      translationEnabled: isMeetingTranslationEnabled(settings),
      speakerLabelFor: (record) => (settings.meetingSpeakerLabelsEnabled
        ? getMeetingSpeakerLabel(settings, record.speakerKind, record.source, record.speakerLabel, record.speakerId)
        : ''),
    })
    : []), [isMeetingOverlay, meetingViewState.entries, meetingViewState.partial, meetingViewState.partials, settings]);
  const hasVisibleCaptions = isMeetingOverlay
    ? meetingRows.length > 0
    : viewState.captions.length > 0 || Boolean(viewState.partial);
  const shouldShowShell = shouldRenderSubtitleOverlay(overlayMode, isMeetingOverlay ? meetingViewState.sessionState : viewState.sessionState, hasVisibleCaptions)
    || overlayMode === 'dictation';
  const translationEnabled = isTranslationEnabled(settings);
  const stackRef = useRef<HTMLElement | null>(null);
  const overlayAutoScrollIgnoreUntil = useRef(0);
  const [isFollowingLatest, setIsFollowingLatest] = useState(true);
  const dragRef = useRef<{ startX: number; startY: number; winX: number; winY: number } | null>(null);
  const suppressOrbClickRef = useRef(false);
  const isDictationOverlayMode = overlayMode === 'dictation';
  const progressOptions = { polishEnabled: settings.dictationAppleIntelligenceEnabled };
  // The dictation overlay only exists while a dictation is starting or running, so an empty state means "preparing".
  const waitingForMicrophone = dictationState.dictationState === 'preparing'
    || (dictationState.dictationState === 'idle' && ['connecting', 'streaming'].includes(dictationState.sessionState));
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!waitingForMicrophone) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [waitingForMicrophone]);
  const dictationProgress = getDictationProgress(dictationState, { ...progressOptions, nowMs })
    ?? (overlayMode === 'dictation' ? getDictationProgress(reduceDictationStarting(), progressOptions) : null);
  const { fraction: barFraction, runningLong } = useDictationBar(dictationProgress?.stage, settings.dictationAppleIntelligenceEnabled, settings.dictationSttModel);
  const isPreview = overlayMode === 'preview';
  const preview = getSubtitlePreview(settings.sourceLang, settings.targetLang);

  useEffect(() => {
    function isNearBottom() {
      const el = stackRef.current;
      if (!el) {
        return true;
      }
      return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    }
    function enterManualMode(reason: string) {
      if (Date.now() < overlayAutoScrollIgnoreUntil.current) {
        return;
      }
      setIsFollowingLatest(false);
    }
    function syncManualFromPosition(reason: string) {
      window.requestAnimationFrame(() => {
        if (Date.now() < overlayAutoScrollIgnoreUntil.current) {
          return;
        }
        if (!isNearBottom()) {
          enterManualMode(reason);
        }
      });
    }
    function onWheel(event: WheelEvent) {
      if (event.deltaY < 0) {
        syncManualFromPosition('wheel-manual');
      }
    }
    function onScroll() {
      syncManualFromPosition('scroll-manual');
    }
    window.addEventListener('wheel', onWheel, { passive: true, capture: true });
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, []);

  useEffect(() => {
    if (!stackRef.current || !isFollowingLatest) {
      return;
    }
    overlayAutoScrollIgnoreUntil.current = Date.now() + 120;
    stackRef.current.scrollTop = stackRef.current.scrollHeight;
  }, [isFollowingLatest, viewState.captions, viewState.partial, meetingRows]);

  useEffect(() => {
    function onMouseMove(e: MouseEvent) {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = e.screenX - drag.startX;
      const dy = e.screenY - drag.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        suppressOrbClickRef.current = true;
      }
      window.app.setOverlayPosition(drag.winX + dx, drag.winY + dy);
    }
    function onMouseUp() {
      dragRef.current = null;
    }
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, []);

  if (!shouldShowShell) {
    return <main className="overlay-window overlay-hidden" />;
  }

  async function closeOverlayAndFocusSettings() {
    await window.app.hideOverlay();
    await window.app.showSettings();
  }

  function scrollOverlayToLatest() {
    const el = stackRef.current;
    if (!el) {
      return;
    }
    overlayAutoScrollIgnoreUntil.current = Date.now() + 120;
    el.scrollTop = el.scrollHeight;
    setIsFollowingLatest(true);
  }

  if (isDictationOverlayMode) {
    const orbTone = dictationProgress?.tone ?? 'live';
    const previewText = getDictationPreviewText(dictationState);
    return (
      <main className="overlay-window overlay-window-dictation" style={overlayStyle}>
        {previewText ? (
          <div className={`dictation-preview${dictationState.dictationState === 'done' ? ' dictation-preview-final' : ''}`}>
            <p>{previewText}</p>
          </div>
        ) : null}
        <section
          className={`dictation-float-shell dictation-float-shell-${orbTone}${dictationProgress ? ' dictation-float-shell-with-progress' : ''}`}
          onMouseDown={async (e) => {
            if (!(e.target as HTMLElement).closest('.dictation-float-orb')) {
              return;
            }
            const [winX, winY] = await window.app.getOverlayPosition();
            suppressOrbClickRef.current = false;
            dragRef.current = { startX: e.screenX, startY: e.screenY, winX, winY };
          }}
        >
          <button
            className={`dictation-float-orb dictation-float-${orbTone}`}
            onClick={(e) => {
              if (suppressOrbClickRef.current) {
                suppressOrbClickRef.current = false;
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              void closeOverlayAndFocusSettings();
            }}
            aria-label={dictationProgress?.title ?? '語音輸入'}
          >
            {orbTone === 'live' ? (
              <>
                <span className="dictation-float-wave dictation-float-wave-a" />
                <span className="dictation-float-wave dictation-float-wave-b" />
                <span className="dictation-float-bars" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                  <span />
                </span>
              </>
            ) : null}
            {orbTone === 'processing' ? (
              <span className="dictation-float-processing-glyph" aria-hidden="true">
                <span className="dictation-float-spinner" />
                <span className="dictation-float-dot dictation-float-dot-a" />
                <span className="dictation-float-dot dictation-float-dot-b" />
                <span className="dictation-float-dot dictation-float-dot-c" />
              </span>
            ) : null}
            {orbTone === 'done' ? (
              <span className="dictation-float-done-glyph" aria-hidden="true">
                <span className="dictation-float-check" />
              </span>
            ) : null}
            {orbTone === 'warning' || orbTone === 'error' ? (
              <span className="dictation-float-alert-glyph" aria-hidden="true">!</span>
            ) : null}
          </button>
          {dictationProgress ? (
            <div className="dictation-float-progress" role="status" aria-live="polite">
              <span className="dictation-float-title">{dictationProgress.title}</span>
              {runningLong && barFraction !== null && dictationProgress.tone === 'processing'
                ? <span className="dictation-float-detail">比平常久一點，還在處理…</span>
                : dictationProgress.detail ? <span className="dictation-float-detail">{dictationProgress.detail}</span> : null}
              {barFraction !== null && dictationProgress.stage !== 'listening' ? (
                <span
                  className={`dictation-float-bar dictation-float-bar-${dictationProgress.tone}`}
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(barFraction * 100)}
                >
                  <span className="dictation-float-bar-fill" style={{ width: `${Math.round(barFraction * 100)}%` }} />
                </span>
              ) : dictationProgress.steps.length > 0 ? (
                <span className="dictation-float-steps" aria-hidden="true">
                  {dictationProgress.steps.map(step => (
                    <span key={step.key} className={`dictation-float-step dictation-float-step-${step.status}`} title={step.label} />
                  ))}
                </span>
              ) : null}
            </div>
          ) : null}
          {dictationProgress?.cancellable ? (
            <div className="dictation-float-actions">
              <button
                type="button"
                className="dictation-float-action dictation-float-action-cancel"
                aria-label="取消這次語音輸入"
                title="取消"
                onClick={() => { void window.app.cancelDictation(); }}
              >
                ✕
              </button>
              <button
                type="button"
                className="dictation-float-action dictation-float-action-confirm"
                aria-label="結束收音並送出"
                title="完成"
                onClick={() => { void window.app.confirmDictation(); }}
              >
                ✓
              </button>
            </div>
          ) : dictationProgress ? (
            <div className="dictation-float-actions">
              <button
                type="button"
                className="dictation-float-action dictation-float-action-cancel"
                aria-label={dictationProgress.tone === 'processing' ? '取消這次語音輸入' : '關閉這則提示'}
                title={dictationProgress.tone === 'processing' ? '取消' : '關閉'}
                onClick={() => {
                  // While the text is still on its way, closing also means: do not deliver it.
                  if (dictationProgress.tone === 'processing' || dictationProgress.tone === 'error') void window.app.cancelDictation();
                  else void window.app.dismissDictation();
                }}
              >
                ✕
              </button>
            </div>
          ) : null}
        </section>
      </main>
    );
  }

  return (
    <main className="overlay-window" style={overlayStyle}>
      <header className="overlay-titlebar" onMouseDown={async (e) => {
        if ((e.target as HTMLElement).closest('.no-drag')) return;
        const [winX, winY] = await window.app.getOverlayPosition();
        dragRef.current = { startX: e.screenX, startY: e.screenY, winX, winY };
      }}>
        <div className="overlay-window-controls no-drag">
          <button className="traffic-light traffic-close" onClick={closeOverlayAndFocusSettings} aria-label="Hide overlay">
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <span className="overlay-title">{isDictationOverlayMode ? '語音輸入' : isPreview ? '字幕預覽' : isMeetingOverlay ? 'BiCaption・會議字幕' : 'BiCaption'}</span>
        {!isDictationOverlayMode && !isFollowingLatest ? (
          <button className="overlay-follow-button no-drag" onClick={scrollOverlayToLatest}>
            回到最新
          </button>
        ) : (
          <span className="overlay-follow-spacer no-drag" aria-hidden="true" />
        )}
      </header>
      <section className={`overlay-body${isDictationOverlayMode ? ' overlay-body-prompt-only' : ''}`} ref={stackRef}>
          {isMeetingOverlay ? meetingRows.map((row) => (
            <div key={row.id} className={`caption-pair meeting-overlay-row no-drag${row.partial ? ' meeting-overlay-row-partial' : ''}`}>
              {row.speakerLabel && row.showSpeaker ? (
                <span className={row.source === 'system' ? 'meeting-overlay-speaker meeting-overlay-speaker-remote' : 'meeting-overlay-speaker'}>
                  {row.speakerLabel}
                </span>
              ) : null}
              {row.showSource ? <p className={`caption-line${row.partial ? ' caption-partial' : ''}`}>{row.sourceText}</p> : null}
              {row.translatedText ? <p className="caption-line caption-translation">{row.translatedText}</p> : null}
              {row.pendingTranslation ? <p className="caption-line caption-hint">翻譯中…</p> : null}
            </div>
          )) : null}
          {!isMeetingOverlay && !isDictationOverlayMode && !isPreview ? viewState.captions.map((caption) => (
            <div key={caption.segmentId} className="caption-pair no-drag">
              <p className="caption-line">{caption.sourceText}</p>
              {translationEnabled && caption.translatedText ? (
                <p className="caption-line caption-translation">{caption.translatedText}</p>
              ) : null}
            </div>
          )) : null}
          {!isMeetingOverlay && !isDictationOverlayMode && !isPreview && viewState.partial ? (
            <p className="caption-line caption-partial no-drag">{viewState.partial.sourceText}</p>
          ) : null}
          {!isMeetingOverlay && !isDictationOverlayMode && !isPreview && translationEnabled && viewState.translationError ? (
            <p className="caption-line caption-hint no-drag" role="status">{viewState.translationError}</p>
          ) : null}
          {isPreview && <div className="caption-pair no-drag">
            <p className="caption-line">{preview.sourceText}</p>
            {translationEnabled && <p className="caption-line caption-translation">{preview.translatedText}</p>}
            <p className="caption-line caption-hint">預覽示例・未啟動收音</p>
          </div>}
          {isMeetingOverlay && meetingViewState.sessionState === 'paused' ? (
            <span className="meeting-overlay-paused no-drag" role="status">收音已停止</span>
          ) : null}
          {isMeetingOverlay && !hasVisibleCaptions ? (
            <p className="caption-line caption-hint no-drag">正在聆聽會議…有人說話後字幕會顯示在這裡。</p>
          ) : null}
          {!isMeetingOverlay && !isDictationOverlayMode && !isPreview && !hasVisibleCaptions ? (
            <>
              <p className="caption-line caption-hint no-drag">Listening for speech...</p>
              <p className="caption-line caption-hint no-drag">Confirm input level is active, then captions appear here.</p>
            </>
          ) : null}
      </section>
    </main>
  );
}

function useCaptionState() {
  const [viewState, setViewState] = useState(initialViewState);

  useEffect(() => {
    if (!window.app) {
      setViewState((current) => ({
        ...current,
        sessionState: 'error',
        lastError: 'Preload API is unavailable.',
      }));
      return;
    }

    return window.app.subscribe('sidecar:event', (payload) => {
      const event = payload as SidecarEvent;
      startTransition(() => {
        setViewState((current) => reduceSidecarEvent(current, event));
      });
    });
  }, []);

  return viewState;
}

function useDictationState() {
  const [viewState, setViewState] = useState(initialDictationViewState);

  useEffect(() => {
    if (!window.app) {
      setViewState((current) => ({
        ...current,
        sessionState: 'error',
        lastError: 'Preload API is unavailable.',
      }));
      return;
    }

    const unsubscribeEvents = window.app.subscribe('sidecar:event', (payload) => {
      const event = payload as SidecarEvent;
      startTransition(() => {
        setViewState((current) => reduceDictationEvent(current, event));
      });
    });
    const unsubscribeStarting = window.app.subscribe('dictation:starting', () => {
      setViewState(reduceDictationStarting());
    });
    return () => { unsubscribeEvents(); unsubscribeStarting(); };
  }, []);

  useEffect(() => {
    if (!window.app) {
      return;
    }
    return window.app.subscribe('dictation:output-status', (payload) => {
      startTransition(() => {
        setViewState((current) => reduceDictationOutputStatus(current, payload as {
          type: 'dictation_output_status';
          action: DictationOutputAction;
          status: 'copied' | 'pasted' | 'fallback';
          detail?: string;
        }));
      });
    });
  }, []);

  return viewState;
}

function useOverlayVisible() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!window.app) {
      return undefined;
    }
    let active = true;
    let receivedEvent = false;
    const unsubscribe = window.app.subscribe('overlay:visible', (payload) => {
      receivedEvent = true;
      setVisible(payload.visible);
    });
    if (typeof window.app.getOverlayVisible === 'function') {
      void window.app.getOverlayVisible().then((payload) => {
        if (active && !receivedEvent) setVisible(payload.visible);
      }).catch(() => {});
    }
    return () => { active = false; unsubscribe(); };
  }, []);

  return visible;
}

function useOverlayMode() {
  const [mode, setMode] = useState<OverlayMode>('hidden');

  useEffect(() => {
    if (!window.app) {
      return;
    }

    let active = true;
    let receivedEvent = false;
    const unsubscribe = window.app.subscribe('overlay:mode', (payload) => {
      receivedEvent = true; setMode(payload.mode);
    });
    if (typeof window.app.getOverlayMode === 'function') void window.app.getOverlayMode().then(payload => {
      if (active && !receivedEvent) setMode(payload.mode);
    }).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, []);

  return mode;
}

/**
 * `clearOnEnd` is for the floating caption window: when the meeting ends it drops its captions so the next meeting starts
 * clean, while the settings window keeps the finished transcript for copying and export.
 */
function useMeetingState(clearOnEnd = false) {
  const [viewState, setViewState] = useState(initialMeetingViewState);

  useEffect(() => {
    if (clearOnEnd && (viewState.sessionState === 'stopped' || viewState.sessionState === 'error')) {
      setViewState((current) => ({ ...current, entries: [], partial: null }));
    }
  }, [clearOnEnd, viewState.sessionState]);

  useEffect(() => {
    if (!window.app) {
      setViewState((current) => ({
        ...current,
        sessionState: 'error',
        lastError: 'Preload API is unavailable.',
      }));
      return;
    }

    return window.app.subscribe('sidecar:event', (payload) => {
      const event = payload as SidecarEvent;
      startTransition(() => {
        setViewState((current) => reduceMeetingEvent(current, event));
      });
    });
  }, []);

  const clearEntries = useCallback(() => {
    setViewState((current) => ({ ...current, entries: [], partial: null }));
  }, []);

  return { ...viewState, clearEntries };
}

function isMeetingTranslationEnabled(settings: AppSettings): boolean {
  return settings.meetingTranslateModel !== 'disabled';
}

function buildSessionConfig(settings: AppSettings, mode: SessionMode = 'subtitle'): CaptionConfig {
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
    sessionId: crypto.randomUUID(),
    deviceId: isMeeting ? meetingPrimaryDeviceId : isDictation ? settings.dictationDeviceId : settings.subtitleDeviceId,
    outputDeviceId: isMeeting ? meetingSecondaryDeviceId : settings.outputDeviceId,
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
    dictationVocabularyContext: undefined,
    dictationProperNounCorrectionEnabled: isDictation ? false : undefined,
    dictationPersonalGlossary: undefined,
    dictationCloudApiKey: settings.dictationCloudApiKey,
    dictationCloudModel: settings.dictationCloudModel,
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

function getDownloadLabel(progress: ModelDownloadProgress | null): string {
  if (!progress) return '下載模型';
  if (progress.stage === 'extracting') return '解壓縮中…';
  const stageNames: Record<string, string> = { sensevoice: 'SenseVoice', 'apple-stt': 'Apple 原生語音', vad: 'VAD', speaker: '發言者辨識' };
  const name = stageNames[progress.stage] ?? progress.stage;
  if (progress.totalMB > 0) {
    return `下載 ${name}… ${progress.downloadedMB}/${progress.totalMB} MB (${progress.percent}%)`;
  }
  return `下載 ${name}…`;
}

function getDictationPermissionSummary(
  accessibility: { trusted: boolean; status: string } | null,
  inputMonitoring: { trusted: boolean; available: boolean; detail?: string } | null,
) {
  if (!accessibility || !inputMonitoring) {
    return {
      label: '檢查中',
      detail: '正在確認語音輸入快捷鍵權限。',
      missing: [] as string[],
    };
  }
  const missing = [
    accessibility.trusted ? null : '輔助使用',
    inputMonitoring.trusted ? null : '輸入監控',
  ].filter((item): item is string => Boolean(item));
  if (missing.length === 0) {
    return {
      label: '已允許',
      detail: '語音輸入快捷鍵已可使用。',
      missing,
    };
  }
  const inputDetail = inputMonitoring.available === false && inputMonitoring.detail
    ? ` ${inputMonitoring.detail}`
    : '';
  return {
    label: '未授權',
    detail: `請允許 ${missing.join('、')}。完成授權後切回 BiCaption，系統會重新檢查。${inputDetail}`,
    missing,
  };
}

const MODEL_LIBRARY = [
  {
    key: 'sensevoice',
    label: ENGINE_METRICS.sensevoice.name,
    format: 'ONNX (int8)',
    description: '本地多語辨識（中、英、日、韓、粵）；三個功能都可使用。',
  },
  {
    key: 'groq-whisper',
    label: ENGINE_METRICS['groq-whisper'].name,
    format: 'Groq API',
    description: '線上辨識，需要 Groq API Key；僅語音輸入。',
  },
  {
    key: 'breeze-gguf',
    label: ENGINE_METRICS['breeze-gguf'].name,
    format: 'GGUF (Q4) / transcribe.cpp',
    description: '台灣中文與中英混說調校的本地聽寫引擎；輸出無標點，閒置 3 分鐘後釋放記憶體。',
  },
  {
    key: 'tea-asr',
    label: ENGINE_METRICS['tea-asr'].name,
    format: 'GGUF (Q6) / transcribe.cpp',
    description: '台灣華語與中英混說的本地辨識，原生輸出繁體並吃個人詞庫；閒置 3 分鐘後釋放記憶體。僅辨識中文與英文，不支援日語、韓語。',
  },
  {
    key: 'speaker',
    label: '發言者辨識（CAM++）',
    sizeLabel: '~27 MB',
    format: 'ONNX / sherpa-onnx',
    description: '會議中分辨同一來源裡的不同人（我方、我方 2…）。選用；沒有下載時只標示我方與遠端。',
  },
  {
    key: 'punctuation',
    label: '標點模型（CT-Transformer）',
    sizeLabel: '下載 ~62 MB，解開 ~76 MB',
    format: 'ONNX / sherpa-onnx',
    description: '語音輸入沒有經過潤飾時補標點（只插標點、不改字）。選用；出處 FunASR。',
  },
  {
    key: 'vad',
    label: 'Silero VAD',
    sizeLabel: '~2 MB',
    format: 'ONNX',
    description: '語音活動偵測元件，負責切分說話片段。',
  },
] as const;

// Names come from the metrics catalogue, so a model is called the same in the menus, the table and its card.
const ASR_MODEL_OPTIONS = [
  { key: 'groq-whisper' },
  { key: 'tea-asr' },
  { key: 'breeze-gguf' },
  { key: 'apple-stt' },
  { key: 'sensevoice' },
] as const;

// Apple speech streams words as they are said (the saved lines are still its own), so it is offered for meetings as the
// real-time option; it needs a chosen source language, which the option list already enforces.
const MEETING_ASR_MODEL_OPTIONS = ASR_MODEL_OPTIONS.filter((option) =>
  option.key === 'tea-asr' || option.key === 'sensevoice' || option.key === 'apple-stt');

const SUBTITLE_ASR_MODEL_OPTIONS = ASR_MODEL_OPTIONS.filter((option) =>
  option.key === 'apple-stt' || option.key === 'sensevoice');

type AppGlyphName =
  | 'subtitle'
  | 'meeting'
  | 'dictation'
  | 'models'
  | 'cloud'
  | 'waveform'
  | 'mic'
  | 'dual'
  | 'shield';

function AppGlyph({ name, size = 16 }: { name: AppGlyphName; size?: number }) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };

  switch (name) {
    case 'subtitle':
      return (
        <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
          <rect x="3.5" y="5.5" width="17" height="13" rx="2.8" {...common} />
          <path d="M8 10h8M8 14h8" {...common} />
        </svg>
      );
    case 'meeting':
      return (
        <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
          <circle cx="9" cy="9" r="2.4" {...common} />
          <circle cx="15.4" cy="9.6" r="2.4" {...common} />
          <path d="M4.7 17.2c.7-2.2 2.4-3.6 4.3-3.6 1.9 0 3.5 1.4 4.2 3.6" {...common} />
          <path d="M11.8 17.2c.6-1.7 1.9-2.8 3.6-2.8 1.6 0 3 1.1 3.8 2.8" {...common} />
        </svg>
      );
    case 'dictation':
    case 'mic':
      return (
        <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
          <rect x="9" y="4.2" width="6" height="10.2" rx="3" {...common} />
          <path d="M6.8 10.8c0 3 2.3 5.2 5.2 5.2s5.2-2.2 5.2-5.2" {...common} />
          <path d="M12 16v3.6M9 19.6h6" {...common} />
        </svg>
      );
    case 'shield':
      return (
        <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
          <path d="M12 3.8l6.6 2.4v5.1c0 4-2.7 7.3-6.6 8.9-3.9-1.6-6.6-4.9-6.6-8.9V6.2z" {...common} />
          <path d="M9.2 11.8l2 2 3.6-3.8" {...common} />
        </svg>
      );
    case 'models':
      return (
        <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
          <rect x="7.2" y="7.2" width="9.6" height="9.6" rx="2.2" {...common} />
          <path d="M9.5 3.8v2.4M14.5 3.8v2.4M9.5 17.8v2.4M14.5 17.8v2.4M3.8 9.5h2.4M17.8 9.5h2.4M3.8 14.5h2.4M17.8 14.5h2.4" {...common} />
        </svg>
      );
    case 'cloud':
      return (
        <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
          <path d="M7.3 18.2h9.2a3.5 3.5 0 0 0 .3-7 5 5 0 0 0-9.5-1.4 3.4 3.4 0 0 0 0 8.4Z" {...common} />
        </svg>
      );
    case 'waveform':
      return (
        <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
          <path d="M3.8 12h2.4l1.6-3.7 3.1 8 2.4-5.5 1.7 3.2h5.2" {...common} />
        </svg>
      );
    case 'dual':
      return (
        <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
          <path d="M3.6 12h2.2l1.4-3.3 2.6 6.7 2-4.5 1.4 2.7h2.4" {...common} />
          <rect x="15.2" y="6.2" width="3.8" height="6.8" rx="1.9" {...common} />
          <path d="M14.4 10.6c0 2 1.4 3.4 2.7 3.4 1.3 0 2.7-1.4 2.7-3.4M17.1 14v2.2M15.3 16.2h3.6" {...common} />
        </svg>
      );
  }
}

const SETTINGS_TAB_META = {
  permissions: { title: '系統權限', english: 'Permissions', icon: 'shield', description: '一次完成 BiCaption 所需授權。' },
  subtitle: {
    title: '雙語字幕',
    english: 'Bilingual',
    icon: 'subtitle',
    description: '把系統音訊或麥克風即時轉成雙語字幕。',
  },
  meeting: {
    title: '會議字幕',
    english: 'Meeting',
    icon: 'meeting',
    description: '用雙來源收音建立可保存、可匯出的會議逐字稿。',
  },
  dictation: {
    title: '語音輸入',
    english: 'Dictation',
    icon: 'dictation',
    description: '按住說話、放開送出，讓語音直接變成可用文字。',
  },
  models: {
    title: '語音模型',
    english: 'Models',
    icon: 'models',
    description: '集中管理本地模型與雲端憑證。',
  },
} as const;

function getSessionStatusLabel(state: string) {
  switch (state) {
    case 'streaming':
      return '進行中';
    case 'connecting':
      return '準備中';
    case 'stopped':
      return '已停止';
    case 'error':
      return '異常';
    default:
      return '待命中';
  }
}

function getSessionStatusTone(state: string) {
  switch (state) {
    case 'streaming':
      return 'live';
    case 'connecting':
      return 'warm';
    case 'error':
      return 'danger';
    default:
      return 'neutral';
  }
}

function getTopStatusLabel(
  tab: 'subtitle' | 'meeting' | 'dictation' | 'models' | 'permissions',
  options: {
    /** Whether the engine chosen on the current captioning page can run. */
    engineReady: boolean;
    /** The chosen model is missing but another engine takes over, so the page still works. */
    standInReady?: boolean;
    readyModelCount: number;
    totalModelCount: number;
    isDictationAutosaving: boolean;
    /** What a missing permission stops in dictation: the hotkey itself, or only auto-paste. */
    dictationBlocked?: 'hotkey' | 'paste' | null;
  },
) {
  switch (tab) {
    case 'permissions': return '權限管理';
    case 'subtitle':
    case 'meeting':
    case 'dictation':
      if (options.dictationBlocked === 'hotkey') return '快捷鍵未授權';
      if (options.dictationBlocked === 'paste') return '自動貼上未授權';
      if (!options.engineReady) return options.standInReady ? '可用（備用模型）' : '需要下載模型';
      return options.isDictationAutosaving && tab === 'dictation' ? '設定儲存中' : '模型就緒';
    case 'models':
      return `${options.readyModelCount}/${options.totalModelCount} 模型就緒`;
  }
}

function getAsrOptionsForMode(mode: SessionMode) {
  return ASR_MODEL_OPTIONS.map((option) => ({ ...option, disabled: isAsrModelUnavailableInMode(option.key, mode) }));
}

function isAsrModelUnavailableInMode(modelKey: string, mode: SessionMode) {
  if (modelKey === 'tea-asr') {
    return mode === 'subtitle';
  }
  return (modelKey === 'whisper-mlx' || modelKey === 'groq-whisper' || modelKey === 'breeze-gguf') && mode !== 'dictation';
}

function isModelReady(status: ModelStatus | null, key: (typeof MODEL_LIBRARY)[number]['key']) {
  switch (key) {
    case 'groq-whisper':
      return true;
    case 'sensevoice':
      return status?.sensevoice ?? false;
    case 'breeze-gguf':
      return status?.breezeGguf ?? false;
    case 'tea-asr':
      return status?.teaAsr ?? false;
    case 'vad':
      return status?.vad ?? false;
    case 'speaker':
      return status?.speakerEmbedding ?? false;
    case 'punctuation':
      return status?.punctuation ?? false;
    default:
      return false;
  }
}

function getDictationOutputActionLabel(action: DictationOutputAction) {
  switch (action) {
    case 'copy':
      return '複製到剪貼簿';
    case 'paste':
      return '貼到目前視窗';
    case 'copy-and-paste':
      return '先複製再貼上';
  }
}

function isSessionModelReady(status: ModelStatus | null, modelKey: string) {
  const modelReadyMap: Record<string, boolean> = {
    'groq-whisper': true,
    'breeze-gguf': status?.breezeGguf ?? false,
    'tea-asr': status?.teaAsr ?? false,
    sensevoice: status?.sensevoice ?? false,
    'apple-stt': true,
  };
  return modelKey === 'sensevoice'
    ? Boolean(modelReadyMap[modelKey] && (status?.vad ?? true))
    : Boolean(modelReadyMap[modelKey]);
}

function formatMeetingInsightList(items: string[]) {
  return items.length > 0 ? items : ['尚未產生'];
}

function getDictationPrimaryKeyLabel(binding: DictationHotkeyBinding) {
  switch (binding.keyCode) {
    case 59:
      return 'Ctrl';
    case 63:
      return 'Fn';
    case 49:
      return 'Space';
    case 36:
      return 'Return';
    default:
      return getDictationHotkeyLabel(binding);
  }
}

function getRewriteBackendLabel(backend: 'disabled' | 'rules' | 'cloud-llm' | 'local-llm' | 'apple-intelligence' | null) {
  switch (backend) {
    case 'disabled':
      return '未整理';
    case 'rules':
      return '規則整理';
    case 'cloud-llm':
      return '雲端 LLM';
    case 'local-llm':
      return '本地 LLM';
    case 'apple-intelligence':
      return 'Apple 智慧';
    default:
      return '尚無結果';
  }
}

function getRewriteFallbackLabel(reason: string | null) {
  if (reason?.startsWith('apple_intelligence_')) return 'Apple 智慧暫時無法潤飾，已使用原本辨識結果。';
  switch (reason) {
    case 'cloud_rewrite_unavailable':
      return '雲端 rewrite provider 尚未接入，已回退。';
    case 'local_llm_rewrite_unavailable':
      return '本地 LLM rewrite provider 尚未接入，已回退。';
    case 'local_llm_provider_missing':
      return '找不到本地 LLM rewrite script，已回退到規則整理。';
    case 'local_llm_dependency_missing':
      return '本地 LLM 依賴未安裝，已回退到規則整理。';
    case 'local_llm_model_missing':
      return '尚未設定本地 LLM 模型，已回退到規則整理。';
    case 'local_llm_timeout':
      return '本地 LLM 回應逾時，已回退到規則整理。';
    case 'local_llm_provider_error':
      return '本地 LLM 執行失敗，已回退到規則整理。';
    case 'local_llm_invalid_response':
      return '本地 LLM 回傳格式無法解析，已回退到規則整理。';
    case 'rewrite_empty':
      return '整理結果為空，已回退到前一階段文字。';
    case 'rewrite_expanded_too_much':
      return '整理結果膨脹過多，已回退到前一階段文字。';
    case 'rewrite_dropped_dictionary_term':
      return '整理結果遺失個人詞彙表中的關鍵專有名詞，已回退到前一階段文字。';
    default:
      return null;
  }
}

function SettingsView({
  settings,
  devices,
  viewState,
  meetingViewState,
  meetingOverlayShown,
  modelStatus,
  onSave,
}: {
  settings: AppSettings;
  devices: Array<{ id: string; label: string; kind: string }>;
  viewState: ReturnType<typeof useCaptionState>;
  meetingViewState: ReturnType<typeof useMeetingState>;
  /** The floating caption window is on screen showing the meeting. */
  meetingOverlayShown: boolean;
  modelStatus: ModelStatus | null;
  onSave: (partial: Partial<AppSettings>) => Promise<void>;
}) {
  const [activeSettingsTab, setActiveSettingsTab] = useState<'subtitle' | 'dictation' | 'meeting' | 'models' | 'permissions'>('subtitle');
  const [draft, updateDraft] = useState(settings);
  const [saveStatus, setSaveStatus] = useState<SettingsSaveStatus>('saved');
  const saveQueueRef = useRef<SettingsSaveQueue<AppSettings> | null>(null);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const initialSettingsRef = useRef(settings);
  function setDraft(next: AppSettings) {
    saveQueueRef.current?.edit(next);
    updateDraft(next);
    setMeetingApplyNotice(null);
  }
  async function savePreferences() {
    await saveQueueRef.current?.flush();
  }
  const setupPromptedRef = useRef(false);
  const [permissionActionsTarget, setPermissionActionsTarget] = useState<HTMLDivElement | null>(null);
  const handleSetupPermissions = useCallback((ready: boolean) => {
    try {
      if (ready) localStorage.setItem('bicaption.setup.completed', '1');
      else if (!setupPromptedRef.current && !localStorage.getItem('bicaption.setup.completed') && !localStorage.getItem('bicaption.setup.dismissed')) {
        setupPromptedRef.current = true; setActiveSettingsTab('permissions');
      }
    } catch { /* Optional preference. */ }
  }, []);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const inputDevices = devices.filter((d) => d.kind === 'input' || d.kind === 'duplex');
  const loopbackDevices = devices.filter((d) => d.kind === 'duplex');
  const [downloadProgress, setDownloadProgress] = useState<ModelDownloadProgress | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [localModelStatus, setLocalModelStatus] = useState(modelStatus);
  const [accessibilityPermission, setAccessibilityPermission] = useState<{ trusted: boolean; status: string } | null>(null);
  const [inputMonitoringPermission, setInputMonitoringPermission] = useState<{ trusted: boolean; available: boolean; detail?: string } | null>(null);
  const [screenRecordingPermission, setScreenRecordingPermission] = useState<{ granted: boolean; detail?: string } | null>(null);
  const [hotkeyTestError, setHotkeyTestError] = useState<string | null>(null);
  const [permissionTargetPaths, setPermissionTargetPaths] = useState<Awaited<ReturnType<typeof window.app.getPermissionTargets>> | null>(null);
  const [meetingActionError, setMeetingActionError] = useState<string | null>(null);
  const [meetingActionPending, setMeetingActionPending] = useState(false);
  const [meetingSetupChoice, setMeetingSetupChoice] = useState<MeetingSetupChoice | null>(null);
  const [meetingApplyNotice, setMeetingApplyNotice] = useState<string | null>(null);
  const [subtitleActionError, setSubtitleActionError] = useState<string | null>(null);
  const [dictationPermissionReadyToRestart, setDictationPermissionReadyToRestart] = useState(false);
  const dictationPermissionFlowActiveRef = useRef(false);
  const [meetingCopilotInsights, setMeetingCopilotInsights] = useState<MeetingCopilotInsightsResult | null>(null);
  const [meetingCopilotError, setMeetingCopilotError] = useState<string | null>(null);
  const [isMeetingCopilotLoading, setIsMeetingCopilotLoading] = useState(false);
  const [meetingFullNotes, setMeetingFullNotes] = useState<MeetingFullNotesResult | null>(null);
  const [meetingFullNotesError, setMeetingFullNotesError] = useState<string | null>(null);
  const [isMeetingFullNotesLoading, setIsMeetingFullNotesLoading] = useState(false);
  const meetingFullNotesRequestId = useRef(0);
  const [retranscribeProgress, setRetranscribeProgress] = useState<number | null>(null);
  const [retranscribeResult, setRetranscribeResult] = useState<MeetingRetranscribeResult | null>(null);
  const [retranscribeError, setRetranscribeError] = useState<string | null>(null);
  const [meetingJumpRequest, setMeetingJumpRequest] = useState<{ query: string; nonce: number } | null>(null);
  // Only the newest insights request may write to the UI; a stale one finishing late would show the wrong meeting.
  const meetingInsightsRequestId = useRef(0);
  const [dictationAutosaveError, setDictationAutosaveError] = useState<string | null>(null);
  const [isDictationAutosaving, setIsDictationAutosaving] = useState(false);
  const isSubtitleStreaming = viewState.sessionState === 'streaming' || viewState.sessionState === 'connecting';
  const translationOn = isTranslationEnabled(draft);
  const meetingTranslationOn = isMeetingTranslationEnabled(draft);
  const hotkeyBinding: DictationHotkeyBinding = draft.dictationHotkey;
  const hotkeyValidation = validateDictationHotkey(hotkeyBinding);
  const dictationPermissionSummary = getDictationPermissionSummary(accessibilityPermission, inputMonitoringPermission);
  const accessibilityPermissionGranted = accessibilityPermission?.trusted === true;
  const inputMonitoringPermissionGranted = inputMonitoringPermission?.trusted === true;
  const needsDictationPermission = dictationPermissionSummary.missing.length > 0 || !accessibilityPermission || !inputMonitoringPermission;
  useEffect(() => {
    if (activeSettingsTab !== 'dictation' || !needsDictationPermission || permissionTargetPaths) return;
    void window.app.getPermissionTargets().then(setPermissionTargetPaths).catch(() => undefined);
  }, [activeSettingsTab, needsDictationPermission, permissionTargetPaths]);
  const showDictationPermissionCard = needsDictationPermission || dictationPermissionReadyToRestart;
  const appleIntelligenceEnabled = draft.dictationAppleIntelligenceEnabled;
  const [appleIntelligenceStatus, setAppleIntelligenceStatus] = useState<import('../electron/types.js').AppleIntelligenceReply | null>(null);
  useEffect(() => {
    if (activeSettingsTab !== 'dictation') return;
    let cancelled = false;
    void window.app.checkAppleIntelligence().then(status => {
      if (!cancelled) setAppleIntelligenceStatus(status);
    }).catch(() => {
      if (!cancelled) setAppleIntelligenceStatus({status: 'error'});
    });
    return () => { cancelled = true; };
  }, [activeSettingsTab, appleIntelligenceEnabled]);
  const cloudLlmEnabled = !appleIntelligenceEnabled && draft.dictationRewriteMode === 'rules-and-cloud';
  const localLlmEnabled = !appleIntelligenceEnabled && draft.dictationRewriteMode === 'rules-and-local-llm';
  const onlineSttEnabled = draft.dictationSttModel === 'groq-whisper';
  const cloudModelSelection = GROQ_MODEL_OPTIONS.some((option) => option.value === draft.dictationCloudModel)
    ? draft.dictationCloudModel
    : 'custom';
  const modelsReady = !isAsrModelUnavailableInMode(draft.sttModel, 'subtitle')
    && isSessionModelReady(localModelStatus, draft.sttModel);
  const meetingModelsReady = !isAsrModelUnavailableInMode(draft.meetingSttModel, 'meeting')
    && isSessionModelReady(localModelStatus, draft.meetingSttModel);
  const isDownloading = downloadProgress !== null;
  const retranscribeNeedsModel = Boolean(localModelStatus) && !localModelStatus?.teaAsr && !localModelStatus?.breezeGguf;
  const [confirmingCleanup, setConfirmingCleanup] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const retiredModels = localModelStatus?.retired ?? [];
  const engineStatusOf = (modelKey: string) => getEngineStatus(modelKey, localModelStatus, downloadProgress, downloadError);
  const dictationModelsReady = isEngineUsable(engineStatusOf(draft.dictationSttModel));
  function standInFor(feature: EngineFeature, selected: string, sourceLang: string) {
    if (!['missing', 'failed', 'unavailable', 'downloading'].includes(engineStatusOf(selected).state)) return null;
    return fallbackEngine(selected, feature, { sensevoice: Boolean(localModelStatus?.sensevoice) }, sourceLang);
  }
  const subtitleModelEntries = MODEL_LIBRARY.map((entry) => ({
    ...entry,
    ready: isModelReady(localModelStatus, entry.key),
    runtimeAvailable: (entry.key !== 'breeze-gguf' || Boolean(localModelStatus?.breezeGgufRuntime))
      && (entry.key !== 'tea-asr' || Boolean(localModelStatus?.teaAsrRuntime)),
  }));
  const subtitleAsrOptions = SUBTITLE_ASR_MODEL_OPTIONS.map((option) => ({ ...option, disabled: false }));
  const dictationAsrOptions = getAsrOptionsForMode('dictation').map((option) => {
    const disabled = option.disabled
      || (option.key === 'breeze-gguf' && !localModelStatus?.breezeGguf)
      || (option.key === 'tea-asr' && !localModelStatus?.teaAsr);
    return { ...option, disabled };
  });
  const meetingAsrOptions = MEETING_ASR_MODEL_OPTIONS.map((option) => {
    const needsTeaModel = option.key === 'tea-asr' && !localModelStatus?.teaAsr;
    return { ...option, disabled: needsTeaModel };
  });
  const meetingTurns = useMemo(() => buildMeetingTurns(meetingViewState.entries), [meetingViewState.entries]);
  // A meeting is open from start to end; while paused it is open but not listening.
  const isMeetingPaused = meetingViewState.sessionState === 'paused';
  const isMeetingStreaming = meetingViewState.sessionState === 'streaming' || meetingViewState.sessionState === 'connecting' || isMeetingPaused;
  const isMeetingConnecting = meetingViewState.sessionState === 'connecting';
  const meetingPartials = useMemo(() => currentPartials(meetingViewState), [meetingViewState.partial, meetingViewState.partials]);
  const hasMeetingTranscript = meetingViewState.entries.length > 0 || meetingPartials.length > 0;
  const activeTabMeta = SETTINGS_TAB_META[activeSettingsTab];
  const readyModelCount = subtitleModelEntries.filter((entry) => entry.ready).length;
  const topStatusLabel = getTopStatusLabel(activeSettingsTab, {
    engineReady: activeSettingsTab === 'meeting' ? meetingModelsReady : activeSettingsTab === 'dictation' ? dictationModelsReady : modelsReady,
    standInReady: activeSettingsTab === 'dictation' && standInFor('dictation', draft.dictationSttModel, draft.dictationSourceLang) !== null,
    readyModelCount,
    totalModelCount: subtitleModelEntries.length,
    isDictationAutosaving,
    dictationBlocked: activeSettingsTab !== 'dictation' || !accessibilityPermission || !inputMonitoringPermission ? null
      : !inputMonitoringPermission.trusted ? 'hotkey'
      : !accessibilityPermission.trusted ? 'paste' : null,
  });
  const topStatusWarns = ['快捷鍵未授權', '自動貼上未授權', '需要下載模型'].includes(topStatusLabel ?? '');
  const contentRef = useRef<HTMLDivElement | null>(null);
  // The captioning pages share one scroll container; start each at the top so the setup block does not jump.
  useEffect(() => { contentRef.current?.scrollTo(0, 0); }, [activeSettingsTab]);

  const microphoneOptions = inputDevices.map((device) => ({ value: device.id, label: device.label }));
  const systemAudioOptions = [
    { value: '__screencapturekit__', label: '系統音訊（免切換）' },
    { value: '', label: '停用' },
    ...loopbackDevices.map((device) => ({ value: device.id, label: device.label })),
  ];
  // A closed menu shows only the name and whether it is the default; descriptions sit in the notes below the fields.
  const toEngineOptions = (feature: EngineFeature, options: ReadonlyArray<{ key: string; disabled?: boolean }>) =>
    options.map((option) => ({
      value: option.key,
      label: `${engineMetrics(option.key)!.name}${option.key === DEFAULT_ENGINES[feature] ? '［預設］' : ''}${option.disabled ? '（未下載）' : ''}`,
      disabled: option.disabled,
    }));
  // What the menu's surroundings say about the chosen engine: the figures of whatever will really run, and the way back.
  function engineExtras(feature: EngineFeature, selected: string, sourceLang: string, restore: (value: string) => void) {
    const standIn = standInFor(feature, selected, sourceLang);
    const noModel = ['missing', 'failed', 'downloading'].includes(engineStatusOf(selected).state);
    const noticed = defaultIsMissing(feature, selected);
    return {
      metrics: standIn ? summarizeEngine(standIn, engineMetrics(standIn)!.name) : summarizeEngine(selected, noModel ? '下載後' : undefined),
      // With the notice below, this line only names the state: the explanation and the link are said once, there.
      fallbackNote: noticed
        ? (standIn ? '使用備用模型' : '目前無法使用')
        : standIn ? `尚未下載，目前用 ${engineMetrics(standIn)!.name}` : undefined,
      linkedBelow: noticed,
      onRestoreDefault: selected === DEFAULT_ENGINES[feature] ? undefined : () => restore(DEFAULT_ENGINES[feature]),
    };
  }
  function defaultIsMissing(feature: EngineFeature, selected: string) {
    return selected === DEFAULT_ENGINES[feature] && ['missing', 'failed', 'unavailable'].includes(engineStatusOf(selected).state);
  }
  // Said once, in full, when this page's default has no model yet.
  function missingDefaultNotice(feature: EngineFeature, selected: string, sourceLang: string) {
    const status = engineStatusOf(selected);
    if (!defaultIsMissing(feature, selected)) return null;
    const metrics = engineMetrics(selected);
    if (!metrics) return null;
    const standIn = standInFor(feature, selected, sourceLang);
    const size = metrics.downloadMB === null ? '' : `（約 ${formatDownload(metrics.downloadMB)}）`;
    return (
      <p className="session-default-missing" role="alert">
        {status.state === 'unavailable'
          ? `此版本未內建預設的 ${metrics.name}。`
          : `預設的 ${metrics.name} 尚未下載${size}，不會自動下載。`}
        {standIn
          ? `目前語音輸入實際使用 ${engineMetrics(standIn)!.name}。`
          : feature === 'dictation' ? '沒有可以代用的引擎，下載模型或改選其他引擎前無法語音輸入。' : '下載模型或改選其他引擎前無法開始。'}
        {status.state === 'unavailable' ? null : <button type="button" className="session-link" onClick={openModels}>到「語音模型」下載</button>}
      </p>
    );
  }
  const sourceLanguageOptions = [
    { value: 'auto', label: '自動偵測' },
    { value: 'en', label: 'English' },
    { value: 'zh-TW', label: '繁體中文' },
    { value: 'ja', label: '日本語' },
    { value: 'ko', label: '한국어' },
  ];
  const targetLanguageOptions = ['zh-TW', 'en', 'ja', 'ko'].map((value) => sourceLanguageOptions.find((option) => option.value === value)!);
  const openModels = () => setActiveSettingsTab('models');
  function checkScreenRecordingFor(value: string) {
    if (value === '__screencapturekit__') {
      window.app.checkScreenRecordingPermission().then(setScreenRecordingPermission).catch(() => {});
    }
  }
  const screenRecordingMissing = screenRecordingPermission !== null && !screenRecordingPermission.granted;
  const screenRecordingWarning = (
    <div className="bc-inline-permission">
      <div className="bc-inline-permission-copy">
        <strong className="hotkey-permission-missing">螢幕錄製未授權</strong>
        <p className="model-hint">請從左側「系統權限」完成授權。</p>
      </div>
    </div>
  );

  function renderSubtitleSetup() {
    return (
      <SessionSetup
        source={{
          microphone: {
            value: draft.subtitleDeviceId,
            options: [{ value: '__disabled__', label: '停用' }, ...microphoneOptions],
            onChange: (value) => setDraft({ ...draft, subtitleDeviceId: value }),
          },
          systemAudio: {
            value: draft.outputDeviceId,
            options: systemAudioOptions,
            onChange: (value) => { setDraft({ ...draft, outputDeviceId: value }); checkScreenRecordingFor(value); },
          },
        }}
        engine={{
          value: draft.sttModel,
          options: toEngineOptions('subtitle', subtitleAsrOptions),
          ...engineExtras('subtitle', draft.sttModel, draft.sourceLang, (value) => setDraft({ ...draft, sttModel: value })),
          onChange: (value) => setDraft({ ...draft, sttModel: value }),
          status: engineStatusOf(draft.sttModel),
          runningNote: isSubtitleStreaming ? '字幕進行中，變更於下次開始生效' : undefined,
          onOpenModels: openModels,
        }}
        language={{
          value: draft.sourceLang,
          options: sourceLanguageOptions,
          onChange: (lang) => setDraft({
            ...draft,
            sourceLang: lang,
            sttModel: resolveSttModelForSourceLang(lang, draft.sttModel),
            targetLang: resolveTargetLangForSourceLang(lang, draft.targetLang, isTranslationEnabled(draft)),
          }),
        }}
        translation={{
          enabled: translationOn,
          onToggle: (enabled) => setDraft({
            ...draft,
            translateModel: enabled ? 'apple-translation' : 'disabled',
            targetLang: enabled && draft.targetLang === draft.sourceLang
              ? getDefaultSubtitleTargetLang(draft.sourceLang)
              : draft.targetLang,
          }),
          target: {
            value: draft.targetLang,
            options: targetLanguageOptions,
            onChange: (value) => setDraft({ ...draft, targetLang: value }),
          },
        }}
      >
        {missingDefaultNotice('subtitle', draft.sttModel, draft.sourceLang)}
        <p>
          {draft.sttModel === 'apple-stt'
            ? 'Apple 原生語音：macOS 內建；自動偵測時以繁體中文辨識（中英夾雜可，純英文請選 English）。'
            : draft.sttModel === 'sensevoice'
              ? 'SenseVoice：本地多語，可處理混語場景。'
              : 'Groq Whisper：雲端辨識，需網路。'}
        </p>
        {draft.sttModel === 'groq-whisper' && (
          <div className="bc-inline-field">
            <label className="settings-label">
              <span>Groq API Key</span>
              <input
                type="password"
                value={draft.dictationCloudApiKey}
                onChange={(event) => setDraft({ ...draft, dictationCloudApiKey: event.target.value })}
                placeholder="gsk_..."
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <p className="model-hint">Groq Whisper 會把字幕音訊送到雲端做語音辨識；翻譯仍維持你目前的翻譯引擎設定。</p>
          </div>
        )}
        {draft.outputDeviceId === '__screencapturekit__' && screenRecordingMissing ? screenRecordingWarning : null}
      </SessionSetup>
    );
  }

  function meetingSetupCollapse() {
    if (!isMeetingSetupCollapsible(meetingViewState.sessionState)) return undefined;
    const collapsed = isMeetingSetupCollapsed(meetingViewState, meetingSetupChoice);
    const labelOf = (options: ReadonlyArray<{ value: string; label: string }>, value: string) => options.find((option) => option.value === value)?.label ?? value;
    const microphone = labelOf(microphoneOptions, draft.meetingMicDeviceId);
    const systemAudio = labelOf(systemAudioOptions, draft.meetingSystemAudioDeviceId);
    const language = labelOf(sourceLanguageOptions, draft.meetingSourceLang);
    return {
      collapsed,
      onToggle: () => setMeetingSetupChoice({ sessionId: meetingViewState.activeSessionId, expanded: collapsed }),
      summary: [
        ...(draft.meetingSourceMode === 'dual' ? [microphone, systemAudio] : draft.meetingSourceMode === 'microphone' ? [microphone, '只收麥克風'] : [systemAudio, '只收系統音訊']),
        labelOf(toEngineOptions('meeting', meetingAsrOptions), draft.meetingSttModel),
        meetingTranslationOn ? `${language} → ${labelOf(targetLanguageOptions, draft.meetingTargetLang)}` : `${language}，不翻譯`,
      ],
      alerts: draft.meetingSystemAudioDeviceId === '__screencapturekit__' && screenRecordingMissing ? screenRecordingWarning : null,
    };
  }

  function renderMeetingSetup() {
    return (
      <SessionSetup
        collapse={meetingSetupCollapse()}
        source={{
          microphone: {
            value: draft.meetingMicDeviceId,
            options: microphoneOptions,
            onChange: (value) => setDraft({ ...draft, meetingMicDeviceId: value }),
          },
          systemAudio: {
            value: draft.meetingSystemAudioDeviceId,
            options: systemAudioOptions,
            onChange: (value) => { setDraft({ ...draft, meetingSystemAudioDeviceId: value }); checkScreenRecordingFor(value); },
          },
          mode: {
            value: draft.meetingSourceMode,
            options: [
              { value: 'dual', label: '雙來源（推薦）' },
              { value: 'system-audio', label: '只收系統音訊' },
              { value: 'microphone', label: '只收麥克風' },
            ],
            onChange: (value) => setDraft({ ...draft, meetingSourceMode: value as AppSettings['meetingSourceMode'] }),
          },
        }}
        engine={{
          value: draft.meetingSttModel,
          options: toEngineOptions('meeting', meetingAsrOptions),
          ...engineExtras('meeting', draft.meetingSttModel, draft.meetingSourceLang, (value) => setDraft({ ...draft, meetingSttModel: value })),
          onChange: (value) => setDraft({ ...draft, meetingSttModel: value }),
          disabled: isMeetingStreaming,
          status: engineStatusOf(draft.meetingSttModel),
          runningNote: isMeetingStreaming ? '會議進行中無法更換，結束後可選' : undefined,
          onOpenModels: openModels,
        }}
        language={{
          value: draft.meetingSourceLang,
          options: sourceLanguageOptions,
          onChange: (lang) => setDraft({ ...draft, meetingSourceLang: lang, meetingSttModel: resolveSttModelForSourceLang(lang, draft.meetingSttModel) }),
        }}
        translation={{
          enabled: meetingTranslationOn,
          onToggle: (enabled) => setDraft({ ...draft, meetingTranslateModel: enabled ? 'apple-translation' : 'disabled' }),
          target: {
            value: draft.meetingTargetLang,
            options: targetLanguageOptions,
            onChange: (value) => setDraft({ ...draft, meetingTargetLang: value }),
          },
        }}
      >
        {missingDefaultNotice('meeting', draft.meetingSttModel, draft.meetingSourceLang)}
        {draft.meetingSttModel === 'sensevoice' ? <p>SenseVoice 適合多人交替說話情境。</p> : null}
        {draft.meetingSttModel === 'tea-asr' ? <p>TEA-ASR 會在偵測到說話停頓後辨識該段，適合台灣華語與中英混說，不支援日語、韓語；不提供連續 partial 字幕。</p> : null}
        {draft.meetingSttModel === 'apple-stt' ? <p>Apple 原生語音邊說邊出字，不需下載模型；中英夾雜與語速很快時準確度較差，且會議中無法暫停收音。</p> : null}
        <p>會議通常需要同時收本機與遠端聲音，建議使用雙來源。</p>
        {draft.meetingSystemAudioDeviceId === '__screencapturekit__' && screenRecordingMissing ? screenRecordingWarning : null}
      </SessionSetup>
    );
  }

  function renderDictationSetup() {
    return (
      <SessionSetup
        source={{
          microphone: {
            value: draft.dictationDeviceId,
            options: [{ value: SYSTEM_DEFAULT_DEVICE_ID, label: '跟隨系統預設輸入裝置' }, ...microphoneOptions],
            onChange: (value) => setDraft({ ...draft, dictationDeviceId: value }),
          },
        }}
        engine={{
          value: draft.dictationSttModel,
          options: toEngineOptions('dictation', dictationAsrOptions),
          ...engineExtras('dictation', draft.dictationSttModel, draft.dictationSourceLang, (value) => setDraft({ ...draft, dictationSttModel: value })),
          onChange: (value) => setDraft({ ...draft, dictationSttModel: value }),
          status: engineStatusOf(draft.dictationSttModel),
          onOpenModels: openModels,
        }}
      >
        {missingDefaultNotice('dictation', draft.dictationSttModel, draft.dictationSourceLang)}
        <p>{draft.dictationSttModel === 'groq-whisper'
          ? 'Groq Whisper 是雲端辨識，聲音會傳到 Groq。'
          : draft.dictationSttModel === 'tea-asr'
              ? 'TEA-ASR 是台灣華語與中英混說調校的模型，會參考個人詞庫與熱詞，閒置 3 分鐘後釋放記憶體。只支援中文與英文，不支援日語、韓語（請改選其他引擎）。'
            : draft.dictationSttModel === 'breeze-gguf'
              ? 'Breeze 專為台灣中文與中英混說調校，閒置 3 分鐘後釋放記憶體；輸出不帶標點（建議開啟潤飾）。'
              : 'Apple 原生語音是 macOS 內建辨識。'}</p>
      </SessionSetup>
    );
  }

  const sidebarStatuses = [
    {
      key: 'subtitle',
      label: '雙語字幕',
      english: SETTINGS_TAB_META.subtitle.english,
      icon: SETTINGS_TAB_META.subtitle.icon,
    },
    {
      key: 'meeting',
      label: '會議字幕',
      english: SETTINGS_TAB_META.meeting.english,
      icon: SETTINGS_TAB_META.meeting.icon,
    },
    {
      key: 'dictation',
      label: '語音輸入',
      english: SETTINGS_TAB_META.dictation.english,
      icon: SETTINGS_TAB_META.dictation.icon,
    },
    {
      key: 'models',
      label: '語音模型',
      english: SETTINGS_TAB_META.models.english,
      icon: SETTINGS_TAB_META.models.icon,
    },
    { key: 'permissions', label: '系統權限', english: SETTINGS_TAB_META.permissions.english, icon: SETTINGS_TAB_META.permissions.icon },
  ] as const;
  function resetMeetingWorkspace() {
    meetingInsightsRequestId.current += 1;
    setIsMeetingCopilotLoading(false);
    meetingViewState.clearEntries();
    setMeetingCopilotInsights(null); setRetranscribeResult(null); setRetranscribeError(null);
    setMeetingCopilotError(null);
    setMeetingActionError(null);
  }

  async function handleMeetingStart() {
    setMeetingActionPending(true); setMeetingActionError(null); setMeetingApplyNotice(null);
    try {
      const nextSettings = { ...draft };
      await savePreferences();
      await window.app.startSession(buildSessionConfig(nextSettings, 'meeting'));
      meetingInsightsRequestId.current += 1; setIsMeetingCopilotLoading(false);
      setMeetingCopilotInsights(null); setMeetingCopilotError(null); setRetranscribeResult(null); setRetranscribeError(null);
    } catch (error) { setMeetingActionError(error instanceof Error ? error.message : '開始會議失敗'); }
    finally { setMeetingActionPending(false); }
  }

  async function handleMeetingPause() {
    setMeetingActionPending(true); setMeetingActionError(null);
    try { await window.app.pauseSession(); }
    catch (error) { setMeetingActionError(error instanceof Error ? error.message : '停止收音失敗'); }
    finally { setMeetingActionPending(false); }
  }

  async function handleMeetingResume() {
    setMeetingActionPending(true); setMeetingActionError(null);
    try { await window.app.resumeSession(); }
    catch (error) { setMeetingActionError(error instanceof Error ? error.message : '繼續收音失敗'); }
    finally { setMeetingActionPending(false); }
  }

  async function handleMeetingApply() {
    setMeetingActionPending(true); setMeetingActionError(null); setMeetingApplyNotice(null);
    try {
      const nextSettings = { ...draft };
      await savePreferences();
      await window.app.updateSession({
        mode: 'meeting',
        sourceLang: nextSettings.meetingSourceLang,
        targetLang: nextSettings.meetingTargetLang,
        translateModel: nextSettings.meetingTranslateModel,
        partialStableMs: nextSettings.meetingPartialStableMs,
        meetingSpeakerLabelsEnabled: nextSettings.meetingSpeakerLabelsEnabled,
      });
      setMeetingApplyNotice('語言、翻譯、斷句與講者標籤已套用目前會議；收音與辨識模型於下次開始生效。');
    } catch (error) { setMeetingActionError(error instanceof Error ? error.message : '套用會議設定失敗'); }
    finally { setMeetingActionPending(false); }
  }

  async function handleMeetingEnd() {
    setMeetingActionPending(true);
    setMeetingActionError(null);
    try {
      await window.app.stopSession();
    } catch (error) {
      setMeetingActionError(error instanceof Error ? error.message : '停止會議失敗，逐字稿仍保留。');
    } finally {
      setMeetingActionPending(false);
    }
  }

  function buildMeetingCopilotTranscript(includeTranslations = false) {
    // One line per recognized segment (not one per merged turn), so copies, exports and insights read as separate sentences.
    const finalLines = meetingTurns.flatMap((turn) => {
      const speakerLabel = getMeetingSpeakerLabel(draft, turn.speakerKind, turn.source, turn.speakerLabel, turn.speakerId);
      return turnLines(turn).map((line) => `[${formatMeetingTimestamp(line.startedAtMs ?? turn.startedAtMs)}${turn.isFinal ? '' : ' / 未定稿'}] ${speakerLabel}: ${line.sourceText}${includeTranslations && line.translatedText ? `\n${line.translatedText}` : ''}`);
    });
    for (const partial of meetingPartials) {
      const speakerLabel = getMeetingSpeakerLabel(draft, partial.speakerKind, partial.source, partial.speakerLabel, partial.speakerId);
      finalLines.push(`[正在說話] ${speakerLabel}: ${partial.sourceText}`);
    }
    return finalLines.join('\n').trim();
  }

  function handleMeetingExport(format: MeetingExportFormat) {
    const text = buildMeetingExport(format, meetingTurns, {
      speakerLabelFor: (turn) => (draft.meetingSpeakerLabelsEnabled
        ? getMeetingSpeakerLabel(draft, turn.speakerKind, turn.source, turn.speakerLabel, turn.speakerId)
        : ''),
      includeTranslation: meetingTranslationOn,
      clockLabel: formatMeetingTimestamp,
    });
    const mime = format === 'md' ? 'text/markdown' : format === 'vtt' ? 'text/vtt' : 'text/plain';
    const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
    const link = document.createElement('a'); link.href = url; link.download = `meeting-transcript.${format}`;
    link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleGenerateMeetingCopilotInsights(scope: 'recent' | 'full' = 'recent') {
    const transcriptText = buildMeetingCopilotTranscript();
    if (!transcriptText) {
      setMeetingCopilotError('目前還沒有可分析的會議逐字稿。');
      return;
    }
    const requestId = ++meetingInsightsRequestId.current;
    setIsMeetingCopilotLoading(true);
    setMeetingCopilotError(null);
    try {
      const result = await window.app.generateMeetingCopilotInsights({
        transcriptText,
        targetLang: draft.meetingTargetLang || 'zh-TW',
        scope,
      });
      if (requestId === meetingInsightsRequestId.current) setMeetingCopilotInsights(result);
    } catch (error) {
      if (requestId === meetingInsightsRequestId.current) setMeetingCopilotError(error instanceof Error ? error.message : '產生會議洞察失敗。');
    } finally {
      if (requestId === meetingInsightsRequestId.current) setIsMeetingCopilotLoading(false);
    }
  }

  // The newest transcript builder, read by a timer that must not restart whenever a caption arrives.
  const buildTranscriptRef = useRef(buildMeetingCopilotTranscript);
  buildTranscriptRef.current = buildMeetingCopilotTranscript;
  const liveNotesLengthRef = useRef(0);
  useEffect(() => {
    if (!isMeetingStreaming || !draft.meetingLiveNotes) { liveNotesLengthRef.current = 0; return undefined; }
    const timer = window.setInterval(() => {
      const text = buildTranscriptRef.current();
      // Only once enough new talk has piled up; the main process summarises one finished part per call.
      if (text.length - liveNotesLengthRef.current < 1500) return;
      liveNotesLengthRef.current = text.length;
      void window.app.warmMeetingNotes({ transcriptText: text, targetLang: draft.meetingTargetLang || 'zh-TW' }).catch(() => undefined);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [isMeetingStreaming, draft.meetingLiveNotes, draft.meetingTargetLang]);

  async function handleRetranscribe() {
    setRetranscribeError(null); setRetranscribeResult(null); setRetranscribeProgress(0);
    const unsubscribe = window.app.subscribe('meeting:retranscribe-progress', (fraction) => setRetranscribeProgress(fraction));
    try {
      setRetranscribeResult(await window.app.retranscribeMeeting());
    } catch (error) {
      setRetranscribeError(error instanceof Error ? error.message : '重轉失敗。');
    } finally {
      unsubscribe(); setRetranscribeProgress(null);
    }
  }

  async function handleGenerateMeetingFullNotes(fromText?: string) {
    const transcriptText = fromText ?? buildMeetingCopilotTranscript();
    if (!transcriptText) {
      setMeetingFullNotesError('目前還沒有可分析的會議逐字稿。');
      return;
    }
    const requestId = ++meetingFullNotesRequestId.current;
    setIsMeetingFullNotesLoading(true);
    setMeetingFullNotesError(null);
    try {
      const result = await window.app.generateMeetingFullNotes({ transcriptText, targetLang: draft.meetingTargetLang || 'zh-TW' });
      if (requestId === meetingFullNotesRequestId.current) setMeetingFullNotes(result);
    } catch (error) {
      if (requestId === meetingFullNotesRequestId.current) setMeetingFullNotesError(error instanceof Error ? error.message : '產生會議記錄失敗。');
    } finally {
      if (requestId === meetingFullNotesRequestId.current) setIsMeetingFullNotesLoading(false);
    }
  }

  useEffect(() => {
    setLocalModelStatus(modelStatus);
  }, [modelStatus]);

  useEffect(() => {
    const unsubs = [
      window.app.subscribe('models:progress', (payload) => {
        setDownloadProgress(payload as ModelDownloadProgress);
        setDownloadError(null);
      }),
      window.app.subscribe('models:done', (payload) => {
        setDownloadProgress(null);
        setLocalModelStatus(payload as ModelStatus);
      }),
      window.app.subscribe('models:error', (payload) => {
        setDownloadProgress(null);
        setDownloadError(payload as string);
      }),
    ];
    return () => unsubs.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      window.app.checkAccessibilityPermission(),
      window.app.checkInputMonitoringPermission(),
    ]).then(([accessibility, inputMonitoring]) => {
      if (cancelled) {
        return;
      }
      setAccessibilityPermission(accessibility);
      setInputMonitoringPermission(inputMonitoring);
    }).catch((error: unknown) => {
      if (cancelled) {
        return;
      }
      setHotkeyTestError(error instanceof Error ? error.message : 'Failed to check dictation permissions');
    });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (draft.outputDeviceId === '__screencapturekit__' || draft.meetingSystemAudioDeviceId === '__screencapturekit__') {
      window.app.checkScreenRecordingPermission().then(setScreenRecordingPermission).catch(() => {});
    }
  }, []);

  useEffect(() => {
    document.body.dataset.theme = theme;
    return () => {
      delete document.body.dataset.theme;
    };
  }, [theme]);

  async function refreshDictationPermissions(options: { markRestartWhenGranted?: boolean } = {}) {
    const [accessibility, inputMonitoring] = await Promise.all([
      window.app.checkAccessibilityPermission(),
      window.app.checkInputMonitoringPermission(),
    ]);
    setAccessibilityPermission(accessibility);
    setInputMonitoringPermission(inputMonitoring);
    if (accessibility.trusted && inputMonitoring.trusted) {
      setHotkeyTestError(null);
      if (options.markRestartWhenGranted) {
        setDictationPermissionReadyToRestart(true);
      }
    } else {
      setDictationPermissionReadyToRestart(false);
    }
    return { accessibility, inputMonitoring };
  }

  useEffect(() => {
    function refreshWhenActive() {
      if (document.visibilityState !== 'hidden') {
        refreshDictationPermissions({
          markRestartWhenGranted: dictationPermissionFlowActiveRef.current,
        }).catch(() => {});
      }
    }

    window.addEventListener('focus', refreshWhenActive);
    document.addEventListener('visibilitychange', refreshWhenActive);
    return () => {
      window.removeEventListener('focus', refreshWhenActive);
      document.removeEventListener('visibilitychange', refreshWhenActive);
    };
  }, []);

  async function requestDictationPermissions() {
    setHotkeyTestError(null);
    setDictationPermissionReadyToRestart(false);
    dictationPermissionFlowActiveRef.current = true;
    try {
      let accessibility = await window.app.checkAccessibilityPermission();
      if (!accessibility.trusted) {
        accessibility = await window.app.requestAccessibilityPermission();
        setAccessibilityPermission(accessibility);
      }

      let inputMonitoring = await window.app.checkInputMonitoringPermission();
      if (!inputMonitoring.trusted) {
        inputMonitoring = await window.app.requestInputMonitoringPermission();
        setInputMonitoringPermission(inputMonitoring);
      }

      const refreshed = await refreshDictationPermissions({ markRestartWhenGranted: true });
      if (!refreshed.accessibility.trusted || !refreshed.inputMonitoring.trusted) {
        setHotkeyTestError('完成授權後切回 BiCaption，系統會重新檢查。');
        await openDictationPermissionSettings();
      }
    } catch (error) {
      setHotkeyTestError(error instanceof Error ? error.message : 'Failed to request dictation permissions');
    }
  }

  async function openDictationPermissionSettings() {
    if (!accessibilityPermission?.trusted) {
      await window.app.openAccessibilitySettings();
      return;
    }
    await window.app.openInputMonitoringSettings();
  }

  useEffect(() => {
    if (activeSettingsTab !== 'dictation') {
      return;
    }
    function onFocus() {
      void refreshDictationPermissions({ markRestartWhenGranted: needsDictationPermission });
    }
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [activeSettingsTab, needsDictationPermission]);

  useEffect(() => {
    const queue = createSettingsSaveQueue(initialSettingsRef.current,
      (patch) => onSaveRef.current(patch),
      (status, error) => {
        setSaveStatus(status);
        setIsDictationAutosaving(status === 'saving' || status === 'pending');
        setDictationAutosaveError(error ?? null);
      });
    saveQueueRef.current = queue;
    return () => { queue.dispose(); saveQueueRef.current = null; };
  }, []);

  useEffect(() => {
    const merged = saveQueueRef.current?.receive(settings) ?? settings;
    updateDraft({ ...merged });
  }, [settings]);

  function toggleHotkeyModifier(modifier: string, checked: boolean) {
    const modifiers = checked
      ? [...new Set([...draft.dictationHotkey.modifiers, modifier])]
      : draft.dictationHotkey.modifiers.filter((item) => item !== modifier);
    setDraft({
      ...draft,
      dictationHotkey: {
        ...draft.dictationHotkey,
        modifiers,
      },
    });
  }

  const modifierOnlyHotkey = isModifierOnlyHotkey(hotkeyBinding);

  return (
    <main className="va-shell">
      <aside className="va-sidebar">
        <div className="va-sidebar-topbar">
          <div className="va-window-dots" aria-label="視窗控制">
            <button
              className="va-window-dot-button va-window-dot va-window-dot-red"
              type="button"
              onClick={() => void window.app.hideSettings()}
              aria-label="關閉視窗"
            />
            <button
              className="va-window-dot-button va-window-dot va-window-dot-yellow"
              type="button"
              onClick={() => void window.app.minimizeSettings()}
              aria-label="最小化視窗"
            />
            <button
              className="va-window-dot-button va-window-dot va-window-dot-green"
              type="button"
              onClick={() => void window.app.toggleSettingsMaximize()}
              aria-label="縮放視窗"
            />
          </div>
          <button
            className="va-theme-button"
            type="button"
            aria-label="切換主題"
            onClick={() => setTheme((current) => (current === 'light' ? 'dark' : 'light'))}
          >
            {theme === 'light' ? '◐' : '◑'}
          </button>
        </div>
        <div className="va-brand">
          <p className="va-brand-wordmark"><span className="va-brand-dot" /> <span className="va-brand-text"><span className="va-brand-bi">Bi</span><span className="va-brand-caption">Caption</span></span></p>
          <p className="va-brand-kicker">Realtime Bilingual</p>
        </div>
        <div className="va-tabbar">
          {sidebarStatuses.map((tab) => (
            <button
              key={tab.key}
              className={activeSettingsTab === tab.key ? 'va-tab active' : 'va-tab'}
              onClick={() => setActiveSettingsTab(tab.key)}
            >
              <span className="va-tab-icon" aria-hidden="true"><AppGlyph name={tab.icon} /></span>
              <span className="va-tab-copy">
                <span className="va-tab-label">{tab.label}</span>
                <span className="va-tab-note">{tab.english}</span>
              </span>
            </button>
          ))}
        </div>
        <div className="va-sidebar-footer">
          <div className="va-status-card">
            <span className="va-status-dot" aria-hidden="true" />
            <div className="va-status-copy">
              <strong>目前狀態</strong>
              <span>{isSubtitleStreaming ? '字幕視窗浮動中' : '字幕待命中'}</span>
              <span>{readyModelCount === subtitleModelEntries.length ? '所有模型已就緒' : `${readyModelCount}/${subtitleModelEntries.length} 模型已就緒`}</span>
            </div>
          </div>
        </div>
      </aside>

      <section className="va-main">
        <header className="va-header">
          <div className="va-header-copy">
            <h2 className="va-title">{activeTabMeta.title}</h2>
            <p className="va-description">{activeTabMeta.description}</p>
          </div>
          <div className="va-header-actions">
            <div className={topStatusWarns ? 'va-top-pill va-top-pill-warn' : 'va-top-pill'}>
              <span className="va-top-pill-check" aria-hidden="true">{topStatusWarns ? '!' : '✓'}</span>
              <span>{topStatusLabel}</span>
            </div>
          </div>
        </header>

        {draft.engineMigrationNotice?.length ? (
          <div className="va-engine-notice-row">
            <div className="va-engine-notice" role="status">
              <div>
                <strong>部分辨識引擎已移除，已替你換成其他引擎</strong>
                {draft.engineMigrationNotice.map((change) => (
                  <p key={change.feature}>{SETTINGS_TAB_META[change.feature].title}：{PRUNED_ENGINES[change.from]} → {engineMetrics(change.to)?.name ?? change.to}</p>
                ))}
              </div>
              <button className="bc-btn" type="button" onClick={() => setDraft({ ...draft, engineMigrationNotice: [] })}>知道了</button>
          </div>
          </div>
        ) : null}

        <div className="va-content va-permissions-page" hidden={activeSettingsTab !== 'permissions'}>
        <SetupPanel
          actionTarget={permissionActionsTarget}
          onPermissionsResolved={handleSetupPermissions}
          sttModel={draft.translateModel === 'apple-translation' ? draft.sttModel : draft.meetingSttModel}
          source={draft.translateModel === 'apple-translation' ? draft.sourceLang : draft.meetingSourceLang}
          target={draft.translateModel === 'apple-translation' ? draft.targetLang : draft.meetingTargetLang}
          translationEnabled={[draft.translateModel, draft.meetingTranslateModel].includes('apple-translation')}
          needsSpeech={[draft.sttModel, draft.meetingSttModel, draft.dictationSttModel].includes('apple-stt')}
        />
        </div>
        <div ref={contentRef} className={`va-content va-content-${activeSettingsTab}`} hidden={activeSettingsTab === 'permissions'}>
        {activeSettingsTab === 'subtitle' ? renderSubtitleSetup() : activeSettingsTab === 'meeting' ? renderMeetingSetup() : activeSettingsTab === 'dictation' ? renderDictationSetup() : null}
        {activeSettingsTab === 'dictation' && (
        <div className="va-grid-panel va-grid-panel-dictation">
          {/* Without Input Monitoring the hotkey helper exits at once, so nothing happens when the key is held; say so here
              instead of leaving the user to find a one-line hint further down. */}
          {accessibilityPermission && inputMonitoringPermission && (!inputMonitoringPermission.trusted || !accessibilityPermission.trusted) ? (
            <article className="va-card va-feature-card va-permission-banner" role="alert">
              <div className="va-permission-banner-copy">
                <strong>
                  {!inputMonitoringPermission.trusted
                    ? '快捷鍵目前不會觸發：缺少「輸入監控」權限'
                    : '自動貼上目前不會生效：缺少「輔助使用」權限（快捷鍵仍可錄音，結果只會複製）'}
                </strong>
                <p>
                  {!inputMonitoringPermission.trusted && !accessibilityPermission.trusted ? '同時缺少「輔助使用」，自動貼上也不會生效。' : ''}
                  授權後切回 BiCaption 會自動重新檢查。
                </p>
                <p>
                  <strong>設定裡看起來已開啟、這裡卻說沒授權？</strong>系統設定的清單只顯示名稱，這台電腦上不只一份同名的 Electron，開啟的可能是別份。請在清單裡按「−」移除同名項目，再把下面這份的確切路徑加進去（可用「在 Finder 顯示」拖進清單）：
                </p>
                <ul className="va-permission-targets">
                  {permissionTargetPaths?.helper && !inputMonitoringPermission.trusted ? (
                    <li>
                      <span>輸入監控 → <code>{permissionTargetPaths.helper.path}</code></span>
                      <button type="button" className="bc-btn" onClick={() => { void window.app.revealPermissionTarget('helper'); }}>在 Finder 顯示</button>
                    </li>
                  ) : null}
                  {permissionTargetPaths?.app && !accessibilityPermission.trusted ? (
                    <li>
                      <span>輔助使用 → <code>{permissionTargetPaths.app.path}</code></span>
                      <button type="button" className="bc-btn" onClick={() => { void window.app.revealPermissionTarget('app'); }}>在 Finder 顯示</button>
                    </li>
                  ) : null}
                </ul>
              </div>
              <div className="va-permission-banner-actions">
                {!inputMonitoringPermission.trusted ? (
                  <button type="button" className="bc-btn bc-btn--primary" onClick={() => { void window.app.openInputMonitoringSettings(); }}>開啟輸入監控設定</button>
                ) : null}
                {!accessibilityPermission.trusted ? (
                  <button type="button" className="bc-btn" onClick={() => { void window.app.openAccessibilitySettings(); }}>開啟輔助使用設定</button>
                ) : null}
                <button type="button" className="bc-btn" onClick={() => { void refreshDictationPermissions(); }}>重新檢查</button>
              </div>
            </article>
          ) : null}
          <article className="va-card va-hero-card">
            <div className="va-dictation-hero-icon" aria-hidden="true"><AppGlyph name="mic" size={28} /></div>
            <div className="va-hero-copy">
              <span className="va-hero-badge">Push to talk</span>
              <h3 className="va-hero-title">按住快捷鍵說話</h3>
              <p className="va-hero-hint">鬆開後自動完成辨識、整理與輸出，適合高頻輸入場景。</p>
              <div className="va-keycap-row">
                {draft.dictationHotkey.modifiers.map((modifier) => (
                  <span key={modifier} className="va-keycap">
                    {modifier === 'cmd' ? '⌘' : modifier === 'shift' ? '⇧' : modifier === 'ctrl' ? '⌃' : '⌥'}
                  </span>
                ))}
                {draft.dictationHotkey.modifiers.length > 0 ? <span className="va-keycap-plus">+</span> : null}
                <span className="va-keycap">{getDictationPrimaryKeyLabel(hotkeyBinding)}</span>
                <span className="va-keycap-note">放開後整段送出</span>
              </div>
            </div>
            <div className="va-hero-toggle">
              <Switch label="啟用語音輸入快捷鍵" checked={draft.dictationEnabled} onChange={(checked) => setDraft({ ...draft, dictationEnabled: checked })} />
            </div>
          </article>

          <article className="va-card va-card-bodyless">
            <div className="bc-card-header">
              <h3 className="bc-card-title">快捷鍵組合</h3>
              <p className="bc-card-hint">選擇主鍵和組合修飾鍵。</p>
            </div>
            <div className="bc-card-body">
              <div className="va-row">
                <div className="va-row-copy">
                  <strong>主鍵</strong>
                </div>
                <select
                  aria-label="主鍵"
                  value={draft.dictationHotkey.keyCode}
                  onChange={(event) => {
                    const keyCode = Number(event.target.value);
                    setDraft({
                      ...draft,
                      dictationHotkey: {
                        ...draft.dictationHotkey,
                        keyCode,
                        modifiers: [59, 63].includes(keyCode) ? [] : draft.dictationHotkey.modifiers,
                      },
                    });
                  }}
                >
                  <option value="59">Hold Ctrl</option>
                  <option value="63">Hold Fn</option>
                  <option value="49">Space</option>
                  <option value="36">Return</option>
                </select>
              </div>
              <div className="va-divider" />
              <div className="va-row va-row-align-top">
                <div className="va-row-copy">
                  <strong>組合鍵</strong>
                  {modifierOnlyHotkey ? <p>單鍵模式下不能另外加 modifier。</p> : null}
                </div>
                <div className="va-chip-grid">
                  {[
                    { key: 'cmd', label: '⌘ Cmd' },
                    { key: 'shift', label: '⇧ Shift' },
                    { key: 'ctrl', label: '⌃ Ctrl' },
                    { key: 'alt', label: '⌥ Option' },
                  ].map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className={draft.dictationHotkey.modifiers.includes(item.key) ? 'va-chip-button active' : 'va-chip-button'}
                      disabled={modifierOnlyHotkey}
                      onClick={() => toggleHotkeyModifier(item.key, !draft.dictationHotkey.modifiers.includes(item.key))}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              {showDictationPermissionCard && <p className="model-hint">前往「系統權限」完成授權。</p>}
              {hotkeyValidation.error ? <p className="error-text">{hotkeyValidation.error}</p> : null}
              {!hotkeyValidation.error && hotkeyValidation.warning ? <p className="model-hint">{hotkeyValidation.warning}</p> : null}
              {hotkeyTestError ? <p className="error-text">{hotkeyTestError}</p> : null}
            </div>
          </article>

          <article className="va-card va-card-bodyless">
            <div className="bc-card-header">
              <h3 className="bc-card-title">收音與輸出</h3>
              <p className="bc-card-hint">麥克風待命與辨識結果的輸出方式。</p>
            </div>
            <div className="bc-card-body">
              <div className="va-row">
                <div className="va-row-copy">
                  <strong>麥克風待命（不漏開頭）</strong>
                  <p>語音輸入開啟時保持麥克風開著，按下快捷鍵會連同按下前約 0.45 秒的聲音一起辨識，開頭不會被截掉。代價是麥克風圖示會一直亮著；聲音只暫存在記憶體，不按快捷鍵就不會被辨識或儲存。</p>
                </div>
                <Switch label="麥克風待命" checked={draft.dictationWarmMicEnabled} onChange={(checked) => setDraft({ ...draft, dictationWarmMicEnabled: checked })} />
              </div>
              <div className="va-divider" />
              <div className="va-row">
                <div className="va-row-copy">
                  <strong>輸出方式</strong>
                  {draft.dictationOutputAction !== 'copy' ? <p>自動貼上需要 Accessibility 權限。</p> : null}
                </div>
                <select
                  aria-label="輸出方式"
                  value={draft.dictationOutputAction}
                  onChange={(event) => setDraft({ ...draft, dictationOutputAction: event.target.value as DictationOutputAction })}
                >
                  <option value="copy">{getDictationOutputActionLabel('copy')}</option>
                  <option value="paste">{getDictationOutputActionLabel('paste')}</option>
                  <option value="copy-and-paste">{getDictationOutputActionLabel('copy-and-paste')}</option>
                </select>
              </div>
            </div>
          </article>

          <article className="va-card va-card-bodyless va-card-feature">
            <div className="bc-card-header">
              <h3 className="bc-card-title">AI 潤飾</h3>
              <p className="bc-card-hint">修正錯字與斷句，保留原意與中英用語。</p>
            </div>
            <div className="bc-card-body">
              <div className="va-choice-grid va-rewrite-options">
                {[
                  {
                    key: 'apple-intelligence',
                    title: 'Apple 智慧潤飾',
                    hint: 'Mac 內建 · 完全離線',
                    icon: 'models',
                  },
                  {
                    key: 'rules-and-cloud',
                    title: 'Groq 雲端潤飾',
                    hint: '準確、快速，需 API Key',
                    icon: 'cloud',
                  },
                  {
                    key: 'rules-and-local-llm',
                    title: '本地 LLM 潤飾',
                    hint: 'Qwen 2.5 3B · 完全離線',
                    icon: 'models',
                  },
                ].map((option) => {
                  const active = option.key === 'apple-intelligence'
                    ? appleIntelligenceEnabled
                    : !appleIntelligenceEnabled && draft.dictationRewriteMode === option.key;
                  return (
                    <button
                      key={option.key}
                      type="button"
                      aria-pressed={active}
                      className={active ? 'va-choice-card active' : 'va-choice-card'}
                      onClick={() => setDraft({
                        ...draft,
                        dictationAppleIntelligenceEnabled: option.key === 'apple-intelligence' && !active,
                        dictationRewriteMode: active || option.key === 'apple-intelligence' ? 'rules' : option.key as AppSettings['dictationRewriteMode'],
                        dictationCloudEnhancementEnabled: option.key === 'rules-and-cloud' ? !active : false,
                      })}
                    >
                      <span className={active ? 'va-choice-icon active' : 'va-choice-icon'} aria-hidden="true">
                        <AppGlyph name={option.icon as AppGlyphName} />
                      </span>
                      <span className="va-choice-copy">
                        <strong>{option.title}</strong>
                        <span>{option.hint}</span>
                      </span>
                      <span className={active ? 'va-choice-check active' : 'va-choice-check'} aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
              {appleIntelligenceEnabled && appleIntelligenceStatus?.status !== 'available' && (
                <p className="bc-card-hint" role="status">
                  {appleIntelligenceStatus?.reason === 'not_enabled'
                    ? '請先在系統設定啟用 Apple Intelligence。'
                    : appleIntelligenceStatus?.reason === 'model_not_ready'
                      ? 'Apple 模型尚未就緒；暫時使用原本結果。'
                      : appleIntelligenceStatus ? '目前無法使用；將保留原本辨識結果。' : '正在確認可用性…'}
                </p>
              )}
              {(cloudLlmEnabled || onlineSttEnabled) && (
                <>
                  <div className="va-divider" />
                  <div className="va-stack-row">
                    <div className="va-row-copy">
                      <strong>Groq API Key</strong>
                      <p>{onlineSttEnabled ? '同時提供線上 STT 與雲端整理。' : '僅用於雲端文字整理。'}</p>
                    </div>
                    <input
                      type="password"
                      value={draft.dictationCloudApiKey}
                      onChange={(event) => setDraft({ ...draft, dictationCloudApiKey: event.target.value })}
                      placeholder="gsk_..."
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </div>
                </>
              )}
              {(appleIntelligenceEnabled || cloudLlmEnabled || localLlmEnabled) && (
                <>
                  <div className="va-divider" />
                  <div className="va-row va-row-align-top">
                    <div className="va-row-copy">
                      <strong>處理模式</strong>
                      <p>忠實修正只補標點、不改用字；潤飾整理另外刪除贅詞、重複和說錯重講的部分。</p>
                    </div>
                    <div className="bc-segmented" role="tablist" aria-label="處理模式">
                      <button
                        type="button"
                        className={draft.dictationOutputStyle === 'literal' ? 'bc-segmented-option active' : 'bc-segmented-option'}
                        onClick={() => setDraft({ ...draft, dictationOutputStyle: 'literal' })}
                      >
                        忠實修正
                      </button>
                      <button
                        type="button"
                        className={draft.dictationOutputStyle === 'polished' ? 'bc-segmented-option active' : 'bc-segmented-option'}
                        onClick={() => setDraft({ ...draft, dictationOutputStyle: 'polished' })}
                      >
                        潤飾整理
                      </button>
                    </div>
                  </div>
                  {!appleIntelligenceEnabled && <>
                  <div className="va-divider" />
                  <div className="va-stack-row">
                    <div className="va-row-copy">
                      <strong>潤稿 Prompt</strong>
                      <p>可用變數：{'{language_label}'} {'{style_label}'} {'{literal_transcript}'}</p>
                    </div>
                    <textarea
                      className="va-prompt-textarea"
                      rows={4}
                      value={cloudLlmEnabled ? draft.dictationCloudLlmPrompt : draft.dictationLocalLlmPrompt}
                      onChange={(event) => setDraft({
                        ...draft,
                        dictationCloudLlmPrompt: event.target.value,
                        dictationLocalLlmPrompt: event.target.value,
                      })}
                      placeholder="輸入你的潤稿 Prompt..."
                    />
                  </div>
                  </>}
                </>
              )}
            </div>
          </article>
          <DictationCorrectionCard active={activeSettingsTab === 'dictation'} dictionaryEnabled={draft.dictationDictionaryEnabled} />
        </div>
        )}

        {activeSettingsTab === 'subtitle' && (
        <div className="subtitle-workspace settings-content-grid">
          <div className="subtitle-grid-panel">
            <div className="subtitle-settings-column">
            <article className="va-card va-card-bodyless">
              <div className="bc-card-header">
                <h3 className="bc-card-title">浮動視窗外觀</h3>
                <p className="bc-card-hint">調整字幕視窗的透明度與字體大小。</p>
              </div>
              <div className="bc-card-body">
                <div className="bc-slider-row">
                  <div className="bc-slider-copy">
                    <strong>透明度</strong>
                  </div>
                  <div className="bc-slider-control">
                    <input type="range" min="0.3" max="1" step="0.05" value={draft.overlayOpacity} onChange={(event) => setDraft({ ...draft, overlayOpacity: Number(event.target.value) })} />
                    <span>{Math.round(draft.overlayOpacity * 100)}%</span>
                  </div>
                </div>
                <div className="bc-row-divider" />
                <div className="bc-slider-row">
                  <div className="bc-slider-copy">
                    <strong>字體大小</strong>
                  </div>
                  <div className="bc-slider-control">
                    <input type="range" min="0.8" max="1.8" step="0.1" value={draft.overlayFontScale} onChange={(event) => setDraft({ ...draft, overlayFontScale: Number(event.target.value) })} />
                    <span>{draft.overlayFontScale.toFixed(1)}×</span>
                  </div>
                </div>
                <div className="bc-row-divider" />
                <div className="bc-slider-row">
                  <div className="bc-slider-copy">
                    <strong>翻譯觸發延遲</strong>
                    <p>讓句子停穩多久後再翻譯。太短會頻繁重譯。</p>
                  </div>
                  <div className="bc-slider-control">
                    <input type="range" min="200" max="2000" step="100" value={draft.partialStableMs} onChange={(event) => setDraft({ ...draft, partialStableMs: Number(event.target.value) })} />
                    <span>{draft.partialStableMs}ms</span>
                  </div>
                </div>
                <div className="va-card-actions">
              <button
                className="bc-btn"
                type="button"
                onClick={async () => {
                  setSubtitleActionError(null);
                  try { await savePreferences(); await window.app.showOverlay(); }
                  catch (error) { setSubtitleActionError(error instanceof Error ? error.message : '無法開啟字幕預覽'); }
                }}
              >
                預覽字幕視窗
              </button>
                </div>
              </div>
            </article>
            </div>

            <div className="subtitle-settings-column">
            <article className="va-card va-card-bodyless">
              <div className="bc-card-header">
                <h3 className="bc-card-title">儲存字幕</h3>
                <p className="bc-card-hint">每次會話結束後自動匯出 .txt。</p>
              </div>
              <div className="bc-card-body">
                <div className="bc-simple-row">
                  <div className="bc-simple-copy">
                    <strong>儲存字幕記錄</strong>
                  </div>
                  <Switch label="儲存字幕記錄" checked={draft.saveEnabled} onChange={(checked) => setDraft({ ...draft, saveEnabled: checked })} />
                </div>
                {draft.saveEnabled && (
                  <div className="save-path-row bc-save-row">
                    <span className="save-path-text">{draft.saveDirectory || '~/Documents/BiCaption'}</span>
                    <button
                      className="bc-btn"
                      type="button"
                      onClick={async () => {
                        const dir = await window.app.chooseSaveDirectory();
                        if (dir) {
                          setDraft({ ...draft, saveDirectory: dir });
                        }
                      }}
                    >
                      選擇
                    </button>
                    {draft.saveDirectory && (
                      <button className="bc-btn" type="button" onClick={() => window.app.openSaveDirectory(draft.saveDirectory)}>
                        開啟
                      </button>
                    )}
                  </div>
                )}
              </div>
            </article>
            </div>
          </div>
        </div>
        )}

        {activeSettingsTab === 'meeting' && (
          <div className="va-grid-panel va-grid-panel-meeting">
            <MeetingTranscriptCard
              settings={draft}
              entries={meetingViewState.entries}
              turns={meetingTurns}
              partials={meetingPartials}
              translationOn={meetingTranslationOn}
              sessionState={meetingViewState.sessionState}
              isStreaming={isMeetingStreaming}
              isPaused={isMeetingPaused}
              hasTranscript={hasMeetingTranscript}
              actionPending={meetingActionPending}
              actionError={meetingActionError}
              sessionError={meetingViewState.lastError}
              onCopy={async () => {
                try { await navigator.clipboard.writeText(buildMeetingCopilotTranscript(true)); setMeetingActionError(null); }
                catch { setMeetingActionError('複製失敗，請改用匯出逐字稿。'); }
              }}
              onExport={handleMeetingExport}
              onClear={resetMeetingWorkspace}
              onRenameSpeaker={(speakerId, name) => setDraft({ ...draft, meetingSpeakerNames: withSpeakerName(draft.meetingSpeakerNames, speakerId, name) })}
              overlayShown={meetingOverlayShown}
              onToggleOverlay={() => { void (meetingOverlayShown ? window.app.hideOverlay() : window.app.showOverlay()).catch((error: unknown) => setMeetingActionError(error instanceof Error ? error.message : '無法切換字幕視窗')); }}
              jumpRequest={meetingJumpRequest}
            />

            <article className="va-card va-card-bodyless va-meeting-copilot-card va-meeting-insights-card">
              <div className="bc-card-header">
                <h3 className="bc-card-title">會議洞察</h3>
                <p className="bc-card-hint">Apple 智慧在 Mac 上分析最近一段逐字稿。</p>
              </div>
              <div className="bc-card-body va-meeting-copilot-body">
                <div className="va-meeting-insight-actions">
                  <button
                    className="bc-btn"
                    type="button"
                    disabled={!hasMeetingTranscript || isMeetingCopilotLoading}
                    onClick={() => handleGenerateMeetingCopilotInsights('recent')}
                  >
                    {isMeetingCopilotLoading ? '產生中' : '最近一段'}
                  </button>
                  <button
                    className="bc-btn"
                    type="button"
                    disabled={!hasMeetingTranscript || isMeetingCopilotLoading}
                    onClick={() => handleGenerateMeetingCopilotInsights('full')}
                  >
                    整場會議
                  </button>
                  <button
                    className="bc-btn"
                    type="button"
                    disabled={!hasMeetingTranscript || isMeetingFullNotesLoading}
                    onClick={() => { void handleGenerateMeetingFullNotes(); }}
                  >
                    {isMeetingFullNotesLoading ? '整理中（長會議需數分鐘）' : '完整會議記錄'}
                  </button>
                </div>
                <div className="va-meeting-insight-actions">
                  <button className="bc-btn" type="button" disabled={retranscribeProgress !== null || retranscribeNeedsModel} onClick={() => { void handleRetranscribe(); }}>
                    {retranscribeProgress !== null ? `重轉中 ${Math.round(retranscribeProgress * 100)}%` : '重轉最近一場錄音'}
                  </button>
                  {retranscribeProgress !== null ? (
                    <button className="bc-btn" type="button" onClick={() => { void window.app.cancelRetranscribeMeeting(); }}>取消</button>
                  ) : null}
                </div>
                <p className="model-hint">用 TEA-ASR（沒下載時用 Breeze）重新辨識最近一場的存檔錄音，產生「候選版本」檔案供你比對，原逐字稿不會被改動；是否比原稿準需要你自己核對。需要有開啟「儲存逐字稿」。只適用中文與英文的會議，日語、韓語會議無法重轉。</p>
                {retranscribeNeedsModel ? (
                  <p className="session-default-missing">
                    TEA-ASR 與 Breeze 都還沒下載，目前無法重轉。
                    <button type="button" className="session-link" onClick={openModels}>到「語音模型」下載</button>
                  </p>
                ) : null}
                {retranscribeError ? <p className="error-text">{retranscribeError}</p> : null}
                {retranscribeResult ? (
                  <section className="va-meeting-insight-section">
                    <h4>重轉完成</h4>
                    <p className="model-hint">
                      {retranscribeResult.meta.segments} 段（原稿 {retranscribeResult.meta.oldSegments} 段），錄音 {Math.round(retranscribeResult.meta.audioSeconds / 60)} 分鐘，耗時 {Math.round(retranscribeResult.meta.elapsedSeconds)} 秒。
                      說話者標籤由原稿時間推定，其中 {retranscribeResult.meta.undecidedLabels} 段為「未定／混合」。
                      {retranscribeResult.meta.alignment !== 'aligned' ? `時間對齊：${retranscribeResult.meta.alignment}。` : ''}
                    </p>
                    <p className="model-hint">候選檔：{retranscribeResult.candidatePath}</p>
                    <button className="bc-btn" type="button" disabled={isMeetingFullNotesLoading} onClick={() => { void handleGenerateMeetingFullNotes(retranscribeResult.transcriptText); }}>
                      用重轉稿產生完整會議記錄
                    </button>
                  </section>
                ) : null}
                {meetingFullNotesError ? <p className="error-text">{meetingFullNotesError}</p> : null}
                {meetingFullNotes ? (
                  <section className="va-meeting-insight-section">
                    <h4>完整會議記錄</h4>
                    <p className="model-hint">
                      分 {meetingFullNotes.coverage.parts} 段整理，涵蓋約 {Math.min(100, Math.round(meetingFullNotes.coverage.analyzedChars * 100 / Math.max(1, meetingFullNotes.coverage.totalChars)))}% 逐字稿
                      {meetingFullNotes.partial ? `；有 ${meetingFullNotes.coverage.failedParts} 段失敗，結果不完整` : ''}。由本機 AI 產生，辨識錯字會連帶影響內容，請對照原文。
                    </p>
                    {meetingFullNotes.unverifiedNumbers.length > 0 ? (
                      <p className="error-text">下列數字在逐字稿中找不到，請核對：{meetingFullNotes.unverifiedNumbers.join('、')}</p>
                    ) : null}
                    <pre className="va-meeting-notes-md">{meetingFullNotes.markdown}</pre>
                    <button className="bc-btn" type="button" onClick={() => { void navigator.clipboard.writeText(meetingFullNotes.markdown); }}>複製 Markdown</button>
                  </section>
                ) : null}
                {meetingCopilotInsights?.coverage ? (
                  <p className="model-hint">
                    已分析 {meetingCopilotInsights.coverage.windows - meetingCopilotInsights.coverage.failedWindows} / {meetingCopilotInsights.coverage.windows} 段，
                    約涵蓋 {Math.min(100, Math.round(meetingCopilotInsights.coverage.analyzedChars * 100 / Math.max(1, meetingCopilotInsights.coverage.totalChars)))}% 逐字稿
                    {meetingCopilotInsights.partial ? '；部分步驟失敗，結果不完整' : ''}。
                  </p>
                ) : null}
                {!hasMeetingTranscript ? (
                  <p className="model-hint">開始會議並累積逐字稿後即可產生。</p>
                ) : null}
                {meetingCopilotError ? <p className="error-text">{meetingCopilotError}</p> : null}
                <div className="va-meeting-insight-grid">
                  <section className="va-meeting-insight-section">
                    <h4>摘要</h4>
                    <p>{meetingCopilotInsights?.summary || '尚未產生'}</p>
                  </section>
                  <section className="va-meeting-insight-section">
                    <h4>議題</h4>
                    <ul>
                      {formatMeetingInsightList(meetingCopilotInsights?.topics ?? []).map((item, index) => (
                        <li key={`${index}-${item}`}>{item}</li>
                      ))}
                    </ul>
                  </section>
                  <section className="va-meeting-insight-section">
                    <h4>待確認與提醒</h4>
                    {meetingCopilotInsights?.remindersSkipped ? (
                      <p className="model-hint">這段內容觸發模型的內容檢查，無法附上原文引用，所以{meetingCopilotInsights.reminders.length > 0 ? '部分' : '沒有'}待確認項目；摘要與議題不受影響。</p>
                    ) : null}
                    <ul>
                      {formatMeetingInsightList(meetingCopilotInsights?.reminders ?? []).map((item, index) => {
                        const evidence = meetingCopilotInsights?.reminderEvidence?.[index];
                        return (
                          <li key={`${index}-${item}`}>
                            {item}
                            {evidence ? (
                              <button
                                type="button"
                                className="va-meeting-evidence-link"
                                onClick={() => setMeetingJumpRequest({ query: evidence, nonce: Date.now() })}
                              >
                                看原文
                              </button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                </div>
              </div>
            </article>

            {/* Two columns that each stack to their own height, so a short card never stretches to match a tall neighbour.
                Left: who and what is heard. Right: what is written down and where it goes. */}
            <div className="va-meeting-settings-columns">
              <div className="va-meeting-settings-column">
              <article className="va-card va-card-bodyless">
                <div className="bc-card-header">
                  <h3 className="bc-card-title">發言者標籤</h3>
                  <p className="bc-card-hint">為每段發言標示來源。</p>
                </div>
                <div className="bc-card-body">
                  <div className="va-row">
                    <div className="va-row-copy">
                      <strong>辨識發言者</strong>
                      <p>在字幕與紀錄標出「我方」與「遠端」；同一來源裡的其他人會自動編號，會議中點會議字幕卡片上的名牌就能替每個人改名。</p>
                    </div>
                    <Switch label="辨識發言者標籤" checked={draft.meetingSpeakerLabelsEnabled} onChange={(checked) => setDraft({ ...draft, meetingSpeakerLabelsEnabled: checked })} />
                  </div>
                  <div className="va-divider" />
                  <div className="va-row">
                    <div className="va-row-copy">
                      <strong>區分不同的人</strong>
                      <p>{localModelStatus?.speakerEmbedding
                        ? '同一來源裡不同的人會標成「遠端」「遠端 2」…；下次開始會議時生效。'
                        : '需要先下載發言者辨識模型（約 27 MB）；沒有模型時只標示我方與遠端。'}</p>
                      {!localModelStatus?.speakerEmbedding ? (
                        <button className="bc-btn" type="button" disabled={isDownloading} onClick={() => window.app.downloadModel('speaker')}>
                          {isDownloading ? '下載中…' : '下載模型'}
                        </button>
                      ) : null}
                    </div>
                    <Switch label="區分不同的人" checked={draft.meetingDiarizationEnabled} onChange={(checked) => setDraft({ ...draft, meetingDiarizationEnabled: checked })} />
                  </div>
                  {draft.meetingDiarizationEnabled ? (
                    <>
                      <div className="va-divider" />
                      <div className="va-row">
                        <div className="va-row-copy">
                          <strong>區分靈敏度</strong>
                          <p>高：容易把聲音接近的人分開，但同一人也可能被分成兩人；低：不容易分出新的人。下次開始會議時生效。</p>
                        </div>
                        <select
                          value={draft.meetingDiarizationThreshold}
                          onChange={(event) => setDraft({ ...draft, meetingDiarizationThreshold: Number(event.target.value) })}
                        >
                          <option value={0.45}>低</option>
                          <option value={0.6}>中</option>
                          <option value={0.72}>高</option>
                        </select>
                      </div>
                      <div className="va-divider" />
                      <div className="va-row">
                        <div className="va-row-copy">
                          <strong>預計人數（選填）</strong>
                          <p>知道會議有幾個人時填寫，最多 8 人；留空由程式判斷。人數只當上限，會議結束時也會依此整場重新分組。</p>
                        </div>
                        <input
                          type="number"
                          min={1}
                          max={MAX_EXPECTED_SPEAKERS}
                          inputMode="numeric"
                          value={draft.meetingExpectedSpeakers ?? ''}
                          onChange={(event) => setDraft({ ...draft, meetingExpectedSpeakers: normalizeExpectedSpeakers(event.target.value) })}
                          placeholder="自動"
                          aria-label="預計人數"
                        />
                      </div>
                    </>
                  ) : null}
                  <div className="va-divider" />
                  <div className="va-row">
                    <div className="va-row-copy"><strong>我方標籤</strong></div>
                    <input
                      type="text"
                      value={draft.meetingMicrophoneLabel}
                      onChange={(event) => setDraft({ ...draft, meetingMicrophoneLabel: event.target.value })}
                      placeholder="我方"
                    />
                  </div>
                  <div className="va-divider" />
                  <div className="va-row">
                    <div className="va-row-copy"><strong>遠端標籤</strong></div>
                    <input
                      type="text"
                      value={draft.meetingSystemLabel}
                      onChange={(event) => setDraft({ ...draft, meetingSystemLabel: event.target.value })}
                      placeholder="遠端"
                    />
                  </div>
                </div>
              </article>
              </div>
              <div className="va-meeting-settings-column">
              <article className="va-card va-card-bodyless">
                <div className="bc-card-header">
                  <h3 className="bc-card-title">即時字幕顯示</h3>
                  <p className="bc-card-hint">會議進行時浮動字幕視窗與紀錄顯示的內容。</p>
                </div>
                <div className="bc-card-body">
                  <div className="va-row">
                    <div className="va-row-copy">
                      <strong>會議開始時顯示字幕視窗</strong>
                      <p>會議進行中可隨時在會議字幕卡片顯示或隱藏；關閉字幕視窗不會中斷會議，結束會議時字幕視窗會自動關閉並清空。</p>
                    </div>
                    <Switch label="會議開始時顯示字幕視窗" checked={draft.meetingOverlayEnabled} onChange={(checked) => setDraft({ ...draft, meetingOverlayEnabled: checked })} />
                  </div>
                  <div className="va-divider" />
                  <div className="va-row">
                    <div className="va-row-copy">
                      <strong>顯示內容</strong>
                      <p>浮動字幕視窗每一行顯示的內容；只顯示譯文時，翻譯還沒回來的行先顯示原文。</p>
                    </div>
                    <select
                      aria-label="顯示內容"
                      value={draft.meetingOverlayContent}
                      onChange={(event) => setDraft({ ...draft, meetingOverlayContent: event.target.value === 'translation-only' ? 'translation-only' : 'both' })}
                      disabled={!meetingTranslationOn}
                    >
                      <option value="both">原文＋譯文</option>
                      <option value="translation-only">只顯示譯文</option>
                    </select>
                  </div>
                </div>
              </article>

              <article className="va-card va-card-bodyless">
                <div className="bc-card-header">
                  <h3 className="bc-card-title">逐字稿整理</h3>
                  <p className="bc-card-hint">背景摘要與專有名詞的修正。</p>
                </div>
                <div className="bc-card-body">
                  <div className="va-row">
                    <div className="va-row-copy">
                      <strong>邊錄邊整理</strong>
                      <p>會議進行中先在背景摘要已結束的段落（Apple 智慧，每分鐘最多一段），會後「完整會議記錄」更快出來。</p>
                    </div>
                    <Switch label="邊錄邊整理" checked={draft.meetingLiveNotes} onChange={(checked) => setDraft({ ...draft, meetingLiveNotes: checked })} />
                  </div>
                  <div className="va-divider" />
                  <div className="va-row">
                    <div className="va-row-copy">
                      <strong>會議逐字稿套用個人詞庫</strong>
                      <p>{draft.dictationDictionaryEnabled
                        ? '用語音輸入的個人詞庫修正會議中的專有名詞；下次開始會議時生效。'
                        : '個人詞庫目前在語音輸入設定中關閉，開啟後才會套用。'}</p>
                    </div>
                    <Switch label="會議逐字稿套用個人詞庫" checked={draft.meetingApplyDictionary} onChange={(checked) => setDraft({ ...draft, meetingApplyDictionary: checked })} />
                  </div>
                </div>
              </article>

              <article className="va-card va-card-bodyless">
                <div className="bc-card-header">
                  <h3 className="bc-card-title">儲存</h3>
                  <p className="bc-card-hint">決定是否保存逐字稿與錄音。</p>
                </div>
                <div className="bc-card-body">
                  <div className="va-row">
                    <div className="va-row-copy"><strong>儲存會議逐字稿與錄音</strong></div>
                    <Switch label="儲存會議逐字稿與錄音" checked={draft.meetingSaveTranscript} onChange={(checked) => setDraft({ ...draft, meetingSaveTranscript: checked })} />
                  </div>
                  {draft.meetingSaveTranscript ? (
                    <>
                      <div className="va-divider" />
                      <div className="save-path-row bc-save-row">
                        <span className="save-path-text">{draft.meetingTranscriptDirectory || '未設定'}</span>
                        <button className="bc-btn" type="button" onClick={async () => {
                          const dir = await window.app.chooseSaveDirectory();
                          if (dir) {
                            setDraft({ ...draft, meetingTranscriptDirectory: dir });
                          }
                        }}>選擇</button>
                        {draft.meetingTranscriptDirectory ? (
                          <button className="bc-btn" type="button" onClick={() => window.app.openSaveDirectory(draft.meetingTranscriptDirectory)}>開啟</button>
                        ) : null}
                      </div>
                    </>
                  ) : null}
                </div>
              </article>

              </div>
            </div>
          </div>
        )}

        {activeSettingsTab === 'models' && (
        <div className="va-models-stack">
          <ModelComparison />
          <article className="va-card va-card-feature">
            <div className="bc-card-header">
              <h3 className="bc-card-title">模型管理</h3>
              <p className="bc-card-hint">模型是全 app 共用資源，下載一次即可用於所有功能。</p>
            </div>
            <div className="bc-card-body">
              <div className="model-catalog">
                {subtitleModelEntries.map((entry) => (
                  <article key={entry.key} className="model-card">
                    <div className="model-card-head">
                      <span className={`model-card-icon model-card-icon-${entry.ready ? 'ready' : 'idle'}`} aria-hidden="true">◫</span>
                      <div className="model-card-copy">
                        <div className="model-card-title">
                          <h4>{entry.label}</h4>
                          <DefaultTags engine={entry.key} />
                        </div>
                        <p>{entry.description}</p>
                      </div>
                      <span className={`model-badge ${entry.ready ? 'model-badge-ready' : ''}`}>
                        {entry.ready ? '已就緒' : entry.runtimeAvailable ? '未下載' : '此版本未內建'}
                      </span>
                    </div>
                    <div>
                      {engineMetrics(entry.key) ? <EngineFacts engine={entry.key} /> : null}
                      {'sizeLabel' in entry ? (
                        <div className="model-card-meta">
                          <span>格式: {entry.format}</span>
                          <span>大小: {entry.sizeLabel}</span>
                        </div>
                      ) : null}
                    </div>
                    <div className="model-card-actions">
                      {entry.ready ? (
                        <button className="bc-btn bc-btn--danger-outline" type="button" disabled={isDownloading} onClick={() => window.app.deleteModel(entry.key)}>刪除</button>
                      ) : (
                        <button className="bc-btn bc-btn--primary" type="button" disabled={isDownloading || !entry.runtimeAvailable} onClick={() => window.app.downloadModel(entry.key)}>下載</button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
              {downloadProgress ? (
                <div className="model-download-banner">
                  <div className="model-row">
                    <span>正在下載: {MODEL_LIBRARY.find((m) => m.key === downloadProgress.stage)?.label}</span>
                    <span>{Math.round(downloadProgress.percent)}%</span>
                  </div>
                  <div className="progress-bar-container">
                    <div className="progress-bar-fill" style={{ width: `${downloadProgress.percent}%` }} />
                  </div>
                </div>
              ) : null}
              {downloadError ? <p className="error-text">下載失敗: {downloadError}</p> : null}
            </div>
          </article>

          <RetiredModelsCard
            models={retiredModels}
            disabled={isDownloading}
            confirming={confirmingCleanup}
            error={cleanupError}
            onConfirmingChange={(next) => { setConfirmingCleanup(next); setCleanupError(null); }}
            onDelete={async () => {
              const { status, error } = await runRetiredCleanup(window.app);
              if (status) setLocalModelStatus(status);
              setCleanupError(error);
            }}
          />

          <article className="va-card va-card-bodyless">
            <div className="bc-card-header">
              <h3 className="bc-card-title">雲端模型憑證</h3>
              <p className="bc-card-hint">管理線上 STT 與雲端文字整理憑證。</p>
            </div>
            <div className="bc-card-body">
              <div className="va-stack-row">
                <div className="va-row-copy">
                  <strong>Groq API Key</strong>
                </div>
                <input
                  type="password"
                  value={draft.dictationCloudApiKey}
                  onChange={(event) => setDraft({ ...draft, dictationCloudApiKey: event.target.value })}
                  placeholder="gsk_..."
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>

            </div>
          </article>
        </div>
        )}
        </div>
        <footer className="va-footer">
        <div className="va-footer-meta">
          <span className="va-footer-spark" aria-hidden="true">✦</span>
          <span role="status">{saveStatus === 'pending' ? '設定等待儲存…' : saveStatus === 'saving' ? '設定儲存中…' : saveStatus === 'error' ? '設定儲存失敗' : '偏好設定已保存'}{activeSettingsTab === 'subtitle' || activeSettingsTab === 'meeting' ? '；收音與辨識設定於下次開始生效' : ''}</span>
          {dictationAutosaveError && <span className="error-text" role="alert">{dictationAutosaveError}</span>}
          {saveStatus === 'error' && <button className="bc-btn" type="button" onClick={() => { void savePreferences().catch(() => {}); }}>重試保存</button>}
        </div>
        <div className="va-footer-actions">
        {activeSettingsTab === 'permissions' ? (
          <div className="setup-footer-actions" ref={setPermissionActionsTarget} />
        ) : activeSettingsTab === 'subtitle' ? (
          <>
            {isSubtitleStreaming ? (
              <button className="bc-btn bc-btn--danger" type="button" onClick={() => window.app.stopSession()}>
                停止字幕
              </button>
            ) : (
              <button
                className="bc-btn bc-btn--primary"
                type="button"
                disabled={!modelsReady}
                onClick={async () => {
                  setSubtitleActionError(null);
                  try {
                    const nextSettings = { ...draft };
                    await savePreferences();
                    await window.app.startSession(buildSessionConfig(nextSettings));
                  } catch (error) {
                    setSubtitleActionError(error instanceof Error ? error.message : 'Failed to start subtitle session');
                  }
                }}
              >
                {!modelsReady ? '需要下載模型' : '開始字幕'}
              </button>
            )}
            {subtitleActionError && <p className="error-text">{subtitleActionError}</p>}
          </>
        ) : activeSettingsTab === 'models' ? (
          <>
            <button
              className="bc-btn bc-btn--primary"
              disabled={isDownloading}
              onClick={() => window.app.downloadModels()}
            >
              {isDownloading ? '下載中' : '下載所有模型'}
            </button>
            <p className="model-hint">
              {isDictationAutosaving ? '模型設定儲存中…' : '雲端模型憑證會自動保存。'}
            </p>
          </>
        ) : activeSettingsTab === 'meeting' ? (
          <>
            {meetingApplyNotice && <p className="model-hint" role="status">{meetingApplyNotice}</p>}
            {isMeetingStreaming ? (
              <>
                {/* 停止收音 is independent of start/end: the meeting stays open, and 繼續收音 listens again. */}
                <button
                  className="bc-btn"
                  disabled={meetingActionPending || isMeetingConnecting}
                  onClick={isMeetingPaused ? handleMeetingResume : handleMeetingPause}
                >
                  {isMeetingPaused ? '繼續收音' : '停止收音'}
                </button>
                <button
                  className="bc-btn"
                  disabled={meetingActionPending}
                  onClick={handleMeetingApply}
                >
                  套用目前會議
                </button>
                <button
                  className="bc-btn bc-btn--danger"
                  disabled={meetingActionPending}
                  onClick={handleMeetingEnd}
                >
                  {meetingActionPending ? '處理中…' : '結束會議'}
                </button>
              </>
            ) : (
              <button
                className="bc-btn bc-btn--primary"
                disabled={!meetingModelsReady || meetingActionPending}
                onClick={handleMeetingStart}
              >
                {!meetingModelsReady ? '需要下載模型' : meetingActionPending ? '處理中…' : '開始會議'}
              </button>
            )}
          </>
        ) : activeSettingsTab === 'dictation' ? (
          <>
            {dictationAutosaveError ? (
              <p className="error-text">{dictationAutosaveError}</p>
            ) : (
              <p className="model-hint">{isDictationAutosaving ? '語音輸入設定儲存中…' : '語音輸入設定會自動保存。'}</p>
            )}
          </>
        ) : null}
        </div>
        </footer>
      </section>
    </main>
  );
}

export function App() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [devices, setDevices] = useState<Array<{ id: string; label: string; kind: string }>>([]);
  const [bootError, setBootError] = useState<string | null>(null);
  const [modelStatus, setModelStatus] = useState<ModelStatus | null>(null);
  const captionState = useCaptionState();
  const dictationState = useDictationState();
  const overlayRoute = isOverlayRoute();
  const meetingState = useMeetingState(overlayRoute);
  const overlayMode = useOverlayMode();
  const overlayVisible = useOverlayVisible();

  useEffect(() => {
    document.body.classList.toggle('overlay-route', overlayRoute);
    return () => {
      document.body.classList.remove('overlay-route');
    };
  }, [overlayRoute]);

  useEffect(() => {
    if (!window.app) {
      setBootError('Preload API is unavailable. Restart the app after Electron finishes compiling preload.');
      return;
    }

    Promise.all([
      window.app.loadSettings(),
      window.app.listDevices(),
    ]).then(([loadedSettings, loadedDevices]) => {
      setDevices(loadedDevices);
      const inputDeviceIds = new Set(
        loadedDevices.filter((d) => d.kind === 'input' || d.kind === 'duplex').map((d) => d.id),
      );
      const outputDeviceIds = new Set(loadedDevices.filter((d) => d.kind === 'output' || d.kind === 'duplex').map((d) => d.id));
      const preferred = pickPreferredInputDevice(loadedDevices);
      if (!loadedSettings.subtitleDeviceId || (loadedSettings.subtitleDeviceId !== '__disabled__' && !inputDeviceIds.has(loadedSettings.subtitleDeviceId))) {
        loadedSettings = { ...loadedSettings, subtitleDeviceId: preferred?.id ?? '' };
      }
      loadedSettings = { ...loadedSettings, dictationDeviceId: resolveDictationDeviceId(loadedSettings.dictationDeviceId, loadedDevices) };
      if (!loadedSettings.meetingMicDeviceId || !inputDeviceIds.has(loadedSettings.meetingMicDeviceId)) {
        loadedSettings = { ...loadedSettings, meetingMicDeviceId: preferred?.id ?? '' };
      }
      if (loadedSettings.outputDeviceId && loadedSettings.outputDeviceId !== '__screencapturekit__' && !outputDeviceIds.has(loadedSettings.outputDeviceId)) {
        loadedSettings = { ...loadedSettings, outputDeviceId: '' };
      }
      if (loadedSettings.meetingSystemAudioDeviceId && loadedSettings.meetingSystemAudioDeviceId !== '__screencapturekit__' && !outputDeviceIds.has(loadedSettings.meetingSystemAudioDeviceId)) {
        loadedSettings = { ...loadedSettings, meetingSystemAudioDeviceId: '' };
      }
      setSettings(loadedSettings);
    }).catch((error: unknown) => {
      setBootError(error instanceof Error ? error.message : 'Failed to load settings or devices');
    });
    window.app.checkModels().then(setModelStatus).catch(() => {});
    return window.app.subscribe('settings:changed', (payload) => {
      setSettings(payload as AppSettings);
    });
  }, []);

  async function onSave(partial: Partial<AppSettings>) {
    const next = await window.app.saveSettings(partial);
    setSettings(next);
  }

  if (bootError) {
    return <main className="va-boot">{bootError}</main>;
  }

  if (!settings) {
    return <main className="va-boot">Loading…</main>;
  }

  if (overlayRoute) {
    return <OverlayView viewState={captionState} meetingViewState={meetingState} dictationState={dictationState} settings={settings} overlayMode={overlayMode} />;
  }

  return <SettingsView settings={settings} devices={devices} viewState={captionState} meetingViewState={meetingState} meetingOverlayShown={overlayVisible && overlayMode === 'meeting'} modelStatus={modelStatus} onSave={onSave} />;
}
