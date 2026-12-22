import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ProbeTargetInput } from "./probe-service";

import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { getDb } from "@/lib/db/client";
import { projectHostOperations as ops } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { transportForSelectedHostId } from "@/lib/execution-host/default-transport";
import {
  reserveMcpProbe,
  assertProjectMcpProbeSupported,
  activeMcpProbe,
} from "@/lib/execution-host/project-mcp-authority";
import { projectMcpPlacement, projectProbeSettings } from "@/lib/execution-host/project-mcp-placement";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { probeAndCache, resolveProbeTarget } from "./probe-service";
import { mcpAdminForProject } from "./readiness-host";

const log = pino({ name: "project-mcp-probe" });

async function assertDirectProbeSupported(db: Db, projectId: string): Promise<void> {
  const { runnerId } = await projectProbeSettings(db, projectId);
  await assertProjectMcpProbeSupported(db, projectId, runnerId);
}

export async function probeProjectMcp(
  projectId: string,
  userId: string,
  input: ProbeTargetInput,
): ReturnType<typeof probeAndCache> {
  const db = getDb();
  const target = await db.transaction(async (tx) => {
    const selected = await projectMcpPlacement(tx, projectId);
    if (!selected?.runnerId) {
      await assertDirectProbeSupported(tx, projectId);
      return selected && { hostId: selected.hostId };
    }
    const { hostId } = selected;
    return {
      hostId,
      id: await reserveMcpProbe(tx, projectId, userId, hostId, input),
    };
  });
  if (!target?.id) {
    const selectedDirect = target && await transportForSelectedHostId(db, target.hostId);
    return probeAndCache(projectId, input, db, async (req) => {
      const direct = selectedDirect ?? await mcpAdminForProject(projectId);
      await db.transaction((tx) => assertDirectProbeSupported(tx, projectId));
      return direct.probeMcp(req);
    });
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
    const ok = row.state === "succeeded";
    const resolved = await resolveProbeTarget(projectId, input, tx).catch(
      () => null,
    );
    // Persist project/package probe cache on capability_records (never secrets
    // and never mutating global platform_mcp_servers from a per-project host).
    if (resolved?.cache.kind === "capability") {
      const cached = JSON.stringify({
        status: ok ? "Ok" : "Failed",
        at: (row.appliedAt ?? new Date()).toISOString(),
        reason: ok ? null : "mcp_probe_failed",
      });
      await tx.execute(sql`
        UPDATE capability_records
        SET material = jsonb_set(coalesce(material, '{}'::jsonb), '{lastProbe}', ${cached}::jsonb),
            updated_at = now()
        WHERE id = ${resolved.cache.id} AND project_id = ${projectId}
      `);
    }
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
    return ok ? { ok: true } : { ok: false, reason: "mcp_probe_failed" };
  });
}
