import "server-only";

import type { SelectedExecutionEndpoint } from "./selected-endpoint";
import type { Db } from "./db";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { executionAssignments, executionHosts, livePreviewLeases, livePreviewProfiles, runs, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectRepositoryReadGrant, lockProjectWriteGrant } from "@/lib/project-action-authority";
import {
  closeHostLivePreviewSocket,
  openHostLivePreviewSocket,
  readHostLivePreviewCapability,
  readHostLivePreviewLogs,
  readHostLivePreviewSocket,
  requestHostLivePreview,
  startHostLivePreview,
  stopHostLivePreview,
  withPinnedSupervisorEndpoint,
  writeHostLivePreviewSocket,
} from "@/lib/supervisor-client";

import { configuredExecutionEndpointForHost } from "./selected-endpoint";

const log = pino({ name: "live-preview-leases", level: process.env.LOG_LEVEL ?? "info" });
const CAPACITY = 4;
const ACTIVE_STATES = ["starting", "ready", "stopping"] as const;
const PREVIEW_STATES = ["Running", "NeedsInput", "NeedsInputIdle", "Review"];
export type ManagedLivePreview = typeof livePreviewLeases.$inferSelect;

function unavailable(message = "Live preview is unavailable"): never {
  throw new MaisterError("PRECONDITION", message, { details: { reason: "resource_unavailable" } });
}

export async function authorizeLivePreviewRun(tx: Db, runId: string, userId: string) {
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
  if (!run?.projectId || (run.runKind === "scratch" && run.createdByUserId !== userId)) return unavailable();
  if (!await lockProjectRepositoryReadGrant(tx, run.projectId, userId)) {
    log.debug({ runId, reason: "repository_read_required" }, "live-preview-access-refused");
    return unavailable();
  }
  await assertRunKnowledgeDisclosure(tx, { kind: "user", userId }, runId);
  return { ...run, projectId: run.projectId };
}

async function hostEndpoint(db: Db, hostId: string): Promise<SelectedExecutionEndpoint> {
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
  const endpoint = host && configuredExecutionEndpointForHost(host.hostKey);
  if (!endpoint) return unavailable("Live preview supervisor is no longer configured");
  return endpoint;
}

export async function isLivePreviewAvailable(db: Db, assignmentId: string | null): Promise<boolean> {
  if (!assignmentId || !process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY ||
      (!process.env.MAISTER_LIVE_PREVIEW_BROWSER_ENDPOINT && process.env.MAISTER_LIVE_PREVIEW_LOCAL_BROWSER !== "1"))
    return false;
  const [assignment] = await db.select().from(executionAssignments).where(eq(executionAssignments.id, assignmentId));
  if (assignment?.state !== "active" || !assignment.executionWorkspaceId || assignment.addressedStopRequestedAt)
    return false;
  try {
    const endpoint = await hostEndpoint(db, assignment.executionHostId);
    return await withPinnedSupervisorEndpoint(endpoint, readHostLivePreviewCapability);
  } catch (error) {
    log.warn({ hostId: assignment.executionHostId, errorKind: error instanceof Error ? error.name : null },
      "live-preview-capability-unavailable");
    return false;
  }
}

async function readActiveLease(db: Db, lease: ManagedLivePreview, run: Awaited<ReturnType<typeof authorizeLivePreviewRun>>) {
  const [authority] = await db.select({ assignment: executionAssignments, workspace: workspaces, config: livePreviewProfiles })
    .from(executionAssignments)
    .innerJoin(workspaces, and(eq(workspaces.runId, lease.runId), eq(workspaces.executionWorkspaceId, lease.workspaceId),
      eq(workspaces.executionHostId, lease.hostId), isNull(workspaces.removedAt)))
    .innerJoin(livePreviewProfiles, and(eq(livePreviewProfiles.projectId, lease.projectId),
      eq(livePreviewProfiles.id, lease.profileId)))
    .where(eq(executionAssignments.id, lease.assignmentId));
  if (!authority || run.executionAssignmentId !== lease.assignmentId || !PREVIEW_STATES.includes(run.status) ||
      authority.config.approvedDigest !== lease.profileDigest || authority.assignment.runId !== lease.runId ||
      authority.assignment.state !== "active" || authority.assignment.epoch !== lease.assignmentEpoch ||
      authority.assignment.addressedStopRequestedAt !== null || lease.expiresAt <= new Date() ||
      lease.touchedAt.getTime() + lease.profile.idleMs <= Date.now())
    return unavailable();
  return lease;
}

