import type { Db } from "@/lib/execution-host/db";
import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";

import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { isolationCapabilityDigest } from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";

import { withE2EDb } from "./db";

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
  tasks,
  workspaces,
} from "@/lib/db/schema";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import { seedLocalHost } from "@/test-support/execution-host-seed";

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
        ...host.capabilities,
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

export type ProtectedInspectorSeedCase = {
  status: "requested" | "verified" | "unavailable" | "held";
  runId: string;
};

export type ProtectedInspectorSeedState = {
  previousAdmissionState: "prepare" | "active" | "drain";
  boardTaskId: string;
  projectRestore: {
    id: string;
    executionHostAutoPlacement: boolean;
  };
  hostRestore:
    | {
        kind: "restore";
        id: string;
        lastBootId: string | null;
        capabilities: (typeof executionHosts.$inferInsert)["capabilities"];
      }
    | { kind: "delete"; id: string };
  cases: ProtectedInspectorSeedCase[];
};

async function seedProtectedRunInspectorHistory(
  projectId: string,
  userId: string,
): Promise<ProtectedInspectorSeedState> {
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
      const [currentSettings] = await db
        .select({
          isolationAdmissionState:
            platformRuntimeSettings.isolationAdmissionState,
        })
        .from(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, "singleton"));
      const previousAdmissionState =
        currentSettings?.isolationAdmissionState ?? "prepare";

      if (previousAdmissionState === "prepare") {
        await db
          .update(platformRuntimeSettings)
          .set({ isolationAdmissionState: "active" })
          .where(eq(platformRuntimeSettings.id, "singleton"));
      } else if (previousAdmissionState !== "active") {
        throw new Error(
          `Protected inspector fixture cannot activate from ${previousAdmissionState}`,
        );
      }

      const [existingHost] = await db
        .select({
          id: executionHosts.id,
          lastBootId: executionHosts.lastBootId,
          capabilities: executionHosts.capabilities,
        })
        .from(executionHosts)
        .where(
          sql`${executionHosts.kind} = 'local_direct' AND ${executionHosts.retiredAt} IS NULL`,
        );
      const seededHost = existingHost
        ? null
        : await seedLocalHost(
            db as unknown as Parameters<typeof seedLocalHost>[0],
          );
      const hostId = existingHost?.id ?? seededHost!.id;
      const hostRestore: ProtectedInspectorSeedState["hostRestore"] =
        existingHost
          ? {
              kind: "restore",
              id: existingHost.id,
              lastBootId: existingHost.lastBootId,
              capabilities: existingHost.capabilities,
            }
          : { kind: "delete", id: hostId };
      const [projectRow] = await db
        .select({
          id: projects.id,
          executionHostAutoPlacement: projects.executionHostAutoPlacement,
          defaultRunnerId: projects.defaultRunnerId,
        })
        .from(projects)
        .where(eq(projects.id, projectId));

      if (!projectRow) {
        throw new Error(`Protected inspector project ${projectId} not found`);
      }
      const projectRestore = {
        id: projectRow.id,
        executionHostAutoPlacement: projectRow.executionHostAutoPlacement,
      };

      if (!projectRow.executionHostAutoPlacement) {
        await db
          .update(projects)
          .set({ executionHostAutoPlacement: true })
          .where(eq(projects.id, projectId));
      }
      const boardTaskId = randomUUID();

      await db.execute(sql`
        INSERT INTO tasks (id, project_id, number, title, prompt, runner_id, status, stage)
        VALUES (
          ${boardTaskId},
          ${projectId},
          (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = ${projectId}),
          'Protected inspector board preview',
          'Inspect isolation preview from the Board launch dialog.',
          ${projectRow.defaultRunnerId},
          'Backlog',
          'Backlog'
        )
      `);
      const storeId = randomUUID();
      const cases: ProtectedInspectorSeedCase[] = [];

      for (const status of [
        "requested",
        "verified",
        "unavailable",
        "held",
      ] as const) {
        const created = await seedProtectedCreate(
          db,
          projectId,
          userId,
          hostId,
          storeId,
        );
        const { bindingId, runId, commandId, assignmentId, isolationIntent } =
          created;

        if (status === "verified" || status === "held") {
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
          if (status === "verified") {
            await db
              .update(executionIsolationBindings)
              .set({
                state: "retired",
                retirementKind: "scope_empty",
                retirementDigest: "b".repeat(64),
                physicalRetiredAt: new Date(),
                nextRetryAt: null,
              })
              .where(eq(executionIsolationBindings.id, bindingId));
          } else {
            await db
              .update(executionIsolationBindings)
              .set({ state: "held", holdReason: "scope_unverified" })
              .where(eq(executionIsolationBindings.id, bindingId));
          }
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

      // R4-18: restore `isolation_admission_state` BEFORE COMMIT inside this
      // single seed transaction so no concurrent reader or parallel E2E spec
      // ever observes `'active'` (and an aborted test can never leak it).
      if (previousAdmissionState !== "active") {
        await db.execute(sql`SET LOCAL session_replication_role = 'replica'`);
        await db
          .update(platformRuntimeSettings)
          .set({ isolationAdmissionState: previousAdmissionState })
          .where(eq(platformRuntimeSettings.id, "singleton"));
      }

      return {
        previousAdmissionState,
        boardTaskId,
        projectRestore,
        hostRestore,
        cases,
      };
    });
  });
}

