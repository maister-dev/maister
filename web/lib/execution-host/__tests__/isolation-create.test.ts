import type { CommandEnvelope } from "../types";
import type { CreateSessionPayload } from "../contracts";
import type { Db } from "../db";
import type { ExecutionAssignment } from "@/lib/db/schema";
import type { IsolationIntent } from "../../../../runtime/execution-isolation";
import type { OperationalHostBaselineV3 } from "@/lib/run-results/operational-types";

import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { is, SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { flowYamlV1Schema } from "@/lib/config.schema";
import {
  agents,
  executionHosts,
  executionIsolationBindings,
  flowRevisions,
  operationalIntegrityObservations,
  platformRuntimeSettings,
  runs,
  runSessionIncarnations,
  runSessions,
  workspaces,
} from "@/lib/db/schema";
import { readCreateIntent, storeCreateIntent } from "../create-intent";
import {
  assertSameProtectedCreate,
  buildOfflineSessionIntent,
  readOfflineAdmission,
  readOperationalResume,
} from "../session-isolation";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import {
  isolationCapabilityDigest,
  type IsolationCapability,
} from "../../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";
import { redactPayload } from "../redact";
import { asCommandId, asExecutionWorkspaceId } from "../types";

const flowAuthorityMock = vi.hoisted(() => ({
  rereadTaskFlowIsolationAuthority: vi.fn(),
}));
const preflightMock = vi.hoisted(() => ({
  requireProtectedRunnerReadiness: vi.fn(),
}));

vi.mock("@/lib/execution-isolation/flow-authority", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execution-isolation/flow-authority")>();

  return {
    ...actual,
    rereadTaskFlowIsolationAuthority:
      flowAuthorityMock.rereadTaskFlowIsolationAuthority,
  };
});

vi.mock("@/lib/execution-isolation/preflight", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execution-isolation/preflight")>();

  return {
    ...actual,
    requireProtectedRunnerReadiness:
      preflightMock.requireProtectedRunnerReadiness,
  };
});

const dialect = new PgDialect();

type ProtectedCreate = CommandEnvelope<CreateSessionPayload & { isolationIntent: IsolationIntent }>;
const document = parse(
  readFileSync(new URL("../../../../docs/api/execution-isolation.schema.yaml", import.meta.url), "utf8"),
) as { "x-examples": { protectedCreate: { request: ProtectedCreate } } };
const envelope = document["x-examples"].protectedCreate.request;
const { payload, fence, command } = envelope;
const frozen = payload.isolationIntent;

function store(request: ProtectedCreate): ReturnType<typeof storeCreateIntent> {
  return storeCreateIntent({
    envelope: request,
    owner: { variant: "agent", turnId: "turn-1", promptOrdinal: 0 },
    generation: 0,
    sessionFallback: false,
    supersedesCommandId: null,
  });
}

