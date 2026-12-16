import "server-only";

import type { Db } from "./db";
import type { RuntimeObjectWithRun } from "@/lib/execution-host/runtime-objects";

import { and, eq, inArray, or } from "drizzle-orm";

import { WORKSPACE_CAPTURE_OBJECT_NAME, WORKSPACE_MEDIA_OBJECT_NAME } from "../../../runtime/workspace-change-preview";
import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";

import { requireProjectAction } from "@/lib/authz";
import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getDb } from "@/lib/db/client";
import { mediaPublications, scratchAttachments, scratchTurnInputCaptures, scratchTurnInputItems } from "@/lib/db/schema";
import { assertRunKnowledgeDisclosure, isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/authorization";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

function runtimeObjectNotFound(): MaisterError {
  return new MaisterError("PRECONDITION", "runtime object was not found", {
    details: { reason: "runtime_object_not_found" },
  });
}

function assertNativeObjectVisibility(loaded: RuntimeObjectWithRun): void {
  if (loaded.runKind === "librarian" || loaded.runKind === "space_librarian") {
    throw runtimeObjectNotFound();
  }
  if (loaded.object.logicalName === WORKSPACE_MEDIA_OBJECT_NAME || loaded.object.logicalName === STRUCTURED_ASK_UPLOAD_OBJECT_NAME) throw runtimeObjectNotFound();
}

/** All project windows recheck the grant. A host seal alone cannot publish a capture. */
export function authorizeProjectObjectRead(
  { object }: RuntimeObjectWithRun,
  userId: string,
): (tx: Db) => Promise<void> {
  const authorize = authorizeRunMediaReader(object.runId, userId);
  return async (tx) => {
    await authorize(tx);
    if (object.logicalName !== WORKSPACE_CAPTURE_OBJECT_NAME || object.kind !== "diagnostic") return;
    if (!object.sha256 || object.sizeBytes === null) throw runtimeObjectNotFound();
    const [published] = await tx.select({ id: mediaPublications.id }).from(mediaPublications)
      .where(and(
        eq(mediaPublications.runId, object.runId),
        eq(mediaPublications.reservedObjectId, object.id),
        inArray(mediaPublications.sourceKind, ["workspace_capture", "named_output"]),
        eq(mediaPublications.state, "available"),
        eq(mediaPublications.generation, object.generation),
        eq(mediaPublications.sha256, object.sha256),
        eq(mediaPublications.sizeBytes, object.sizeBytes),
      ));
    if (!published) throw runtimeObjectNotFound();
  };
}

const PROVISIONAL_CAPTURE_STATES = [
  "staged",
  "publishing",
  "abandoned",
] as const;

async function assertNotProvisionalScratchObject(
  loaded: RuntimeObjectWithRun,
): Promise<void> {
  if (loaded.runKind !== "scratch") return;

  const db = getDb();
  const [committed] = await db
    .select({ id: scratchAttachments.id })
    .from(scratchAttachments)
    .where(
      and(
        eq(scratchAttachments.runId, loaded.object.runId),
        or(
          eq(scratchAttachments.runtimeObjectId, loaded.object.id),
          and(
            eq(scratchAttachments.kind, "uploaded_file"),
            eq(scratchAttachments.value, loaded.object.id),
          ),
        ),
      ),
    )
    .limit(1);

  if (committed) return;

  if (loaded.object.logicalName.startsWith("scratch-upload/")) {
    throw runtimeObjectNotFound();
  }

  const [provisionalItem] = await db
    .select({
      state: scratchTurnInputCaptures.state,
      turnScopeKey: scratchTurnInputCaptures.turnScopeKey,
    })
    .from(scratchTurnInputItems)
    .innerJoin(
      scratchTurnInputCaptures,
      eq(scratchTurnInputItems.captureId, scratchTurnInputCaptures.id),
    )
    .where(
      and(
        eq(scratchTurnInputItems.runId, loaded.object.runId),
        eq(scratchTurnInputItems.runtimeObjectId, loaded.object.id),
      ),
    )
    .limit(1);

  if (
    provisionalItem &&
    ((PROVISIONAL_CAPTURE_STATES as readonly string[]).includes(
      provisionalItem.state,
    ) ||
      provisionalItem.turnScopeKey.startsWith("rebind-ask:"))
  ) {
    throw runtimeObjectNotFound();
  }
}

async function authorizeCapturedObject(
  loaded: RuntimeObjectWithRun,
  userId: string,
): Promise<void> {
  try {
    await getDb().transaction(authorizeProjectObjectRead(loaded, userId));
  } catch (error) {
    if (
      isRunKnowledgeUnavailable(error) ||
      (isMaisterError(error) &&
        error.details?.reason === "resource_unavailable")
    )
      throw runtimeObjectNotFound();
    throw error;
  }
}

export async function authorizeRuntimeObjectActor(
  loaded: RuntimeObjectWithRun,
  userId: string,
): Promise<void> {
  assertNativeObjectVisibility(loaded);
  if (loaded.object.logicalName === WORKSPACE_CAPTURE_OBJECT_NAME)
    return authorizeCapturedObject(loaded, userId);
  await assertNotProvisionalScratchObject(loaded);

  if (loaded.companyId) {
    try {
      await assertCompanyRunReadAccess(getDb(), userId, loaded.object.runId);
    } catch (error) {
      if (
        error instanceof MaisterError &&
        error.details?.reason === "run_unavailable"
      ) {
        throw new MaisterError("PRECONDITION", "runtime object was not found", {
          details: { reason: "runtime_object_not_found" },
        });
      }
      throw error;
    }

    return;
  }
  if (loaded.projectId) {
    if (loaded.runKind === "scratch") {
      await authorizeProjectScratchRun(
        getDb(),
        loaded.object.runId,
        userId,
        "readBoard",
      );
    } else {
      await requireProjectAction(loaded.projectId, "readBoard");
    }
    await assertRunKnowledgeDisclosure(
      getDb(),
      { kind: "user", userId },
      loaded.object.runId,
    );

    return;
  }
  if (!loaded.localPackageId) {
    throw new MaisterError("PRECONDITION", "runtime object was not found", {
      details: { reason: "runtime_object_not_found" },
    });
  }

  try {
    await assertLocalPackageAssistantActor(loaded, userId, {
      requireLock: false,
    });
    await assertRunKnowledgeDisclosure(
      getDb(),
      { kind: "user", userId },
      loaded.object.runId,
    );
  } catch (error) {
    if (!(error instanceof MaisterError) || error.code !== "UNAUTHORIZED") {
      throw error;
    }
    throw new MaisterError("PRECONDITION", "runtime object was not found", {
      details: { reason: "runtime_object_not_found" },
    });
  }
}

/** Repository-derived bytes require a content grant in addition to metadata access. */
export async function authorizeRuntimeObjectContentActor(
  loaded: RuntimeObjectWithRun,
  userId: string,
): Promise<void> {
  assertNativeObjectVisibility(loaded);
  if (loaded.object.logicalName === WORKSPACE_CAPTURE_OBJECT_NAME)
    return authorizeCapturedObject(loaded, userId);
  await assertNotProvisionalScratchObject(loaded);

  if (loaded.projectId) {
    if (loaded.runKind === "scratch") {
      await authorizeProjectScratchRun(
        getDb(),
        loaded.object.runId,
        userId,
        "readRepoFiles",
      );
    } else {
      await requireProjectAction(loaded.projectId, "readRepoFiles");
    }
    await assertRunKnowledgeDisclosure(
      getDb(),
      { kind: "user", userId },
      loaded.object.runId,
    );

    return;
  }
  await authorizeRuntimeObjectActor(loaded, userId);
}
