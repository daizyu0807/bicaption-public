import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import type { ModelDownloadProgress, ModelStatus } from '../electron/types.js';
import { Switch } from './Switch.js';

/**
 * The source / recognition / translation block at the top of every captioning page. Field names and their order live
 * here, so the three pages cannot drift apart; a page only supplies values and leaves out what does not apply to it.
 */
export interface SetupSelect {
  value: string;
  options: ReadonlyArray<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export type EngineState = 'builtin' | 'cloud' | 'checking' | 'ready' | 'downloading' | 'missing' | 'unavailable' | 'failed';

export interface EngineStatus {
  state: EngineState;
  percent?: number;
}

const DOWNLOADABLE: Record<string, { ready: keyof ModelStatus; runtime?: keyof ModelStatus }> = {
  sensevoice: { ready: 'sensevoice' },
  'breeze-gguf': { ready: 'breezeGguf', runtime: 'breezeGgufRuntime' },
  'tea-asr': { ready: 'teaAsr', runtime: 'teaAsrRuntime' },
};

export function getEngineStatus(
  modelKey: string,
  status: ModelStatus | null,
  progress: ModelDownloadProgress | null,
  downloadError: string | null,
): EngineStatus {
  if (modelKey === 'apple-stt') return { state: 'builtin' };
  if (modelKey === 'groq-whisper') return { state: 'cloud' };
  const model = DOWNLOADABLE[modelKey];
  if (!model) return { state: 'unavailable' };
  if (progress && progress.stage === modelKey) return { state: 'downloading', percent: Math.round(progress.percent) };
  if (!status) return { state: 'checking' };
  // SenseVoice also needs the voice-activity model.
  if (status[model.ready] && (modelKey !== 'sensevoice' || status.vad)) return { state: 'ready' };
  if (model.runtime && !status[model.runtime]) return { state: 'unavailable' };
  return { state: downloadError ? 'failed' : 'missing' };
}

export function isEngineUsable(status: EngineStatus): boolean {
  return status.state === 'ready' || status.state === 'builtin' || status.state === 'cloud';
}

function getEngineStatusLabel({ state, percent }: EngineStatus): string {
  switch (state) {
    case 'builtin': return 'macOS 內建，免下載';
    case 'cloud': return '雲端辨識，需網路與 API Key';
    case 'checking': return '正在檢查模型…';
    case 'ready': return '模型已就緒';
    case 'downloading': return `模型下載中 ${percent ?? 0}%`;
    case 'missing': return '模型尚未下載';
    case 'unavailable': return '此版本未內建';
    case 'failed': return '模型下載失敗';
  }
}

interface SessionSetupProps {
  source: { microphone: SetupSelect; systemAudio?: SetupSelect; mode?: SetupSelect };
  engine: SetupSelect & {
    status: EngineStatus;
    /** Shown in place of the model state while a running session affects this choice. */
    runningNote?: string;
    onOpenModels: () => void;
    /** Short note for the model state when another engine will run in place of the chosen one. */
    fallbackNote?: string;
    /** The page's notes already explain the problem and link to the models page. */
    linkedBelow?: boolean;
    /** Accuracy, speed and memory of the chosen engine; always one line. */
    metrics: string;
    /** Present when an engine other than this page's default is chosen. */
    onRestoreDefault?: () => void;
  };
  language?: SetupSelect;
  translation?: { enabled: boolean; onToggle: (enabled: boolean) => void; target: SetupSelect };
  /** Page-specific explanations and warnings. They sit under the fields so their length never moves a control. */
  children?: ReactNode;
  /** Present only while a meeting runs: the block can fold into a summary line. */
  collapse?: {
    collapsed: boolean;
    onToggle: () => void;
    summary: ReadonlyArray<string>;
    /** Problems that must stay visible while the fields are folded away. */
    alerts?: ReactNode;
  };
}

function Field({ label, field, note, action }: { label: string; field: SetupSelect; note?: ReactNode; action?: ReactNode }) {
  const id = useId();
  return (
    <div className="session-field">
      {action === undefined ? <label htmlFor={id}>{label}</label> : <div className="session-field-head"><label htmlFor={id}>{label}</label>{action}</div>}
      <select id={id} value={field.value} disabled={field.disabled} aria-describedby={note ? `${id}-note` : undefined} onChange={(event) => field.onChange(event.target.value)}>
        {field.options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
        ))}
      </select>
      <div className="session-field-note" id={`${id}-note`}>{note}</div>
    </div>
  );
}

