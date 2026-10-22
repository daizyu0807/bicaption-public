/** Names the user gave to the voices of one meeting, keyed by the sidecar's speaker id ("system", "system-2", …). */
export const MAX_SPEAKER_NAME_LENGTH = 24;
export const MAX_SPEAKER_NAMES = 40;

export function sanitizeSpeakerNames(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const clean: Record<string, string> = {};
  for (const [id, name] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(clean).length >= MAX_SPEAKER_NAMES) break;
    if (!/^[a-z]+(-\d{1,3})?$/.test(id) || typeof name !== 'string') continue;
    const trimmed = name.trim().slice(0, MAX_SPEAKER_NAME_LENGTH);
    if (trimmed) clean[id] = trimmed;
  }
  return clean;
}

/** Sets or, for an empty name, removes one speaker's name without touching the others. */
export function withSpeakerName(names: Record<string, string> | undefined, speakerId: string, name: string): Record<string, string> {
  const next = { ...(names ?? {}) };
  const trimmed = name.trim().slice(0, MAX_SPEAKER_NAME_LENGTH);
  if (trimmed) next[speakerId] = trimmed;
  else delete next[speakerId];
  return next;
}
