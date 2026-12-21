import "server-only";
import { z } from "zod";

import { privateJson } from "@/lib/api/private-json";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  InvalidKeysetCursorError,
  parseCursorPayload,
  signCursorPayload,
} from "@/lib/keyset-cursor";

const schema = z.strictObject({
  scope: z.string().length(64),
  anchor: z.string().max(1100),
  version: z.string().length(64),
  expiresAt: z.number().int().positive(),
});

export const snapshotRetention = 15 * 60 * 1000;
type Position = Omit<z.infer<typeof schema>, "scope">;
type Family =
  | "activity"
  | "tasks"
  | "resume"
  | "scratch"
  | "scratch-turn"
  | "scratch-page"
  | "spaces"
  | "initiatives"
  | "discussion";
const tag = (family: Family) => "external." + family + ".v1";

export function issueCursor(
  family: Family,
  scope: object,
  position: Position,
): string {
  return signCursorPayload(tag(family), {
    scope: contentDigest(scope),
    ...position,
  });
}
export function readCursor(
  family: Family,
  scope: object,
  value: string,
  now = Date.now(),
): Position | null {
  try {
    const parsed = schema.safeParse(parseCursorPayload(tag(family), value));

    if (
      !parsed.success ||
      parsed.data.scope !== contentDigest(scope) ||
      parsed.data.expiresAt <= now
    )
      return null;
    const { scope: _, ...position } = parsed.data;

    return position;
  } catch (error) {
    if (error instanceof InvalidKeysetCursorError) return null;
    throw error;
  }
}

export function resyncRequired() {
  return privateJson(
    {
      code: "CONFLICT",
      message: "Start a new authorized snapshot",
      details: { reason: "external_resync_required", pageExpired: true },
    },
    409,
  );
}
