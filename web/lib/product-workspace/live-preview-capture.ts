import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { MaisterError } from "@/lib/errors";

const provenance = z.strictObject({
  kind: z.literal("live_preview_frame"),
  leaseId: z.guid(),
  sessionId: z.guid(),
  frameId: z.guid(),
  viewport: z.strictObject({
    width: z.number().int().min(320).max(1440),
    height: z.number().int().min(320).max(1000),
  }),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
const claims = z.strictObject({
  version: z.literal(1),
  runId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  expiresAt: z.number().int().positive(),
  capture: provenance,
});
export type LivePreviewCapture = z.infer<typeof provenance>;
export { provenance as livePreviewCaptureSchema };

function sign(encoded: string): Buffer {
  const key = process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY;
  if (!key || !/^[A-Za-z0-9_-]{43,128}$/u.test(key))
    throw new MaisterError("CONFIG", "Live preview capture signing is unavailable");
  return createHmac("sha256", key).update("maister.live-preview-capture.v1\0").update(encoded).digest();
}

export function issueLivePreviewCapture(input: {
  runId: string;
  userId: string;
  capture: LivePreviewCapture;
}): string {
  const body = claims.parse({ ...input, version: 1, expiresAt: Date.now() + 60 * 60_000 });
  const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
  return encoded + "." + sign(encoded).toString("base64url");
}

export function verifyLivePreviewCapture(token: string, input: {
  runId: string;
  userId: string;
  bytes: Uint8Array;
  mimeType: string;
}): LivePreviewCapture {
  const refuse = () => new MaisterError("PRECONDITION", "The live preview screenshot receipt is invalid or expired");
  if (!/^[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]{43}$/u.test(token)) throw refuse();
  const [encoded, signature] = token.split(".");
  const supplied = Buffer.from(signature, "base64url");
  const expected = sign(encoded);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw refuse();
  const selected = claims.safeParse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
  if (!selected.success || selected.data.runId !== input.runId || selected.data.userId !== input.userId ||
      selected.data.expiresAt <= Date.now() || input.mimeType !== "image/png" ||
      createHash("sha256").update(input.bytes).digest("hex") !== selected.data.capture.sha256)
    throw refuse();
  return selected.data.capture;
}
