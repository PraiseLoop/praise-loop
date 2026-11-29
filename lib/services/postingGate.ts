// The automatic-posting gate, shared by the web routes and the worker (#234).
// An owner who confirms a specific approved post for a specific slot authorises
// that one post, and nothing else. POSTING_MODE is the documented name;
// BUFFER_POSTING_MODE is read as a fallback so existing deployments keep their
// behaviour until they switch to the new name.
type Env = Record<string, string | undefined>;
export type PostingMode = "off" | "draft" | "live";

/** `off` (the default, and what any unknown value means) never calls a provider. */
export function postingMode(env: Env = process.env): PostingMode {
  // A non-empty POSTING_MODE wins, even when invalid (a typo must not silently
  // fall back to a different safety setting). An empty one means "unset", so an
  // existing deployment's legacy value still applies.
  const raw = env.POSTING_MODE?.trim() ? env.POSTING_MODE : (env.BUFFER_POSTING_MODE ?? "");
  const value = raw.trim().toLowerCase();
  return value === "draft" || value === "live" ? value : "off";
}

/** Provider-neutral alias used by callers that only care about the gate. */
export const automaticPostingMode = postingMode;

export type PostingProvider = "meta";

/**
 * Which provider a business uses. Direct Meta publishing is the only automatic
 * route after the Buffer removal (2026-11-27): a business with a Meta target uses
 * it, and a business without one fails closed.
 */
export function selectPostingProvider(input: { metaTarget: boolean }): PostingProvider | null {
  return input.metaTarget ? "meta" : null;
}
