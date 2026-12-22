import type { Db } from "@/lib/execution-host/db";
import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";

import { randomUUID } from "node:crypto";
import { register } from "node:module";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { isolationCapabilityDigest } from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import * as schema from "@/lib/db/schema";
import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  platformRuntimeSettings,
  projects,
  runs,
  scratchRuns,
  workspaces,
} from "@/lib/db/schema";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { withE2EDb } from "./db";

register(
  new URL("../../scripts/_server-only-shim.mjs", import.meta.url),
  import.meta.url,
);

async function seedProtectedCreate(
  db: Db,
  projectId: string,
  userId: string,
  hostId: string,
  originalStoreId: string,
) {
  const { mintAssignment } = await import("@/lib/execution-host/assignments");
  const { storeCreateIntent } =
    await import("@/lib/execution-host/create-intent");
  const { redactPayload } = await import("@/lib/execution-host/redact");
  const { persistSessionIsolation } =
    await import("@/lib/execution-host/session-isolation");
  const createdAt = new Date();
  const runId = randomUUID();
  const commandId = asCommandId(randomUUID());
  const workspaceId = randomUUID();
  const handle = asExecutionWorkspaceId(
    `ws_${workspaceId.replaceAll("-", "")}`,
  );

  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  const bootId = host.lastBootId ?? randomUUID();
  const expiresAt = new Date(createdAt.getTime() + 60_000);
  const authorityDigest = "a".repeat(64);
  const capability: IsolationCapability = {
    version: 1,
    hostKey: host.hostKey,
    storeId: originalStoreId,
    bootId,
    build: "fixture",
    os: "darwin",
    osVersion: "26.6.2",
    arch: "arm64",
    driver: "darwin_seatbelt",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "none",
        network: "none",
        hardLimits: [],
      },
    ],
  };
  const capabilityDigest = isolationCapabilityDigest(capability);
  const policy: EffectiveIsolationPolicy = {
    version: 1,
    workspace: "none",
    network: "none",
    destinationIds: [],
    serviceIds: [],
    toolIds: [],
    mcpIds: [],
    readOnlyRootIds: [],
    writableRootIds: [],
    limits: {
      timeoutMs: 60_000,
      memoryBytes: 1_073_741_824,
      cpuMillicores: 1000,
      processes: 16,
    },
    hardLimits: [],
  };
  const policyDigest = isolationPolicyDigest(policy);

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));
  const [platform] = await db.select().from(platformRuntimeSettings);
  await db
    .update(executionHosts)
    .set({
      lastBootId: bootId,
      capabilities: {
        isolation: capability,
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId: originalStoreId,
          bootId,
          observedAt: createdAt.toISOString(),
        },
      },
    })
    .where(eq(executionHosts.id, host.id));
  await db.insert(runs).values({
    id: runId,
    projectId: project.id,
    runKind: "scratch",
    status: "Pending",
    flowVersion: "scratch",
    flowRevision: "manual",
    createdByUserId: userId,
    isolationCaptureVersion: 1,
    isolationDecisions: {
      slots: [
        {
          version: 1,
          slot: "default",
          runnerId: null,
          required: true,
          policy,
          policyDigest,
          sourceRevisions: {
            platform: Number(platform.isolationRevision),
            project: {
              id: project.id,
              revision: Number(project.isolationRevision),
            },
            runner: null,
            authorityDigest,
          },
        },
      ],
      workspace: null,
    },
  });
  await db.insert(scratchRuns).values({
    runId,
    projectId: project.id,
    createdByUserId: userId,
    initialPrompt: "fixture",
    baseBranch: "main",
    baseCommit: "abc1234",
  });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx as unknown as Db, {
      runId,
      hostId: host.id,
      reason: "launch",
    }),
  );
  const assignmentId = asAssignmentId(assignment.id);

  await db
    .update(executionAssignments)
    .set({ executionWorkspaceId: handle })
    .where(eq(executionAssignments.id, assignmentId));
  await db.insert(workspaces).values({
    id: workspaceId,
    runId,
    projectId: project.id,
    branch: "fixture",
    ownershipKind: "host_owned",
    executionHostId: host.id,
    executionWorkspaceId: handle,
    preparationAssignmentId: assignmentId,
    workspaceGeneration: 1,
    workspaceInputDigest: authorityDigest,
  });
  await db.insert(executionCommands).values({
    id: randomUUID(),
    runId,
    executionAssignmentId: assignmentId,
    executionHostId: host.id,
    assignmentEpoch: assignment.epoch,
    kind: "workspace.materialize",
    targetSessionId: handle,
    state: "succeeded",
    maxAttempts: 3,
    completedAt: createdAt,
    payload: { generation: 1, manifestDigest: authorityDigest, objects: [] },
    result: {
      generation: 1,
      inputGeneration: 1,
      manifestDigest: authorityDigest,
    },
  });
  await db
    .update(workspaces)
    .set({ workspaceMaterializationGeneration: 1 })
    .where(eq(workspaces.id, workspaceId));
  await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
  const isolationIntent = {
    version: 1,
    policyDigest,
    authorityDigest,
    policy,
    expiresAt: expiresAt.toISOString(),
    owner: {
      kind: "acp_session",
      commandId,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
      slot: "default",
    },
    target: {
      hostKey: host.hostKey,
      storeId: originalStoreId,
      bootId,
      capabilityDigest,
      workspace: { id: handle, generation: 1 },
    },
  } as const satisfies IsolationIntent;
  const envelope = {
    command: {
      id: commandId,
      kind: "session.create",
      issuedAt: createdAt.toISOString(),
    },
    fence: {
      hostKey: host.hostKey,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
    },
    payload: {
      stepId: "scratch",
      sessionName: "default",
      executionWorkspaceId: handle,
      executor: { agent: "codex", model: "fixture" },
      isolationIntent,
    },
  } as const;
  const createIntent = storeCreateIntent({
    envelope,
    generation: 0,
    supersedesCommandId: null,
    sessionFallback: false,
    owner: {
      variant: "scratch",
      scratchRunId: runId,
      turnId: assignmentId,
      promptOrdinal: 0,
    },
    continuation: {
      version: 1,
      kind: "initial",
      sourceMessageId: null,
      payload: null,
    },
  });
  const { bindingId } = await db.transaction(async (tx) => {
    const [command] = await tx
      .insert(executionCommands)
      .values({
        id: commandId,
        runId,
        executionAssignmentId: assignmentId,
        executionHostId: host.id,
        assignmentEpoch: assignment.epoch,
        kind: "session.create",
        attempts: 1,
        maxAttempts: 3,
        createdAt,
        payload: redactPayload("session.create", envelope.payload),
        createIntent,
      })
      .returning();

    const bindingId = await persistSessionIsolation(
      tx as unknown as Db,
      command,
    );

    if (!bindingId) throw new Error("Expected a protected create reservation");

    return { bindingId };
  });

  return { runId, commandId, assignmentId, isolationIntent, bindingId };
}

