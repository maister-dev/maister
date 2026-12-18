import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ScratchCheckpointBranch } from "./branch-history";
import type { ScratchLaunchInput, ScratchUploadedFileInput } from "./types";
import type { ScratchVisibility } from "./visibility-contract";

import { and, desc, eq, sql } from "drizzle-orm";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { runs, scratchRuns, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { scratchBranchRequestDigest } from "./branch-request";
import {
  assertScratchLaunchIdempotencyKeys,
  compareScratchLaunchReplay,
  computeLegacyLaunchKeyDigest,
  computeScratchLaunchRequestDigest,
} from "./canonical-input";

type LaunchIdentity = Readonly<{
  launchKey: string | undefined;
  launchRequestId: string | undefined;
  launchDigest: string | null;
  launchRequestDigest: string | null;
  legacyLaunchDigests: readonly string[];
  requiresDisclosureCheck: boolean;
}>;

export function scratchLaunchIdentity(
  body: ScratchLaunchInput,
  effectiveVisibility: ScratchVisibility,
  uploadedFiles: readonly ScratchUploadedFileInput[],
  branchSource: ScratchCheckpointBranch | undefined,
): LaunchIdentity {
  const launchKey = body.launchKey?.toLowerCase();
  const launchRequestId = body.requestId;

  assertScratchLaunchIdempotencyKeys({ launchKey, requestId: launchRequestId });

  if (branchSource && !launchKey)
    throw new MaisterError("CONFIG", "Branch launch requires a request ID");

  if (body.productSource && !launchKey)
    throw new MaisterError("CONFIG", "Product source requires a launch intent");

  const { visibility: requestedVisibility, ...originalBody } = body;
  const canonicalLaunchDigest =
    !branchSource && (launchKey || launchRequestId)
      ? computeScratchLaunchRequestDigest({
          body,
          effectiveVisibility,
          uploadedFiles,
        })
      : null;
  const legacyLaunchDigests =
    !branchSource && launchKey
      ? [
          computeLegacyLaunchKeyDigest({
            body: { ...originalBody, visibility: effectiveVisibility },
            uploadedFiles,
          }),
          ...(requestedVisibility !== "private"
            ? [
                computeLegacyLaunchKeyDigest({
                  body: originalBody,
                  uploadedFiles,
                }),
              ]
            : []),
        ]
      : [];
  const launchDigest = branchSource
    ? scratchBranchRequestDigest({
        runId: branchSource.sourceRunId,
        messageId: branchSource.sourceMessageId,
        attachmentIds: branchSource.attachmentIds,
        content: body.prompt,
      })
    : launchKey
      ? canonicalLaunchDigest
      : null;
  const launchRequestDigest = launchRequestId ? canonicalLaunchDigest : null;

  return {
    launchKey,
    launchRequestId,
    launchDigest,
    launchRequestDigest,
    legacyLaunchDigests,
    requiresDisclosureCheck: Boolean(body.productSource || branchSource),
  };
}

// Read the same actor-scoped receipt before preparation and under the admission lock.
export async function findScratchLaunchReplay(
  tx: Db,
  projectId: string,
  userId: string,
  identity: LaunchIdentity,
) {
  const { launchKey, launchRequestId, launchDigest, launchRequestDigest, legacyLaunchDigests } = identity;
  const key = launchRequestId || launchKey;
  if (!key) return null;
  const keyKind = launchRequestId ? "request_id" : "launch_key";
  const [receipt] = await tx
    .select({
      runId: scratchRuns.runId,
      name: scratchRuns.name,
      dialogStatus: scratchRuns.dialogStatus,
      runStatus: runs.status,
      digest: launchRequestId
        ? scratchRuns.launchRequestDigest
        : scratchRuns.launchDigest,
      branch: workspaces.branch,
      baseBranch: scratchRuns.baseBranch,
      baseCommit: scratchRuns.baseCommit,
      targetBranch: scratchRuns.targetBranch,
      workMode: scratchRuns.workMode,
      reasoningEffort: scratchRuns.reasoningEffort,
      planMode: scratchRuns.planMode,
      visibility: scratchRuns.visibility,
    })
    .from(scratchRuns)
    .innerJoin(runs, eq(runs.id, scratchRuns.runId))
    .leftJoin(workspaces, eq(workspaces.runId, scratchRuns.runId))
    .where(
      and(
        launchRequestId
          ? eq(scratchRuns.launchRequestId, launchRequestId)
          : sql`lower(${scratchRuns.launchKey}) = ${key.toLowerCase()}`,
        eq(scratchRuns.projectId, projectId),
        eq(scratchRuns.createdByUserId, userId),
      ),
    )
    .orderBy(desc(workspaces.createdAt))
    .limit(1);

  if (!receipt) return null;

  const matchKind = compareScratchLaunchReplay({
    keyKind,
    storedDigest: receipt.digest,
    incomingDigest:
      (launchRequestId ? launchRequestDigest : launchDigest) ?? "",
    legacyDigests: keyKind === "launch_key" ? legacyLaunchDigests : undefined,
  });

  if (identity.requiresDisclosureCheck)
    await authorizeRunsKnowledgeDisclosure(
      tx,
      { kind: "user", userId: userId },
      [receipt.runId],
    );
  return { receipt, keyKind, matchKind } as const;
}
