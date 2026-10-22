import { turnLines, type MeetingTurnLine, type MeetingTurnRecord } from './meeting-turns.js';

export type MeetingExportFormat = 'txt' | 'md' | 'srt' | 'vtt';

export interface MeetingExportOptions {
  speakerLabelFor: (turn: MeetingTurnRecord) => string;
  includeTranslation: boolean;
  /** Wall-clock label for the plain-text and Markdown timestamps. */
  clockLabel: (timestampMs: number | undefined) => string;
  title?: string;
}

const pad = (value: number, size = 2) => String(value).padStart(size, '0');

/** Cue time relative to the first turn, as hh:mm:ss<sep>mmm. */
export function formatCueTime(offsetMs: number, separator: ',' | '.') {
  const total = Math.max(0, Math.round(offsetMs));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}${separator}${pad(total % 1000, 3)}`;
}

interface ExportLine {
  turn: MeetingTurnRecord;
  line: MeetingTurnLine;
  /** First line of its turn: the speaker and time heading are written once per turn. */
  first: boolean;
}

/** Every recognized segment becomes its own line, so a long monologue is not one giant cue or paragraph. */
function exportLines(turns: MeetingTurnRecord[]): ExportLine[] {
  return turns.flatMap((turn) => turnLines(turn).map((line, index) => ({ turn, line, first: index === 0 })));
}

function cueText({ turn, line }: ExportLine, options: MeetingExportOptions) {
  const label = options.speakerLabelFor(turn);
  const lines = [`${label ? `${label}: ` : ''}${line.sourceText}`];
  if (options.includeTranslation && line.translatedText) lines.push(line.translatedText);
  return lines.join('\n');
}

/** Cues need an end; a line without one ends when the next starts, or two seconds after its own start. */
function cueRanges(items: ExportLine[]) {
  const origin = items.reduce((min, item) => Math.min(min, item.line.startedAtMs ?? Infinity), Infinity);
  return items.map((item, index) => {
    const start = (item.line.startedAtMs ?? origin) - origin;
    const nextStart = items[index + 1]?.line.startedAtMs;
    const explicitEnd = item.line.endedAtMs !== undefined ? item.line.endedAtMs - origin : undefined;
    let end = explicitEnd ?? (nextStart !== undefined ? nextStart - origin : start + 2000);
    if (end <= start) end = start + 500;
    return { start, end };
  });
}

export function buildMeetingExport(format: MeetingExportFormat, turns: MeetingTurnRecord[], options: MeetingExportOptions): string {
  const items = exportLines(turns);
  if (format === 'srt' || format === 'vtt') {
    const separator = format === 'srt' ? ',' : '.';
    const ranges = cueRanges(items);
    const cues = items.map((item, index) => {
      const time = `${formatCueTime(ranges[index].start, separator)} --> ${formatCueTime(ranges[index].end, separator)}`;
      return format === 'srt'
        ? `${index + 1}\n${time}\n${cueText(item, options)}`
        : `${time}\n${cueText(item, options)}`;
    });
    return (format === 'vtt' ? ['WEBVTT', ...cues] : cues).join('\n\n') + '\n';
  }
  if (format === 'md') {
    const blocks: string[] = [];
    for (const { turn, line, first } of items) {
      const translation = options.includeTranslation && line.translatedText ? `\n> ${line.translatedText}` : '';
      const text = `${line.sourceText}${translation}`;
      if (first) {
        const label = options.speakerLabelFor(turn);
        const heading = `**${[options.clockLabel(turn.startedAtMs ?? turn.endedAtMs), label].filter(Boolean).join(' ')}**`;
        blocks.push(`${heading}\n${text}`);
      } else {
        // Follow-up lines stay in the speaker's block, one per line (two trailing spaces force the break in Markdown).
        blocks[blocks.length - 1] += `  \n${text}`;
      }
    }
    return [`# ${options.title ?? '會議逐字稿'}`, ...blocks].join('\n\n') + '\n';
  }
  return items.map(({ turn, line }) => {
    const label = options.speakerLabelFor(turn);
    const head = `[${options.clockLabel(line.startedAtMs ?? turn.startedAtMs)}${turn.isFinal ? '' : ' / 未定稿'}] ${label ? `${label}: ` : ''}`;
    return `${head}${line.sourceText}${options.includeTranslation && line.translatedText ? `\n${line.translatedText}` : ''}`;
  }).join('\n').trim();
}
