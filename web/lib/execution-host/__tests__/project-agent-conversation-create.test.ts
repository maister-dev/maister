import type { CreateSessionPayload } from "../contracts";
import type { CommandEnvelope } from "../types";

import { expect, it } from "vitest";

import { readCreateIntent, storeCreateIntent } from "../create-intent-contract";
import { SessionCreateOwnerSchema } from "../create-owner-contract";
import { redactPayload } from "../redact";
import { asAssignmentId, asCommandId, asExecutionWorkspaceId } from "../types";

it("binds a private session create to its exact turn Run on write and replay", () => {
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
  const intent = storeCreateIntent(input);
  const row = {
    id: envelope.command.id,
    kind: envelope.command.kind,
    createdAt: new Date(envelope.command.issuedAt),
    runId: envelope.fence.runId,
    executionAssignmentId: envelope.fence.assignmentId,
    assignmentEpoch: envelope.fence.assignmentEpoch,
    payload: redactPayload("session.create", envelope.payload),
    createIntent: intent,
  };

  expect(readCreateIntent(row, envelope.fence.hostKey).intent).toMatchObject({
    owner,
    operationKey: "project-agent-conversation-create:run-a:0",
  });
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
  for (const replacement of [
    { ...intent, operationKey: "agent-create:run-a:0" },
    {
      ...intent,
      owner: foreign,
      operationKey: "project-agent-conversation-create:run-b:0",
    },
  ]) {
    expect(() =>
      readCreateIntent(
        { ...row, createIntent: replacement },
        envelope.fence.hostKey,
      ),
    ).toThrow(conflict);
  }
});
