import type { CompiledNode } from "@/lib/flows/graph/compile";

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi, beforeEach } from "vitest";

import { runDirPath } from "@/lib/flows/graph/mutation-check";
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

// A second visit sees the open parent captured by the initial pause.
const mockDb: MockDb = {
  insert: () => ({
    values: () => Promise.resolve(),
  }),
  select: () => ({
    from: () => ({
      where: () => Promise.resolve(capturedHitlRequests),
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

vi.mock("@/lib/flows/graph/plan-review-decisions", () => ({
  createPlanReviewDecisionRequests: vi.fn(async () => []),
}));

vi.mock("@/lib/runs/hitl-create", () => ({
  createHitlRequest: vi.fn(
    async (_tx: unknown, values: Record<string, unknown>) => {
      capturedHitlRequests.push({ ...values });
    },
  ),
  createHitlRequestIfAbsent: vi.fn(async () => undefined),
}));

vi.mock("@/lib/flows/graph/artifact-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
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
  runtimeRoot: "",
  db: mockDb,
  gateAttempt: 1,
  nodeAttemptId: "attempt-1",
};

function prepareReview() {
  const loaded = makeLoaded();
  const node = makePlanReviewNode();

  return {
    artifact: join(
      runDirPath(baseCtx.runtimeRoot, loaded.projectSlug, loaded.run.id),
      "needs-input.json",
    ),
    pause: (prompt: string) => runReviewHuman(node, loaded, prompt, baseCtx),
  };
}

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
          {
            id: "node",
            label: "Node",
            consequences: "Use the existing runtime.",
          },
          { id: "bun", label: "Bun", consequences: "Add a new runtime." },
        ],
        recommendation: "node",
        blocking: true,
      },
    ],
  };
}

beforeEach(async () => {
  capturedHitlRequests.length = 0;
  artifactsByDefId.set(reviewArtifact.artifactDefId, reviewArtifact);
  runtimeObjectBodies.set(
    "object-review",
    new TextEncoder().encode(JSON.stringify(validReviewContract())),
  );
  vi.clearAllMocks();
  const runtimeRoot = await mkdtemp(join(tmpdir(), "plan-review-host-"));

  baseCtx.runtimeRoot = runtimeRoot;

  return () => rm(runtimeRoot, { recursive: true, force: true });
});

describe("runReviewHuman plan-review pause on host-owned runs", () => {
  it("pauses from retained execution objects without a web-visible worktree path", async () => {
    const result = await prepareReview().pause(
      "Review the implementation plan",
    );

    expect(result.needsInput).toBe(true);
    expect(capturedHitlRequests).toHaveLength(1);

    const schema = capturedHitlRequests[0]?.schema as {
      planReview?: { sourceArtifactId?: string };
    };

    expect(schema.planReview?.sourceArtifactId).toBe(reviewArtifact.id);
    expect(vi.mocked(createPlanReviewDecisionRequests).mock.calls).toHaveLength(
      1,
    );
  });

  it("removes the provisional artifact if the initial decision transaction fails", async () => {
    const { artifact, pause } = prepareReview();
    const failure = new Error("initial decision transaction rolled back");

    vi.mocked(createPlanReviewDecisionRequests).mockImplementationOnce(
      async () => {
        expect(await readFile(artifact, "utf8")).toContain("Initial review");
        throw failure;
      },
    );
    await expect(pause("Initial review")).rejects.toBe(failure);
    await expect(readFile(artifact, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("keeps the open parent's artifact intact across failed and successful decision replay", async () => {
    const { artifact, pause } = prepareReview();

    await pause("Initial review");
    const original = await readFile(artifact, "utf8");
    const reconcile = vi.mocked(createPlanReviewDecisionRequests);
    const failure = new Error("decision transaction rolled back");

    reconcile.mockRejectedValueOnce(failure);
    await expect(pause("Failed replay")).rejects.toBe(failure);
    expect(await readFile(artifact, "utf8")).toBe(original);

    await expect(pause("Successful replay")).resolves.toMatchObject({
      needsInput: true,
    });
    expect(await readFile(artifact, "utf8")).toBe(original);
    expect(capturedHitlRequests).toHaveLength(1);
    const parentId = capturedHitlRequests[0]?.id;

    expect(
      reconcile.mock.calls.map(([args]) => args.parentHitlRequestId),
    ).toEqual([parentId, parentId, parentId]);
  });

  it("fails with a typed artifact error when the locator needs a worktree and none exists", async () => {
    artifactsByDefId.set(reviewArtifact.artifactDefId, {
      ...reviewArtifact,
      locator: {
        kind: "git-range",
        baseCommit: "a".repeat(64),
        headRef: "main",
      },
    });

    await expect(
      prepareReview().pause("Review the implementation plan"),
    ).rejects.toThrow("cannot read its current review artifact");
  });
});
