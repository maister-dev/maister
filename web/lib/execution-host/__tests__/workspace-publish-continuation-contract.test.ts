import { describe, expect, it } from "vitest";

import { redactPayload } from "@/lib/execution-host/redact";
import {
  assertWorkspaceReceipt,
  retainedWorkspaceOperationRequest,
} from "@/lib/execution-host/workspace-prepare-delivery";
import {
  RetainedWorkspacePublishSchema,
  WorkspaceCommandReceiptSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import { validateStageCPublishReceipt } from "@/lib/execution-host/events/workspace-prepare-projector";
import {
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
  type WorkspacePublishReceipt,
} from "../../../../runtime/workspace-prepare";
import type { ExecutionCommand } from "@/lib/db/schema";

const PRIOR_HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const CLAIM_ID = "11111111-1111-4111-8111-111111111111";
const COMMAND_ID = "22222222-2222-4222-8222-222222222222";
const EVENT_ID = "33333333-3333-4333-8333-333333333333";
const STREAM_ID = "44444444-4444-4444-8444-444444444444";
const HOST_KEY = "eh_test_continuation_0001";
const WORKSPACE_HANDLE = `ws_${"d".repeat(32)}`;
const REVIEW_DIGEST = "c".repeat(64);
const PR_URL = "https://github.com/acme/demo/pull/42";

type PublishRetainedRequest = Extract<
  ReturnType<typeof retainedWorkspaceOperationRequest>,
  { command: { kind: "workspace.publish" } }
>;

function asPublishRequest(
  command: ExecutionCommand,
): PublishRetainedRequest {
  const request = retainedWorkspaceOperationRequest(command, HOST_KEY);

  if (!("publication" in request.payload)) {
    throw new Error(`Expected workspace.publish request, got ${request.command.kind}`);
  }

  return request as PublishRetainedRequest;
}

function makePersistedPublishCommand(
  rawPayload: Record<string, unknown>,
): ExecutionCommand {
  const redacted = redactPayload("workspace.publish", rawPayload);

  return {
    id: COMMAND_ID,
    runId: "run-successor",
    executionAssignmentId: "assign-1",
    executionHostId: "host-1",
    assignmentEpoch: 1,
    kind: "workspace.publish",
    targetSessionId: WORKSPACE_HANDLE,
    payload: redacted,
    state: "sent",
    transportState: "sent",
    attempts: 1,
    maxAttempts: 3,
    driverless: true,
    result: null,
    lastError: null,
    nextAttemptAt: null,
    retiredAt: null,
    createdAt: new Date("2026-12-30T10:00:00.000Z"),
    updatedAt: new Date("2026-12-30T10:00:00.000Z"),
  } as unknown as ExecutionCommand;
}

function buildCompletedPublishReceipt(args: {
  request: PublishRetainedRequest;
  pullRequest?: { url: string; number: number; reused: boolean };
}): Extract<WorkspacePublishReceipt, { phase: "completed" }> {
  const target = {
    kind: "workspace" as const,
    handle: WORKSPACE_HANDLE,
    generation: args.request.payload.generation,
  };
  const result = {
    publication: args.request.payload.publication,
    git: {
      generation: args.request.payload.generation,
      head: args.request.payload.expected.head,
      priorTarget: args.request.payload.expected.priorTarget,
      observedTarget: args.request.payload.expected.head,
    },
    ...(args.pullRequest ? { pullRequest: args.pullRequest } : {}),
  };

  return {
    operationId: "stageCPublish",
    phase: "completed",
    commandId: COMMAND_ID,
    streamId: STREAM_ID,
    eventId: EVENT_ID,
    owner: args.request.owner,
    target,
    requestSha256: workspaceCommandRequestDigest(args.request, {
      operationId: "stageCPublish",
      target,
    }),
    outcomeSha256: workspaceEvidenceDigest(result),
    result,
  };
}

describe("workspace.publish addressed continuation contract (F22)", () => {
  it("preserves updateExisting across redaction, schema readback, digest, and reused-PR receipt projection", () => {
    const rawPayload = {
      claimId: CLAIM_ID,
      generation: 3,
      fence: 7,
      reviewDigest: REVIEW_DIGEST,
      grantRevision: "12",
      publication: "push",
      repositoryDigest: "d".repeat(64),
      deliveryPolicy: {
        strategy: "pull_request",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        credential: "ghp_secret_must_never_persist",
      },
      expected: {
        head: NEW_HEAD,
        remoteId: "proj-1",
        targetRef: "refs/heads/feature/cart",
        priorTarget: PRIOR_HEAD,
      },
      updateExisting: {
        mode: "existing_only",
        predecessorRunId: "run-predecessor",
        expectedPriorHead: PRIOR_HEAD,
        baseRef: "refs/heads/main",
        baseCommit: "e".repeat(40),
        pullRequest: {
          number: 42,
          url: PR_URL,
          baseRef: "refs/heads/main",
        },
      },
      // Sensitive extra fields must still be stripped by allowlist redaction.
      credential: "ghp_secret_must_never_persist",
    };

    const persisted = makePersistedPublishCommand(rawPayload);

    expect(persisted.payload).not.toHaveProperty("credential");
    expect(persisted.payload.updateExisting).toEqual({
      mode: "existing_only",
      predecessorRunId: "run-predecessor",
      expectedPriorHead: PRIOR_HEAD,
      baseRef: "refs/heads/main",
      baseCommit: "e".repeat(40),
      pullRequest: {
        number: 42,
        url: PR_URL,
        baseRef: "refs/heads/main",
      },
    });

    const parsed = RetainedWorkspacePublishSchema.safeParse(persisted.payload);

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.publication).toBe("push");
    expect(parsed.data.repositoryDigest).toBe(rawPayload.repositoryDigest);
    expect(parsed.data.deliveryPolicy).toEqual({
      strategy: "pull_request",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    });
    expect(parsed.data.updateExisting?.pullRequest?.number).toBe(42);

    const request = asPublishRequest(persisted);

    expect(request.payload.updateExisting).toEqual(rawPayload.updateExisting);
    expect(request.payload).not.toHaveProperty("deliveryPolicy");
    expect(request.payload).not.toHaveProperty("repositoryDigest");

    // Supervisor emits `publication: "push"` + verified reused PR receipt.
    const validReceipt = buildCompletedPublishReceipt({
      request,
      pullRequest: { url: PR_URL, number: 42, reused: true },
    });

    // R01 / F22: Web HTTP, WSS, and projector ingress all parse through
    // WorkspaceCommandReceiptSchema before domain validation runs.
    expect(WorkspaceCommandReceiptSchema.safeParse(validReceipt).success).toBe(
      true,
    );
    expect(
      WorkspaceCommandReceiptSchema.safeParse(
        buildCompletedPublishReceipt({
          request,
          pullRequest: { url: PR_URL, number: 42, reused: false },
        }),
      ).success,
    ).toBe(false);

    expect(() =>
      assertWorkspaceReceipt(persisted, HOST_KEY, validReceipt),
    ).not.toThrow();
    expect(
      validateStageCPublishReceipt({
        payload: request.payload,
        receipt: validReceipt,
      }),
    ).toBe(true);

    // Negative controls: newly created PR (`reused: false`), wrong PR number,
    // wrong URL, or missing PR must all be rejected.
    expect(
      validateStageCPublishReceipt({
        payload: request.payload,
        receipt: buildCompletedPublishReceipt({
          request,
          pullRequest: { url: PR_URL, number: 42, reused: false },
        }),
      }),
    ).toBe(false);
    expect(
      validateStageCPublishReceipt({
        payload: request.payload,
        receipt: buildCompletedPublishReceipt({
          request,
          pullRequest: {
            url: "https://github.com/acme/demo/pull/99",
            number: 99,
            reused: true,
          },
        }),
      }),
    ).toBe(false);
    expect(
      validateStageCPublishReceipt({
        payload: request.payload,
        receipt: buildCompletedPublishReceipt({ request }),
      }),
    ).toBe(false);
  });

  it("still forbids observed pullRequest on non-PR push continuations and plain pushes", () => {
    const branchOnlyPush = makePersistedPublishCommand({
      claimId: CLAIM_ID,
      generation: 3,
      fence: 8,
      publication: "push",
      expected: {
        head: NEW_HEAD,
        remoteId: "proj-1",
        targetRef: "refs/heads/feature/no-pr",
        priorTarget: PRIOR_HEAD,
      },
      updateExisting: {
        mode: "existing_only",
        predecessorRunId: "run-predecessor",
        expectedPriorHead: PRIOR_HEAD,
      },
    });

    const request = asPublishRequest(branchOnlyPush);

    expect(
      validateStageCPublishReceipt({
        payload: request.payload,
        receipt: buildCompletedPublishReceipt({ request }),
      }),
    ).toBe(true);
    expect(
      validateStageCPublishReceipt({
        payload: request.payload,
        receipt: buildCompletedPublishReceipt({
          request,
          pullRequest: { url: PR_URL, number: 42, reused: true },
        }),
      }),
    ).toBe(false);
  });
});
