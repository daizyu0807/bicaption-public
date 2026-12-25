import type { DictationLearningRecord } from './types.js';

export const RECENT_DICTATION_LIMIT = 5;
const LABEL_MAX_CHARS = 48;

export interface RecentDictationItem {
  id: string;
  label: string;
  text: string;
}

/** What the user would want back from a record: their own correction first, then the polished text, then the raw words. */
export function recentDictationText(record: DictationLearningRecord): string {
  return (record.correctedText || record.finalText || record.literalTranscript || '').trim();
}

/** Newest-first menu entries; records with no text are skipped, labels are one line cut to 48 characters. */
export function buildRecentDictationItems(
  records: DictationLearningRecord[],
  limit = RECENT_DICTATION_LIMIT,
): RecentDictationItem[] {
  const items: RecentDictationItem[] = [];
  for (const record of [...records].sort((a, b) => b.createdAtMs - a.createdAtMs)) {
    const text = recentDictationText(record);
    if (!text) continue;
    const oneLine = text.replace(/\s+/g, ' ');
    const chars = Array.from(oneLine);
    const label = chars.length > LABEL_MAX_CHARS ? `${chars.slice(0, LABEL_MAX_CHARS).join('')}…` : oneLine;
    items.push({ id: record.id, label, text });
    if (items.length >= limit) break;
  }
  return items;
}
