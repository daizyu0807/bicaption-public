import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppSettings } from '../electron/types.js';
import { formatMeetingTimestamp, filterMeetingTurns, getMeetingSpeakerLabel, meetingAvatarText } from './meeting-format.js';
import { Switch } from './Switch.js';
import { buildMeetingOverlayRows, MEETING_HISTORY_ROWS } from './meeting-overlay.js';
import type { MeetingExportFormat } from './meeting-export.js';
import type { MeetingCaptionRecord } from './meeting-state.js';
import { splitSentences, turnLines, type MeetingTurnRecord } from './meeting-turns.js';

type MeetingLabelSettings = Pick<AppSettings, 'meetingMicrophoneLabel' | 'meetingSystemLabel' | 'meetingSpeakerLabelsEnabled'> & Partial<Pick<AppSettings, 'meetingSpeakerNames'>>;

interface MeetingTranscriptCardProps {
  settings: MeetingLabelSettings;
  entries: MeetingCaptionRecord[];
  turns: MeetingTurnRecord[];
  /** Live words not yet saved, one per source that is talking. */
  partials: MeetingCaptionRecord[];
  translationOn: boolean;
  sessionState: string;
  /** The meeting is open (listening or paused). */
  isStreaming: boolean;
  isPaused?: boolean;
  hasTranscript: boolean;
  actionPending: boolean;
  actionError: string | null;
  sessionError: string | null;
  onCopy: () => void;
  onExport: (format: MeetingExportFormat) => void;
  onClear: () => void;
  /** Gives one voice a name (an empty name goes back to the automatic label). */
  onRenameSpeaker: (speakerId: string, name: string) => void;
  /** The floating caption window is showing; the toggle only exists while the meeting is open. */
  overlayShown: boolean;
  onToggleOverlay: () => void;
  /** Asks the card to open the log filtered to a quote; a new nonce repeats the same quote. */
  jumpRequest: { query: string; nonce: number } | null;
}

type MeetingCardView = 'live' | 'log';

/**
 * Stays pinned to the newest content of a scrollable box. Scrolling up stops the following (so earlier lines can be read
 * while new ones keep arriving); `jump` or scrolling back to the bottom resumes it.
 */
function useFollowLatest(visible: boolean, follow: boolean, changeKey: unknown) {
  const ref = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);
  const [away, setAway] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!visible || !el) return undefined;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      following.current = atBottom;
      setAway(!atBottom);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [visible]);

  useEffect(() => {
    const el = ref.current;
    if (!visible || !follow || !el || !following.current) return;
    el.scrollTop = el.scrollHeight;
  }, [visible, follow, changeKey]);

  function jump() {
    const el = ref.current;
    if (!el) return;
    following.current = true;
    setAway(false);
    el.scrollTop = el.scrollHeight;
  }

  return { ref, away, jump };
}

