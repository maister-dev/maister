import type { Db } from "@/lib/execution-host/db";
import type { ConversationProfile } from "@/lib/agent-conversations/profile";
import type { SupervisorDiagnosticsStatus } from "@/lib/supervisor-client";
import type { ExecutionHost } from "@/lib/db/schema";
import type { FakeExecutionHost } from "./fake-execution-host";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import {
  foldSessionIsolationRetirement,
  readIsolationReceiptStore,
} from "@/lib/execution-host/isolation-retirement";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { executionCommands, workspaces } from "@/lib/db/schema";
import { setAssignmentWorkspace } from "@/lib/execution-host/assignments";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";

import { runnerSmokeProfileDigest } from "../../runtime/runner-smoke-profile";
import { conversationPolicyDigest } from "../../runtime/conversation-smoke";
import { parseIsolationCapability } from "../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import {
  makeIsolationApplied,
  makeV2CreateReceipt,
} from "./isolation-create-receipt";

/** Script only the supervisor wire evidence. The real admission gates still verify all bindings. */
export function conversationDiagnostics(
  hostKey: string,
  profile: ConversationProfile,
): SupervisorDiagnosticsStatus {
  const checkedAt = new Date().toISOString();
  const version = "0.109.1";
  const ok = {
    status: "ok",
    checkedAt,
    protocolVersion: 1,
    reason: null,
  } as const;
  const { runnerSnapshot, isolationDecision } = profile.resolution;

  return {
    kind: "ready",
    diagnostics: {
      status: "ready",
      version: "test",
      checkedAt,
      envRefs: [],
      adapters: [
        {
          id: "claude",
          binary: "claude",
          path: null,
          source: "path",
          available: true,
          version,
          error: null,
          smoke: {
            ...ok,
            readOnlySession: { ...ok, probeVersion: 1, staleReason: null },
            capabilityEnforcement: ok,
            conversationV1: {
              purpose: "project_agent_conversation",
              hostKey,
              runnerProfileDigest: runnerSmokeProfileDigest(
                runnerSupervisorInput({ snapshot: runnerSnapshot }),
              ),
              policyDigest: conversationPolicyDigest(
                isolationDecision.policyDigest,
              ),
              status: "ok",
              adapter: "claude",
              adapterVersion: version,
              mode: "isolated",
              permissionMode: "default",
              os: "linux",
              homePolicy: "ephemeral",
              environmentPolicy: "provider_only",
              toolsDenied: true,
              mcpDenied: true,
              nativeSubagentsDenied: true,
              probeVersion: 1,
              checkedAt,
            },
          },
        },
      ],
    },
  };
}

/** Use the canonical fake host event sink with only the Linux create proof scripted.
 * This tests Web's durable owner and event projections, not Linux confinement.
 */
export function scriptConversationHost(fake: FakeExecutionHost) {
  const receipts = new Map<
    string,
    () => ReturnType<typeof makeV2CreateReceipt>
  >();

  fake.transport.createSession = async (request) => {
    const sessionId = randomUUID();
    const acpSessionId = randomUUID();
    const { runId, assignmentId, assignmentEpoch } = request.fence;
    const executionId = randomUUID();

    receipts.set(runId, () =>
      makeV2CreateReceipt({
        envelope: request,
        sessionId,
        acpSessionId,
        executionId,
        hostKey: fake.identity.hostKey,
        driver: "linux_bwrap",
        streamId: randomUUID(),
        sequence: "0",
        retired: {
          reason: "scope_empty",
          observedAt: new Date().toISOString(),
        },
      }),
    );
    fake.sessions.set(sessionId, {
      runId,
      sessionId,
      acpSessionId,
      assignmentEpoch,
      assignmentId,
      stepId: "agent",
      sessionName: "default",
      executionWorkspaceId: request.payload.executionWorkspaceId,
      createdByCommandId: request.command.id,
      status: "live",
      steeringSupported: false,
    });

    return {
      sessionId,
      acpSessionId,
      steeringSupported: false,
      isolationApplied: {
        ...makeIsolationApplied(request, sessionId, executionId),
        driver: "linux_bwrap",
      },
    };
  };

  return async (db: Db, host: ExecutionHost, runId: string) => {
    const storeId = await readIsolationReceiptStore(db, host);
    const receipt = receipts.get(runId)?.();

    if (!storeId || !receipt)
      throw new Error("Missing controlled host receipt");

    return db.transaction((tx) =>
      foldSessionIsolationRetirement(tx, {
        host: { id: host.id, hostKey: host.hostKey, storeId },
        commandId: receipt.commandId,
        receipt,
      }),
    );
  };
}

/** Build the canonical fixture Linux bwrap isolation capability for private conversations. */
export function conversationIsolationCapabilityFixture(input: Readonly<{
  hostKey: string;
  storeId: string;
  bootId: string;
  build?: string;
}>) {
  return parseIsolationCapability({
    version: 1,
    hostKey: input.hostKey,
    storeId: input.storeId,
    bootId: input.bootId,
    build: input.build ?? "fixture",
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
}

export async function controlledConversationCapabilities(
  fake: FakeExecutionHost,
  storeId: string,
) {
  const { hostKey, bootId } = fake.identity;
  const isolation = conversationIsolationCapabilityFixture({
    hostKey,
    storeId,
    bootId,
  });
  const capabilities = await fake.transport.capabilities();

  if (!capabilities) throw new Error("Expected fake transport capabilities");

  return {
    ...capabilities,
    eventStream: true,
    asyncPrompt: true,
    runtimeObjects: true,
    workspaceProtocol: [1] as [1],
    isolation,
  };
}

/** Retain local test receipts for the two workspace phases. This never launches a provider. */
export async function completeConversationWorkspace(
  database: { db: Db },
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