export async function getAuthorizedLivePreview(db: Db, runId: string, leaseId: string, userId: string) {
  return db.transaction(async (tx) => {
    const run = await authorizeLivePreviewRun(tx, runId, userId);
    const [lease] = await tx.select().from(livePreviewLeases)
      .where(and(eq(livePreviewLeases.runId, runId), eq(livePreviewLeases.id, leaseId)));
    if (!lease || lease.state !== "ready" || !lease.containerId) return unavailable();
    await readActiveLease(tx, lease, run);
    return { ...lease, containerId: lease.containerId };
  });
}

export async function touchLivePreview(db: Db, leaseId: string): Promise<void> {
  await db.update(livePreviewLeases).set({ touchedAt: new Date() })
    .where(and(eq(livePreviewLeases.id, leaseId), eq(livePreviewLeases.state, "ready")));
}

export async function startManagedLivePreview(db: Db, input: { runId: string; profileId: string; intentKey: string; userId: string }) {
  const reservation = await db.transaction(async (tx) => {
    const run = await authorizeLivePreviewRun(tx, input.runId, input.userId);
    if (!await lockProjectWriteGrant(tx, run.projectId, input.userId, ["launchRun"]))
      throw new MaisterError("UNAUTHORIZED", "A project operator must start the preview");
    const [old] = await tx.select().from(livePreviewLeases)
      .where(and(eq(livePreviewLeases.runId, run.id), eq(livePreviewLeases.intentKey, input.intentKey)));
    if (old) {
      if (old.profileId !== input.profileId || old.createdBy !== input.userId)
        throw new MaisterError("CONFLICT", "Live preview intent is already in use");
      return { lease: old, replayed: true };
    }
    const [assignment] = run.executionAssignmentId ? await tx.select().from(executionAssignments)
      .where(and(eq(executionAssignments.id, run.executionAssignmentId), eq(executionAssignments.runId, run.id))).for("share") : [];
    if (!assignment?.executionWorkspaceId || assignment.state !== "active" ||
        assignment.addressedStopRequestedAt || !PREVIEW_STATES.includes(run.status))
      return unavailable("Live preview needs the current addressed Run workspace");
    await tx.select({ id: executionHosts.id }).from(executionHosts)
      .where(eq(executionHosts.id, assignment.executionHostId)).for("update");
    const [capacity] = await tx.select({ occupied: sql<number>`count(*)::int` }).from(livePreviewLeases)
      .where(and(eq(livePreviewLeases.hostId, assignment.executionHostId), inArray(livePreviewLeases.state, ACTIVE_STATES)));
    if (capacity && capacity.occupied >= CAPACITY)
      throw new MaisterError("CONFLICT", "All live preview slots on this supervisor are occupied");
    const [config] = await tx.select().from(livePreviewProfiles)
      .where(and(eq(livePreviewProfiles.projectId, run.projectId), eq(livePreviewProfiles.id, input.profileId))).for("share");
    if (!config?.approvedDigest || config.approvedDigest !== config.digest) return unavailable("The live preview profile requires review");
    const [lease] = await tx.insert(livePreviewLeases).values({
      id: randomUUID(), runId: run.id, projectId: run.projectId, hostId: assignment.executionHostId,
      assignmentId: assignment.id, assignmentEpoch: assignment.epoch, workspaceId: assignment.executionWorkspaceId,
      profileId: config.id, profileDigest: config.digest, profile: config.declaration, createdBy: input.userId,
      intentKey: input.intentKey, state: "starting", expiresAt: new Date(Date.now() + config.declaration.durationMs),
    }).onConflictDoNothing().returning();
    if (!lease) throw new MaisterError("CONFLICT", "This Run already owns a preview slot");
    await readActiveLease(tx, lease, run);
    return { lease, replayed: false };
  });
  const { lease, replayed } = reservation;
  if (replayed) return lease;
  try {
    const endpoint = await hostEndpoint(db, lease.hostId);
    if (!await withPinnedSupervisorEndpoint(endpoint, readHostLivePreviewCapability)) {
      await db.update(livePreviewLeases).set({ state: "failed" }).where(and(
        eq(livePreviewLeases.id, lease.id), eq(livePreviewLeases.state, "starting"),
      ));
      return unavailable("The selected supervisor does not have a live preview executor");
    }
    const receipt = await withPinnedSupervisorEndpoint(endpoint, () => startHostLivePreview(lease.id, {
      runId: lease.runId, assignmentId: lease.assignmentId, epoch: lease.assignmentEpoch,
      workspaceId: lease.workspaceId, expiresAt: lease.expiresAt.getTime(), profile: lease.profile,
    }));
    if (receipt.leaseId !== lease.id || receipt.state !== "ready" || !/^[a-f0-9]{64}$/u.test(receipt.containerId))
      return unavailable("Selected supervisor did not verify the preview process");
    return await db.transaction(async (tx) => {
      const run = await authorizeLivePreviewRun(tx, lease.runId, input.userId);
      await readActiveLease(tx, lease, run);
      const [ready] = await tx.update(livePreviewLeases).set({ state: "ready", containerId: receipt.containerId, touchedAt: new Date() })
        .where(and(eq(livePreviewLeases.id, lease.id), eq(livePreviewLeases.state, "starting"))).returning();
      if (!ready) return unavailable("Live preview was stopped during startup");
      log.info({ leaseId: lease.id, hostId: lease.hostId, assignmentEpoch: lease.assignmentEpoch }, "live-preview-ready");
      return ready;
    });
  } catch (error) {
    await db.update(livePreviewLeases).set({ state: "stopping" })
      .where(and(eq(livePreviewLeases.id, lease.id), eq(livePreviewLeases.state, "starting")));
    throw error;
  }
}

