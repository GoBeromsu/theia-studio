/**
 * OmO (pi-based) director route: intentionally fail-closed.
 *
 * Read-only inspection of the local `omo` CLI help (2026-12-03) found:
 * - `--provider/--model` select a model, but no flag pins the credential KIND.
 *   `--api-key` "defaults to env vars", and the auth store may hold an API key
 *   for any provider, so ChatGPT-subscription-only use cannot be proven.
 * - Model fallback is controlled by an extension flag (`--no-model-fallback`);
 *   no core flag guarantees no fallback/rotation.
 * - The only readiness probe (`omo auth check`) reads/refreshes the auth store,
 *   which this route is not allowed to touch.
 * Therefore this module never spawns `omo`, never reads credentials, and never
 * performs network or billing activity.
 */
export type OmoStatus = { id: "omo"; label: string; available: boolean; detail: string };

export const OMO_UNAVAILABLE_DETAIL =
  "OmO route disabled: the CLI cannot hard-pin a ChatGPT-subscription credential kind " +
  "(--api-key falls back to env/auth store) and offers no core no-fallback guarantee, " +
  "so subscription-only use is not provable.";

export async function omoStatus(): Promise<OmoStatus> {
  return { id: "omo", label: "OmO (disabled)", available: false, detail: OMO_UNAVAILABLE_DETAIL };
}

export async function runOmo(args: {
  provider: string;
  prompt: string;
  images: string[];
  schema: Record<string, unknown>;
  cwd: string;
  signal: AbortSignal;
}): Promise<{ plan: unknown; engine: string }> {
  void args;
  throw new Error(OMO_UNAVAILABLE_DETAIL);
}
