import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PROMOTE_AT } from './dictation-correction-constants.js';

export { PROMOTE_AT };
const MAX_PAIR_LENGTH = 40;
const MAX_TOKENS = 400;

export interface CorrectionPair {
  wrong: string;
  right: string;
}

export interface StoredCorrection extends CorrectionPair {
  count: number;
  firstAtMs: number;
  lastAtMs: number;
  promoted: boolean;
  /** Reached the threshold but the user has not confirmed it yet; nothing is written to the dictionary until they do. */
  pending?: boolean;
}

interface Token {
  text: string;
  start: number;
  end: number;
}

// Latin words (with inner . _ ' + -), single Chinese characters, any other single non-space character.
const TOKEN = /[A-Za-z0-9]+(?:[._'+-][A-Za-z0-9]+)*|[㐀-鿿]|[^\s]/gu;
const CJK = /[㐀-鿿]/gu;
const LATIN = /[A-Za-z]/u;
const EDGE_NOISE = /^[\s，。、！？；：,.!?;:"'「」『』（）()]+|[\s，。、！？；：,.!?;:"'「」『』（）()]+$/gu;

function tokenize(text: string): Token[] {
  return [...text.matchAll(TOKEN)].map((match) => ({ text: match[0], start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }));
}

/** Longest common subsequence of two token lists, as matched index pairs. */
function align(before: Token[], after: Token[]): Array<[number, number]> {
  const table: number[][] = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i][j] = before[i].text === after[j].text ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const matches: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i].text === after[j].text) { matches.push([i, j]); i += 1; j += 1; }
    else if (table[i + 1][j] >= table[i][j + 1]) i += 1;
    else j += 1;
  }
  return matches;
}

function cjkCount(text: string) {
  return text.match(CJK)?.length ?? 0;
}

/**
 * A pair is only worth a dictionary rule when it cannot fire on ordinary text: the wrong side needs a Latin word of at
 * least three letters or three Chinese characters, and a pure capitalisation fix needs a capital inside the word
 * (GitHub, iOS), otherwise "the" -> "The" would capitalise every sentence.
 */
export function isEligiblePair(pair: CorrectionPair) {
  const { wrong, right } = pair;
  if (!wrong || !right || wrong === right) return false;
  if (wrong.length > MAX_PAIR_LENGTH || right.length > MAX_PAIR_LENGTH) return false;
  if (/[\n,]|<=|=>|\|\|/u.test(wrong) || /[\n,]|<=|=>|\|\|/u.test(right)) return false;
  const caseOnly = wrong.toLowerCase() === right.toLowerCase();
  if (caseOnly) return LATIN.test(right) && /[A-Z]/u.test(right.slice(1));
  if (cjkCount(wrong) >= 3) return true;
  const latinLetters = wrong.match(/[A-Za-z]/gu)?.length ?? 0;
  return latinLetters >= 3 && cjkCount(wrong) === 0;
}

/** Spans where the user replaced something with something else; pure insertions, deletions and punctuation edits are ignored. */
export function extractCorrectionPairs(before: string, after: string): CorrectionPair[] {
  const left = tokenize(before);
  const right = tokenize(after);
  if (left.length > MAX_TOKENS || right.length > MAX_TOKENS) return [];
  const anchors = align(left, right);
  const pairs: CorrectionPair[] = [];
  const seen = new Set<string>();
  const gaps: Array<[number, number, number, number]> = [];
  let previousLeft = 0;
  let previousRight = 0;
  for (const [i, j] of anchors) {
    gaps.push([previousLeft, i, previousRight, j]);
    previousLeft = i + 1;
    previousRight = j + 1;
  }
  gaps.push([previousLeft, left.length, previousRight, right.length]);
  for (const [fromLeft, toLeft, fromRight, toRight] of gaps) {
    if (fromLeft >= toLeft || fromRight >= toRight) continue;
    const wrong = before.slice(left[fromLeft].start, left[toLeft - 1].end).replace(EDGE_NOISE, '');
    const corrected = after.slice(right[fromRight].start, right[toRight - 1].end).replace(EDGE_NOISE, '');
    const pair = { wrong, right: corrected };
    const key = `${wrong.toLowerCase()}\u0000${corrected}`;
    if (!isEligiblePair(pair) || seen.has(key)) continue;
    seen.add(key);
    pairs.push(pair);
  }
  return pairs;
}

function readStore(filePath: string): StoredCorrection[] {
  try {
    if (!existsSync(filePath)) return [];
    const payload = JSON.parse(readFileSync(filePath, 'utf-8')) as StoredCorrection[];
    return Array.isArray(payload) ? payload : [];
  } catch {
    return [];
  }
}

function writeStore(filePath: string, records: StoredCorrection[]) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(records, null, 2), 'utf-8');
}

const sameKey = (a: CorrectionPair, b: CorrectionPair) => a.wrong.toLowerCase() === b.wrong.toLowerCase() && a.right === b.right;

export function listCorrections(filePath: string) {
  return readStore(filePath);
}

