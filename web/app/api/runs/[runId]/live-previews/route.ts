import { and, desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { livePreviewLeases, livePreviewProfiles } from "@/lib/db/schema";
import { authorizeLivePreviewRun, isLivePreviewAvailable, startManagedLivePreview } from "@/lib/execution-host/live-preview-leases";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { livePreviewProfileId } from "@/lib/project-config-persistence/live-preview";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type Context = { params: Promise<{ runId: string }> };
const start = z.strictObject({
  profileId: livePreviewProfileId, intentKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u),
});

export async function GET(_request: Request, { params }: Context) {
  try {
    const [{ runId }, actor] = await Promise.all([params, requireActiveSession()]);
    const db = getDb();
    const { assignmentId, ...snapshot } = await db.transaction(async (tx) => {
      const run = await authorizeLivePreviewRun(tx, runId, actor.id);
      const canOperate = await lockProjectWriteGrant(tx, run.projectId, actor.id, ["launchRun"]);
      const profiles = canOperate ? await tx.select({ id: livePreviewProfiles.id, label: livePreviewProfiles.label })
        .from(livePreviewProfiles).where(and(eq(livePreviewProfiles.projectId, run.projectId),
          isNotNull(livePreviewProfiles.approvedDigest))) : [];
      const leases = await tx.select({ id: livePreviewLeases.id, profileId: livePreviewLeases.profileId,
        state: livePreviewLeases.state, expiresAt: livePreviewLeases.expiresAt }).from(livePreviewLeases)
        .where(eq(livePreviewLeases.runId, runId)).orderBy(desc(livePreviewLeases.createdAt)).limit(20);
      return { profiles, leases, canOperate, assignmentId: run.executionAssignmentId };
    });
    return privateJson({ ...snapshot, available: await isLivePreviewAvailable(db, assignmentId) });
  } catch (error) {
    return privateErrorResponse(error, "Read Run live previews");
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    assertInteractiveLaunchOrigin(request);
    const [{ runId }, actor] = await Promise.all([params, requireActiveSession()]);
    const input = start.safeParse(await readBoundedJson(request, 4096));
    if (!input.success) return privateJson({ message: "Invalid live preview request" }, 422);
    const lease = await startManagedLivePreview(getDb(), { runId, userId: actor.id, ...input.data });
    return privateJson({ id: lease.id, state: lease.state, expiresAt: lease.expiresAt }, 201);
  } catch (error) {
    return privateErrorResponse(error, "Start Run live preview");
  }
}
