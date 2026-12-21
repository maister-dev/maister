import { describe, expect, it } from "vitest";

import {
  intersectOperations,
  MAX_HOST_OPERATIONS,
  operationCatalog,
  workloadVariants,
} from "../../../../runtime/execution-host-profile";
import {
  effectiveExecutionHostOperations,
  executionHostControlTimeoutMs,
  permitsExecutionHostControl,
} from "../../../../runtime/execution-host-control";
import {
  findMissingMarkdownSections,
  readWorkspaceOutputVerificationArguments,
  WORKSPACE_OUTPUT_VERIFICATION_MAX_FILES,
} from "../../../../runtime/workspace-output-verification";
import {
  evaluateHostCapability,
  type CapabilityHostSnapshot,
} from "@/lib/execution-host/capability-decision";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  compileOperationDemand,
  evaluateOperationDemand,
  nodeNeedsOutputVerification,
} from "@/lib/execution-host/operation-demand";
import { compileManifest } from "@/lib/flows/graph/compile";
import type { ExecutionHost } from "@/lib/db/schema";

const DATA_PLANE = {
  version: "execution-host-data-plane.v1" as const,
  eventStream: true,
  asyncPrompt: true,
  runtimeObjects: true,
  limits: {
    maxEventBytes: 1_048_576,
    maxObjectBytes: 26_214_400,
    maxReplayBatch: 500,
  },
};

function makeLease(ops: string[], mode: "wss" | "httpsPoll" = "wss"): ActiveDeliveryLease {
  return {
    hostId: "host-out-1",
    sessionId: "sess-1",
    generation: 1n,
    credentialGeneration: 1n,
    bootId: "boot-out-1",
    storeId: "store-out-1",
    observationId: "obs-1",
    attachmentId: "att-1",
    gatewayId: "gw-1",
    mode,
    successorPublicKey: "pk",
    effectiveOperations: ops,
  };
}

function makeHost(
  kind: "local_direct" | "direct_remote" | "outbound",
  capabilities: Record<string, unknown>,
): ExecutionHost {
  return {
    id: kind === "outbound" ? "host-out-1" : `host-${kind}-1`,
    kind,
    readiness: "ready",
    retiredAt: null,
    lastBootId: "boot-1",
    capabilities,
  } as unknown as ExecutionHost;
}

function fakeDbForManifest(manifest: unknown) {
  const rowsQueue: unknown[][] = [
    [{ manifest, digest: "a".repeat(64) }], // flowRevisions
    [], // capabilityImports (projectNeedsDependencySetup)
    [], // capabilityRecords (if any)
  ];
  const chain = () => {
    const self: Record<string, unknown> = {};
    for (const m of ["from", "where", "innerJoin", "leftJoin", "orderBy", "limit", "for"]) {
      self[m] = () => self;
    }
    self.then = (resolve: (v: unknown) => void) =>
      resolve(rowsQueue.shift() ?? []);
    return self;
  };
  return { select: () => chain() } as unknown as Parameters<typeof compileOperationDemand>[0];
}

function flowWithNode(node: Record<string, unknown>, extraNodes: Record<string, unknown>[] = [], defaults?: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    name: "verify-test",
    compat: { engine_min: "3.18.0" },
    ...(defaults ? { defaults } : {}),
    nodes: [node, ...extraNodes],
  };
}

