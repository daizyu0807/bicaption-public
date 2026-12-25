/**
 * The engine each captioning feature starts with. This is the only place it is written: settings.ts builds the stored
 * defaults from it and the renderer marks, restores and explains it from it. To change a default, change one value here.
 * A settings file that already exists keeps what it stores (the app writes every default into it on first run, so a
 * stored default cannot be told apart from a choice).
 */
export type EngineFeature = 'subtitle' | 'meeting' | 'dictation';

export const DEFAULT_ENGINES: Readonly<Record<EngineFeature, string>> = {
  subtitle: 'apple-stt',
  meeting: 'sensevoice',
  dictation: 'tea-asr',
};
