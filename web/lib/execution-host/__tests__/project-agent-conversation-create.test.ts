import type { CreateSessionPayload } from "../contracts";
import type { CommandEnvelope } from "../types";

import { expect, it } from "vitest";

import { storeCreateIntent } from "../create-intent-contract";
import { SessionCreateOwnerSchema } from "../create-owner-contract";
import { asAssignmentId, asCommandId, asExecutionWorkspaceId } from "../types";

it("rejects ordinary session authority for a private turn, including malformed and foreign owners", () => {
  const owner = {
    variant: "project_agent_conversation",
    conversationId: "thread-a",
    turnRunId: "run-a",
    promptOrdinal: 0,
  } as const;
  const envelope: CommandEnvelope<CreateSessionPayload> = {
    command: {
      kind: "session.create",
      id: asCommandId("create-a"),
      issuedAt: "2026-01-01T00:00:00.000Z",
    },
    fence: {
      runId: owner.turnRunId,
      hostKey: "host",
      assignmentId: asAssignmentId("assigned-a"),
      assignmentEpoch: 1,
    },
    payload: {
      executionWorkspaceId: asExecutionWorkspaceId("workspace-a"),
      sessionName: "default",
      stepId: "agent",
      executor: { agent: "codex", model: "fixture" },
      readOnlySession: true,
    },
  };
  const input = {
    owner,
    envelope,
    generation: 0,
    sessionFallback: false,
    supersedesCommandId: null,
  };
  expect(() => storeCreateIntent(input)).toThrow(
    expect.objectContaining({
      code: "CONFLICT",
      details: expect.objectContaining({ invariant: "create_isolation_binding" }),
    }),
  );
  for (const change of [
    { conversationId: "" },
    { turnId: owner.turnRunId },
    { turnRunId: null },
    { promptOrdinal: 1 },
    { promptOrdinal: "0" },
  ]) {
    expect(
      SessionCreateOwnerSchema.safeParse({ ...owner, ...change }).success,
    ).toBe(false);
  }
  const foreign = { ...owner, turnRunId: "run-b" };
  const conflict = expect.objectContaining({
    code: "CONFLICT",
    details: expect.objectContaining({ reason: "command_invariant_conflict" }),
  });

  expect(() => storeCreateIntent({ ...input, owner: foreign })).toThrow(
    conflict,
  );
});
