import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "./db";

import { and, eq, ne } from "drizzle-orm";

import { readRetainedIsolationDemand } from "./operation-demand";

import { executionCommands, executionIsolationBindings } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { requiresIsolation } from "@/lib/execution-isolation/policy-helpers";

export function isolationCreateUnavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "This session requires a verified isolation owner",
    { details: { reason: "isolation_unavailable" } },
  );
}

export type ProtectedSessionSlot = Readonly<{
  runId: string;
  sessionName: string;
  electedCommandId?: string;
}>;

type ProtectedSessionPredecessor = Readonly<{
  command: ExecutionCommand;
  hostKey: string;
  storeId: string;
  state: (typeof executionIsolationBindings.$inferSelect)["state"];
  claimToken: string | null;
  nextRetryAt: Date | null;
  retryDeadlineAt: Date;
}>;

/** A logical slot can be occupied across releases or manager restarts. */
export async function readProtectedSessionPredecessor(
  db: Db,
  slot: ProtectedSessionSlot,
): Promise<ProtectedSessionPredecessor | undefined> {
  const [binding] = await db
    .select({
      command: executionCommands,
      hostKey: executionIsolationBindings.hostKey,
      storeId: executionIsolationBindings.hostStoreId,
      state: executionIsolationBindings.state,
      claimToken: executionIsolationBindings.claimToken,
      nextRetryAt: executionIsolationBindings.nextRetryAt,
      retryDeadlineAt: executionIsolationBindings.retryDeadlineAt,
    })
    .from(executionIsolationBindings)
    .innerJoin(
      executionCommands,
      eq(executionCommands.id, executionIsolationBindings.commandId),
    )
    .where(
      and(
        eq(executionIsolationBindings.ownerKind, "acp_session"),
        eq(executionIsolationBindings.runId, slot.runId),
        eq(executionIsolationBindings.sessionName, slot.sessionName),
        ne(executionIsolationBindings.state, "retired"),
        slot.electedCommandId
          ? ne(executionCommands.id, slot.electedCommandId)
          : undefined,
      ),
    )
    .orderBy(executionCommands.createdAt, executionCommands.id)
    .limit(1);

  return binding;
}

/** The immediate (unowned) path cannot retain a protected request for recovery. */
export async function assertUnownedCreateAllowed(
  db: Db,
  runId: string,
  payload: object,
): Promise<void> {
  if ("isolationIntent" in payload || "isolationBinding" in payload)
    isolationCreateUnavailable();
  const { isolation } = await readRetainedIsolationDemand(db, runId);

  if (requiresIsolation(isolation)) isolationCreateUnavailable();
}
