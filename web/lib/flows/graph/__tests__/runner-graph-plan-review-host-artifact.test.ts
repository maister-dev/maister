import type { CompiledNode } from "@/lib/flows/graph/compile";

import { describe, expect, it, vi, beforeEach } from "vitest";

import { createPlanReviewDecisionRequests } from "@/lib/flows/graph/plan-review-decisions";

/**
 * Host-owned runs expose no web-visible worktree path (ADR-219 addressed
 * execution): the supervisor owns the physical checkout and the web DB row has
 * `worktree_path = NULL`. Plan-review artifacts are retained execution objects
 * resolved through the host runtime plane, so the plan-review pause must not
 * demand a local workspace path (regression: runs died at `plan_review` with
 * "has no workspace for artifact verification" before implementation started).
 */

const capturedHitlRequests: Array<Record<string, unknown>> = [];

const reviewArtifact = {
  id: "artifact-review-current",
  runId: "run-1",
  artifactDefId: "implementation-plan-review",
  nodeId: "review_plan",
  kind: "plan",
  producer: "runner",
  locator: { kind: "execution-object", objectId: "object-review" },
  hash: "a".repeat(64),
  validity: "current",
};

const documentArtifact = {
  id: "artifact-document-current",
  runId: "run-1",
  artifactDefId: "plan-document",
  nodeId: "write_plan",
  kind: "plan",
  producer: "runner",
  locator: { kind: "execution-object", objectId: "object-document" },
  hash: "b".repeat(64),
  validity: "current",
};

const artifactsByDefId = new Map<string, unknown>([
  [reviewArtifact.artifactDefId, reviewArtifact],
  [documentArtifact.artifactDefId, documentArtifact],
]);

const runtimeObjectBodies = new Map<string, Uint8Array>();

type MockDb = {
  insert: () => { values: (row: Record<string, unknown>) => Promise<void> };
  select: () => {
    from: (table: unknown) => { where: () => Promise<unknown[]> };
  };
  update: () => { set: () => { where: () => Promise<[]> } };
  transaction: <T>(fn: (tx: MockDb) => Promise<T>) => Promise<T>;
};

// hitlRequests selects (prior parents, existing parent) return no rows.
const mockDb: MockDb = {
  insert: () => ({
    values: (row) => Promise.resolve(),
  }),
  select: () => ({
    from: () => ({
      where: () => Promise.resolve([]),
    }),
  }),
  update: () => ({
    set: () => ({
      where: async () => [] as [],
    }),
  }),
  transaction: async <T>(fn: (tx: MockDb) => Promise<T>) => fn(mockDb),
};

vi.mock("@/lib/db/client", () => ({
  getDb: () => mockDb,
}));

vi.mock("@/lib/assignments/service", () => ({
  createHitlAssignmentForRun: vi.fn(async () => {}),
  systemCloseActiveAssignmentsForRun: vi.fn(async () => {}),
}));

vi.mock("@/lib/atomic", () => ({
  atomicWriteJson: vi.fn(async () => {}),
}));

vi.mock("@/lib/flows/graph/plan-review-decisions", () => ({
  createPlanReviewDecisionRequests: vi.fn(async () => []),
}));

vi.mock("@/lib/runs/hitl-create", () => ({
  createHitlRequest: vi.fn(async (_tx: unknown, values: Record<string, unknown>) => {
    capturedHitlRequests.push({ ...values });
  }),
  createHitlRequestIfAbsent: vi.fn(async () => undefined),
}));

vi.mock("@/lib/flows/graph/artifact-store", async (importOriginal) => ({
  ...(await importOriginal<
    Record<string, unknown>
  >()),
  getCurrentArtifact: vi.fn(async (_runId: string, artifactDefId: string) =>
    artifactsByDefId.get(artifactDefId),
  ),
}));

