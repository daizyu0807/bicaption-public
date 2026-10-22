export const MAX_EXPECTED_SPEAKERS = 8;

/** The optional "how many people are in the meeting": a whole number from 1 to 8, anything else (including empty) means automatic. */
export function normalizeExpectedSpeakers(value: unknown): number | null {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > MAX_EXPECTED_SPEAKERS) return null;
  return number;
}
