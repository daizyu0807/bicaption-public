import type { EngineFeature } from '../electron/default-engines.js';

/**
 * What runs when the chosen engine's model is not there, mirroring get_streaming_transcriber in python/sidecar.py. Captions and meetings do not start with a
 * missing model, so only dictation has a stand-in. `null`: nothing can take over.
 */
export function fallbackEngine(
  selected: string,
  feature: EngineFeature,
  ready: { sensevoice: boolean },
  sourceLang: string,
): 'sensevoice' | 'apple-stt' | null {
  if (feature !== 'dictation') return null;
  if (selected === 'tea-asr' || selected === 'breeze-gguf') {
    if (ready.sensevoice) return 'sensevoice';
    // Apple speech needs a fixed language.
    return sourceLang === 'auto' ? null : 'apple-stt';
  }
  return null;
}