vi.mock("@/lib/execution-host/runtime-objects", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readRuntimeObjectContent: vi.fn(async (input: { objectId: string }) => {
    const bytes = runtimeObjectBodies.get(input.objectId);

    if (!bytes) throw new Error(`no fixture runtime object ${input.objectId}`);

    return {
      object: { sizeBytes: BigInt(bytes.byteLength) },
      content: { bytes },
    };
  }),
}));

// No prior input artifact on disk → always take the creation path.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();

  return {
    ...real,
    access: vi.fn(async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }),
    readFile: vi.fn(async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }),
    stat: vi.fn(async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }),
    unlink: vi.fn(async () => {}),
  };
});

const { runReviewHuman } = await import("@/lib/flows/graph/runner-graph");

const planReviewSettings = {
  plan_document_artifact: "plan-document",
  plan_review_artifact: "implementation-plan-review",
  comments_var: "review_comments",
  answers_var: "plan_answers",
  rework_transition: "rework",
  max_decision_reworks: 1,
};

function makePlanReviewNode(): CompiledNode {
  return {
    id: "review_plan",
    nodeType: "human",
    source: { kind: "node", node: {} as any },
    transitions: { approve: "done", rework: "implement" },
    gates: [],
    finishHuman: { decisions: ["approve", "rework"] },
    settings: { plan_review: planReviewSettings },
    retrySafe: false,
  } as unknown as CompiledNode;
}

// Host-owned run: no workspace row path is visible to the web tier.
const makeLoaded = (): any => ({
  run: {
    id: "run-1",
    projectId: "proj-1",
    companyId: null,
    taskId: null,
    status: "Running",
    currentStepId: "review_plan",
    flowVersion: "v1.0.0",
    budgetState: null,
    executionAssignmentId: null,
    flowDriverToken: null,
    executionPolicy: null,
  },
  projectSlug: "test-project",
});

const baseCtx = {
  runtimeRoot: "/tmp/test-root",
  db: mockDb,
  gateAttempt: 1,
  nodeAttemptId: "attempt-1",
};

function validReviewContract(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    plan: {
      title: "Typed review",
      documentArtifact: planReviewSettings.plan_document_artifact,
    },
    assumptions: [],
    decisions: [
      {
        id: "runtime",
        question: "Which runtime?",
        options: [
          { id: "node", label: "Node", consequences: "Use the existing runtime." },
          { id: "bun", label: "Bun", consequences: "Add a new runtime." },
        ],
        recommendation: "node",
        blocking: true,
      },
    ],
  };
}

beforeEach(() => {
  capturedHitlRequests.length = 0;
  runtimeObjectBodies.clear();
  vi.clearAllMocks();
});

describe("runReviewHuman plan-review pause on host-owned runs", () => {
  it("pauses from retained execution objects without a web-visible worktree path", async () => {
    runtimeObjectBodies.set(
      "object-review",
      new TextEncoder().encode(JSON.stringify(validReviewContract())),
    );

    const result = await runReviewHuman(
      makePlanReviewNode(),
      makeLoaded(),
      "Review the implementation plan",
      baseCtx,
    );

    expect(result.needsInput).toBe(true);
    expect(capturedHitlRequests).toHaveLength(1);

    const schema = capturedHitlRequests[0]?.schema as {
      planReview?: { sourceArtifactId?: string };
    };

    expect(schema.planReview?.sourceArtifactId).toBe(reviewArtifact.id);
    expect(
      vi.mocked(createPlanReviewDecisionRequests).mock.calls,
    ).toHaveLength(1);
  });

  it("fails with a typed artifact error when the locator needs a worktree and none exists", async () => {
    artifactsByDefId.set(reviewArtifact.artifactDefId, {
      ...reviewArtifact,
      locator: { kind: "git-range", baseCommit: "a".repeat(64), headRef: "main" },
    });

    await expect(
      runReviewHuman(
        makePlanReviewNode(),
        makeLoaded(),
        "Review the implementation plan",
        baseCtx,
      ),
    ).rejects.toThrow("cannot read its current review artifact");
  });
});
