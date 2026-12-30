import "server-only";

import type { Db } from "@/lib/execution-host/db";

import pino from "pino";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import {
  assertScratchRunVisibleForActor,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "workspace-media",
  level: process.env.LOG_LEVEL ?? "info",
});

export function runMediaUnavailable(): MaisterError {
  return new MaisterError("PRECONDITION", "Attachment source is unavailable", {
    details: { reason: "resource_unavailable" },
  });
}

export function authorizeRunMediaReader(
  runId: string,
  userId: string,
): (db: Db) => Promise<void> {
  return async (db) => {
    const [run] = await db
      .select({
        kind: runs.runKind,
        projectId: runs.projectId,
      })
      .from(runs)
      .where(sharedRunById(runId));

    if (!run?.projectId) throw runMediaUnavailable();
    if (run.kind === "scratch") {
      try {
        await assertScratchRunVisibleForActor(db, runId, userId);
      } catch (error) {
        if (isRunUnavailableError(error)) throw runMediaUnavailable();
        throw error;
      }
    }
    if (!(await lockProjectRepositoryReadGrant(db, run.projectId, userId))) {
      log.debug(
        { runId, reason: "repository_read_required" },
        "run-media-read-refused",
      );
      throw runMediaUnavailable();
    }
    await authorizeRunsKnowledgeDisclosure(db, { kind: "user", userId }, [
      runId,
    ]);
  };
}
