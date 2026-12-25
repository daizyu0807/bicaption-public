import type { MeetingSpeakerKind, SidecarEvent } from '../electron/types.js';

export interface MeetingCaptionRecord {
  id: string;
  turnId?: string;
  speakerId?: string;
  speakerLabel?: string;
  speakerKind?: MeetingSpeakerKind;
  speakerProfileId?: string;
  speakerMatchConfidence?: number;
  sourceText: string;
  translatedText?: string;
  sourceLang?: string;
  targetLang?: string;
  source?: 'microphone' | 'system';
  startedAtMs: number;
  endedAtMs?: number;
  isFinal: boolean;
}

export interface MeetingViewState {
  entries: MeetingCaptionRecord[];
  partial: MeetingCaptionRecord | null;
  /** Live words per source (a meeting with two sources has two recognizers talking at once). */
  partials: Partial<Record<'microphone' | 'system', MeetingCaptionRecord>>;
  sessionState: string;
  activeSessionId: string | null;
  lastError: string | null;
  lastErrorCode: string | null;
}

export const initialMeetingViewState: MeetingViewState = {
  entries: [],
  partial: null,
  partials: {},
  sessionState: 'idle',
  activeSessionId: null,
  lastError: null,
  lastErrorCode: null,
};

/** Every live partial (whichever source) as the list the views show, in a fixed order (system, microphone) so rows do not swap places. */
export function currentPartials(state: Pick<MeetingViewState, 'partial' | 'partials'>): MeetingCaptionRecord[] {
  const list = (['system', 'microphone'] as const).map(source => state.partials[source]).filter((item): item is MeetingCaptionRecord => !!item && !!item.sourceText.trim());
  if (state.partial && state.partial.sourceText.trim()) list.push(state.partial);
  return list;
}

/** When a session ends, words that never became a saved line are kept rather than lost. */
function withPartialsKept(state: MeetingViewState): MeetingCaptionRecord[] {
  return currentPartials(state).reduce((entries, partial) => upsertMeetingEntry(entries, partial), state.entries);
}

function upsertMeetingEntry(entries: MeetingCaptionRecord[], nextEntry: MeetingCaptionRecord) {
  return [
    ...entries.filter((entry) => entry.id !== nextEntry.id),
    nextEntry,
  ].sort((left, right) => left.startedAtMs - right.startedAtMs);
}

export function reduceMeetingEvent(state: MeetingViewState, event: SidecarEvent): MeetingViewState {
  if (event.mode !== 'meeting') {
    return state;
  }

  switch (event.type) {
    case 'partial_caption':
      if (!state.activeSessionId || event.sessionId !== state.activeSessionId) {
        return state;
      }
      if (event.source === 'microphone' || event.source === 'system') {
        // One source's live words must not replace the other's: each is cleared only by a saved line of its own source.
        return {
          ...state,
          partials: {
            ...state.partials,
            [event.source]: { id: event.segmentId, source: event.source, sourceText: event.sourceText, startedAtMs: event.startedAtMs, endedAtMs: event.updatedAtMs, isFinal: false },
          },
        };
      }
      return {
        ...state,
        partial: {
          id: event.segmentId,
          sourceText: event.sourceText,
          startedAtMs: event.startedAtMs,
          endedAtMs: event.updatedAtMs,
          isFinal: false,
        },
      };
    case 'final_caption': {
      if (!state.activeSessionId || event.sessionId !== state.activeSessionId) {
        return state;
      }
      const existing = state.entries.find((entry) => entry.id === event.segmentId);
      return {
        ...state,
        partial: state.partial?.id === event.segmentId ? null : state.partial,
        entries: [
          ...state.entries.filter((entry) => entry.id !== event.segmentId),
          {
            id: event.segmentId,
            sourceText: event.sourceText,
            translatedText: event.translatedText || existing?.translatedText || '',
            sourceLang: event.detectedLang,
            targetLang: event.translatedText ? undefined : existing?.targetLang,
            startedAtMs: event.startedAtMs,
            endedAtMs: event.endedAtMs,
            isFinal: true,
          },
        ],
      };
    }
    case 'meeting_caption': {
      if (!state.activeSessionId || event.sessionId !== state.activeSessionId) {
        return state;
      }
      const existing = state.entries.find((entry) => entry.id === event.segmentId);
      const partials = { ...state.partials };
      if (event.source) delete partials[event.source];
      return {
        ...state,
        partial: null,
        partials,
        lastError: event.translatedText && state.lastErrorCode === 'translation_failed' ? null : state.lastError,
        lastErrorCode: event.translatedText && state.lastErrorCode === 'translation_failed' ? null : state.lastErrorCode,
        entries: upsertMeetingEntry(state.entries, {
          id: event.segmentId,
          turnId: event.turnId,
          speakerId: event.speakerId,
          speakerLabel: event.speakerLabel,
          speakerKind: event.speakerKind,
          speakerProfileId: event.speakerProfileId,
          speakerMatchConfidence: event.speakerMatchConfidence,
          source: event.source,
          sourceLang: event.sourceLang,
          targetLang: event.targetLang,
          sourceText: event.text,
          translatedText: event.translatedText || existing?.translatedText,
          startedAtMs: event.tsStartMs,
          endedAtMs: event.tsEndMs,
          isFinal: true,
        }),
      };
    }
    case 'meeting_speakers_relabeled': {
      if (!state.activeSessionId || event.sessionId !== state.activeSessionId) {
        return state;
      }
      const relabels = new Map(event.entries.map((entry) => [entry.segmentId, entry]));
      return {
        ...state,
        entries: state.entries.map((entry) => {
          const next = relabels.get(entry.id);
          return next
            ? { ...entry, speakerId: next.speakerId, speakerLabel: next.speakerLabel, turnId: next.turnId }
            : entry;
        }),
      };
    }
    case 'session_state':
      if (event.state === 'connecting') {
        return {
          ...state,
          entries: [],
          partial: null,
          partials: {},
          activeSessionId: event.sessionId,
          sessionState: event.state,
          lastError: null,
          lastErrorCode: null,
        };
      }
      if (state.activeSessionId && event.sessionId !== state.activeSessionId) {
        return state;
      }
      return {
        ...state,
        sessionState: event.state,
        activeSessionId: event.state === 'stopped' || event.state === 'error' ? null : state.activeSessionId,
        entries: (event.state === 'stopped' || event.state === 'error')
          ? withPartialsKept(state) : state.entries,
        partial: event.state === 'stopped' || event.state === 'error' ? null : state.partial,
        partials: event.state === 'stopped' || event.state === 'error' ? {} : state.partials,
        lastError: event.state === 'error' ? event.detail ?? 'Unknown error' : state.lastError,
      };
    case 'session_stopped_ack':
      if (state.activeSessionId && event.sessionId !== state.activeSessionId) {
        return state;
      }
      return {
        ...state,
        sessionState: 'stopped',
        entries: withPartialsKept(state),
        activeSessionId: null,
        partial: null,
        partials: {},
      };
    case 'error':
      if (state.activeSessionId && event.sessionId !== state.activeSessionId) {
        return state;
      }
      return {
        ...state,
        lastError: event.message,
        lastErrorCode: event.code,
        sessionState: event.recoverable ? state.sessionState : 'error',
      };
    case 'metrics':
    case 'dictation_state':
    case 'dictation_final':
      return state;
    default:
      return state;
  }
}
