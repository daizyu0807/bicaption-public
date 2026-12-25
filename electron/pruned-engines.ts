/**
 * Two recognition engines were removed from the app. This is the only place that still knows them: it moves a stored
 * choice to an engine that exists, and names their downloaded files so the user can delete them. Older versions of the
 * app ignore the notice key and open with the engine ids written here, all of which they already know or fall back from.
 */
import type { EngineFeature } from './default-engines.js';

export const PRUNED_ENGINES = {
  'breeze-asr-25': 'Breeze ASR 25 精準版（MLX）',
  'qwen3-asr': 'Qwen3-ASR 0.6B',
} as const;

export type PrunedEngine = keyof typeof PRUNED_ENGINES;

export interface EngineChange { feature: EngineFeature; from: PrunedEngine; to: string }

export function isPrunedEngine(model: string): model is PrunedEngine {
  return Object.hasOwn(PRUNED_ENGINES, model);
}

const lang = (sourceLang: string) => sourceLang.trim().toLowerCase();
/** The remaining Chinese recognisers (TEA-ASR, Breeze) read only Chinese and English. */
const needsSenseVoice = (sourceLang: string) => /^(ja|ko|yue)\b/.test(lang(sourceLang));

/** The engine that takes over from a removed one; any other model is returned unchanged. */
export function migratePrunedEngine(feature: EngineFeature, model: string, sourceLang: string, teaReady: boolean): string {
  if (!isPrunedEngine(model)) return model;
  if (needsSenseVoice(sourceLang)) return 'sensevoice';
  if (feature === 'dictation') return model === 'qwen3-asr' ? 'tea-asr' : 'breeze-gguf';
  // A meeting does not start with a missing model, so TEA is only chosen when it is there and the language is known to be
  // Chinese or English ("auto" may turn out to be anything).
  return feature === 'meeting' && teaReady && /^(zh|en)\b/.test(lang(sourceLang)) ? 'tea-asr' : 'sensevoice';
}

/** The stored settings keys to rewrite and the changes to tell the user about. */
export function planEngineMigration(stored: {
  sttModel?: string; sourceLang?: string; dictationSttModel?: string; dictationSourceLang?: string;
  meetingSttModel?: string; meetingSourceLang?: string;
}, teaReady: boolean): { patch: Record<string, string>; changes: EngineChange[] } {
  const features = [
    { feature: 'subtitle', key: 'sttModel', sourceLang: stored.sourceLang ?? 'en' },
    { feature: 'dictation', key: 'dictationSttModel', sourceLang: stored.dictationSourceLang ?? stored.sourceLang ?? 'zh-TW' },
    { feature: 'meeting', key: 'meetingSttModel', sourceLang: stored.meetingSourceLang ?? stored.sourceLang ?? 'auto' },
  ] as const;
  const patch: Record<string, string> = {};
  const changes: EngineChange[] = [];
  for (const { feature, key, sourceLang } of features) {
    const from = stored[key] ?? '';
    if (!isPrunedEngine(from)) continue;
    const to = migratePrunedEngine(feature, from, sourceLang, teaReady);
    patch[key] = to;
    changes.push({ feature, from, to });
  }
  return { patch, changes };
}
