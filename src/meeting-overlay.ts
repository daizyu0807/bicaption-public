import type { MeetingCaptionRecord } from './meeting-state.js';
import { buildMeetingTurns, turnLines } from './meeting-turns.js';

export type MeetingOverlayContent = 'both' | 'translation-only';

export interface MeetingOverlayRow {
  id: string;
  source?: 'microphone' | 'system';
  speakerLabel: string;
  /** False on follow-up lines of the same speaker, so the chip is not repeated. */
  showSpeaker: boolean;
  sourceText: string;
  translatedText: string;
  showSource: boolean;
  pendingTranslation: boolean;
  partial: boolean;
}

export interface MeetingOverlayOptions {
  content: MeetingOverlayContent;
  translationEnabled: boolean;
  speakerLabelFor: (record: MeetingCaptionRecord) => string;
  maxRows?: number;
}

/** Rows kept for display. Like the bilingual-caption overlay, earlier lines stay reachable by scrolling up. */
export const MEETING_HISTORY_ROWS = 500;
export const DEFAULT_MEETING_OVERLAY_ROWS = MEETING_HISTORY_ROWS;

/** Turns the meeting transcript into the few most recent rows the floating overlay shows. */
export function buildMeetingOverlayRows(
  entries: MeetingCaptionRecord[],
  partialInput: MeetingCaptionRecord | MeetingCaptionRecord[] | null,
  options: MeetingOverlayOptions,
): MeetingOverlayRow[] {
  const partials = (Array.isArray(partialInput) ? partialInput : partialInput ? [partialInput] : []).filter((item) => item.sourceText.trim());
  const turns = buildMeetingTurns(entries);
  const rows: MeetingOverlayRow[] = [];
  turns.forEach((turn) => {
    const label = options.speakerLabelFor(turn);
    turnLines(turn).forEach((line, lineIndex) => {
      const translatedText = options.translationEnabled ? line.translatedText : '';
      rows.push({
        id: line.id,
        source: turn.source,
        speakerLabel: label,
        // The speaker is named once per run of lines, not on every line.
        showSpeaker: lineIndex === 0,
        sourceText: line.sourceText,
        translatedText,
        // Translation-only falls back to the source text so a line is never blank while its translation is missing.
        showSource: options.content === 'both' || !translatedText,
        pendingTranslation: false,
        partial: false,
      });
    });
  });
  const lastRow = rows[rows.length - 1];
  if (lastRow && options.translationEnabled && !lastRow.translatedText && partials.length === 0) {
    lastRow.pendingTranslation = true;
  }
  partials.forEach((partial, index) => {
    const previous = index === 0 ? turns[turns.length - 1] : undefined;
    const sameRun = previous !== undefined && previous.source === partial.source
      && options.speakerLabelFor(previous) === options.speakerLabelFor(partial);
    rows.push({
      id: `partial-${partial.source ?? ''}-${partial.id}`,
      source: partial.source,
      speakerLabel: options.speakerLabelFor(partial),
      showSpeaker: !sameRun,
      sourceText: partial.sourceText.trim(),
      translatedText: '',
      showSource: true,
      pendingTranslation: false,
      partial: true,
    });
  });
  return rows.slice(-(options.maxRows ?? DEFAULT_MEETING_OVERLAY_ROWS));
}
