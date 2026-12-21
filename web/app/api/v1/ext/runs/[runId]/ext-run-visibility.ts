import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "@/lib/tokens/verify";

import { NextResponse } from "next/server";

import { isMaisterError } from "@/lib/errors";
import {
  assertScratchRunVisibleForActor,
  authorizeProjectScratchRun,
  unavailableScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { runProjectResolver } from "@/lib/tokens/run-project";
import { actorUserIdForToken } from "@/lib/tokens/verify";

export function extResourceNotFoundResponse(): NextResponse {
  return NextResponse.json(
    { code: "NOT_FOUND", message: "resource not found" },
    { status: 404 },
  );
}

export function extRunUnavailableTo404(error: unknown): NextResponse | null {
  if (isMaisterError(error) && isRunUnavailableError(error)) {
    return extResourceNotFoundResponse();
  }

  return null;
}

export async function assertTokenControl(
  db: Db,
  runId: string,
  actor: TokenActor,
) {
  const owner = actorUserIdForToken(actor);
  const current = await authorizeProjectScratchRun(
    db,
    runId,
    owner,
    "operateScratchRun",
    {
      allowMissingScratchRowForNonScratch: true,
    },
  );

  if (
    current.runKind === "scratch" &&
    (!owner || owner !== current.createdByUserId || !current.access)
  )
    throw unavailableScratchRun();
}

export function visibleRunProjectResolver(runId: string) {
  const resolveBase = runProjectResolver(runId);

  return async (ctx: { actor: TokenActor; db: Db }): Promise<string | null> => {
    const projectId = await resolveBase({ db: ctx.db });

    if (!projectId) return null;

    try {
      await assertScratchRunVisibleForActor(
        ctx.db,
        runId,
        actorUserIdForToken(ctx.actor),
      );
    } catch (error) {
      if (isRunUnavailableError(error)) return null;
      throw error;
    }

    return projectId;
  };
}
