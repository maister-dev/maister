import type { RuntimeObjectMetadata } from "./contracts";
import type { Db } from "./db";

import { and, eq } from "drizzle-orm";

import { executionRuntimeObjects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { parseRuntimeObjectWireMetadata } from "@/lib/supervisor-client";

import {
  RUNTIME_OBJECT_KINDS,
  RUNTIME_OBJECT_RETENTION_CLASSES,
  RUNTIME_OBJECT_STATES,
} from "./types";

/** Server-side transfer identity for a catalogued, host-owned object. */
export async function findAvailableRuntimeObjectSeal(
  db: Pick<Db, "select">,
  hostId: string,
  objectId: string,
) {
  const [object] = await db
    .select({
      generation: executionRuntimeObjects.generation,
      sizeBytes: executionRuntimeObjects.sizeBytes,
      sha256: executionRuntimeObjects.sha256,
    })
    .from(executionRuntimeObjects)
    .where(
      and(
        eq(executionRuntimeObjects.id, objectId),
        eq(executionRuntimeObjects.executionHostId, hostId),
        eq(executionRuntimeObjects.state, "available"),
      ),
    );

  return object;
}

export function readRuntimeObjectMetadata(
  value: unknown,
): RuntimeObjectMetadata {
  const metadata = parseRuntimeObjectWireMetadata(value);
  const kind = RUNTIME_OBJECT_KINDS.find((entry) => entry === metadata.kind);
  const state = RUNTIME_OBJECT_STATES.find((entry) => entry === metadata.state);
  const retentionClass = RUNTIME_OBJECT_RETENTION_CLASSES.find(
    (entry) => entry === metadata.retentionClass,
  );
  if (!kind || !state || !retentionClass)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The runtime object metadata uses unsupported values",
    );
  return { ...metadata, kind, state, retentionClass };
}
