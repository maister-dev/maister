import "server-only";

import { z } from "zod";
import { conversationRefusal } from "./http-errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  InvalidKeysetCursorError,
  parseCursorPayload,
  signCursorPayload,
} from "@/lib/keyset-cursor";

const previewLifetimeMs = 5 * 60_000;
const clockSkewLeewayMs = 5_000;

const proofBody = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  expiresAt: z.iso.datetime({ precision: 3 }),
});

/** Authenticate only the reviewed digest and expiration. No identity or private text crosses the wire. */
export function signPreviewProof(
  proofNamespace: string,
  binding: unknown,
  now = Date.now(),
) {
  const body = {
    digest: contentDigest(binding),
    expiresAt: new Date(now + previewLifetimeMs).toISOString(),
  };

  return { ...body, proof: signCursorPayload(proofNamespace, body) };
}

/** New submissions only. A lost-response replay is checked against its stored receipt first. */
export function verifyPreviewProof(
  proofNamespace: string,
  proof: string,
  binding: unknown,
  now = Date.now(),
): string {
  try {
    const body = proofBody.safeParse(parseCursorPayload(proofNamespace, proof));

    if (
      !body.success ||
      body.data.digest !== contentDigest(binding) ||
      signCursorPayload(proofNamespace, body.data) !== proof
    )
      throw conversationRefusal("preview_mismatch");
    const expires = Date.parse(body.data.expiresAt);

    if (now >= expires || expires - now > previewLifetimeMs + clockSkewLeewayMs)
      throw conversationRefusal("preview_expired");

    return body.data.digest;
  } catch (error) {
    if (error instanceof InvalidKeysetCursorError)
      throw conversationRefusal("preview_mismatch");
    throw error;
  }
}
