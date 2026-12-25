import type { AppleIntelligenceReply, MeetingFullNotesRequest, MeetingFullNotesResult } from './types.js';
import type { AppleIntelligenceRequest } from './apple-intelligence.js';
import { errorMessage, plainerVariants, resolveLanguage } from './meeting-insights.js';

type Generate = (request: AppleIntelligenceRequest) => Promise<AppleIntelligenceReply>;

/**
 * Whole-meeting notes from the on-device model, which reads only `contextSize` tokens at once (8192 on macOS 27, possibly
 * 4096 elsewhere). A transcript that fits is written up in one call; a longer one is cut between speaker turns, each part
 * is summarised, and the summaries are merged (in more rounds when they still do not fit). Nothing is sampled away: a part
 * that fails is reported in `coverage` instead of being skipped silently.
 */

/** Tokens reserved for each kind of answer. */
export const PART_OUT_TOKENS = 600;
export const NOTES_OUT_TOKENS = 1600;
export const STEPS_OUT_TOKENS = 400;
/** Instructions plus the fixed lines of the prompt; the Swift instructions run about 400 tokens. */
const OVERHEAD_TOKENS = 800;
/** The estimate below is rough, so only this share of the free room is filled. */
const SAFETY = 0.85;
/** Used when the helper does not report a context size. */
export const FALLBACK_CONTEXT = 4096;
const MAX_MERGE_LEVELS = 3;
const MAX_SPLIT_DEPTH = 3;
const CALL_TIMEOUT_MS = 90_000;

/** Han and full-width characters count one token each (the safe side); other text about three characters a token. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xff00 && code <= 0xffef)) cjk += 1;
  }
  return Math.ceil(cjk + (text.length - cjk) / 3);
}

export const partBudget = (contextSize: number) => Math.max(400, Math.floor((contextSize - PART_OUT_TOKENS - OVERHEAD_TOKENS) * SAFETY));
export const wholeBudget = (contextSize: number) => Math.max(400, Math.floor((contextSize - NOTES_OUT_TOKENS - OVERHEAD_TOKENS) * SAFETY));

/** A line cut between sentences into pieces of at most `budget` tokens, each starting with the speaker label. */
export function cutLine(line: string, budget: number): string[] {
  if (estimateTokens(line) <= budget) return [line];
  const match = /^((?:\[[^\]\n]{1,16}\]\s*)?[^\n:：]{1,12}[:：]\s*)([\s\S]*)$/u.exec(line);
  const label = match?.[1] ?? '';
  const body = match?.[2] ?? line;
  const sentences = body.match(/[^。！？!?.；;]+[。！？!?.；;]*\s*/gu) ?? [body];
  const pieces: string[] = [];
  let current = '';
  const push = () => { if (current.trim()) pieces.push(label + current.trim()); current = ''; };
  for (const sentence of sentences) {
    // A sentence alone over the budget is cut by characters.
    if (estimateTokens(label + sentence) > budget) {
      push();
      const size = Math.max(20, Math.floor(budget / 2));
      for (let i = 0; i < sentence.length; i += size) { current = sentence.slice(i, i + size); push(); }
      continue;
    }
    if (current && estimateTokens(label + current + sentence) > budget) push();
    current += sentence;
  }
  push();
  return pieces;
}

/** Groups consecutive lines into parts of at most `budget` tokens; a longer line is cut first. */
export function splitIntoParts(lines: string[], budget: number): string[][] {
  const parts: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const line of lines.flatMap(item => cutLine(item, budget))) {
    const cost = estimateTokens(line) + 1;
    if (current.length && size + cost > budget) { parts.push(current); current = []; size = 0; }
    current.push(line); size += cost;
  }
  if (current.length) parts.push(current);
  return parts;
}

/** What the model wrote, without a lead-in line, code fences or a closing remark. */
export function tidyNotes(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n').filter(line => !/^\s*```/.test(line));
  const structure = /^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s)/;
  const first = lines.findIndex(line => structure.test(line));
  if (first === -1) return lines.join('\n').trim();
  let last = lines.length - 1;
  while (last > first && !structure.test(lines[last]) && !/^\s{2,}\S/.test(lines[last])) last -= 1;
  return lines.slice(first, last + 1).filter(line => line.trim()).join('\n').trim();
}

/** Label lines the model likes to add ("狀態：未決定", "參與者：未明確"): no information, so they go. */
const EMPTY_LABEL = /^\s*[-*]\s*(?:狀態|參與者|說明|工具|時間|內容|討論焦點)[:：]\s*(?:未決定?|未明確|無|不明|未確定|未提及)?[。.]?\s*$/;
const BARE_STATUS = /^\s*[-*]\s*(?:已決定|待釐清|未決定?)[。.]?\s*$/;

