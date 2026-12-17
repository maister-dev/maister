import "server-only";

import type { ProbeTargetInput } from "./probe-service";

import { eq } from "drizzle-orm";
import pino from "pino";
import { getDb } from "@/lib/db/client";
import { projectHostOperations as ops } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { transportForSelectedHostId } from "@/lib/execution-host/default-transport";
import {
  reserveMcpProbe,
  activeMcpProbe,
} from "@/lib/execution-host/project-mcp-authority";
import { projectMcpPlacement } from "@/lib/execution-host/project-mcp-placement";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { probeAndCache } from "./probe-service";

const log = pino({ name: "project-mcp-probe" });

export async function probeProjectMcp(
  projectId: string,
  userId: string,
  input: ProbeTargetInput,
): ReturnType<typeof probeAndCache> {
  const db = getDb();
  const target = await db.transaction(async (tx) => {
    const selected = await projectMcpPlacement(tx, projectId);
    if (!selected) return null;
    const { hostId, runnerId } = selected;
    if (!runnerId) return { hostId };
    return {
      hostId,
      id: await reserveMcpProbe(tx, projectId, userId, hostId, input),
    };
  });
  if (!target) return probeAndCache(projectId, input, db);
  if (!target.id) {
    const direct = await transportForSelectedHostId(db, target.hostId);
    return probeAndCache(projectId, input, db, (req) => direct.probeMcp(req));
  }
  const id = target.id;
  await reconcileProjectOperation(db, id);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(ops)
      .where(eq(ops.id, id))
      .for("share");
    if (
      !row ||
      row.actorUserId !== userId ||
      row.projectId !== projectId ||
      row.executionHostId !== target.hostId ||
      !(
        row.state === "succeeded" ||
        (row.state === "failed" && row.errorReason === "mcp_probe_failed")
      )
    )
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The original execution host has not confirmed this MCP probe",
        { details: { reason: "effect_unconfirmed", operationId: id } },
      );
    const { command } = await activeMcpProbe(tx, row);
    log.info(
      {
        operationId: id,
        projectId,
        hostId: target.hostId,
        transport: command.transport,
        state: row.state,
      },
      "MCP probe receipt confirmed",
    );
    return row.state === "succeeded"
      ? { ok: true }
      : { ok: false, reason: "mcp_probe_failed" };
  });
}
