import type { MeetingCopilotInsightsRequest, MeetingCopilotInsightsResult, AppleIntelligenceReply } from './types.js';
import type { AppleIntelligenceRequest } from './apple-intelligence.js';

type Generate = (request: AppleIntelligenceRequest) => Promise<AppleIntelligenceReply>;

/** One model call reads at most this many characters; the size already validated for the recent-excerpt insights. */
export const INSIGHTS_WINDOW_CHARS = 2000;
/** Whole-meeting runs make at most this many window calls plus one merge call. */
export const INSIGHTS_MAX_WINDOWS = 4;

export function errorMessage(reason: string | undefined) {
  return reason === 'timeout' ? 'Apple 智慧產生洞察逾時，請重試。'
    : reason === 'not_enabled' ? '請先在系統設定啟用 Apple Intelligence。'
    : reason === 'model_not_ready' ? 'Apple 模型尚未就緒，請稍後再試。'
    : reason === 'language_unsupported' ? 'Apple 智慧目前不支援這個輸出語言。'
    : reason === 'generation_failed' ? 'Apple 智慧這次沒能產生洞察（模型有時會對特定內容失敗），請再試一次，或改選「最近一段」。'
    : 'Apple 智慧目前無法產生洞察，請稍後再試。';
}

const key = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
function unique(items: string[]) {
  const seen = new Set<string>();
  return items.filter(text => {
    const normalized = key(text);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized); return true;
  });
}
// Only topic labels receive repeated-word cleanup; factual sentences stay intact.
const cleanTopic = (item: string) => item.trim().replace(/([㐀-鿿]{2,8})\1+/gu, '$1');
const normalizeQuote = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();

interface Reminder { text: string; evidence: string }
interface WindowInsights { summary: string; topics: string[]; reminders: Reminder[]; remindersSkipped: boolean }

function uniqueReminders(items: Reminder[]) {
  const seen = new Set<string>();
  return items.filter(item => {
    const normalized = key(item.text);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized); return true;
  });
}

/**
 * The on-device model sometimes fails outright (`generation_failed`) on a transcript it handles fine once the
 * `[10:00] 遠端:` prefixes are removed, so a failed generation is retried on progressively plainer text. The quote check
 * then runs against the text that was actually sent. Other failures (not enabled, timeout, ...) are not retried.
 */
export function plainerVariants(excerpt: string) {
  const withoutTimes = excerpt.replace(/^\[[^\]\n]{1,16}\]\s*/gmu, '');
  const withoutPrefixes = withoutTimes.replace(/^[^\n:：]{1,12}[:：]\s*/gmu, '');
  return [...new Set([excerpt, withoutTimes, withoutPrefixes])];
}

/** One model call. A reminder survives only when its quote appears verbatim in the text sent to the model. */
async function insightsForExcerpt(fullExcerpt: string, language: string, generate: Generate): Promise<WindowInsights> {
  let excerpt = fullExcerpt;
  let reply: AppleIntelligenceReply = { status: 'error', reason: 'generation_failed' };
  for (const variant of plainerVariants(fullExcerpt)) {
    excerpt = variant;
    reply = await generate({task: 'meeting-insights', text: variant, language, style: '', glossary: ''});
    if (reply.status === 'ok' || reply.reason !== 'generation_failed') break;
  }
  if (reply.status !== 'ok') throw new Error(errorMessage(reply.reason));
  try {
    const parsed: unknown = JSON.parse(reply.text ?? '');
    if (!parsed || typeof parsed !== 'object') throw new Error('Invalid object');
    const result = parsed as {summary: string; topics: string[]; reminders: Reminder[]; remindersSkipped?: boolean};
    if (typeof result.summary !== 'string' || !Array.isArray(result.topics) || !Array.isArray(result.reminders)
      || !result.topics.every(item => typeof item === 'string')
      || !result.reminders.every(item => item && typeof item.text === 'string' && typeof item.evidence === 'string')) throw new Error('Invalid fields');
    const source = normalizeQuote(excerpt);
    const reminders = uniqueReminders(result.reminders.filter(item => {
      const quote = normalizeQuote(item.evidence);
      return quote.length >= 4 && source.includes(quote);
    }).map(item => ({text: item.text.trim(), evidence: normalizeQuote(item.evidence)})));
    return {summary: result.summary.trim(), topics: unique(result.topics.map(cleanTopic)), reminders, remindersSkipped: result.remindersSkipped === true};
  } catch { throw new Error('Apple 智慧回傳的洞察格式不完整，請重試。'); }
}