/** The notes without empty label lines, bare status bullets and repeated bullets; sections with the same heading are merged. */
export function cleanNotes(markdown: string): string {
  const key = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
  const sections: Array<{ heading: string | null; lines: string[] }> = [{ heading: null, lines: [] }];
  const byHeading = new Map<string, number>();
  for (const line of markdown.split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      const id = key(line);
      const known = byHeading.get(id);
      if (known !== undefined) { sections.push({ heading: null, lines: [] }); sections[sections.length - 1] = sections[known]; continue; }
      byHeading.set(id, sections.length); sections.push({ heading: line, lines: [] }); continue;
    }
    if (EMPTY_LABEL.test(line) || BARE_STATUS.test(line)) continue;
    sections[sections.length - 1].lines.push(line);
  }
  const out: string[] = [];
  const done = new Set<object>();
  for (const section of sections) {
    if (done.has(section)) continue;
    done.add(section);
    const seen = new Set<string>();
    const lines = section.lines.filter(line => {
      const id = key(line);
      if (!/^\s*[-*]/.test(line) || !id) return true;
      if (seen.has(id)) return false;
      seen.add(id); return true;
    });
    // A heading left with nothing under it goes too.
    if (section.heading && !lines.some(line => line.trim())) continue;
    if (section.heading) out.push(section.heading);
    out.push(...lines);
  }
  return out.join('\n');
}

/** Digit strings in the notes that the transcript never contains (commas dropped). */
export function unverifiedNumbers(notes: string, transcript: string): string[] {
  const numbers = (text: string) => (text.normalize('NFKC').replace(/(\d),(?=\d{3})/g, '$1').match(/\d+(?:\.\d+)?/g) ?? []);
  const known = new Set(numbers(transcript));
  return [...new Set(numbers(notes).filter(item => !known.has(item)))];
}

const OWNER_LINE = /^\s*[-*]\s+\*\*[^*\n]+[:：]\*\*/;

type Asked = { ok: true; text: string } | { ok: false; reason?: string };

async function ask(generate: Generate, task: NonNullable<AppleIntelligenceRequest['task']>, text: string, language: string, maxTokens: number, plainer: boolean): Promise<Asked> {
  let last: Asked = { ok: false, reason: 'generation_failed' };
  // A failed generation is retried on progressively plainer text; any other failure is final (nothing to gain).
  for (const variant of plainer ? plainerVariants(text) : [text]) {
    const reply = await generate({ task, text: variant, language, style: '', glossary: '', maxTokens });
    if (reply.status === 'ok' && (reply.text ?? '').trim()) return { ok: true, text: reply.text!.trim() };
    last = { ok: false, reason: reply.reason ?? (reply.status === 'ok' ? 'generation_failed' : reply.status) };
    if (last.reason !== 'generation_failed') break;
  }
  return last;
}

/** A part summarised ahead of time (while the meeting runs): reused when the transcript still starts with the same lines. */
export interface CachedPart { language: string; budget: number; lines: string[]; text: string }
export interface NotesRun { generate: Generate; contextSize: number; /** parts summarised earlier; updated in place with every part summarised now */ cache?: CachedPart[] }

const sameLines = (a: string[], b: string[]) => a.length === b.length && a.every((line, index) => line === b[index]);

/** Summary of one part, from the cache when its lines, language and size budget are unchanged. */
async function partSummary(run: NotesRun, index: number, part: string[], language: string, budget: number): Promise<{ text: string; cached: boolean } | { error: string | undefined }> {
  const cache = (run.cache ??= []);
  const hit = cache[index];
  if (hit && hit.language === language && hit.budget === budget && sameLines(hit.lines, part)) return { text: hit.text, cached: true };
  const result = await summarisePart(run, part, language);
  if ('error' in result) return result;
  cache[index] = { language, budget, lines: part, text: result.text };
  // Whatever followed this part in an older cache no longer lines up.
  cache.length = index + 1;
  return { text: result.text, cached: false };
}

/**
 * Summarises the parts of a running meeting that are complete (every part but the last, which is still growing) so the
 * notes at the end only have the tail left to do. Returns how many parts were newly summarised.
 */
export async function warmNotesParts(transcriptText: string, targetLang: string, run: NotesRun, limit = Infinity): Promise<number> {
  const lines = transcriptText.split('\n').map(line => line.trimEnd()).filter(line => line.trim());
  if (estimateTokens(lines.join('\n')) <= wholeBudget(run.contextSize)) return 0;
  const language = resolveLanguage(targetLang);
  const budget = partBudget(run.contextSize);
  const parts = splitIntoParts(lines, budget);
  let fresh = 0;
  for (let index = 0; index < parts.length - 1 && fresh < limit; index += 1) {
    const result = await partSummary(run, index, parts[index], language, budget);
    if ('error' in result) break;
    if (!result.cached) fresh += 1;
  }
  return fresh;
}