export function MeetingTranscriptCard({
  settings, entries, turns, partials, translationOn, sessionState, isStreaming, isPaused = false, hasTranscript,
  actionPending, actionError, sessionError, onCopy, onExport, onClear, onRenameSpeaker, overlayShown, onToggleOverlay, jumpRequest,
}: MeetingTranscriptCardProps) {
  const [view, setView] = useState<MeetingCardView>('live');
  const [query, setQuery] = useState('');
  const [showTranslation, setShowTranslation] = useState(true);
  const [exportFormat, setExportFormat] = useState<MeetingExportFormat>('txt');
  const [editingSpeaker, setEditingSpeaker] = useState<{ id: string; name: string } | null>(null);
  const wasStreaming = useRef(isStreaming);

  useEffect(() => {
    if (jumpRequest) {
      setView('log');
      setQuery(jumpRequest.query);
    }
  }, [jumpRequest]);

  // The live stage is for the meeting itself; once it ends the record is what the user came back for.
  useEffect(() => {
    if (wasStreaming.current && !isStreaming) {
      setView('log');
    }
    if (!wasStreaming.current && isStreaming) {
      setView('live');
    }
    wasStreaming.current = isStreaming;
  }, [isStreaming]);

  const speakerLabelFor = (record: Pick<MeetingCaptionRecord, 'speakerKind' | 'source' | 'speakerLabel' | 'speakerId'>) => (
    settings.meetingSpeakerLabelsEnabled
      ? getMeetingSpeakerLabel(settings, record.speakerKind, record.source, record.speakerLabel, record.speakerId)
      : ''
  );
  const liveRows = useMemo(() => buildMeetingOverlayRows(entries, partials, {
    content: 'both',
    translationEnabled: translationOn,
    speakerLabelFor,
    maxRows: MEETING_HISTORY_ROWS,
  }), [entries, partials, translationOn, settings.meetingMicrophoneLabel, settings.meetingSystemLabel, settings.meetingSpeakerLabelsEnabled]);
  const visibleTurns = useMemo(
    () => filterMeetingTurns(turns, query, (turn) => speakerLabelFor(turn)),
    [turns, query, settings.meetingMicrophoneLabel, settings.meetingSystemLabel, settings.meetingSpeakerLabelsEnabled],
  );
  const isSearching = query.trim().length > 0;

  // The voices heard so far, in the order they first spoke, so each can be named.
  const speakers = useMemo(() => {
    const seen = new Map<string, { id: string; label: string; source?: 'microphone' | 'system'; lines: number }>();
    for (const turn of turns) {
      const id = turn.speakerId ?? turn.source ?? 'unknown';
      const known = seen.get(id);
      const lines = turnLines(turn).length;
      if (known) known.lines += lines;
      else seen.set(id, { id, label: speakerLabelFor(turn), source: turn.source, lines });
    }
    return [...seen.values()];
  }, [turns, settings.meetingMicrophoneLabel, settings.meetingSystemLabel, settings.meetingSpeakerLabelsEnabled, settings.meetingSpeakerNames]);

  function commitSpeakerName() {
    if (editingSpeaker) onRenameSpeaker(editingSpeaker.id, editingSpeaker.name);
    setEditingSpeaker(null);
  }

  // Both views follow the newest line until the reader scrolls up to read earlier ones; "回到最新" brings it back.
  const live = useFollowLatest(view === 'live', true, liveRows);
  const log = useFollowLatest(view === 'log', !isSearching, [entries, partials, turns, isSearching]);

  const statusText = isPaused
    ? '收音已停止，會議仍開著；按「繼續收音」再聽'
    : sessionState === 'streaming'
    ? '會議進行中'
    : sessionState === 'connecting'
      ? '正在準備收音'
      : hasTranscript
        ? '會議已停止，逐字稿保留於此；可複製或匯出'
        : '尚未開始會議字幕';

  return (
    <article className="va-card va-card-feature">
      <div className="bc-card-header">
        <h3 className="bc-card-title">會議字幕</h3>
        <p className="bc-card-hint">「即時」顯示當下的發言；「紀錄」保留完整逐字稿，可搜尋。</p>
      </div>
      <div className="va-meeting-view-bar">
        <div className="va-meeting-view-tabs bc-segmented" role="tablist" aria-label="會議字幕檢視">
          <button type="button" role="tab" aria-selected={view === 'live'} className={view === 'live' ? 'bc-segmented-option active' : 'bc-segmented-option'} onClick={() => setView('live')}>即時</button>
          <button type="button" role="tab" aria-selected={view === 'log'} className={view === 'log' ? 'bc-segmented-option active' : 'bc-segmented-option'} onClick={() => setView('log')}>紀錄</button>
        </div>
        {view === 'log' ? (
          <div className="va-meeting-log-tools">
            <input
              type="search"
              className="bc-input"
              value={query}
              placeholder="搜尋逐字稿"
              aria-label="搜尋逐字稿"
              onChange={(event) => setQuery(event.target.value)}
            />
            {translationOn ? (
              <label className="va-meeting-translation-toggle">
                <Switch checked={showTranslation} onChange={setShowTranslation} />
                <span>顯示譯文</span>
              </label>
            ) : null}
          </div>
        ) : null}
      </div>

      {settings.meetingSpeakerLabelsEnabled && speakers.length > 0 ? (
        <div className="va-meeting-speakers" role="group" aria-label="發言者">
          <span className="va-meeting-speakers-title">發言者</span>
          {speakers.map((speaker) => (editingSpeaker?.id === speaker.id ? (
            <form
              key={speaker.id}
              className="va-meeting-speaker-edit"
              onSubmit={(event) => { event.preventDefault(); commitSpeakerName(); }}
            >
              <input
                className="bc-input va-meeting-speaker-input"
                autoFocus
                value={editingSpeaker.name}
                maxLength={24}
                placeholder="輸入名字，留空恢復原名"
                aria-label={`${speaker.label} 的名字`}
                onChange={(event) => setEditingSpeaker({ id: speaker.id, name: event.target.value })}
                onKeyDown={(event) => { if (event.key === 'Escape') setEditingSpeaker(null); }}
              />
              <button type="submit" className="bc-btn bc-btn--primary va-meeting-speaker-save">確定</button>
              <button type="button" className="bc-btn va-meeting-speaker-save" onClick={() => setEditingSpeaker(null)}>取消</button>
            </form>
          ) : (
            <button
              key={speaker.id}
              type="button"
              className={speaker.source === 'system' ? 'va-meeting-speaker-chip va-meeting-speaker-chip-remote' : 'va-meeting-speaker-chip'}
              title="點一下替這位發言者改名"
              onClick={() => setEditingSpeaker({ id: speaker.id, name: settings.meetingSpeakerNames?.[speaker.id] ?? '' })}
            >
              {speaker.label}
              <span className="va-meeting-speaker-chip-count">{speaker.lines}</span>
              <span aria-hidden="true">✎</span>
            </button>
          )))}
        </div>
      ) : null}

      {view === 'live' ? (
        <div className="va-meeting-follow-wrap">
        <div className="va-meeting-live" aria-live="polite" ref={live.ref}>
          {liveRows.length === 0 ? (
            <p className="va-meeting-empty">開始會議字幕後，當下的發言會顯示在這裡，同時也會出現在浮動字幕視窗。</p>
          ) : liveRows.map((row) => (
            <div key={row.id} className={`va-meeting-live-row${row.partial ? ' va-meeting-live-row-partial' : ''}`}>
              {row.speakerLabel && row.showSpeaker ? (
                <span className={row.source === 'system' ? 'va-meeting-live-speaker va-meeting-live-speaker-remote' : 'va-meeting-live-speaker'}>{row.speakerLabel}</span>
              ) : null}
              <p className="va-meeting-live-source">{row.sourceText}</p>
              {row.translatedText ? <p className="va-meeting-live-translation">{row.translatedText}</p> : null}
              {row.pendingTranslation ? <p className="va-meeting-live-hint">翻譯中…</p> : null}
            </div>
          ))}
        </div>
        {live.away ? (
          <button type="button" className="bc-btn bc-btn--primary va-meeting-follow-button" onClick={live.jump}>回到最新</button>
        ) : null}
        </div>
      ) : null}

      <div className="va-meeting-follow-wrap" hidden={view !== 'log'}>
      <div className="va-meeting-thread" ref={log.ref} hidden={view !== 'log'}>
        {turns.length === 0 && partials.length === 0 ? (
          <p className="va-meeting-empty">開始會議字幕後，這裡會顯示每位講者的逐字稿與翻譯。</p>
        ) : (
          <>
            {isSearching ? (
              <p className="va-meeting-search-count" role="status">符合 {visibleTurns.length} / {turns.length} 段</p>
            ) : null}
            {visibleTurns.map((turn) => {
              const speakerLabel = speakerLabelFor(turn);
              const isRemote = turn.source === 'system';
              return (
                <article key={turn.id} className="va-meeting-turn">
                  {speakerLabel ? (
                    <span className={isRemote ? 'va-meeting-avatar va-meeting-avatar-remote' : 'va-meeting-avatar va-meeting-avatar-local'}>
                      {meetingAvatarText(speakerLabel)}
                    </span>
                  ) : null}
                  <div className="va-meeting-turn-copy">
                    <div className="va-meeting-turn-meta">
                      {speakerLabel ? <strong>{speakerLabel}</strong> : null}
                      <span>{formatMeetingTimestamp(turn.startedAtMs ?? turn.endedAtMs)}</span>
                    </div>
                    <div className="va-meeting-turn-bubble">
                      {turnLines(turn).map((line) => (
                        <div key={line.id} className="va-meeting-turn-line">
                          {splitSentences(line.sourceText).map((sentence, index) => (
                            <p key={index} className="va-meeting-turn-source">{sentence}</p>
                          ))}
                          {translationOn && showTranslation && line.translatedText ? (
                            <p className="va-meeting-turn-translation">{line.translatedText}</p>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                </article>
              );
            })}
            {!isSearching ? partials.map((partial) => (
              <article key={`partial-${partial.source ?? ''}`} className="va-meeting-turn va-meeting-turn-partial">
                {settings.meetingSpeakerLabelsEnabled ? (
                  <span className={partial.source === 'system' ? 'va-meeting-avatar va-meeting-avatar-remote' : 'va-meeting-avatar va-meeting-avatar-local'}>
                    {meetingAvatarText(speakerLabelFor(partial))}
                  </span>
                ) : null}
                <div className="va-meeting-turn-copy">
                  <div className="va-meeting-turn-meta">
                    {settings.meetingSpeakerLabelsEnabled ? <strong>{speakerLabelFor(partial)}</strong> : null}
                    <span>正在說話</span>
                  </div>
                  <div className="va-meeting-turn-bubble va-meeting-turn-bubble-partial">
                    <p className="va-meeting-turn-source">{partial.sourceText}</p>
                  </div>
                </div>
              </article>
            )) : null}
          </>
        )}
      </div>
      {view === 'log' && log.away ? (
        <button type="button" className="bc-btn bc-btn--primary va-meeting-follow-button" onClick={log.jump}>回到最新</button>
      ) : null}
      </div>

      <div className="va-meeting-feature-footer">
        <div className="va-meeting-feature-status">
          <span className={isPaused ? 'va-meeting-status-dot paused' : isStreaming ? 'va-meeting-status-dot live' : 'va-meeting-status-dot'} aria-hidden="true" />
          <span>{statusText}</span>
        </div>
        {isStreaming ? (
          <button className="bc-btn va-meeting-overlay-toggle" type="button" onClick={onToggleOverlay} aria-pressed={overlayShown}>
            {overlayShown ? '隱藏字幕視窗' : '顯示字幕視窗'}
          </button>
        ) : null}
      </div>
      <div className="va-meeting-toolbar">
        <div className="va-meeting-toolbar-group">
          <button className="bc-btn" type="button" disabled={!hasTranscript} onClick={onCopy}>複製</button>
          <div className="va-meeting-export-group bc-btn-group" role="group" aria-label="匯出逐字稿">
            <select
              className="va-meeting-export-format bc-select"
              value={exportFormat}
              aria-label="匯出格式"
              onChange={(event) => setExportFormat(event.target.value as MeetingExportFormat)}
            >
              <option value="txt">TXT</option>
              <option value="md">Markdown</option>
              <option value="srt">SRT 字幕</option>
              <option value="vtt">VTT 字幕</option>
            </select>
            <button className="bc-btn" type="button" disabled={!hasTranscript} onClick={() => onExport(exportFormat)}>匯出</button>
          </div>
        </div>
        <button className="bc-btn bc-btn--danger-outline va-meeting-clear" type="button" disabled={!hasTranscript || isStreaming || actionPending} onClick={onClear}>清空</button>
      </div>
      {actionError && <p className="error-text" role="alert">{actionError}</p>}
      {sessionError && <p className="error-text" role="alert">{sessionError}</p>}
    </article>
  );
}