async function cleanupProtectedRunInspectorHistory(
  state: ProtectedInspectorSeedState,
): Promise<void> {
  await withE2EDb(async (pool) => {
    if (
      (await pool.query("SELECT current_database() AS name")).rows[0].name !==
      "maister_e2e"
    )
      throw new Error(
        "Protected inspector cleanup requires the disposable maister_e2e database",
      );

    const runIds = state.cases.map((entry) => entry.runId);
    const root = drizzle(pool, { schema }) as unknown as Db;

    await root.transaction(async (db) => {
      await db.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
      await db.execute(sql`SET LOCAL session_replication_role = 'replica'`);

      if (runIds.length > 0) {
        await db
          .delete(executionIsolationBindings)
          .where(inArray(executionIsolationBindings.runId, runIds));
        await db
          .delete(executionCommands)
          .where(inArray(executionCommands.runId, runIds));
        await db.delete(workspaces).where(inArray(workspaces.runId, runIds));
        await db
          .update(runs)
          .set({ executionAssignmentId: null })
          .where(inArray(runs.id, runIds));
        await db
          .delete(executionAssignments)
          .where(inArray(executionAssignments.runId, runIds));
        await db.delete(scratchRuns).where(inArray(scratchRuns.runId, runIds));
        await db
          .delete(schema.runSessionIncarnations)
          .where(inArray(schema.runSessionIncarnations.runId, runIds));
        await db
          .delete(schema.runSessions)
          .where(inArray(schema.runSessions.runId, runIds));
        await db
          .delete(schema.executionEvents)
          .where(inArray(schema.executionEvents.runId, runIds));
        await db.delete(runs).where(inArray(runs.id, runIds));
      }

      if (state.hostRestore.kind === "restore") {
        await db
          .update(executionHosts)
          .set({
            lastBootId: state.hostRestore.lastBootId,
            capabilities: state.hostRestore.capabilities,
          })
          .where(eq(executionHosts.id, state.hostRestore.id));
      } else {
        await db
          .delete(executionHosts)
          .where(eq(executionHosts.id, state.hostRestore.id));
      }

      await db.delete(tasks).where(eq(tasks.id, state.boardTaskId));

      await db
        .update(projects)
        .set({
          executionHostAutoPlacement:
            state.projectRestore.executionHostAutoPlacement,
        })
        .where(eq(projects.id, state.projectRestore.id));

      await db
        .update(platformRuntimeSettings)
        .set({ isolationAdmissionState: state.previousAdmissionState })
        .where(eq(platformRuntimeSettings.id, "singleton"));
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [arg1, arg2] = process.argv.slice(2);

  if (arg1 === "--cleanup") {
    if (!arg2) {
      throw new Error("Protected inspector cleanup requires serialized state");
    }
    const state = JSON.parse(arg2) as ProtectedInspectorSeedState;

    await cleanupProtectedRunInspectorHistory(state);
  } else {
    const [projectId, userId] = [arg1, arg2];

    if (!projectId || !userId) {
      throw new Error(
        "Protected inspector history requires <projectId> and <userId>",
      );
    }
    const state = await seedProtectedRunInspectorHistory(projectId, userId);

    process.stdout.write(
      `protected-inspector-state=${JSON.stringify(state)}\n`,
    );
  }
}
