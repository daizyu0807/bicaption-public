import { polishDictationText, type AppleIntelligenceRequest, type PolishOptions } from './apple-intelligence.js';
import type { AppleIntelligenceReply } from './types.js';

/**
 * Every take is polished; this only stops a stuck helper from holding the paste. Real takes measured 1.6 to 4.4 s.
 */
export const POLISH_TIMEOUT_MS = 6000;
export const POLISH_TIMEOUT_REASON = 'apple_intelligence_timeout';

/**
 * polishDictationText under one overall deadline. On timeout the input comes back untouched and whatever the model
 * answers later has nowhere to go: this promise is already settled, and nothing in here writes anywhere.
 */
export async function polishWithinLimits(
  text: string,
  options: PolishOptions,
  generate: (request: AppleIntelligenceRequest, timeoutMs: number) => Promise<AppleIntelligenceReply>,
  limitMs = POLISH_TIMEOUT_MS,
): Promise<{ text: string; applied: boolean; fallbackReason?: string }> {
  const timedOut = { text, applied: false, fallbackReason: POLISH_TIMEOUT_REASON };
  const deadline = Date.now() + limitMs;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<typeof timedOut>(resolve => {
    timer = setTimeout(() => { expired = true; resolve(timedOut); }, limitMs);
  });
  const polish = polishDictationText(text, options, async request => {
    // A retry or a second pass gets only what is left, and none starts after the deadline.
    const remaining = deadline - Date.now();
    if (expired || remaining <= 0) return { status: 'error', reason: 'timeout' };
    return generate(request, remaining);
  });
  try {
    const result = await Promise.race([polish, limit]);
    // A helper killed at the deadline can answer just before the timer fires, with half-cleaned text.
    if (result.fallbackReason === POLISH_TIMEOUT_REASON) return timedOut;
    return result;
  } finally {
    clearTimeout(timer);
  }
}