export function SessionSetup({ source, engine, language, translation, children, collapse }: SessionSetupProps) {
  const id = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const collapsed = collapse?.collapsed ?? false;
  // The bar disappears when the meeting ends; remember whether its button held focus before React removes it.
  const restoreFocus = useRef(false);
  if (!collapse && toggleRef.current && typeof document !== 'undefined' && document.activeElement === toggleRef.current) restoreFocus.current = true;
  useLayoutEffect(() => {
    if (collapsed && bodyRef.current?.contains(document.activeElement)) toggleRef.current?.focus();
    if (!collapse && restoreFocus.current) {
      restoreFocus.current = false;
      bodyRef.current?.querySelector<HTMLSelectElement>('select:not(:disabled)')?.focus();
    }
  });
  const needsAttention = !engine.runningNote && ['missing', 'unavailable', 'failed'].includes(engine.status.state);
  return (
    <article className={`va-card session-setup${collapsed ? ' session-setup-collapsed' : ''}`}>
      {collapse ? (
        <div className="session-bar">
          <p className="session-summary">
            {collapsed ? collapse.summary.map((item, index) => <span key={index}>{item}</span>) : <span>會議進行中</span>}
          </p>
          <button ref={toggleRef} type="button" className="bc-btn" aria-expanded={!collapsed} aria-controls={`${id}-body`} onClick={collapse.onToggle}>
            {collapsed ? '展開設定' : '收合設定'}
          </button>
        </div>
      ) : null}
      {collapse && collapsed ? (
        <div className="session-alerts">
          {['missing', 'unavailable', 'failed'].includes(engine.status.state) ? (
            <p className="session-engine-status session-engine-status-warn" role="status">
              {getEngineStatusLabel(engine.status)}
              <button type="button" className="session-link" onClick={engine.onOpenModels}>前往「語音模型」</button>
            </p>
          ) : null}
          {collapse.alerts}
        </div>
      ) : null}
      <div ref={bodyRef} id={`${id}-body`} className={collapse ? 'session-body session-body-revealed' : 'session-body'} hidden={collapsed}>
      <div className="session-setup-grid">
        <section aria-labelledby={`${id}-source`}>
          <h3 id={`${id}-source`}>聲音來源</h3>
          <Field label="麥克風" field={source.microphone} />
          {source.systemAudio ? <Field label="系統音訊" field={source.systemAudio} /> : null}
          {source.mode ? <Field label="收音模式" field={source.mode} /> : null}
        </section>
        <section aria-labelledby={`${id}-recognition`}>
          <h3 id={`${id}-recognition`}>語音辨識</h3>
          <Field
            label="辨識引擎"
            field={engine}
            action={engine.onRestoreDefault ? <button type="button" className="session-link" disabled={engine.disabled} onClick={engine.onRestoreDefault}>恢復預設</button> : null}
            note={(<>
              <span className={`session-engine-status${needsAttention ? ' session-engine-status-warn' : ''}`} role="status">
                {engine.runningNote ?? (needsAttention && engine.fallbackNote ? engine.fallbackNote : getEngineStatusLabel(engine.status))}
                {needsAttention && !engine.linkedBelow ? <button type="button" className="session-link" onClick={engine.onOpenModels}>前往「語音模型」</button> : null}
              </span>
              <span className="session-engine-metrics" title={engine.metrics}>{engine.metrics}</span>
            </>)}
          />
          {language ? <Field label="來源語言" field={language} /> : null}
        </section>
        {translation ? (
          <section aria-labelledby={`${id}-translation`}>
            <h3 id={`${id}-translation`}>翻譯</h3>
            <div className="session-field">
              <label id={`${id}-toggle-label`} htmlFor={`${id}-toggle`}>啟用翻譯</label>
              {/* One pill, one control: clicking anywhere in it flips the switch. */}
              <label className="session-switch" htmlFor={`${id}-toggle`}>
                <span aria-hidden="true">{translation.enabled ? '已開啟' : '已關閉'}</span>
                <Switch id={`${id}-toggle`} labelledBy={`${id}-toggle-label`} checked={translation.enabled} onChange={translation.onToggle} />
              </label>
              <div className="session-field-note" />
            </div>
            <Field
              label="翻譯成"
              field={{ ...translation.target, disabled: !translation.enabled }}
              note={translation.enabled ? undefined : '開啟翻譯後可選擇'}
            />
          </section>
        ) : null}
      </div>
      {children ? <div className="session-setup-notes">{children}</div> : null}
      </div>
    </article>
  );
}
