import "server-only";

import type { LivePreviewProfile } from "../../../runtime/live-preview-profile";
import type { Db } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { isLivePreviewProfile } from "../../../runtime/live-preview-profile";
import { livePreviewProfiles } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

export const livePreviewProfileId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/u);
export const livePreviewProfileDraft = z.strictObject({
  id: livePreviewProfileId,
  label: z.string().trim().min(1).max(128),
  declaration: z.custom<LivePreviewProfile>(isLivePreviewProfile),
});

async function authorize(tx: Db, projectId: string, userId: string) {
  if (!await lockProjectWriteGrant(tx, projectId, userId, ["editSettings"]))
    throw new MaisterError("UNAUTHORIZED", "Only project maintainers can review a preview profile");
}

export async function saveLivePreviewProfile(db: Db, projectId: string, userId: string, draft: z.infer<typeof livePreviewProfileDraft>) {
  const digest = contentDigest(draft);
  return db.transaction(async (tx) => {
    await authorize(tx, projectId, userId);
    const [previous] = await tx.select().from(livePreviewProfiles).where(and(
      eq(livePreviewProfiles.projectId, projectId), eq(livePreviewProfiles.id, draft.id),
    )).for("update");
    if (!previous) {
      const [record] = await tx.insert(livePreviewProfiles).values({ ...draft, projectId, digest }).returning();
      return record;
    }
    if (previous.digest === digest) return previous;
    const [record] = await tx.update(livePreviewProfiles).set({
      label: draft.label, declaration: draft.declaration, digest, approvedDigest: null,
      approvedAt: null, approvedBy: null, updatedAt: new Date(),
    }).where(and(eq(livePreviewProfiles.projectId, projectId), eq(livePreviewProfiles.id, draft.id))).returning();
    return record;
  });
}

export async function approveLivePreviewProfile(db: Db, projectId: string, userId: string, id: string, digest: string) {
  return db.transaction(async (tx) => {
    await authorize(tx, projectId, userId);
    const [record] = await tx.update(livePreviewProfiles).set({
      approvedDigest: digest, approvedBy: userId, approvedAt: new Date(),
    }).where(and(eq(livePreviewProfiles.projectId, projectId), eq(livePreviewProfiles.id, id),
      eq(livePreviewProfiles.digest, digest))).returning();
    if (!record) throw new MaisterError("CONFLICT", "The preview profile changed before review");
    return record;
  });
}
