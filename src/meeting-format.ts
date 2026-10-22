import type { AppSettings, MeetingSpeakerKind } from '../electron/types.js';
import type { MeetingTurnRecord } from './meeting-turns.js';

/** The sidecar numbers extra voices inside a source ("遠端 2"); that suffix must survive the user's own label setting. */
function withVoiceNumber(base: string, fallbackLabel?: string) {
  const match = fallbackLabel ? /^(.*\S)\s+(\d+)$/u.exec(fallbackLabel) : null;
  return match && match[1] === base ? fallbackLabel! : base;
}

export function getMeetingSpeakerLabel(
  settings: Pick<AppSettings, 'meetingMicrophoneLabel' | 'meetingSystemLabel'> & Partial<Pick<AppSettings, 'meetingSpeakerNames'>>,
  speakerKind?: MeetingSpeakerKind,
  source?: 'microphone' | 'system',
  fallbackLabel?: string,
  speakerId?: string,
) {
  // A name the user gave this voice wins over every automatic label.
  const custom = speakerId ? settings.meetingSpeakerNames?.[speakerId]?.trim() : '';
  if (custom) {
    return custom;
  }
  if (speakerKind === 'verified-local') {
    return settings.meetingMicrophoneLabel || (fallbackLabel && fallbackLabel !== '我方' ? fallbackLabel : '') || '我方';
  }
  if (source === 'microphone') {
    return withVoiceNumber(settings.meetingMicrophoneLabel || '我方', fallbackLabel) || fallbackLabel || '我方';
  }
  if (source === 'system') {
    return withVoiceNumber(settings.meetingSystemLabel || '遠端', fallbackLabel) || fallbackLabel || '遠端';
  }
  return fallbackLabel || '未標記';
}

/** One or two characters for the speaker bubble: the voice number when there is one, else the first character. */
export function meetingAvatarText(label: string) {
  return /\d+$/u.exec(label)?.[0] ?? label.slice(0, 1);
}

export function formatMeetingTimestamp(timestamp?: number) {
  if (!timestamp) {
    return '剛剛';
  }
  return new Date(timestamp).toLocaleTimeString('zh-TW', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Keeps the turns whose text, translation or speaker label contains every word of the query. */
export function filterMeetingTurns(
  turns: MeetingTurnRecord[],
  query: string,
  speakerLabelFor: (turn: MeetingTurnRecord) => string,
): MeetingTurnRecord[] {
  const words = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return turns;
  }
  return turns.filter((turn) => {
    const haystack = `${speakerLabelFor(turn)} ${turn.sourceText} ${turn.translatedText ?? ''}`.normalize('NFKC').toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}