/** Summarises one part; a part the model cannot hold or refuses is halved and each half tried again. */
async function summarisePart(run: NotesRun, lines: string[], language: string, depth = 0): Promise<{ text: string } | { error: string | undefined }> {
  const reply = await ask(run.generate, 'meeting-part', lines.join('\n'), language, PART_OUT_TOKENS, depth === 0);
  if (reply.ok) return { text: tidyNotes(reply.text) };
  const retryable = reply.reason === 'context_exceeded' || reply.reason === 'generation_failed';
  if (!retryable || depth >= MAX_SPLIT_DEPTH) return { error: reply.reason };
  const pieces = lines.length > 1
    ? [lines.slice(0, Math.ceil(lines.length / 2)), lines.slice(Math.ceil(lines.length / 2))]
    : cutLine(lines[0], Math.max(40, Math.floor(estimateTokens(lines[0]) / 2))).map(piece => [piece]);
  if (pieces.length < 2) return { error: reply.reason };
  const results: string[] = [];
  for (const piece of pieces) {
    const result = await summarisePart(run, piece, language, depth + 1);
    if ('error' in result) return result;
    results.push(result.text);
  }
  return { text: results.join('\n') };
}

export async function generateMeetingNotes(request: MeetingFullNotesRequest, run: NotesRun): Promise<MeetingFullNotesResult> {
  const transcript = typeof request?.transcriptText === 'string' ? request.transcriptText.trim() : '';
  if (!transcript) throw new Error('目前還沒有可分析的會議逐字稿。');
  const language = resolveLanguage(request.targetLang);
  const lines = transcript.split('\n').map(line => line.trimEnd()).filter(line => line.trim());
  const coverage = { totalChars: transcript.length, analyzedChars: 0, parts: 0, failedParts: 0, reducedLevels: 0 };
  let partial = false;
  let source = lines.join('\n');
  let stepsSource = source;
  let readsTranscript = true;
  let firstError: string | undefined;

  if (estimateTokens(source) > wholeBudget(run.contextSize)) {
    const budget = partBudget(run.contextSize);
    const parts = splitIntoParts(lines, budget);
    coverage.parts = parts.length;
    let summaries: string[] = [];
    let from = 1;
    for (const [index, part] of parts.entries()) {
      const result = await partSummary(run, index, part, language, budget);
      if ('error' in result) { coverage.failedParts += 1; firstError ??= result.error; }
      else { summaries.push(`第 ${summaries.length + 1} 段（原文第 ${from}–${from + part.length - 1} 行）\n${result.text}`); coverage.analyzedChars += part.join('\n').length; }
      from += part.length;
    }
    if (!summaries.length) throw new Error(errorMessage(firstError));
    partial = coverage.failedParts > 0;
    stepsSource = summaries.join('\n');
    // Still too long to write up in one call: merge groups of summaries until the rest fits.
    for (let level = 0; level < MAX_MERGE_LEVELS && estimateTokens(summaries.join('\n')) > wholeBudget(run.contextSize); level += 1) {
      const groups = splitIntoParts(summaries.flatMap(item => item.split('\n')), budget);
      if (groups.length >= summaries.length && level > 0) break;
      const merged: string[] = [];
      for (const group of groups) {
        const result = await summarisePart(run, group, language);
        if ('error' in result) { partial = true; merged.push(group.join('\n')); } else merged.push(result.text);
      }
      summaries = merged; coverage.reducedLevels += 1;
    }
    source = summaries.join('\n');
    readsTranscript = false;
  } else {
    coverage.parts = 1; coverage.analyzedChars = transcript.length;
  }

  const finalReply = await ask(run.generate, 'meeting-notes', source, language, NOTES_OUT_TOKENS, readsTranscript);
  let markdown: string;
  if (finalReply.ok) markdown = cleanNotes(tidyNotes(finalReply.text));
  else if (coverage.parts > 1) {
    // The merge failed: the part summaries are still the notes, only less tidy.
    markdown = cleanNotes(tidyNotes(source.replace(/^### /gm, '## ').replace(/^第 \d+ 段（[^）\n]*）$/gm, '')));
    partial = true;
  } else throw new Error(errorMessage(finalReply.reason));

  // The model often leaves the follow-ups out of the notes, so they are asked for separately and kept only in the right shape.
  const steps = await ask(run.generate, 'meeting-next-steps', estimateTokens(stepsSource) <= wholeBudget(run.contextSize) ? stepsSource : markdown, language, STEPS_OUT_TOKENS, false);
  if (steps.ok && !/^\s*NONE\b/i.test(steps.text)) {
    const owned = steps.text.split('\n').filter(line => OWNER_LINE.test(line)).map(line => line.trim());
    if (owned.length) markdown += `\n\n## ${language.toLowerCase().startsWith('zh') ? '下一步' : 'Next steps'}\n${owned.join('\n')}`;
  }

  return { markdown, coverage, partial, unverifiedNumbers: unverifiedNumbers(markdown, transcript) };
}

export const NOTES_CALL_TIMEOUT_MS = CALL_TIMEOUT_MS;
