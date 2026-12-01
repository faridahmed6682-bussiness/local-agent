// Shared type-narrowing helpers for the proof scripts in scripts/*.mts.
// JSON.parse / Response.json() / CDP payloads all arrive as `unknown`;
// these helpers narrow them with real runtime checks instead of `as` casts.

/** True when `value` is a non-null object (narrowing to a string-keyed record). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Narrow `value` to a record, throwing when it is not an object. */
export function asRecord(value: unknown, label = 'value'): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`expected an object for ${label}`);
  return value;
}

/** Narrow `value` to an array of records (empty array when it is not an array). */
export function asRecordArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord);
}

/** Narrow `value` to an array of strings (non-strings dropped). */
export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

/** Narrow `value` to a string (fallback when it is not one). */
export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** Narrow `value` to a number (fallback when it is not one). */
export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' ? value : fallback;
}

/** Narrow `value` to a boolean (only literal `true` counts). */
export function asBoolean(value: unknown): boolean {
  return value === true;
}

/** Parse JSON text and narrow the result to a record. */
export function parseJsonObject(text: string, label = 'JSON'): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  return asRecord(parsed, label);
}