/**
 * Splits a transcript into windows of at most `size` characters on line boundaries (a longer line is cut). When there
 * are more than `max` windows, the first and last are always kept and the rest are sampled evenly in between.
 */
export function splitTranscriptWindows(text: string, size = INSIGHTS_WINDOW_CHARS, max = INSIGHTS_MAX_WINDOWS) {
  const pieces: string[] = [];
  for (const line of text.split('\n')) {
    for (let start = 0; start < line.length; start += size) pieces.push(line.slice(start, start + size));
  }
  const windows: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (!piece.trim()) continue;
    const next = current ? `${current}\n${piece}` : piece;
    if (next.length > size && current) { windows.push(current); current = piece; }
    else current = next;
  }
  if (current) windows.push(current);
  if (windows.length <= max) return windows;
  if (max <= 1) return [windows[windows.length - 1]];
  const picked = new Set<number>();
  for (let index = 0; index < max; index += 1) picked.add(Math.round(index * (windows.length - 1) / (max - 1)));
  return [...picked].sort((left, right) => left - right).map(index => windows[index]);
}

export function resolveLanguage(targetLang: unknown) {
  const candidate = typeof targetLang === 'string' ? targetLang.trim() : '';
  return /^[a-z0-9-]{1,20}$/i.test(candidate) && candidate !== 'auto' ? candidate : 'zh-TW';
}

function toResult(summary: string, topics: string[], reminders: Reminder[], remindersSkipped = false) {
  return {
    ...(remindersSkipped ? {remindersSkipped: true} : {}),
    summary,
    topics: topics.slice(0, 4),
    reminders: reminders.slice(0, 3).map(item => item.text),
    reminderEvidence: reminders.slice(0, 3).map(item => item.evidence),
  };
}

export async function generateNativeMeetingInsights(request: MeetingCopilotInsightsRequest, generate: Generate): Promise<MeetingCopilotInsightsResult> {
  const transcript = typeof request?.transcriptText === 'string' ? request.transcriptText.trim() : '';
  if (!transcript) throw new Error('目前還沒有可分析的會議逐字稿。');
  const language = resolveLanguage(request.targetLang);
  if (request.scope !== 'full' || transcript.length <= INSIGHTS_WINDOW_CHARS) {
    const result = await insightsForExcerpt(transcript.slice(-INSIGHTS_WINDOW_CHARS), language, generate);
    return toResult(result.summary, result.topics, result.reminders, result.remindersSkipped);
  }
  return generateWholeMeetingInsights(transcript, language, generate);
}

async function generateWholeMeetingInsights(transcript: string, language: string, generate: Generate): Promise<MeetingCopilotInsightsResult> {
  const windows = splitTranscriptWindows(transcript);
  const done: WindowInsights[] = [];
  let firstError: unknown = null;
  for (const excerpt of windows) {
    try { done.push(await insightsForExcerpt(excerpt, language, generate)); }
    catch (error) { firstError ??= error; }
  }
  if (!done.length) throw firstError instanceof Error ? firstError : new Error(errorMessage(undefined));
  const coverage = {
    analyzedChars: windows.reduce((total, excerpt) => total + excerpt.length, 0),
    totalChars: transcript.length,
    windows: windows.length,
    failedWindows: windows.length - done.length,
  };
  // Reminders keep their per-window evidence check; the latest window comes first.
  const reminders = uniqueReminders([...done].reverse().flatMap(item => item.reminders));
  const windowTopics = done.flatMap(item => item.topics);
  let summary = done.map(item => item.summary).filter(Boolean).join(' ');
  let topics = unique(windowTopics);
  let mergeFailed = false;
  if (done.length > 1) {
    // The merge reads only the window summaries and topics, never quotes, so it cannot add new reminders.
    const digest = done.map((item, index) => `第 ${index + 1} 段摘要：${item.summary}\n第 ${index + 1} 段主題：${item.topics.join('、')}`).join('\n');
    try {
      const merged = await insightsForExcerpt(digest, language, generate);
      if (merged.summary) summary = merged.summary;
      topics = unique([...merged.topics, ...windowTopics]);
    } catch { mergeFailed = true; }
  }
  return {
    ...toResult(summary, topics, reminders, done.some(item => item.remindersSkipped)),
    coverage,
    partial: coverage.failedWindows > 0 || mergeFailed,
  };
}