describe("protected session.create private journal", () => {
  it("binds the one approved offline slot without extending its deadline or enabling a companion", () => {
    const policy = { ...frozen.policy, toolIds: [] };
    const slot = {
      version: 1, slot: "default", required: true, runnerId: payload.runner!.runnerId,
      policy, policyDigest: isolationPolicyDigest(policy),
      sourceRevisions: {
        platform: 1, project: { id: "project", revision: 1 },
        runner: { id: payload.runner!.runnerId, revision: 1 }, authorityDigest: frozen.authorityDigest,
      },
    } as const;
    const { isolationIntent: _protection, ...request } = payload;
    const input = {
      source: { kind: "agent" } as const,
      owner: { variant: "agent", turnId: "turn-1", promptOrdinal: 0 } as const,
      runner: { ...testRunnerSnapshot(slot.runnerId, "codex"), model: payload.runner!.model },
      slot, target: frozen.target, authorityDigest: frozen.authorityDigest,
      issuedAt: new Date(command.issuedAt), commandId: command.id, fence, request,
    };
    expect(buildOfflineSessionIntent(input)).toEqual({
      ...frozen, policy, policyDigest: slot.policyDigest,
    });
    const facadePolicy = { ...policy, mcpIds: ["maister"] };
    const descriptor = {
      name: "maister", platformOrigin: "maister_facade", transport: "stdio",
      env: { MAISTER_API_BASE_URL: "https://board.example", MAISTER_MCP_TOOLSET: "project-run",
        MAISTER_PROJECT_TOKEN: "fixture-run-token" },
    } as const;
    const paired = {
      ...input,
      webOrigin: descriptor.env.MAISTER_API_BASE_URL,
      slot: { ...slot, policy: facadePolicy, policyDigest: isolationPolicyDigest(facadePolicy) },
      request: { ...request, mcpServers: [descriptor] },
    };
    expect(buildOfflineSessionIntent(paired).policy.mcpIds).toEqual(["maister"]);
    for (const invalid of [
      { ...paired, request },
      { ...paired, slot },
      { ...paired, webOrigin: "https://other.example" },
      { ...paired, request: { ...request, mcpServers: [descriptor, descriptor] } },
      { ...paired, request: { ...request, mcpServers: [{ ...descriptor, command: "/unreviewed" }] } },
      { ...paired, request: { ...request, mcpServers: [{ ...descriptor,
        env: { ...descriptor.env, MAISTER_MCP_TOOLSET: "company" } }] } },
    ]) expect(() => buildOfflineSessionIntent(invalid)).toThrow(
      expect.objectContaining({ details: { reason: "isolation_unavailable" } }),
    );
    const nodeAttemptId = "1c4df80d-67ac-4cd2-9eed-fe62e07bf297";
    const flow = {
      ...input,
      source: { kind: "flow", stepId: request.stepId } as const,
      owner: { variant: "node", nodeAttemptId, promptOrdinal: 1 } as const,
      request: {
        ...request, nodeAttemptId,
        capabilityProfileObjectId: "84283665-675a-505d-a492-3dd3a4085b02",
        capabilityInstructionsObjectId: "9deabca8-91a5-5067-8798-bbf37ae43338",
      },
    };
    expect(buildOfflineSessionIntent(flow)).toEqual({
      ...frozen, policy, policyDigest: slot.policyDigest,
    });
    expect(buildOfflineSessionIntent({ ...flow, request: { ...request, nodeAttemptId } })).toEqual({
      ...frozen, policy, policyDigest: slot.policyDigest,
    });
    for (const stale of [
      { ...flow, source: input.source },
      { ...flow, owner: input.owner },
      { ...flow, request: { ...flow.request, stepId: "another" } },
      { ...flow, request: { ...flow.request, nodeAttemptId: command.id } },
      { ...flow, request: { ...flow.request, capabilityInstructionsObjectId: undefined } },
      { ...flow, request: { ...flow.request, capabilityProfileObjectId: flow.request.capabilityInstructionsObjectId } },
      { ...input, request: flow.request },
      { ...input, request: { ...request, runner: { ...payload.runner!, model: "other" },
        executor: { ...request.executor, model: "other" } } },
      { ...input, authorityDigest: "f".repeat(64) },
      { ...input, slot: { ...slot, runnerId: "other" } },
      { ...input, request: { ...request, autoApprovePermissions: true } },
      { ...input, request: { ...request, adapterLaunch: { preArgs: ["--config"] } } },
      { ...input, request: { ...request, capabilityProfileObjectId: "object" } },
      { ...input, request: { ...request, executor: { ...request.executor, env: { UNREVIEWED: "true" } } } },
    ]) {
      expect(() => buildOfflineSessionIntent(stale)).toThrow(
        expect.objectContaining({ code: "PRECONDITION", details: { reason: "isolation_unavailable" } }),
      );
    }
  });

  it.each([
    ["none", true],
    ["repo_read", true],
    ["worktree", false],
  ] as const)("T35 preserves ACP permission arbitration for a protected %s operational agent", (workspace, readOnlySession) => {
    const policy = { ...frozen.policy, workspace, toolIds: [] } as const;
    const policyDigest = isolationPolicyDigest(policy);
    const { isolationIntent: _protection, ...request } = payload;
    const input = {
      source: { kind: "agent", operational: workspace } as const,
      owner: { variant: "agent", turnId: "turn-1", promptOrdinal: 0 } as const,
      runner: { ...testRunnerSnapshot(payload.runner!.runnerId, "codex"), model: payload.runner!.model },
      slot: {
        version: 1, slot: "default", required: true, runnerId: payload.runner!.runnerId,
        policy, policyDigest,
        sourceRevisions: {
          platform: 1, project: { id: "project", revision: 1 },
          runner: null, authorityDigest: frozen.authorityDigest,
        },
      } as const,
      target: frozen.target, authorityDigest: frozen.authorityDigest,
      issuedAt: new Date(command.issuedAt), commandId: command.id, fence,
      request: { ...request, stepId: "agent", agentKind: "operational", readOnlySession } as const,
    };
    expect(buildOfflineSessionIntent(input)).toMatchObject({ policy, policyDigest });
    for (const invalid of readOnlySession ? [false, undefined] : [true]) {
      expect(() => buildOfflineSessionIntent({
        ...input, request: { ...input.request, readOnlySession: invalid },
      })).toThrow(expect.objectContaining({ details: { reason: "isolation_unavailable" } }));
    }
  });

  it("compares concurrent intents using the winner's identity and deadline", () => {
    const issuedAt = new Date(command.issuedAt);
    const later = { ...frozen,
      owner: { ...frozen.owner, commandId: "07712510-3129-4000-aacb-6c2735992c52" },
      expiresAt: new Date(Date.parse(frozen.expiresAt) + 1000).toISOString(),
    };
    const candidate = { ...payload, isolationIntent: later };
    expect(() => assertSameProtectedCreate(envelope, candidate, new Date(issuedAt.getTime() + 1000))).not.toThrow();
    expect(() => assertSameProtectedCreate(envelope, { ...candidate, stepId: "different" }, issuedAt))
      .toThrow("session creation intent failed validation");
  });

  it("preserves the approved intent for replay and keeps it out of the public ledger", () => {
    const intent = store(envelope);
    const projected = redactPayload("session.create", payload);
    const row = {
      createIntent: intent,
      id: command.id,
      kind: command.kind,
      createdAt: new Date(command.issuedAt),
      runId: fence.runId,
      executionAssignmentId: fence.assignmentId,
      assignmentEpoch: fence.assignmentEpoch,
      payload: projected,
    };

    expect(intent.isolationIntent).toEqual(frozen);
    expect(projected).not.toHaveProperty("isolationIntent");
    expect(readCreateIntent(row, fence.hostKey).envelope).toEqual(envelope);
    if (!intent.isolationIntent) throw new Error("Missing private intent");
    const changed = { ...intent.isolationIntent, authorityDigest: "1".repeat(64) };
    for (const replacement of [undefined, changed]) {
      expect(() => readCreateIntent({
        ...row,
        createIntent: { ...intent, isolationIntent: replacement },
      }, fence.hostKey)).toThrow("session creation intent failed validation");
    }
  });

  it("rejects a valid policy paired with a different command, assignment, workspace or owner before journal admission", () => {
    for (const request of [
      { ...envelope, command: { ...command, id: asCommandId(fence.assignmentId) } },
      { ...envelope, fence: { ...fence, assignmentEpoch: fence.assignmentEpoch + 1 } },
      { ...envelope, payload: { ...payload, executionWorkspaceId: asExecutionWorkspaceId("ws_00000000000000000000000000000000") } },
      { ...envelope, payload: { ...payload, sessionName: "other" } },
      { ...envelope, payload: { ...payload, isolationIntent: { ...frozen, policyDigest: "1".repeat(64) } } },
    ]) {
      expect(() => store(request)).toThrow("session creation intent failed validation");
    }
  });
});