async function retire(db: Db, lease: ManagedLivePreview) {
  const endpoint = await hostEndpoint(db, lease.hostId);
  const receipt = await withPinnedSupervisorEndpoint(endpoint, () => stopHostLivePreview(lease.id, lease.containerId ?? undefined));
  if (receipt.leaseId !== lease.id || receipt.state !== "stopped") return unavailable("Live preview retirement is unconfirmed");
  await db.update(livePreviewLeases).set({ state: "stopped" })
    .where(and(eq(livePreviewLeases.id, lease.id), eq(livePreviewLeases.state, "stopping")));
  log.info({ leaseId: lease.id, hostId: lease.hostId }, "live-preview-retired");
}

export async function stopManagedLivePreview(db: Db, runId: string, leaseId: string, userId: string) {
  const lease = await db.transaction(async (tx) => {
    const run = await authorizeLivePreviewRun(tx, runId, userId);
    if (!await lockProjectWriteGrant(tx, run.projectId, userId, ["launchRun"]))
      throw new MaisterError("UNAUTHORIZED", "A project operator must stop the preview");
    const [selected] = await tx.select().from(livePreviewLeases)
      .where(and(eq(livePreviewLeases.runId, runId), eq(livePreviewLeases.id, leaseId))).for("update");
    if (!selected) return unavailable();
    if (selected.state === "stopped") return selected;
    await tx.update(livePreviewLeases).set({ state: "stopping" }).where(eq(livePreviewLeases.id, leaseId));
    return selected;
  });
  if (lease.state !== "stopped") await retire(db, lease);
}

export async function readManagedLivePreviewLogs(db: Db, runId: string, leaseId: string, userId: string) {
  const authorize = (tx: Db) => authorizeLivePreviewRun(tx, runId, userId).then(async (run) => {
    const [lease] = await tx.select().from(livePreviewLeases)
      .where(and(eq(livePreviewLeases.runId, runId), eq(livePreviewLeases.id, leaseId)));
    if (!lease) return unavailable();
    if (lease.state === "ready") return readActiveLease(tx, lease, run);
    if (lease.containerId || !await lockProjectWriteGrant(tx, run.projectId, userId, ["launchRun"]))
      return unavailable();
    return lease;
  });
  const lease = await db.transaction(authorize);
  const endpoint = await hostEndpoint(db, lease.hostId);
  const text = await withPinnedSupervisorEndpoint(endpoint, () => readHostLivePreviewLogs(lease.id, lease.containerId ?? undefined));
  await db.transaction(authorize);
  return text;
}

