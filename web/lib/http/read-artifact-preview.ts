import {
  ARTIFACT_PREVIEW_MAX_BYTES,
  ARTIFACT_PREVIEW_TRUNCATED_HEADER,
} from "@/lib/http/artifact-preview";

export type ArtifactPreview =
  | {
      state:
        | "loading"
        | "restricted"
        | "missing"
        | "gone"
        | "integrity"
        | "unavailable";
    }
  | { state: "ready"; text: string; clipped: boolean };

// Reads the bounded `?view=preview` representation of a run artifact payload.
// The body is read no further than the preview cap even when a host ignores it.
export async function readArtifactPreview(
  payloadUrl: string,
  signal: AbortSignal,
): Promise<ArtifactPreview> {
  const response = await fetch(`${payloadUrl}?view=preview`, {
    signal,
    cache: "no-store",
  });

  if (response.status === 401 || response.status === 403)
    return { state: "restricted" };
  if (response.status === 404) return { state: "missing" };
  if (response.status === 410) return { state: "gone" };
  if (response.status === 422) return { state: "integrity" };
  if (!response.ok || !response.body) return { state: "unavailable" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const clipped =
    response.headers.get(ARTIFACT_PREVIEW_TRUNCATED_HEADER) === "true";
  let remaining = ARTIFACT_PREVIEW_MAX_BYTES;

  try {
    for (;;) {
      const next = await reader.read();

      if (next.done)
        return {
          state: "ready",
          text: clipped ? text : text + decoder.decode(),
          clipped,
        };
      text += decoder.decode(next.value.subarray(0, remaining), {
        stream: true,
      });
      remaining -= next.value.byteLength;
      if (remaining < 0) {
        await reader.cancel();

        return { state: "ready", text, clipped: true };
      }
    }
  } finally {
    reader.releaseLock();
  }
}