async function seedProtectedRunInspectorHistory(
  projectId: string,
  userId: string,
) {
  const { applyCreateAck } = await import("@/lib/execution-host/create-ack");
  return withE2EDb(async (pool) => {
    if (
      (await pool.query("SELECT current_database() AS name")).rows[0].name !==
      "maister_e2e"
    )
      throw new Error(
        "Protected inspector fixture requires the disposable maister_e2e database",
      );

    const root = drizzle(pool, { schema }) as unknown as Db;
    return root.transaction(async (db) => {
      await db.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
      await db
        .insert(platformRuntimeSettings)
        .values({ id: "singleton" })
        .onConflictDoNothing();
      const activated = await db
        .update(platformRuntimeSettings)
        .set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.isolationAdmissionState, "prepare"))
        .returning({ id: platformRuntimeSettings.id });
      if (activated.length !== 1)
        throw new Error(
          "Protected inspector fixture requires a pristine writer floor",
        );

      const [existingHost] = await db
        .select({ id: executionHosts.id })
        .from(executionHosts)
        .where(
          sql`${executionHosts.kind} = 'local_direct' AND ${executionHosts.retiredAt} IS NULL`,
        );
      const { id: hostId } =
        existingHost ??
        (await seedLocalHost(
          db as unknown as Parameters<typeof seedLocalHost>[0],
        ));
      const storeId = randomUUID();
      const cases = [];
      for (const status of ["requested", "verified", "unavailable"] as const) {
        const created = await seedProtectedCreate(
          db,
          projectId,
          userId,
          hostId,
          storeId,
        );
        const { bindingId, runId, commandId, assignmentId, isolationIntent } =
          created;
        if (status === "verified") {
          const hostSessionId = randomUUID();
          const proof: IsolationApplied = {
            version: 1,
            owner: isolationIntent.owner,
            target: isolationIntent.target,
            policyDigest: isolationIntent.policyDigest,
            authorityDigest: isolationIntent.authorityDigest,
            hostSessionId,
            executionId: randomUUID(),
            driver: "darwin_seatbelt",
            class: "isolated",
            appliedAt: new Date().toISOString(),
          };
          await db.transaction((tx) =>
            applyCreateAck(tx, {
              runId,
              commandId,
              assignmentId,
              sessionName: "default",
              nodeAttemptId: null,
              result: {
                sessionId: hostSessionId,
                acpSessionId: "fixture-private-acp-session",
                steeringSupported: false,
                isolationApplied: proof,
              },
            }),
          );
          await db
            .update(executionIsolationBindings)
            .set({ state: "held", holdReason: "scope_unverified" })
            .where(eq(executionIsolationBindings.id, bindingId));
        }
        if (status === "unavailable") {
          await db
            .update(executionIsolationBindings)
            .set({
              state: "retired",
              retirementKind: "no_start",
              retirementDigest: "c".repeat(64),
              physicalRetiredAt: new Date(),
              nextRetryAt: null,
            })
            .where(eq(executionIsolationBindings.id, bindingId));
        }
        await db
          .update(runs)
          .set({ status: "Done", endedAt: new Date() })
          .where(eq(runs.id, runId));
        cases.push({ status, runId });
      }
      return cases;
    });
  });
}

const [projectId, userId] = process.argv.slice(2);
if (
  !projectId ||
  !userId ||
  process.env.MAISTER_E2E_PROTECTED_HISTORY !== "1" ||
  !process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID
) {
  throw new Error(
    "Protected inspector history requires the dedicated Playwright invocation",
  );
}
const cases = await seedProtectedRunInspectorHistory(projectId, userId);
process.stdout.write(`protected-inspector-cases=${JSON.stringify(cases)}\n`);