type ReadyLease = ManagedLivePreview & { containerId: string };

export async function relayLivePreviewRequest(db: Db, lease: ReadyLease,
  request: Pick<Parameters<typeof requestHostLivePreview>[1], "path" | "method" | "contentType" | "body">) {
  const endpoint = await hostEndpoint(db, lease.hostId);
  return withPinnedSupervisorEndpoint(endpoint, () => requestHostLivePreview(lease.id, {
    ...request, containerId: lease.containerId, port: lease.profile.port,
  }));
}

export async function connectLivePreviewSocket(db: Db, lease: ReadyLease, path: string) {
  const endpoint = await hostEndpoint(db, lease.hostId);
  const bound = <Result>(operation: () => Promise<Result>) => withPinnedSupervisorEndpoint(endpoint, operation);
  const protocols = lease.profile.environment.MAISTER_PREVIEW_WS_PROTOCOLS?.split(",").filter(Boolean) ?? [];
  const socketId = await bound(() => openHostLivePreviewSocket(lease.id, {
    containerId: lease.containerId, port: lease.profile.port, path, protocols,
  }));
  return {
    read: (after: number) => bound(() => readHostLivePreviewSocket(lease.id, socketId, after)),
    write: (frame: Parameters<typeof writeHostLivePreviewSocket>[2]) =>
      bound(() => writeHostLivePreviewSocket(lease.id, socketId, frame)),
    close: () => bound(() => closeHostLivePreviewSocket(lease.id, socketId)),
  };
}

export async function reconcileManagedLivePreviews(db: Db): Promise<void> {
  if (!process.env.MAISTER_LIVE_PREVIEW_CONTROL_KEY) return;
  const due = await db.transaction(async (tx) => {
    const rows = await tx.select({ lease: livePreviewLeases }).from(livePreviewLeases)
      .innerJoin(runs, eq(runs.id, livePreviewLeases.runId))
      .innerJoin(executionAssignments, eq(executionAssignments.id, livePreviewLeases.assignmentId))
      .leftJoin(livePreviewProfiles, and(eq(livePreviewProfiles.projectId, livePreviewLeases.projectId),
        eq(livePreviewProfiles.id, livePreviewLeases.profileId)))
      .where(and(inArray(livePreviewLeases.state, ACTIVE_STATES), sql`(
        ${livePreviewLeases.state} = 'stopping'
        or ${livePreviewLeases.expiresAt} <= now()
        or (${livePreviewLeases.state} = 'starting' and ${livePreviewLeases.createdAt} < now() - interval '60 seconds')
        or ${livePreviewLeases.touchedAt} + ((${livePreviewLeases.profile}->>'idleMs')::bigint * interval '1 millisecond') <= now()
        or ${runs.executionAssignmentId} is distinct from ${livePreviewLeases.assignmentId}
        or ${executionAssignments.state} <> 'active' or ${executionAssignments.addressedStopRequestedAt} is not null
        or ${livePreviewProfiles.approvedDigest} is distinct from ${livePreviewLeases.profileDigest}
        or not exists (select 1 from ${workspaces} where
          ${workspaces.runId} = ${livePreviewLeases.runId}
          and ${workspaces.executionWorkspaceId} = ${livePreviewLeases.workspaceId}
          and ${workspaces.removedAt} is null)
        or ${runs.status} not in ('Running', 'NeedsInput', 'NeedsInputIdle', 'Review')
      )`)).limit(8).for("update", { of: livePreviewLeases, skipLocked: true });
    for (const { lease } of rows) await tx.update(livePreviewLeases).set({ state: "stopping" })
      .where(eq(livePreviewLeases.id, lease.id));
    return rows;
  });
  for (const { lease } of due) {
    try {
      await retire(db, lease);
    } catch (error) {
      log.warn({ leaseId: lease.id, errorKind: error instanceof Error ? error.name : null }, "live-preview-retirement-deferred");
    }
  }
}