describe("readOfflineAdmission and readOperationalResume", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("resolves flowPlatformMcp when a trailing human review node follows the ai_coding author node", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ms-flow-human-"));

    tempDirs.push(dir);
    const agentPath = join(dir, "author.md");

    await writeFile(
      agentPath,
      [
        "---",
        "name: Author",
        "description: Author agent",
        "workspace: worktree",
        "mode: session",
        "triggers: [flow]",
        "platform_mcp: true",
        "risk_tier: standard",
        "---",
        "Write changes cleanly.",
      ].join("\n"),
      "utf8",
    );

    vi.stubEnv("MAISTER_API_BASE_URL", "https://board.example");

    const projectId = "proj-1";
    const runId = "run-1";
    const assignmentId = "assign-1";
    const hostId = "host-1";
    const flowRevisionId = "rev-1";
    const workspaceHandle = asExecutionWorkspaceId(
      "ws_11111111111111111111111111111111",
    );
    const policy = { ...frozen.policy, toolIds: [], mcpIds: ["maister"] };
    const slot = {
      version: 1,
      slot: "default",
      required: true,
      runnerId: payload.runner!.runnerId,
      policy,
      policyDigest: isolationPolicyDigest(policy),
      sourceRevisions: {
        platform: 1,
        project: { id: projectId, revision: 1 },
        runner: { id: payload.runner!.runnerId, revision: 1 },
        authorityDigest: frozen.authorityDigest,
      },
    } as const;
    const capability: IsolationCapability = {
      version: 1,
      hostKey: fence.hostKey,
      storeId: frozen.target.storeId,
      bootId: frozen.target.bootId,
      build: "test",
      os: "darwin",
      osVersion: "26.0.0",
      arch: "arm64",
      driver: "darwin_seatbelt",
      driverVersion: "1",
      profiles: [
        {
          workloadClass: "acp_session",
          workspace: "worktree",
          network: "none",
          hardLimits: [],
          projectRunMcp: true,
        },
      ],
    };
    const manifest = flowYamlV1Schema.parse({
      schemaVersion: 1,
      name: "Flow with trailing human review",
      compat: { engine_min: "3.18.0" },
      ambient_memory_enabled: false,
      sessions: { default: { runner: { capability_agent: "codex" } } },
      nodes: [
        {
          id: "prep",
          type: "cli",
          action: { command: "echo ok" },
          transitions: { success: "author_step" },
        },
        {
          id: "author_step",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Implement feature" },
          settings: {
            workspaceAccess: "write",
            agent: "pkg:author",
            mcps: [],
          },
          transitions: { success: "human_review" },
        },
        {
          id: "human_review",
          type: "human",
          finish: {
            human: {
              decisions: ["approve", "rework"],
              commentsVar: "review_comments",
            },
          },
          rework: {
            allowedTargets: ["author_step"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            commentsVar: "review_comments",
          },
          transitions: { approve: "done", rework: "author_step" },
        },
      ],
    });

    const runner = {
      ...testRunnerSnapshot(slot.runnerId, "codex"),
      model: payload.runner!.model,
    };

    flowAuthorityMock.rereadTaskFlowIsolationAuthority.mockImplementation(
      async (_db: unknown, _owner: unknown, options?: { platformMcp?: unknown }) => ({
        authority: {
          kind: "project",
          ownerId: projectId,
          authorityDigest: frozen.authorityDigest,
          grants: options?.platformMcp ? { mcpIds: ["maister"] } : {},
        },
        workload: {
          demand: { workspace: "worktree", network: "none" },
        },
        runner,
        probeCount: 0,
        commands: [{ nodeId: "prep", workload: "cli" }],
        authorId: "author_step",
        workspace: null,
      }),
    );
    preflightMock.requireProtectedRunnerReadiness.mockResolvedValue(undefined);

    let currentStepId = "author_step";

    const fakeDb = {
      select: (columns?: Record<string, unknown>) => ({
        from: (table: unknown) => {
          const resolveRows = () => {
            if (table === runs) {
              if (columns && "taskLaunchIntentId" in columns) {
                return [
                  {
                    taskLaunchIntentId: null,
                    isolationCaptureVersion: 1,
                    isolationDecisions: { slots: [slot], workspace: null },
                  },
                ];
              }

              return [
                {
                  kind: "flow",
                  stepId: currentStepId,
                  projectId,
                  agentId: null,
                  agentKind: null,
                  agentWorkspace: null,
                  baseline: null,
                  flowRevisionId,
                },
              ];
            }
            if (table === platformRuntimeSettings) {
              return [{ isolationPolicy: { mcpIds: ["maister"] } }];
            }
            if (table === flowRevisions) {
              return [{ manifest }];
            }
            if (table === agents) {
              return [{ id: "pkg:author", sourcePath: agentPath }];
            }
            if (table === executionHosts) {
              return [
                {
                  id: hostId,
                  hostKey: fence.hostKey,
                  kind: "local_direct",
                  readiness: "ready",
                  retiredAt: null,
                  lastBootId: frozen.target.bootId,
                  capabilities: {
                    capabilityEvidence: {
                      evidenceVersion: 1,
                      sourceMode: "direct",
                      storeId: frozen.target.storeId,
                      bootId: frozen.target.bootId,
                      observedAt: new Date().toISOString(),
                    },
                    isolation: capability,
                  },
                },
              ];
            }
            if (table === workspaces) {
              return [
                {
                  id: workspaceHandle,
                  generation: 1,
                  materializationGeneration: 1,
                  rowId: "ws-row-1",
                  branch: "main",
                  baseCommit: "a".repeat(40),
                },
              ];
            }
            throw new Error("Unexpected table in readOfflineAdmission fakeDb");
          };

          const chain: Record<string, unknown> = {
            innerJoin: () => chain,
            where: () => chain,
            limit: () => chain,
            then: (resolve: (rows: unknown) => void) => resolve(resolveRows()),
          };

          return chain;
        },
      }),
    } as unknown as Db;

    const assignment = {
      id: assignmentId,
      runId,
      epoch: 1,
      executionHostId: hostId,
      executionWorkspaceId: workspaceHandle,
      placementReason: "launch",
    } as unknown as ExecutionAssignment;

    const admission = await readOfflineAdmission(fakeDb, assignment);

    expect(flowAuthorityMock.rereadTaskFlowIsolationAuthority).toHaveBeenCalledWith(
      fakeDb,
      { kind: "run", id: runId },
      { platformMcp: { enabled: true, askVersion: "2", agentId: "pkg:author" } },
    );
    expect(admission).toMatchObject({
      source: { kind: "flow", stepId: "author_step" },
      webOrigin: "https://board.example",
      target: {
        hostKey: fence.hostKey,
        capabilityDigest: isolationCapabilityDigest(capability),
      },
    });

    currentStepId = "human_review";
    flowAuthorityMock.rereadTaskFlowIsolationAuthority.mockClear();
    await expect(readOfflineAdmission(fakeDb, assignment)).rejects.toMatchObject({
      details: { reason: "isolation_unavailable" },
    });
    expect(flowAuthorityMock.rereadTaskFlowIsolationAuthority).toHaveBeenCalledWith(
      fakeDb,
      { kind: "run", id: runId },
      undefined,
    );
  });

  type ObservationRow = {
    id: string;
    runId: string;
    resourceId: string;
    executionHostId: string;
    hostStoreId: string;
    assignmentId: string;
    assignmentEpoch: number;
    stage: "capture" | "advance" | "verify";
    verifyPhase: string | null;
    attempt: number;
    generation: number;
    baselineDigest: string;
    verdict: "clean" | "changed" | "indeterminate";
    outboxSequence: bigint;
    observedAt: Date;
  };

  function makeResumeFixture(observations: ObservationRow[]) {
    const runId = "run-op-1";
    const resourceId = "res-1";
    const hostId = "host-1";
    const hostKey = fence.hostKey;
    const storeId = frozen.target.storeId;
    const assignmentId = "assign-op-1";
    const workspaceHandle = asExecutionWorkspaceId(
      "ws_22222222222222222222222222222222",
    );
    const baselineDigest = "b".repeat(64);
    const acpSessionId = "acp-sess-1";
    const queries: Array<{ whereSql: string; whereParams: unknown[]; orderBySql: string[] }> = [];

    const sortByOrder = (rows: ObservationRow[], orderBySql: string[]) => {
      const sorted = [...rows];

      sorted.sort((a, b) => {
        for (const expr of orderBySql) {
          let cmp = 0;

          if (expr.includes('"outbox_sequence"')) {
            cmp = a.outboxSequence === b.outboxSequence
              ? 0
              : a.outboxSequence > b.outboxSequence
                ? 1
                : -1;
          } else if (expr.includes('"attempt"')) {
            cmp = a.attempt - b.attempt;
          } else if (expr.includes('"observed_at"')) {
            cmp = a.observedAt.getTime() - b.observedAt.getTime();
          }
          if (cmp !== 0) return expr.includes(" desc") ? -cmp : cmp;
        }

        return 0;
      });

      return sorted;
    };

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          let capturedWhere: unknown = null;
          let capturedOrderBy: unknown[] = [];

          const resolveRows = () => {
            if (table === executionIsolationBindings) {
              const whereSql =
                capturedWhere && is(capturedWhere, SQL)
                  ? dialect.sqlToQuery(capturedWhere).sql
                  : "";

              if (whereSql.includes("<>")) return [];

              return [
                {
                  state: "retired",
                  retirementKind: "scope_empty",
                  assignmentId,
                  assignmentEpoch: 1,
                  executionHostId: hostId,
                  hostKey,
                  hostStoreId: storeId,
                  workspaceHandle,
                  workspaceGeneration: 1,
                  physicalRetiredAt: new Date("2026-12-22T11:00:00Z"),
                  retirementDigest: "r".repeat(64),
                },
              ];
            }
            if (table === runSessions) {
              return [{ id: "rs-1", acpSessionId }];
            }
            if (table === runSessionIncarnations) {
              return [
                {
                  id: "inc-1",
                  runId,
                  executionAssignmentId: assignmentId,
                  assignmentEpoch: 1,
                  executionHostId: hostId,
                  acpSessionId,
                  state: "checkpointed",
                },
              ];
            }
            if (table === operationalIntegrityObservations) {
              const compiledWhere =
                capturedWhere && is(capturedWhere, SQL)
                  ? dialect.sqlToQuery(capturedWhere)
                  : { sql: "", params: [] };
              const orderBySql = capturedOrderBy.map((item) =>
                is(item, SQL) ? dialect.sqlToQuery(item).sql : "",
              );

              queries.push({
                whereSql: compiledWhere.sql,
                whereParams: compiledWhere.params,
                orderBySql,
              });

              const { sql: whereSql, params: whereParams } = compiledWhere;
              let matched = observations.filter((row) => row.runId === runId);

              if (whereSql.includes(" in (")) {
                matched = matched.filter(
                  (row) =>
                    row.resourceId === resourceId &&
                    (row.stage === "capture" || row.stage === "advance") &&
                    row.verdict === "clean" &&
                    row.generation === 1,
                );
              } else if (whereSql.includes('"verify_phase"')) {
                matched = matched.filter(
                  (row) =>
                    row.resourceId === resourceId &&
                    row.assignmentId === assignmentId &&
                    row.assignmentEpoch === 1 &&
                    row.stage === "verify" &&
                    row.verifyPhase === "pre_resume",
                );
              } else if (whereSql.includes('"id" <>')) {
                const excludedId = whereParams[2];
                const filterHost = whereParams[3];
                const filterStore = whereParams[4];
                const minSeq = BigInt(String(whereParams[5]));
                const minObservedAt = new Date(String(whereParams[8]));

                matched = matched.filter(
                  (row) =>
                    row.stage === "verify" &&
                    row.id !== excludedId &&
                    ((row.executionHostId === filterHost &&
                      row.hostStoreId === filterStore &&
                      row.outboxSequence > minSeq) ||
                      ((row.executionHostId !== filterHost ||
                        row.hostStoreId !== filterStore) &&
                        row.observedAt.getTime() >= minObservedAt.getTime())),
                );
              } else {
                matched = matched.filter((row) => {
                  if (row.stage !== "verify") return false;
                  if (whereSql.includes('"execution_host_id"')) {
                    return row.executionHostId === hostId && row.hostStoreId === storeId;
                  }

                  return true;
                });
              }

              const sorted = sortByOrder(matched, orderBySql);

              return sorted.slice(0, 1);
            }
            throw new Error("Unexpected table in readOperationalResume fakeDb");
          };

          const chain: Record<string, unknown> = {
            where: (predicate: unknown) => {
              capturedWhere = predicate;

              return chain;
            },
            orderBy: (...cols: unknown[]) => {
              capturedOrderBy = cols;

              return chain;
            },
            limit: () => chain,
            then: (resolve: (rows: unknown) => void) => resolve(resolveRows()),
          };

          return chain;
        },
      }),
    } as unknown as Db;

    const baseline = {
      version: 3,
      generation: 1,
      resourceKind: "ephemeral_checkout",
      branch: "HEAD",
      head: "a".repeat(40),
      refs: {},
      baselineDigest,
      owner: {
        scopeKind: "project",
        scopeId: "proj-1",
        executionHostId: hostId,
        hostStoreId: storeId,
        workspaceId: "ws-row-1",
        workspaceHandle,
        workspaceGeneration: 1,
        resourceId,
      },
    } as unknown as OperationalHostBaselineV3;

    const input = {
      runId,
      assignment: {
        id: assignmentId,
        runId,
        epoch: 1,
        executionHostId: hostId,
      } as unknown as ExecutionAssignment,
      operational: "repo_read" as const,
      baseline,
      host: { id: hostId, hostKey },
      storeId,
      workspace: { rowId: "ws-row-1", id: workspaceHandle, generation: 1 },
    };

    return { fakeDb, input, queries, acpSessionId, baselineDigest, hostId, storeId, assignmentId, runId, resourceId };
  }

  it("orders pre_resume and same-host verify observations by outboxSequence ahead of skewed observedAt", async () => {
    const common = {
      runId: "run-op-1",
      resourceId: "res-1",
      executionHostId: "host-1",
      hostStoreId: frozen.target.storeId,
      assignmentId: "assign-op-1",
      assignmentEpoch: 1,
      attempt: 1,
      generation: 1,
      baselineDigest: "b".repeat(64),
    };

    // 1) Earlier clean pre_resume has skewed future observedAt, while higher outboxSequence is dirty -> must fail closed.
    {
      const { fakeDb, input, queries } = makeResumeFixture([
        {
          ...common,
          id: "obs-capture",
          stage: "capture",
          verifyPhase: null,
          verdict: "clean",
          outboxSequence: 1n,
          observedAt: new Date("2026-12-22T10:00:00Z"),
        },
        {
          ...common,
          id: "obs-pre-resume-old-skewed",
          stage: "verify",
          verifyPhase: "pre_resume",
          verdict: "clean",
          outboxSequence: 10n,
          observedAt: new Date("2026-12-22T12:00:00Z"),
        },
        {
          ...common,
          id: "obs-pre-resume-new-dirty",
          stage: "verify",
          verifyPhase: "pre_resume",
          verdict: "changed",
          outboxSequence: 11n,
          observedAt: new Date("2026-12-22T11:00:00Z"),
        },
      ]);

      expect(await readOperationalResume(fakeDb, input)).toBeUndefined();
      const preResumeOrder = queries.find((q) =>
        q.whereSql.includes('"verify_phase"'),
      )?.orderBySql;

      expect(preResumeOrder?.[0]).toContain('"outbox_sequence"');
    }

    // 2) Skewed future observedAt on an earlier same-host verify (outboxSequence 9 < 10) must not block clean pre_resume.
    {
      const { fakeDb, input, acpSessionId } = makeResumeFixture([
        {
          ...common,
          id: "obs-capture",
          stage: "capture",
          verifyPhase: null,
          verdict: "clean",
          outboxSequence: 1n,
          observedAt: new Date("2026-12-22T10:00:00Z"),
        },
        {
          ...common,
          id: "obs-pre-prompt-skewed",
          stage: "verify",
          verifyPhase: "pre_prompt",
          verdict: "clean",
          outboxSequence: 9n,
          observedAt: new Date("2026-12-22T13:00:00Z"),
        },
        {
          ...common,
          id: "obs-pre-resume-clean",
          stage: "verify",
          verifyPhase: "pre_resume",
          verdict: "clean",
          outboxSequence: 10n,
          observedAt: new Date("2026-12-22T12:00:00Z"),
        },
      ]);

      expect(await readOperationalResume(fakeDb, input)).toEqual({ acpSessionId });
    }

    // 3) Later same-host verify (outboxSequence 12 > 10) with skewed backward observedAt must fail closed.
    {
      const { fakeDb, input } = makeResumeFixture([
        {
          ...common,
          id: "obs-capture",
          stage: "capture",
          verifyPhase: null,
          verdict: "clean",
          outboxSequence: 1n,
          observedAt: new Date("2026-12-22T10:00:00Z"),
        },
        {
          ...common,
          id: "obs-pre-resume-clean",
          stage: "verify",
          verifyPhase: "pre_resume",
          verdict: "clean",
          outboxSequence: 10n,
          observedAt: new Date("2026-12-22T12:00:00Z"),
        },
        {
          ...common,
          id: "obs-later-verify-skewed-back",
          stage: "verify",
          verifyPhase: "terminal",
          verdict: "clean",
          outboxSequence: 12n,
          observedAt: new Date("2026-12-22T11:00:00Z"),
        },
      ]);

      expect(await readOperationalResume(fakeDb, input)).toBeUndefined();
    }

    // 4) Cross-host verify with observedAt >= preResumeObs.observedAt must fail closed, while earlier cross-host does not.
    {
      const base = [
        {
          ...common,
          id: "obs-capture",
          stage: "capture" as const,
          verifyPhase: null,
          verdict: "clean" as const,
          outboxSequence: 1n,
          observedAt: new Date("2026-12-22T10:00:00Z"),
        },
        {
          ...common,
          id: "obs-pre-resume-clean",
          stage: "verify" as const,
          verifyPhase: "pre_resume",
          verdict: "clean" as const,
          outboxSequence: 10n,
          observedAt: new Date("2026-12-22T12:00:00Z"),
        },
      ];

      const { fakeDb: blockingDb, input: blockingInput } = makeResumeFixture([
        ...base,
        {
          ...common,
          id: "obs-other-host-later",
          executionHostId: "host-other",
          hostStoreId: "store-other",
          stage: "verify",
          verifyPhase: "pre_resume",
          verdict: "clean",
          outboxSequence: 2n,
          observedAt: new Date("2026-12-22T12:00:00Z"),
        },
      ]);

      expect(await readOperationalResume(blockingDb, blockingInput)).toBeUndefined();

      const { fakeDb: allowedDb, input: allowedInput, acpSessionId } = makeResumeFixture([
        ...base,
        {
          ...common,
          id: "obs-other-host-earlier",
          executionHostId: "host-other",
          hostStoreId: "store-other",
          stage: "verify",
          verifyPhase: "pre_create",
          verdict: "clean",
          outboxSequence: 2n,
          observedAt: new Date("2026-12-22T11:59:59Z"),
        },
      ]);

      expect(await readOperationalResume(allowedDb, allowedInput)).toEqual({ acpSessionId });
    }
  });
});
