import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "@/lib/tokens/verify";

import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

export function personalHitlReader(
  actor: TokenActor,
): actor is TokenActor & { ownerUserId: string } {
  return (
    actor.publicCredential === "P" &&
    actor.tokenKind === "user" &&
    actor.projectId === null &&
    actor.boundRunId === null &&
    !actor.companyId &&
    actor.ownerUserId !== null
  );
}

export function admitCompanyHitlRun(runId: string) {
  return async ({
    db,
    actor,
  }: {
    db: Db;
    actor: TokenActor;
  }): Promise<boolean> => {
    if (!personalHitlReader(actor)) return false;
    const [run] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.id, runId),
          isNull(runs.projectId),
          isNotNull(runs.companyId),
        ),
      );

    if (!run) return false;
    try {
      await assertCompanyRunReadAccess(db, actor.ownerUserId, runId);

      return true;
    } catch (error) {
      if (
        isMaisterError(error) &&
        (error.code === "PRECONDITION" || error.code === "UNAUTHORIZED")
      )
        return false;
      throw error;
    }
  };
}
