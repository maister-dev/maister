import type { Db } from "@/lib/execution-host/db";
import type { CommandReceiptV2 } from "../../../runtime/command-evidence";
import type {
  IsolationApplied,
  IsolationCapability,
  IsolationIntent,
} from "../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";

import { randomUUID } from "node:crypto";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { isolationCapabilityDigest } from "../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";

import { withE2EDb } from "./db";
import { seedProtectedInspectorProject } from "./seed-e2e";
import {
  STUB_BOOT_ID,
  STUB_HOST_KEY,
  STUB_STORE_ID,
  STUB_SUPERVISOR_URL,
} from "./stub-supervisor";

import * as schema from "@/lib/db/schema";
import {
  agents,
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  platformRuntimeSettings,
  projects,
  runs,
  runSessions,
  workspaces,
} from "@/lib/db/schema";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";

register(
  new URL("../../scripts/_server-only-shim.mjs", import.meta.url),
  import.meta.url,
);

const capability: IsolationCapability = {
  version: 1,
  hostKey: STUB_HOST_KEY,
  storeId: STUB_STORE_ID,
  bootId: STUB_BOOT_ID,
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

type InspectorContext = Readonly<{
  agentId: string;
  host: Pick<typeof executionHosts.$inferSelect, "id" | "hostKey">;
  project: Pick<typeof projects.$inferSelect, "id" | "isolationRevision">;
  platformRevision: bigint;
  userId: string;
}>;

async function seedProtectedCreate(
  db: Db,
  { agentId, host, project, platformRevision, userId }: InspectorContext,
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

  const expiresAt = new Date(createdAt.getTime() + 60_000);
  const authorityDigest = "a".repeat(64);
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

  await db.insert(runs).values({
    id: runId,
    projectId: project.id,
    runKind: "agent",
    agentId,
    agentWorkspace: "none",
    status: "Pending",
    flowVersion: "agent",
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
            platform: Number(platformRevision),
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
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx, {
      runId,
      hostId: host.id,
      reason: "launch",
    }),
  );
  const assignmentId = asAssignmentId(assignment.id);
  const runSessionId = randomUUID();
  const turnId = randomUUID();

  await db
    .insert(runSessions)
    .values({ id: runSessionId, runId, sessionName: "default" });
  await db.insert(agentTurns).values({
    id: turnId,
    runId,
    ordinal: 0,
    logicalKey: "initial",
    variant: "initial",
    prompt: "Inspect the assigned isolation scope.",
    state: "claimed",
    executionAssignmentId: assignmentId,
    assignmentEpoch: assignment.epoch,
    runSessionId,
  });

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
      storeId: STUB_STORE_ID,
      bootId: STUB_BOOT_ID,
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
      stepId: "agent",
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
      variant: "agent",
      turnId,
      promptOrdinal: 0,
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

    const bindingId = await persistSessionIsolation(tx, command);

    if (!bindingId) throw new Error("Expected a protected create reservation");

    return { bindingId };
  });

  return { runId, commandId, assignmentId, isolationIntent, bindingId, turnId };
}

export type ProtectedInspectorSeedCase = {
  status: "requested" | "verified" | "unavailable" | "held";
  runId: string;
};

export type ProtectedInspectorSeedState = {
  projectSlug: string;
  cases: ProtectedInspectorSeedCase[];
};

async function seedProtectedRunInspectorHistory(
  namespace: string,
  userId: string,
): Promise<ProtectedInspectorSeedState> {
  const { applyCreateAck } = await import("@/lib/execution-host/create-ack");
  const { ensureLocalExecutionHost } =
    await import("@/lib/execution-host/registrar");
  const { createLocalDirectTransport } =
    await import("@/lib/execution-host/transports/local-direct");

  return withE2EDb(async (pool) => {
    if (
      (await pool.query("SELECT current_database() AS name")).rows[0].name !==
      "maister_e2e"
    )
      throw new Error(
        "Protected inspector fixture requires the disposable maister_e2e database",
      );

    const root = drizzle(pool, { schema });

    const { projectId, projectSlug } = await seedProtectedInspectorProject(
      pool,
      userId,
      namespace,
    );
    const registration = await ensureLocalExecutionHost({
      db: root,
      transport: createLocalDirectTransport({
        endpoint: { hostKey: STUB_HOST_KEY, url: STUB_SUPERVISOR_URL },
      }),
    });

    if (registration.status !== "registered") {
      throw new Error(
        `Inspector supervisor registration failed: ${registration.status}`,
      );
    }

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
          isolationRevision: platformRuntimeSettings.isolationRevision,
        })
        .from(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, "singleton"));

      if (!currentSettings)
        throw new Error("Missing inspector platform settings");
      const previousAdmissionState = currentSettings.isolationAdmissionState;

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

      // Keep the registrar's store identity across concurrent health refreshes.
      // Only the historical ACKs see the temporary protected capability.
      const [host] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.id, registration.host.id))
        .for("update");

      if (
        host?.hostKey !== STUB_HOST_KEY ||
        host.lastBootId !== STUB_BOOT_ID ||
        parseCapabilityEvidenceEnvelope(host.capabilities.capabilityEvidence)
          ?.storeId !== STUB_STORE_ID
      ) {
        throw new Error(
          "The inspector must use the invocation's supervisor store",
        );
      }
      await db
        .update(executionHosts)
        .set({ capabilities: { ...host.capabilities, isolation: capability } })
        .where(eq(executionHosts.id, host.id));
      const [projectRow] = await db
        .select({
          id: projects.id,
          isolationRevision: projects.isolationRevision,
          defaultRunnerId: projects.defaultRunnerId,
        })
        .from(projects)
        .where(eq(projects.id, projectId));

      if (!projectRow) throw new Error("Missing protected inspector project");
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
      const cases: ProtectedInspectorSeedCase[] = [];
      const agentId = `${projectSlug}:inspector`;

      await db.insert(agents).values({
        id: agentId,
        packageName: projectSlug,
        versionLabel: "v1.0.0",
        origin: "authored",
        name: "Protected inspector",
        description: "Inspect execution isolation without repository access.",
        workspace: "none",
        mode: "session",
        triggers: ["manual"],
        riskTier: "read_only",
        sourcePath: "maister-agents/inspector.md",
      });

      for (const status of [
        "requested",
        "verified",
        "unavailable",
        "held",
      ] as const) {
        const created = await seedProtectedCreate(db, {
          agentId,
          host,
          project: projectRow,
          platformRevision: currentSettings.isolationRevision,
          userId,
        });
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

          const ack = await db.transaction((tx) =>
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
          if (ack !== "applied")
            throw new Error("Protected agent create ACK was not applied");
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
          .update(agentTurns)
          .set({ state: "superseded", completedAt: new Date() })
          .where(eq(agentTurns.id, created.turnId));
        await db
          .update(runs)
          .set({ status: "Done", endedAt: new Date() })
          .where(eq(runs.id, runId));
        cases.push({ status, runId });
      }

      await db
        .update(executionHosts)
        .set({ capabilities: host.capabilities })
        .where(eq(executionHosts.id, host.id));

      // The writer floor is irreversible in production. Restore the original
      // mode inside this disposable seed transaction before any reader sees it.
      if (previousAdmissionState !== "active") {
        await db.execute(sql`SET LOCAL session_replication_role = 'replica'`);
        await db
          .update(platformRuntimeSettings)
          .set({ isolationAdmissionState: previousAdmissionState })
          .where(eq(platformRuntimeSettings.id, "singleton"));
      }

      return { projectSlug, cases };
    });
  });
}

