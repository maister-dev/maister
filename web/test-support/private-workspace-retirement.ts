import type { Db } from "@/lib/execution-host/db";
import type { ExecutionCommand } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import { executionCommands } from "@/lib/db/schema";

export async function completeCommand(db: Db, command: ExecutionCommand) {
  if (command.state === "succeeded") return command;
  const identity = {
    ...command.payload,
    handle: command.targetSessionId,
  };
  const evidence = { ...identity, dispositionId: command.id, empty: true };
  const result =
    command.kind === "workspace.preserve"
      ? { ...evidence, proof: workspaceEvidenceDigest(evidence) }
      : { ...identity, removed: true, gitRegistration: "never_registered" };
  const [terminal] = await db
    .update(executionCommands)
    .set({
      state: "succeeded",
      completedAt: new Date(),
      result: {
        ...result,
        eventId: randomUUID(),
        outcomeSha256: "a".repeat(64),
      },
    })
    .where(eq(executionCommands.id, command.id))
    .returning();

  return terminal;
}
