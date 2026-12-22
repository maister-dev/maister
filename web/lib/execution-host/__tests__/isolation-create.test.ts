import type { CommandEnvelope } from "../types";
import type { CreateSessionPayload } from "../contracts";
import type { IsolationIntent } from "../../../../runtime/execution-isolation";

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { readCreateIntent, storeCreateIntent } from "../create-intent";
import { assertSameProtectedCreate, buildOfflineSessionIntent } from "../session-isolation";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";
import { redactPayload } from "../redact";
import { asCommandId, asExecutionWorkspaceId } from "../types";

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
