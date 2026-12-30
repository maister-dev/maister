import type { StartedPostgresTestDb } from "./pg-container";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { onTestFinished, vi } from "vitest";

import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  executionCommands,
  executionHosts,
  platformAcpRunners,
  workspaces,
} from "@/lib/db/schema";
import { setAssignmentWorkspace } from "@/lib/execution-host/assignments";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import {
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";

import { parseIsolationCapability } from "../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import {
  createFakeExecutionHost,
  fakeExecutionHosts,
} from "./fake-execution-host";

/** Direct host and runner metadata only. The fixture cannot generate a conversation probe. */
export async function seedConversationHost(
  database: StartedPostgresTestDb,
  runnerId: string,
) {
  const { db } = database;
  const storeId = randomUUID();
  const fake = createFakeExecutionHost({ storeId });

  onTestFinished(() => {
    setDefaultTransportForTests(null);
    resetResolverForTests();
  });
  const { host: initial, hosts } = await fakeExecutionHosts(db, { fake });
  const { bootId, hostKey } = fake.identity;
  const [runner] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));
  const observedAt = new Date().toISOString();
  const isolation = parseIsolationCapability({
    version: 1,
    hostKey,
    storeId,
    bootId,
    build: "fixture",
    os: "linux",
    osVersion: "6",
    arch: "x64",
    driver: "linux_bwrap",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "none",
        network: "allowlist",
        hardLimits: [],
      },
    ],
  });
  const capabilities = await fake.transport.capabilities();

  if (!capabilities) throw new Error("Expected fake transport capabilities");
  const wire = vi.spyOn(fake.transport, "capabilities").mockResolvedValue({
    ...capabilities,
    eventStream: true,
    asyncPrompt: true,
    runtimeObjects: true,
    workspaceProtocol: [1],
    isolation,
  });

  onTestFinished(() => {
    wire.mockRestore();
  });
  const [host] = await db
    .update(executionHosts)
    .set({
      capabilities: {
        ...initial.capabilities,
        workspaceProtocol: [1],
        directProjectRunners: {
          checkedAt: observedAt,
          revisions: { [runnerId]: projectRunnerRevision(runner) },
        },
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId,
          bootId,
          observedAt,
        },
        isolation,
      },
    })
    .where(eq(executionHosts.id, initial.id))
    .returning();

  primeResolverForTests(host);

  return { host, fake, hosts };
}

/** Retain local test receipts for the two workspace phases. This never launches a provider. */
export async function completeConversationWorkspace(
  database: StartedPostgresTestDb,
  runId: string,
) {
  const db: Db = database.db;

  return db.transaction(async (tx) => {
    const handle = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );
    const terminal = {
      state: "succeeded",
      attempts: 1,
      transportState: "acknowledged",
      completedAt: new Date(),
    } as const;
    const [prepare] = await tx
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.prepare"),
          eq(executionCommands.state, "queued"),
        ),
      )
      .for("update");
    const inputDigest = prepare?.payload.inputDigest;

    if (
      !prepare?.targetSessionId ||
      prepare.payload.mode !== "emptyDirectory" ||
      typeof inputDigest !== "string"
    )
      throw new Error("Expected an empty workspace reservation");
    await tx
      .update(executionCommands)
      .set({
        ...terminal,
        result: {
          workspace: {
            handle,
            generation: 1,
            mode: "emptyDirectory",
            observedCommit: null,
          },
          inputDigest,
        },
      })
      .where(eq(executionCommands.id, prepare.id));
    await tx
      .update(workspaces)
      .set({ executionWorkspaceId: handle })
      .where(eq(workspaces.id, prepare.targetSessionId));
    await setAssignmentWorkspace(tx, prepare.executionAssignmentId, handle);
    const manifestDigest = workspaceEvidenceDigest({
      version: 1,
      workspaceInputDigest: inputDigest,
      files: [],
    });

    await tx.insert(executionCommands).values({
      ...terminal,
      id: randomUUID(),
      runId,
      kind: "workspace.materialize",
      targetSessionId: handle,
      executionAssignmentId: prepare.executionAssignmentId,
      executionHostId: prepare.executionHostId,
      assignmentEpoch: prepare.assignmentEpoch,
      maxAttempts: 3,
      payload: {
        generation: 1,
        manifestDigest,
        objects: [{ objectId: randomUUID(), sha256: manifestDigest }],
      },
      result: { generation: 1, inputGeneration: 1, manifestDigest },
    });
    await tx
      .update(workspaces)
      .set({ workspaceMaterializationGeneration: 1 })
      .where(eq(workspaces.id, prepare.targetSessionId));

    return handle;
  });
}
