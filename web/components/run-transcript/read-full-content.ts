export async function readFullTranscriptContent(
  fullContentHref: string,
  signal: AbortSignal,
  onRetry?: (attempt: number) => void,
): Promise<string> {
  const href = new URL(fullContentHref, window.location.href);

  if (href.origin !== window.location.origin)
    throw new TypeError("Full content must be same-origin");

  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    let response: Response;

    try {
      response = await fetch(href, {
        signal,
        credentials: "same-origin",
        mode: "same-origin",
      });
      if (response.ok) return await response.text();
    } catch (cause) {
      if (signal.aborted || attempt >= 2) throw cause;
      onRetry?.(attempt + 1);
      continue;
    }
    if (response.status < 500 || attempt >= 2)
      throw new TypeError(`Full content request failed (${response.status})`);
    onRetry?.(attempt + 1);
  }
}
