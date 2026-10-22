export type DictationOutputStyle = 'literal' | 'polished';

/**
 * The style the user chose, or the default when nothing valid is stored. A stored `literal` is a choice (忠實修正) and must
 * be kept: an older migration treated it as the retired default and turned it back into `polished` on every load, so the
 * setting could not be changed.
 */
export function resolveDictationOutputStyle(stored: unknown, fallback: DictationOutputStyle): DictationOutputStyle {
  return stored === 'literal' || stored === 'polished' ? stored : fallback;
}