describe("UT-AOV-01 verifyWorkspaceOutputs catalog, negotiation, and demand", () => {
  it("registers verifyWorkspaceOutputs with required session.output-verification.v1 token within MAX_HOST_OPERATIONS", () => {
    const names = Object.keys(operationCatalog);
    expect(names).toContain("verifyWorkspaceOutputs");
    expect(names.length).toBeLessThanOrEqual(MAX_HOST_OPERATIONS);
    expect(workloadVariants.verifyWorkspaceOutputs).toEqual({
      token: "session.output-verification.v1",
      required: true,
    });
    expect(operationCatalog.verifyWorkspaceOutputs).toMatchObject({
      profile: "control",
      direction: "webToHost",
      authority: "workspaceOwner",
      deadlineMs: 60000,
      outcome: "reconcileReceipt",
    });
    expect(executionHostControlTimeoutMs("verifyWorkspaceOutputs")).toBe(60_000);

    const supported = ["verifyWorkspaceOutputs", "session.output-verification.v1"];
    expect(intersectOperations(supported, ["verifyWorkspaceOutputs"])).toEqual([]);
    expect(intersectOperations(supported, ["session.output-verification.v1"])).toEqual([]);
    expect(intersectOperations(supported, supported).sort()).toEqual(supported.sort());

    const wssOps = effectiveExecutionHostOperations("wss", supported);
    expect(wssOps).toEqual(expect.arrayContaining(supported));
    const pollOps = effectiveExecutionHostOperations("httpsPoll", [
      "delivery.https-poll.ledger.v1",
      ...supported,
    ]);
    expect(pollOps).toEqual(expect.arrayContaining(supported));
  });

  it("permits control frame only when both method and required token are effective", () => {
    const [handle, request] = readWorkspaceOutputVerificationArguments([
      "ws_0123456789abcdef0123456789abcdef",
      {
        commandId: "11111111-1111-4111-8111-111111111111",
        runId: "run-1",
        assignmentId: "22222222-2222-4222-8222-222222222222",
        assignmentEpoch: 1,
        storeId: "33333333-3333-4333-8333-333333333333",
        payload: {
          mode: "verify",
          workspaceGeneration: 1,
          nodeAttemptId: "att-1",
          promptOrdinal: 0,
          files: [{ id: "spec", path: "docs/spec.md", allowEmpty: false }],
        },
      },
    ]);
    const control = {
      operation: "verifyWorkspaceOutputs" as const,
      arguments: [handle, request] as [string, typeof request],
    };
    expect(permitsExecutionHostControl(["verifyWorkspaceOutputs"], control)).toBe(false);
    expect(permitsExecutionHostControl(["session.output-verification.v1"], control)).toBe(false);
    expect(
      permitsExecutionHostControl(
        ["verifyWorkspaceOutputs", "session.output-verification.v1"],
        control,
      ),
    ).toBe(true);
    expect(WORKSPACE_OUTPUT_VERIFICATION_MAX_FILES).toBe(13);
    expect(
      findMissingMarkdownSections("# Intro\n```md\n## Fake\n```\n## Real\n", ["Intro", "Real", "Fake"]),
    ).toEqual(["Fake"]);
  });

  it("detects output verification demand for ai_coding, judge, orchestrator produces[].path and plan_review repair", () => {
    for (const nodeType of ["ai_coding", "judge", "orchestrator"] as const) {
      const withFile = compileManifest(
        flowWithNode({
          id: "work",
          type: nodeType,
          action: { prompt: "do work" },
          output: {
            produces: [{ id: "doc", kind: "generic_file", path: "out/report.md" }],
          },
        }) as never,
      );
      expect(
        nodeNeedsOutputVerification(withFile.nodes.get("work")!, withFile, undefined),
        nodeType,
      ).toBe(true);

      const visualOnly = compileManifest(
        flowWithNode({
          id: "work",
          type: nodeType,
          action: { prompt: "do work" },
          output: {
            produces: [
              {
                id: "shot",
                kind: "preview",
                path: "out/shot.png",
                visual_evidence: { role: "screenshot" },
              },
            ],
          },
        }) as never,
      );
      expect(
        nodeNeedsOutputVerification(visualOnly.nodes.get("work")!, visualOnly, undefined),
        `${nodeType} visual-only`,
      ).toBe(false);
    }

    const planReviewNoRepair = compileManifest(
      flowWithNode(
        {
          id: "plan",
          type: "ai_coding",
          action: { prompt: "plan" },
          transitions: { success: "review" },
        },
        [
          {
            id: "review",
            type: "human",
            settings: { plan_review: { max_bytes: 65536 } },
            prompt: "review",
            transitions: { approve: "done" },
          },
        ],
      ) as never,
    );
    expect(
      nodeNeedsOutputVerification(
        planReviewNoRepair.nodes.get("plan")!,
        planReviewNoRepair,
        undefined,
      ),
    ).toBe(false);

    const planReviewWithRepair = compileManifest(
      flowWithNode(
        {
          id: "plan",
          type: "ai_coding",
          action: { prompt: "plan" },
          output: { repair: { enabled: true, max_turns: 1 } },
          transitions: { success: "review" },
        },
        [
          {
            id: "review",
            type: "human",
            settings: { plan_review: { max_bytes: 65536 } },
            prompt: "review",
            transitions: { approve: "done" },
          },
        ],
      ) as never,
    );
    expect(
      nodeNeedsOutputVerification(
        planReviewWithRepair.nodes.get("plan")!,
        planReviewWithRepair,
        undefined,
      ),
    ).toBe(true);
  });

  it("refuses older L, D, W, and H hosts lacking output verification capability", async () => {
    const manifest = flowWithNode({
      id: "review",
      type: "judge",
      action: { prompt: "audit" },
      output: {
        produces: [{ id: "audit", kind: "generic_file", path: "audit.md" }],
      },
    });
    const compiled = await compileOperationDemand(fakeDbForManifest(manifest), {
      projectId: "proj-1",
      flowRevisionId: "rev-1",
      runnerIds: ["r1"],
    });
    expect(compiled?.operations).toEqual(
      expect.arrayContaining([
        "verifyWorkspaceOutputs",
        "session.output-verification.v1",
        "getWorkspaceDiff",
      ]),
    );

    const freshEvidence = {
      evidenceVersion: 1,
      sourceMode: "direct",
      bootId: "boot-1",
      observedAt: new Date().toISOString(),
    };

    for (const kind of ["local_direct", "direct_remote"] as const) {
      const oldHost = makeHost(kind, {
        dataPlane: DATA_PLANE,
        workspaceFileRefV1: true,
        capabilityEvidence: freshEvidence,
      });
      const refused = await evaluateOperationDemand(
        fakeDbForManifest(manifest),
        oldHost,
        null,
        { projectId: "proj-1", flowRevisionId: "rev-1", runnerIds: ["r1"] },
      );
      expect(refused.reason, `${kind} old`).toBe("host_transport_operations_unavailable");

      const newHost = makeHost(kind, {
        dataPlane: DATA_PLANE,
        workspaceFileRefV1: true,
        workspaceOutputVerification: 1,
        capabilityEvidence: freshEvidence,
      });
      expect(
        evaluateHostCapability(
          newHost as unknown as CapabilityHostSnapshot,
          null,
          { kind: "output_verification" },
        ).allowed,
        `${kind} new`,
      ).toBe(true);
      const allowed = await evaluateOperationDemand(
        fakeDbForManifest(manifest),
        newHost,
        null,
        { projectId: "proj-1", flowRevisionId: "rev-1", runnerIds: ["r1"] },
      );
      expect(allowed.reason, `${kind} new`).toBeNull();
    }

    for (const mode of ["wss", "httpsPoll"] as const) {
      const baseOps = (compiled?.operations ?? []).filter(
        (op) => op !== "verifyWorkspaceOutputs" && op !== "session.output-verification.v1",
      );
      const outHost = makeHost("outbound", { dataPlane: DATA_PLANE });
      const refused = await evaluateOperationDemand(
        fakeDbForManifest(manifest),
        outHost,
        makeLease([...baseOps, "verifyWorkspaceOutputs"], mode),
        { projectId: "proj-1", flowRevisionId: "rev-1", runnerIds: ["r1"] },
      );
      expect(refused.reason, `${mode} missing token`).toBe("host_transport_operations_unavailable");
      expect(refused.missing).toBe("session.output-verification.v1");

      const allowed = await evaluateOperationDemand(
        fakeDbForManifest(manifest),
        outHost,
        makeLease(compiled!.operations, mode),
        { projectId: "proj-1", flowRevisionId: "rev-1", runnerIds: ["r1"] },
      );
      expect(allowed.reason, `${mode} allowed`).toBeNull();
    }
  });
});