/** Re-enter the production receipt fold after the browser has subscribed. */
async function retireHeldAgent(
  projectSlug: string,
  runId: string,
): Promise<void> {
  const { createReceiptRequestDigest, normalizeCommandReceiptV2 } =
    await import("@/lib/execution-host/command-receipt");
  const { readCreateIntent } =
    await import("@/lib/execution-host/create-intent");
  const { foldSessionIsolationRetirement } =
    await import("@/lib/execution-host/isolation-retirement");

  if (!/^e2e-protected-inspector-[a-f0-9]{20}$/.test(projectSlug))
    throw new Error("Invalid inspector project namespace");
  await withE2EDb(async (pool) => {
    const root = drizzle(pool, { schema });

    await root.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
      const [held] = await tx
        .select({
          command: executionCommands,
          binding: executionIsolationBindings,
        })
        .from(executionCommands)
        .innerJoin(
          executionIsolationBindings,
          eq(executionIsolationBindings.commandId, executionCommands.id),
        )
        .innerJoin(runs, eq(runs.id, executionCommands.runId))
        .innerJoin(projects, eq(projects.id, runs.projectId))
        .where(
          and(
            sql`current_database() = 'maister_e2e'`,
            eq(projects.slug, projectSlug),
            eq(runs.id, runId),
            eq(runs.runKind, "agent"),
            eq(executionIsolationBindings.state, "held"),
          ),
        );

      if (!held?.binding.executionId)
        throw new Error(
          "Missing held agent execution in the disposable database",
        );
      const { command, binding } = held;
      const { envelope, intent } = readCreateIntent(command, STUB_HOST_KEY);
      const admitted = intent.isolationIntent;

      if (!admitted) throw new Error("Expected protected agent create intent");
      const receipt = normalizeCommandReceiptV2({
        receiptVersion: 2,
        commandId: command.id,
        kind: "session.create",
        hostKey: STUB_HOST_KEY,
        runId,
        assignmentId: command.executionAssignmentId,
        assignmentEpoch: command.assignmentEpoch,
        hostSessionId: null,
        requestSchema: "maister.command.request.v2",
        requestSha256: createReceiptRequestDigest(envelope),
        receivedAt: command.createdAt.toISOString(),
        phase: "completed",
        httpStatus: 201,
        terminal: {
          outcomeVersion: 2,
          status: "succeeded",
          eventId: randomUUID(),
          streamId: randomUUID(),
          sequence: "1",
          result: { retired: true },
          error: null,
        },
        isolationRetirement: {
          version: 1,
          owner: admitted.owner,
          target: admitted.target,
          policyDigest: admitted.policyDigest,
          executionId: held.binding.executionId,
          reason: "scope_empty",
          evidenceDigest: "d".repeat(64),
          observedAt: new Date().toISOString(),
        },
      } satisfies CommandReceiptV2);
      const outcome = await foldSessionIsolationRetirement(tx, {
        host: {
          id: binding.executionHostId,
          hostKey: STUB_HOST_KEY,
          storeId: STUB_STORE_ID,
        },
        commandId: command.id,
        receipt,
      });

      if (outcome !== "retired")
        throw new Error(`Unexpected retirement outcome: ${outcome}`);
    });
  });
}

if (
  process.argv[1] === fileURLToPath(import.meta.url) &&
  process.argv[2] === "--retire-agent"
) {
  await retireHeldAgent(process.argv[3]!, process.argv[4]!);
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [namespace, userId] = process.argv.slice(2);

  if (!namespace || !/^[a-f0-9]{20}$/.test(namespace) || !userId) {
    throw new Error(
      "Protected inspector history requires <case namespace> and <userId>",
    );
  }

  // Protected commands retain their history until the wrapper drops this DB.
  const state = await seedProtectedRunInspectorHistory(namespace, userId);

  process.stdout.write(`protected-inspector-state=${JSON.stringify(state)}\n`);
}
