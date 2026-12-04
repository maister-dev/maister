import "server-only";

import type { RecordingMediaType } from "../../../runtime/recording-media";

import { objectDigest, objectEtag } from "../../../runtime/object-integrity";

type Interval = { start: number; end: number };

export function recordingRange(value: string, total: number): Interval | null {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value);
  if (!match || total <= 0 || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return Number.isSafeInteger(suffix) && suffix > 0
      ? { start: Math.max(0, total - suffix), end: total - 1 }
      : null;
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : total - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start && start < total
    ? { start, end: Math.min(end, total - 1) } : null;
}

export function recordingRepresentation(
  request: Request, bytes: Uint8Array, type: RecordingMediaType, seal: { generation: number; sha256: string },
): Response {
  const etag = objectEtag(seal.generation, seal.sha256);
  const headers = new Headers({
    "Content-Type": type,
    "Content-Disposition": "inline",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    Vary: "Cookie, Authorization",
    ETag: etag,
    "Repr-Digest": objectDigest(seal.sha256),
    "Accept-Ranges": "bytes",
  });
  const range = request.headers.get("range");
  const ifRange = request.headers.get("if-range");
  if (range && (!ifRange || ifRange === etag)) {
    const interval = recordingRange(range, bytes.length);
    if (!interval) {
      headers.set("Content-Range", `bytes */${bytes.length}`);
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = interval;
    const content = new Uint8Array(bytes.subarray(start, end + 1));
    headers.set("Content-Length", String(content.length));
    headers.set("Content-Range", `bytes ${start}-${end}/${bytes.length}`);
    return new Response(content, { status: 206, headers });
  }
  headers.set("Content-Length", String(bytes.length));
  headers.set("Content-Digest", objectDigest(seal.sha256));
  return new Response(new Uint8Array(bytes), { headers });
}
