import type { MeetingCaptionRecord } from './meeting-state.js';

export interface MeetingTurnLine {
  id: string;
  sourceText: string;
  translatedText: string;
  startedAtMs?: number;
  endedAtMs?: number;
}

export interface MeetingTurnRecord extends Omit<MeetingCaptionRecord, 'id' | 'sourceText' | 'translatedText'> {
  id: string;
  segmentIds: string[];
  /** All of the turn's text joined with spaces; use `lines` to show it broken up. */
  sourceText: string;
  translatedText?: string;
  /** One entry per recognized segment, so a long monologue reads as separate lines instead of one block. */
  lines?: MeetingTurnLine[];
}

function appendChunkText(current: string, next: string | undefined) {
  const normalizedNext = next?.trim() ?? '';
  if (!normalizedNext) {
    return current;
  }
  if (!current) {
    return normalizedNext;
  }
  return `${current} ${normalizedNext}`.trim();
}

/** The lines of a turn; a turn built without them counts as a single line. */
export function turnLines(turn: MeetingTurnRecord): MeetingTurnLine[] {
  if (turn.lines && turn.lines.length > 0) {
    return turn.lines;
  }
  return [{
    id: turn.id,
    sourceText: turn.sourceText,
    translatedText: turn.translatedText ?? '',
    startedAtMs: turn.startedAtMs,
    endedAtMs: turn.endedAtMs,
  }];
}

/** Splits text after each sentence-ending mark (。！？ or . ! ? followed by a space); marks stay with their sentence. */
export function splitSentences(text: string): string[] {
  const parts = text.trim().split(/(?<=[。！？!?])\s*|(?<=[.!?])\s+/u).map((part) => part.trim()).filter(Boolean);
  return parts.length > 0 ? parts : [text.trim()].filter(Boolean);
}

function lineOf(entry: MeetingCaptionRecord): MeetingTurnLine {
  return {
    id: entry.id,
    sourceText: entry.sourceText.trim(),
    translatedText: entry.translatedText?.trim() ?? '',
    startedAtMs: entry.startedAtMs,
    endedAtMs: entry.endedAtMs,
  };
}

export function buildMeetingTurns(entries: MeetingCaptionRecord[]): MeetingTurnRecord[] {
  const turns: MeetingTurnRecord[] = [];

  for (const entry of entries) {
    const turnKey = entry.turnId || entry.id;
    const last = turns[turns.length - 1];
    const shouldMergeIntoLast = last
      && last.id === turnKey
      && last.source === entry.source;
    if (shouldMergeIntoLast) {
      last.segmentIds.push(entry.id);
      last.sourceText = appendChunkText(last.sourceText, entry.sourceText);
      last.translatedText = appendChunkText(last.translatedText ?? '', entry.translatedText);
      last.endedAtMs = entry.endedAtMs ?? last.endedAtMs;
      last.isFinal = last.isFinal && entry.isFinal;
      last.lines = [...(last.lines ?? []), lineOf(entry)];
      continue;
    }

    turns.push({
      ...entry,
      id: turnKey,
      segmentIds: [entry.id],
      sourceText: entry.sourceText.trim(),
      translatedText: entry.translatedText?.trim() || '',
      lines: [lineOf(entry)],
    });
  }

  return turns;
}
