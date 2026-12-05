/** Public display labels, never account/credential data, HTML, a provider URL, or a model selection. */
export const PLAN_MODEL_LIMIT = 64;
export function isPlanModelName(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && /^[\p{L}\p{N}][\p{L}\p{N} .+()/_–-]{0,79}$/u.test(value)
    && !/^(?:sk[-_]|eyJ|oaiapp_|urn:uuid:)/i.test(value);
}
