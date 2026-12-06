// Dev/debug-gated structured UI diagnostics for schedule & event builders (ADR-239).
// Silent in production unless `DEBUG` is enabled; never logs prompts or secrets.

export function scheduleUiDebug(
  scope: string,
  event: string,
  meta?: Record<string, unknown>,
): void {
  if (
    typeof process !== "undefined" &&
    process.env.DEBUG &&
    typeof console.debug === "function"
  ) {
    // eslint-disable-next-line no-console -- DEBUG-gated client diagnostics
    console.debug(`[${scope}] ${event}`, meta ?? {});
  }
}
