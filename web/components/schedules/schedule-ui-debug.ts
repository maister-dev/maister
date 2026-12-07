// Dev/debug-gated structured UI diagnostics for schedule & event builders (ADR-240).
// Silent in production unless `NEXT_PUBLIC_DEBUG` (browser) or `DEBUG` (Node) is enabled;
// never logs prompts or secrets.

export function scheduleUiDebug(
  scope: string,
  event: string,
  meta?: Record<string, unknown>,
): void {
  if (
    typeof process !== "undefined" &&
    (process.env.NEXT_PUBLIC_DEBUG || process.env.DEBUG) &&
    typeof console.debug === "function"
  ) {
    // eslint-disable-next-line no-console -- DEBUG-gated client diagnostics
    console.debug(`[${scope}] ${event}`, meta ?? {});
  }
}
