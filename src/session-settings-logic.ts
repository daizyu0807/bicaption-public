import type { AppSettings } from '../electron/types.js';
import { migrateRetiredSttModel } from '../electron/stt-model-migration.js';

// Every engine can be chosen with an automatic source language. Apple speech has no language detection, so for it "auto"
// means Traditional Chinese (which also reads the English mixed into it); the sidecar does that mapping.
export function sttModelSupportsAutoDetect(_model: string): boolean {
  return true;
}

// Only retired engines are replaced; never override an engine the user picked on purpose.
export function resolveSttModelForSourceLang(sourceLang: string, currentModel: string): string {
  return migrateRetiredSttModel(currentModel, sourceLang);
}

export function getDefaultSubtitleTargetLang(sourceLang: string): string {
  return sourceLang === 'zh-TW' ? 'en' : 'zh-TW';
}

// When the source language changes and now collides with the target,
// pick a sensible default target so translation keeps doing something.
export function resolveTargetLangForSourceLang(
  sourceLang: string,
  targetLang: string,
  translationEnabled: boolean,
): string {
  if (translationEnabled && targetLang === sourceLang) {
    return getDefaultSubtitleTargetLang(sourceLang);
  }
  return targetLang;
}

export function isTranslationEnabled(
  settings: Pick<AppSettings, 'sttModel' | 'translateModel' | 'sourceLang' | 'targetLang'>,
): boolean {
  if (settings.translateModel === 'disabled') return false;
  return settings.sourceLang === 'auto' || settings.targetLang !== settings.sourceLang;
}
