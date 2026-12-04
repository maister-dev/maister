import "server-only";

import type { ExecutionRuntimeObject } from "@/lib/db/schema";
import type { Db } from "./db";

import { and, eq } from "drizzle-orm";

import { mediaPublications, mediaSharedLocations } from "@/lib/db/schema";
import { FILESYSTEM_MEDIA_PROFILE } from "../../../runtime/media-storage-profile";

export function filesystemReplicaFault(state: "missing" | "corrupt") {
  return {
    replica: FILESYSTEM_MEDIA_PROFILE,
    reason: state === "missing" ? "runtime_object_missing" : "runtime_object_integrity_mismatch",
  };
}

export async function hasVerifiedSharedPrimary(db: Db, object: ExecutionRuntimeObject): Promise<boolean> {
  if (object.sizeBytes === null || !object.sha256) return false;
  const [location] = await db.select({ id: mediaPublications.id }).from(mediaPublications)
    .innerJoin(mediaSharedLocations, and(eq(mediaSharedLocations.livePublicationId, mediaPublications.id),
      eq(mediaSharedLocations.profileId, mediaPublications.storageProfile), eq(mediaSharedLocations.state, "available")))
    .where(and(eq(mediaPublications.runId, object.runId), eq(mediaPublications.objectId, object.id),
      eq(mediaPublications.generation, object.generation), eq(mediaPublications.state, "available"),
      eq(mediaSharedLocations.objectId, object.id), eq(mediaSharedLocations.generation, object.generation),
      eq(mediaSharedLocations.sha256, object.sha256), eq(mediaSharedLocations.sizeBytes, Number(object.sizeBytes))))
    .limit(1);
  return location !== undefined;
}
