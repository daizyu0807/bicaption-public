/** A press shorter than this is an accidental tap, judged on the physical key times (not on when the session started). */
export const DICTATION_SHORT_TAP_MS = 300;
/** Audio kept after the physical release so a word still leaving the mouth is not cut off. */
export const DICTATION_RELEASE_TAIL_MS = 100;

export type DictationReleaseDecision = 'discard' | 'finish';

/**
 * Decides what a hotkey release means. The hold is measured between the physical key events, so the release tail
 * never counts toward it and a slow session start cannot turn a real hold into a "short tap".
 */
export function classifyDictationRelease(input: {
  pressedAtMs: number | null;
  releasedAtMs: number;
  cancelled: boolean;
}): DictationReleaseDecision {
  if (input.cancelled) {
    return 'discard';
  }
  if (input.pressedAtMs === null) {
    return 'finish';
  }
  return input.releasedAtMs - input.pressedAtMs < DICTATION_SHORT_TAP_MS ? 'discard' : 'finish';
}
