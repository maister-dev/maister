import "server-only";

import type { RuntimeObjectWithRun } from "@/lib/execution-host/runtime-objects";

import { WORKSPACE_CAPTURE_OBJECT_NAME, WORKSPACE_MEDIA_OBJECT_NAME } from "../../../runtime/workspace-change-preview";
import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";

import { requireProjectAction } from "@/lib/authz";
import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getDb } from "@/lib/db/client";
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

async function authorizeCapturedObject(loaded: RuntimeObjectWithRun, userId: string): Promise<void> {
  try {
    await getDb().transaction(authorizeRunMediaReader(loaded.object.runId, userId));
  } catch (error) {
    if (isRunKnowledgeUnavailable(error) ||
        (isMaisterError(error) && error.details?.reason === "resource_unavailable"))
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