/** Counts the pairs and returns those that just reached the promotion threshold and are not rules yet. */
export function recordCorrectionPairs(filePath: string, pairs: CorrectionPair[], nowMs: number) {
  const stored = readStore(filePath);
  const reached: StoredCorrection[] = [];
  for (const pair of pairs) {
    const existing = stored.find((item) => sameKey(item, pair));
    if (existing) {
      existing.count += 1;
      existing.lastAtMs = nowMs;
      if (!existing.promoted && existing.count >= PROMOTE_AT) reached.push(existing);
    } else {
      const created: StoredCorrection = { ...pair, count: 1, firstAtMs: nowMs, lastAtMs: nowMs, promoted: false };
      stored.push(created);
    }
  }
  writeStore(filePath, stored);
  return { stored, reached };
}

export function markPromoted(filePath: string, pair: CorrectionPair) {
  const stored = readStore(filePath);
  const existing = stored.find((item) => sameKey(item, pair));
  if (existing) { existing.promoted = true; existing.pending = false; }
  writeStore(filePath, stored);
}

function markPending(filePath: string, pair: CorrectionPair) {
  const stored = readStore(filePath);
  const existing = stored.find((item) => sameKey(item, pair));
  if (existing && !existing.promoted) existing.pending = true;
  writeStore(filePath, stored);
}

export function forgetCorrection(filePath: string, pair: CorrectionPair) {
  const stored = readStore(filePath).filter((item) => !sameKey(item, pair));
  writeStore(filePath, stored);
  return stored;
}

function ruleVariantsOf(line: string): { canonical: string; variants: string[] } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (trimmed.includes('<=')) {
    const [canonical, rest] = trimmed.split('<=', 2).map((part) => part.trim());
    const variants = (rest ?? '').split('||')[0].split(',').map((part) => part.trim()).filter(Boolean);
    return { canonical, variants };
  }
  if (trimmed.includes('=>')) {
    const [spoken, canonical] = trimmed.split('=>', 2).map((part) => part.trim());
    return { canonical, variants: [spoken] };
  }
  return null;
}

export type AddRuleResult = { text: string; added: true } | { text: string; added: false; reason: 'duplicate' | 'conflict' };

/** Appends `right <= wrong` unless the dictionary already maps that spelling somewhere. */
export function addDictionaryRule(dictionaryText: string, pair: CorrectionPair): AddRuleResult {
  for (const line of dictionaryText.split('\n')) {
    const rule = ruleVariantsOf(line);
    if (!rule || !rule.variants.some((variant) => variant.toLowerCase() === pair.wrong.toLowerCase())) continue;
    return { text: dictionaryText, added: false, reason: rule.canonical === pair.right ? 'duplicate' : 'conflict' };
  }
  const base = dictionaryText.replace(/\s+$/u, '');
  return { text: `${base ? `${base}\n` : ''}${pair.right} <= ${pair.wrong}`, added: true };
}

/** Removes only the exact single-variant line this module writes. */
export function removeDictionaryRule(dictionaryText: string, pair: CorrectionPair) {
  const target = `${pair.right} <= ${pair.wrong}`.toLowerCase();
  return dictionaryText.split('\n').filter((line) => line.trim().toLowerCase() !== target).join('\n');
}

export interface SubmissionResult {
  pairs: CorrectionPair[];
  /** Reached the threshold and are waiting for the user to confirm; the dictionary is untouched. */
  ready: CorrectionPair[];
  skipped: Array<CorrectionPair & { reason: 'duplicate' | 'conflict' }>;
}

const pairKey = (pair: CorrectionPair) => `${pair.wrong.toLowerCase()}\u0000${pair.right}`;

/**
 * One saved edit of a dictated sentence: count the corrections it contains and flag the ones that reached the threshold
 * as ready for confirmation. Nothing becomes a dictionary rule until `confirmCorrection` is called, because a rule
 * silently rewrites every later dictation. `previousCorrectedText` is the edit saved earlier for the same sentence, so
 * saving again (or refining the edit) never counts the same correction twice.
 */
export function submitCorrection(options: {
  correctionsPath: string;
  finalText: string;
  correctedText: string;
  previousCorrectedText?: string;
  dictionaryText: string;
  nowMs: number;
}): SubmissionResult {
  const counted = new Set((options.previousCorrectedText ? extractCorrectionPairs(options.finalText, options.previousCorrectedText) : []).map(pairKey));
  const pairs = extractCorrectionPairs(options.finalText, options.correctedText).filter((pair) => !counted.has(pairKey(pair)));
  const result: SubmissionResult = { pairs, ready: [], skipped: [] };
  if (!pairs.length) return result;
  const { reached } = recordCorrectionPairs(options.correctionsPath, pairs, options.nowMs);
  for (const item of reached) {
    const rule = addDictionaryRule(options.dictionaryText, item);
    if (rule.added) {
      markPending(options.correctionsPath, item);
      result.ready.push({ wrong: item.wrong, right: item.right });
    } else {
      result.skipped.push({ wrong: item.wrong, right: item.right, reason: rule.reason });
    }
  }
  return result;
}

/** The user accepted a pending correction: write the rule (unless the dictionary changed meanwhile) and mark it applied. */
export function confirmCorrection(options: { correctionsPath: string; pair: CorrectionPair; dictionaryText: string }): AddRuleResult {
  const rule = addDictionaryRule(options.dictionaryText, options.pair);
  if (rule.added) markPromoted(options.correctionsPath, options.pair);
  return rule;
}
