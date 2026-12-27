import type { IsolationIntent } from "../../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";
import type { ProtectedMcpGrant } from "../../protected-mcp-authority";
import type { McpServerInput } from "../../types";
import type { resolveProtectedMcpAuthority } from "../../protected-mcp-authority";

import { randomUUID } from "node:crypto";

import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";
import { StartSessionRequestSchema } from "../../types";

export const fixtureDigest = "b".repeat(64);

export function authorityFixture(kind: "project" | "company") {
  const { commandId, runId, assignmentId, hostSessionId, executionId } = {
    commandId: randomUUID(),
    runId: randomUUID(),
    assignmentId: randomUUID(),
    hostSessionId: randomUUID(),
    executionId: randomUUID(),
  };
  const identity = {
    hostKey: "h1_" + "a".repeat(32),
    storeId: randomUUID(),
    bootId: randomUUID(),
  };
  const workspaceId = "ws_" + "c".repeat(32);
  const policy: EffectiveIsolationPolicy = {
    version: 1,
    workspace: kind === "project" ? "worktree" : "none",
    network: "none",
    destinationIds: [],
    serviceIds: [],
    toolIds: [],
    mcpIds: ["maister"],
    readOnlyRootIds: [],
    writableRootIds: [],
    hardLimits: [],
    limits: {
      timeoutMs: 60_000,
      memoryBytes: 1_073_741_824,
      cpuMillicores: 1000,
      processes: 16,
    },
  };
  const intent: IsolationIntent = {
    version: 1,
    policy,
    policyDigest: isolationPolicyDigest(policy),
    authorityDigest: fixtureDigest,
    target: {
      ...identity,
      capabilityDigest: fixtureDigest,
      workspace: { id: workspaceId, generation: 1 },
    },
    owner: {
      kind: "acp_session",
      commandId,
      runId,
      assignmentId,
      assignmentEpoch: 1,
      slot: "default",
    },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const webOrigin = "https://web.example.invalid";
  const facade: McpServerInput = {
    name: "maister",
    platformOrigin: "maister_facade",
    transport: "stdio",
    env: {
      MAISTER_API_BASE_URL: webOrigin,
      MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
      MAISTER_MCP_TOOLSET: kind === "project" ? "flow-node" : "company",
      ...(kind === "project"
        ? {
            MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
            MAISTER_SCOPED_ASK_VERSION: "2",
          }
        : { MAISTER_NATIVE_MEDIA_ASK_OWNER: "specialist" }),
    },
  };
  const request = StartSessionRequestSchema.parse({
    executionWorkspaceId: workspaceId,
    sessionName: "default",
    stepId: "fixture",
    ...(kind === "project" ? { nodeAttemptId: "attempt-1" } : {}),
    executor: { agent: "codex", model: "fixture" },
    mcpServers: [facade],
  });
  let phase: "registered" | "applied" = "registered";
  let receiptPhase: "accepted" | "completed" = "accepted";
  let companyRevision = 1;
  let projectRevision = "1";
  let grantCurrent = true;
  const grant: ProtectedMcpGrant = {
    executionId,
    authorityDigest: fixtureDigest,
    hostSessionId,
    mcpId: "maister",
    webOrigin,
    facade,
    stepId: request.stepId,
    nodeAttemptId: request.nodeAttemptId,
    binding:
      kind === "company"
        ? {
            kind: "company",
            companyId: "company-1",
            grantRevision: 1,
            digest: fixtureDigest,
          }
        : {
            kind: "project",
            repositoryId: "repo-1",
            grantRevision: "1",
            sourceRevision: "source-1",
          },
    isCurrent: () => grantCurrent,
  };
  const input: Parameters<typeof resolveProtectedMcpAuthority>[0] = {
    intent,
    request,
    grant,
    hostSessionId,
    installedFacade: {
      command: "/opt/maister/node",
      entry: "/opt/maister/mcp.js",
    },
    reservation: {
      executionId,
      owner: {
        kind: "acp_session",
        commandId,
        runId,
        assignmentId,
        epoch: 1,
        slot: "default",
      },
      driver: "darwin_seatbelt",
      authorityDigest: fixtureDigest,
      requestDigest: fixtureDigest,
      policyDigest: intent.policyDigest,
      capabilityDigest: fixtureDigest,
      workspace: { handle: workspaceId, generation: 1 },
      physical: { key: fixtureDigest, generation: 1 },
      nextRetryAt: intent.expiresAt,
    },
    state: {
      ...identity,
      getWorkspace: () => ({
        runId,
        realPath: "/worktrees/fixture",
        releasedAt: null,
        projectSlug: kind === "project" ? "repo-1" : "_company",
        companyId: kind === "company" ? "company-1" : null,
      }),
      getFence: () => ({ assignmentId, epoch: 1 }),
      getWorkspaceExecutionState: () => ({
        inputDigest: fixtureDigest,
        materializationDigest: fixtureDigest,
        generation: 1,
      }),
      isolation: {
        get: () => ({
          phase,
          command_id: commandId,
          authority_digest: fixtureDigest,
          request_digest: fixtureDigest,
          native_scope_key: "100",
        }),
      },
      getReceipt: () => ({
        phase: receiptPhase,
        hostSessionId: null,
        requestDigest: fixtureDigest,
        body: {
          sessionId: hostSessionId,
          acpSessionId: "fixture-acp",
          steeringSupported: false,
          isolationApplied: {
            version: 1,
            executionId,
            hostSessionId,
            driver: "darwin_seatbelt",
            class: "isolated",
            appliedAt: new Date().toISOString(),
            authorityDigest: fixtureDigest,
            policyDigest: intent.policyDigest,
            owner: intent.owner,
            target: intent.target,
          },
        },
      }),
      getActiveCompanyBinding: (id) =>
        id === "company-1"
          ? {
              companyId: id,
              revision: companyRevision,
              digest: fixtureDigest,
              removedAt: null,
              appliedAt: intent.expiresAt,
            }
          : undefined,
      boundRepository: (id, revision, source) =>
        id === "repo-1" && revision === projectRevision && source === "source-1"
          ? "repository"
          : undefined,
    },
  };

  return {
    input,
    apply() {
      phase = "applied";
      receiptPhase = "completed";
    },
    bumpCompany() {
      companyRevision++;
    },
    bumpProject() {
      projectRevision = "2";
    },
    loseAttempt() {
      grantCurrent = false;
    },
  };
}
