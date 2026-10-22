import type { AppSettings, CaptionConfig, SessionMode } from './types.js';

/**
 * Dictation vocabulary fields shared by every CaptionConfig builder (main process hotkey/tray and renderer),
 * so the two builders cannot drift apart. Only dictation sessions carry them; the personal dictionary is
 * dropped when it is switched off.
 */
export function buildDictationVocabularyFields(
  settings: Pick<AppSettings, 'dictationInitialPromptText' | 'dictationDictionaryEnabled' | 'dictationDictionaryText' | 'dictationHotwords'>,
  mode: SessionMode,
): Pick<CaptionConfig, 'dictationInitialPromptText' | 'dictationDictionaryText' | 'dictationHotwords'> {
  if (mode !== 'dictation') {
    return { dictationInitialPromptText: undefined, dictationDictionaryText: undefined, dictationHotwords: undefined };
  }
  return {
    dictationInitialPromptText: settings.dictationInitialPromptText,
    dictationDictionaryText: settings.dictationDictionaryEnabled ? settings.dictationDictionaryText : undefined,
    dictationHotwords: settings.dictationHotwords,
  };
}

/**
 * The personal dictionary a meeting session corrects its text with. It travels in its own field, not the dictation
 * vocabulary fields, so recognition hints for other engines and modes are unchanged. Empty when the dictionary or the
 * meeting toggle is off.
 */
export function buildMeetingDictionaryField(
  settings: Pick<AppSettings, 'dictationDictionaryEnabled' | 'dictationDictionaryText' | 'meetingApplyDictionary'>,
): string | undefined {
  const text = settings.dictationDictionaryText?.trim();
  return settings.dictationDictionaryEnabled && settings.meetingApplyDictionary !== false && text ? settings.dictationDictionaryText : undefined;
}
