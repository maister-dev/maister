import { afterEach, describe, expect, it, vi } from "vitest";

import { MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY } from "../../../../runtime/object-transfer-windows";
import {
  evaluateHostCapability,
  type CapabilityHostSnapshot,
} from "@/lib/execution-host/capability-decision";
import { evidenceMatchesActiveLease } from "@/lib/execution-host/capability-evidence";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { executionProfileDigest } from "@/lib/execution-host/project-run-readiness";

const DATA_PLANE = {
  version: "execution-host-data-plane.v1",
  eventStream: true,
  asyncPrompt: true,
  runtimeObjects: true,
  limits: {
    maxEventBytes: 1_048_576,
    maxObjectBytes: 26_214_400,
    maxReplayBatch: 500,
  },
};

function freshDirectEvidence(bootId = "boot-1") {
  return {
    evidenceVersion: 1 as const,
    sourceMode: "direct" as const,
    bootId,
    observedAt: new Date().toISOString(),
  };
}

function directHost(
  capabilities: Record<string, unknown>,
  overrides: Partial<CapabilityHostSnapshot> = {},
): CapabilityHostSnapshot {
  return {
    id: "host-direct-1",
    kind: "local_direct",
    readiness: "ready",
    retiredAt: null,
    lastBootId: "boot-1",
    capabilities,
    ...overrides,
  };
}

function outboundFixture(
  capabilities: Record<string, unknown>,
  ops: string[] = [
    "health",
    "capabilities",
    "reserveRuntimeObject",
    "uploadRuntimeObject",
    "openRuntimeObjectContent",
  ],
): { host: CapabilityHostSnapshot; lease: ActiveDeliveryLease } {
  const lease: ActiveDeliveryLease = {
    hostId: "host-outbound-1",
    sessionId: "sess-1",
    generation: 2n,
    credentialGeneration: 1n,
    bootId: "boot-out-1",
    storeId: "store-out-1",
    observationId: "obs-out-1",
    attachmentId: "att-1",
    gatewayId: "gw-1",
    mode: "wss",
    successorPublicKey: "pub-key",
    effectiveOperations: ops,
  };
  const host: CapabilityHostSnapshot = {
    id: lease.hostId,
    kind: "outbound",
    readiness: "ready",
    retiredAt: null,
    lastBootId: lease.bootId,
    capabilities: {
      dataPlane: DATA_PLANE,
      capabilityEvidence: {
        evidenceVersion: 1,
        sourceMode: "outbound",
        bootId: lease.bootId,
        storeId: lease.storeId,
        observationId: lease.observationId,
        deliveryGeneration: lease.generation.toString(),
        credentialGeneration: lease.credentialGeneration.toString(),
        sessionId: lease.sessionId,
        mode: lease.mode,
        effectiveProfileDigest: executionProfileDigest(lease),
        observedAt: new Date().toISOString(),
      },
      ...capabilities,
    },
  };

  return { host, lease };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("evaluateHostCapability (Decision A — 5-step evaluator)", () => {
  it("IT-RPW-10 IT-EDGE-RPW-07 admits steering only for the negotiated method and version together", () => {
    for (const operations of [
      [],
      ["steer"],
      ["session.steer.v1"],
      ["steer", "session.steer.v1"],
    ]) {
      const { host, lease } = outboundFixture({}, operations);
      expect(
        evaluateHostCapability(host, lease, { kind: "steer" }).allowed,
        operations.join(","),
      ).toBe(operations.length === 2);
    }
  });

  it("UT-SID-03 separates data_plane_media from ai_file_question so host-only publication and CLI/check forms work without MAISTER_STRUCTURED_ASK_FILE_RUNNERS", () => {
    const direct = directHost({
      dataPlane: DATA_PLANE,
      capabilityEvidence: freshDirectEvidence(),
    });
    expect(
      evaluateHostCapability(direct, null, { kind: "data_plane_media" }),
    ).toEqual({ allowed: true, reason: "allowed" });
    expect(
      evaluateHostCapability(direct, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "flow",
      }),
    ).toEqual({ allowed: false, reason: "structured_ask_unqualified" });

    const { host, lease } = outboundFixture({});
    expect(
      evaluateHostCapability(host, lease, { kind: "data_plane_media" }),
    ).toEqual({ allowed: true, reason: "allowed" });
    expect(
      evaluateHostCapability(host, lease, {
        kind: "data_plane_media",
        requireMultiWindowUpload: true,
      }),
    ).toEqual({ allowed: false, reason: "multi_window_upload_unsupported" });
  });

  it("UT-SID-03 refuses version-only structuredAskMediaVersion=2, mismatched/null runner, stale evidence, inactive lease, and disabled domain flags", () => {
    // Version-only JSON without structuredAskFileRunners is always refused.
    const versionOnly = directHost({
      dataPlane: DATA_PLANE,
      structuredAskMediaVersion: 2,
      capabilityEvidence: freshDirectEvidence(),
    });
    expect(
      evaluateHostCapability(versionOnly, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "flow",
      }),
    ).toEqual({ allowed: false, reason: "structured_ask_unqualified" });

    // Stale direct bootId mismatch is refused.
    const staleDirect = directHost({
      dataPlane: DATA_PLANE,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
      capabilityEvidence: {
        evidenceVersion: 1,
        sourceMode: "direct",
        bootId: "old-boot-0",
        observedAt: new Date().toISOString(),
      },
    });
    expect(
      evaluateHostCapability(staleDirect, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "scratch",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });

    // Qualified direct host enforces exact runner pair and domain flag.
    const qualified = directHost({
      dataPlane: DATA_PLANE,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
      capabilityEvidence: {
        evidenceVersion: 1,
        sourceMode: "direct",
        bootId: "boot-1",
        observedAt: new Date().toISOString(),
      },
    });
    expect(
      evaluateHostCapability(qualified, null, {
        kind: "ai_file_question",
        runner: null,
        domain: "flow",
      }),
    ).toEqual({ allowed: false, reason: "runner_not_qualified" });
    expect(
      evaluateHostCapability(qualified, null, {
        kind: "ai_file_question",
        runner: { adapter: "codex", model: "gpt-5.4" },
        domain: "flow",
      }),
    ).toEqual({ allowed: false, reason: "runner_not_qualified" });

    vi.stubEnv("MAISTER_R3_TASK_FILE_QUESTIONS", "0");
    expect(
      evaluateHostCapability(qualified, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "task",
      }),
    ).toEqual({ allowed: false, reason: "domain_flag_disabled" });

    vi.stubEnv("MAISTER_R3_TASK_FILE_QUESTIONS", "1");
    expect(
      evaluateHostCapability(qualified, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "task",
      }),
    ).toEqual({ allowed: true, reason: "allowed" });

    // Outbound host enforces live lease + matching 9-field evidence + steer gating.
    const { host, lease } = outboundFixture({
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
    });
    expect(
      evaluateHostCapability(host, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "scratch",
      }),
    ).toEqual({ allowed: false, reason: "outbound_lease_inactive" });
    expect(
      evaluateHostCapability(host, lease, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "scratch",
      }),
    ).toEqual({ allowed: true, reason: "allowed" });
    expect(evaluateHostCapability(host, lease, { kind: "steer" })).toEqual({
      allowed: false,
      reason: "steer_unsupported",
    });
    expect(evaluateHostCapability(qualified, null, { kind: "steer" })).toEqual({
      allowed: true,
      reason: "allowed",
    });

    // Regression (Review Blocking #1): outbound requireMultiWindowUpload MUST check lease.effectiveOperations intersection, not capabilities alone.
    const mwWithoutOp = outboundFixture({
      multiWindowUploadV2: true,
    });
    expect(
      evaluateHostCapability(mwWithoutOp.host, mwWithoutOp.lease, {
        kind: "data_plane_media",
        requireMultiWindowUpload: true,
      }),
    ).toEqual({ allowed: false, reason: "multi_window_upload_unsupported" });
    const mwWithOp = outboundFixture(
      { multiWindowUploadV2: true },
      [
        "health",
        "capabilities",
        "reserveRuntimeObject",
        "uploadRuntimeObject",
        "openRuntimeObjectContent",
        MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      ],
    );
    expect(
      evaluateHostCapability(mwWithOp.host, mwWithOp.lease, {
        kind: "data_plane_media",
        requireMultiWindowUpload: true,
      }),
    ).toEqual({ allowed: true, reason: "allowed" });

    // Regression (Review Non-Blocking #1): malformed capabilityEvidence JSONB fails closed on both direct and outbound hosts.
    const corruptDirect = directHost({
      capabilityEvidence: { sourceMode: "invalid" } as unknown,
    });
    expect(
      evaluateHostCapability(corruptDirect, null, { kind: "data_plane_media" }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });
    const corruptOutbound = {
      ...mwWithOp.host,
      capabilities: {
        ...mwWithOp.host.capabilities,
        capabilityEvidence: "corrupt-envelope" as unknown,
      },
    };
    expect(
      evaluateHostCapability(corruptOutbound, mwWithOp.lease, {
        kind: "data_plane_media",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });

    // Regression (H1): direct-host capability freshness MUST be enforced against observedAt.
    const ancientDirect = directHost({
      dataPlane: DATA_PLANE,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
      capabilityEvidence: {
        evidenceVersion: 1,
        sourceMode: "direct",
        bootId: "boot-1",
        observedAt: "2020-01-01T00:00:00.000Z",
      },
    });
    expect(
      evaluateHostCapability(ancientDirect, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "scratch",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });
    expect(
      evaluateHostCapability(ancientDirect, null, {
        kind: "data_plane_media",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });
    // Ordinary non-file control (steer) stays allowed on a ready direct host.
    expect(evaluateHostCapability(ancientDirect, null, { kind: "steer" })).toEqual({
      allowed: true,
      reason: "allowed",
    });

    // Future-skewed observedAt is also refused.
    const futureDirect = directHost({
      dataPlane: DATA_PLANE,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
      capabilityEvidence: {
        evidenceVersion: 1,
        sourceMode: "direct",
        bootId: "boot-1",
        observedAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    });
    expect(
      evaluateHostCapability(futureDirect, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "scratch",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });

    // Direct host claiming AI file-runner qualification without capabilityEvidence is refused.
    const unevidencedAiDirect = directHost({
      dataPlane: DATA_PLANE,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
    });
    expect(
      evaluateHostCapability(unevidencedAiDirect, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "scratch",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });
  });

  it("enforces evidence-before-tuple on direct ai_file_question, missing dataPlane, outbound data_plane_media extensions, and non-null observationId/lastBootId", () => {
    // Direct ai_file_question checks !evidence before parseStructuredAskTuple even without tuple fields.
    const directNoEvidence = directHost({ dataPlane: DATA_PLANE });
    expect(
      evaluateHostCapability(directNoEvidence, null, {
        kind: "data_plane_media",
      }),
    ).toEqual({ allowed: true, reason: "allowed" });
    expect(
      evaluateHostCapability(directNoEvidence, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "flow",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });

    // Direct ai_file_question requires dataPlane.runtimeObjects even when dataPlane is undefined.
    const directNoDataPlane = directHost({
      capabilityEvidence: freshDirectEvidence(),
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
    });
    expect(
      evaluateHostCapability(directNoDataPlane, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "flow",
      }),
    ).toEqual({ allowed: false, reason: "data_plane_unsupported" });

    // Direct evidence is not fresh when host.lastBootId is null.
    const directNullBoot = directHost(
      {
        dataPlane: DATA_PLANE,
        capabilityEvidence: freshDirectEvidence(),
        structuredAskMediaVersion: 2,
        structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
      },
      { lastBootId: null },
    );
    expect(
      evaluateHostCapability(directNullBoot, null, {
        kind: "data_plane_media",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });
    expect(
      evaluateHostCapability(directNullBoot, null, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "flow",
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });

    // Outbound data_plane_media extensions require fresh capabilityEvidence.
    const { host: outboundBase, lease } = outboundFixture(
      {
        multiWindowUploadV2: true,
        workspaceFileRefV1: true,
      },
      [
        "health",
        "capabilities",
        "reserveRuntimeObject",
        "uploadRuntimeObject",
        "openRuntimeObjectContent",
        MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      ],
    );
    const { capabilityEvidence: _dropped, ...capsWithoutEvidence } =
      outboundBase.capabilities;
    void _dropped;
    const outboundNoEvidence: CapabilityHostSnapshot = {
      ...outboundBase,
      capabilities: capsWithoutEvidence,
    };
    expect(
      evaluateHostCapability(outboundNoEvidence, lease, {
        kind: "data_plane_media",
      }),
    ).toEqual({ allowed: true, reason: "allowed" });
    expect(
      evaluateHostCapability(outboundNoEvidence, lease, {
        kind: "data_plane_media",
        requireMultiWindowUpload: true,
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });
    expect(
      evaluateHostCapability(outboundNoEvidence, lease, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      }),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });

    // evidenceMatchesActiveLease requires non-null lease.observationId (even if evidence also has null).
    const nullObsLease: ActiveDeliveryLease = {
      ...lease,
      observationId: null,
    };
    const nullObsEvidence = {
      ...(outboundBase.capabilities.capabilityEvidence as Record<
        string,
        unknown
      >),
      observationId: null,
    };
    expect(evidenceMatchesActiveLease(nullObsEvidence, nullObsLease)).toBe(
      false,
    );
    expect(
      evaluateHostCapability(
        {
          ...outboundBase,
          capabilities: {
            ...outboundBase.capabilities,
            capabilityEvidence: nullObsEvidence,
          },
        },
        nullObsLease,
        { kind: "data_plane_media", requireWorkspaceFileRef: true },
      ),
    ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });
  });

  it("refuses null, retired, or unready direct hosts with host_unavailable and cross-host leases with outbound_lease_inactive", () => {
    expect(
      evaluateHostCapability(null, null, { kind: "data_plane_media" }),
    ).toEqual({ allowed: false, reason: "host_unavailable" });

    const retired = directHost(
      { dataPlane: DATA_PLANE, capabilityEvidence: freshDirectEvidence() },
      { retiredAt: new Date() },
    );
    expect(
      evaluateHostCapability(retired, null, { kind: "data_plane_media" }),
    ).toEqual({ allowed: false, reason: "host_unavailable" });

    const unready = directHost(
      { dataPlane: DATA_PLANE, capabilityEvidence: freshDirectEvidence() },
      { readiness: "unavailable" },
    );
    expect(
      evaluateHostCapability(unready, null, { kind: "data_plane_media" }),
    ).toEqual({ allowed: false, reason: "host_unavailable" });

    const { host, lease } = outboundFixture({});
    expect(
      evaluateHostCapability(host, { ...lease, hostId: "other-host-id" }, {
        kind: "data_plane_media",
      }),
    ).toEqual({ allowed: false, reason: "outbound_lease_inactive" });
  });

  it("enforces workspace_file_ref_unsupported and positive workspaceFileRefV1 on direct and outbound hosts", () => {
    const directWithout = directHost({
      dataPlane: DATA_PLANE,
      capabilityEvidence: freshDirectEvidence(),
    });
    expect(
      evaluateHostCapability(directWithout, null, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      }),
    ).toEqual({ allowed: false, reason: "workspace_file_ref_unsupported" });

    const directWith = directHost({
      dataPlane: DATA_PLANE,
      capabilityEvidence: freshDirectEvidence(),
      workspaceFileRefV1: true,
    });
    expect(
      evaluateHostCapability(directWith, null, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      }),
    ).toEqual({ allowed: true, reason: "allowed" });

    const { host: outWithout, lease: outLease } = outboundFixture({});
    expect(
      evaluateHostCapability(outWithout, outLease, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      }),
    ).toEqual({ allowed: false, reason: "workspace_file_ref_unsupported" });

    const { host: outWith, lease: outWithLease } = outboundFixture({
      workspaceFileRefV1: true,
    });
    expect(
      evaluateHostCapability(outWith, outWithLease, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      }),
    ).toEqual({ allowed: true, reason: "allowed" });
  });

  it("enforces data_plane_unsupported for direct/outbound media and outbound ai_file_question missing capabilities op", () => {
    const directNoRuntimeObjects = directHost({
      dataPlane: { ...DATA_PLANE, runtimeObjects: false },
      capabilityEvidence: freshDirectEvidence(),
    });
    expect(
      evaluateHostCapability(directNoRuntimeObjects, null, {
        kind: "data_plane_media",
      }),
    ).toEqual({ allowed: false, reason: "data_plane_unsupported" });

    const { host: outMissingUpload, lease: leaseMissingUpload } =
      outboundFixture({}, ["health", "capabilities", "reserveRuntimeObject"]);
    expect(
      evaluateHostCapability(outMissingUpload, leaseMissingUpload, {
        kind: "data_plane_media",
      }),
    ).toEqual({ allowed: false, reason: "data_plane_unsupported" });

    const { host: outMissingCapsOp, lease: leaseMissingCapsOp } =
      outboundFixture(
        {
          structuredAskMediaVersion: 2,
          structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
        },
        [
          "health",
          "reserveRuntimeObject",
          "uploadRuntimeObject",
          "openRuntimeObjectContent",
        ],
      );
    expect(
      evaluateHostCapability(outMissingCapsOp, leaseMissingCapsOp, {
        kind: "ai_file_question",
        runner: { adapter: "claude", model: "claude-sonnet-4-6" },
        domain: "flow",
      }),
    ).toEqual({ allowed: false, reason: "data_plane_unsupported" });
  });

  it("rejects every individual evidenceMatchesActiveLease field mismatch and stale outbound data_plane_media", () => {
    const { host, lease } = outboundFixture({ workspaceFileRefV1: true });
    const baseEvidence = host.capabilities.capabilityEvidence as Record<
      string,
      unknown
    >;
    expect(evidenceMatchesActiveLease(baseEvidence, lease)).toBe(true);

    const mutations: Array<[string, Record<string, unknown>]> = [
      ["bootId", { bootId: "boot-other" }],
      ["storeId", { storeId: "store-other" }],
      ["observationId", { observationId: "obs-other" }],
      ["deliveryGeneration", { deliveryGeneration: "999" }],
      ["credentialGeneration", { credentialGeneration: "999" }],
      ["sessionId", { sessionId: "sess-other" }],
      ["mode", { mode: "httpsPoll" }],
      ["effectiveProfileDigest", { effectiveProfileDigest: "0".repeat(64) }],
    ];
    for (const [field, patch] of mutations) {
      const mismatched = { ...baseEvidence, ...patch };
      expect(evidenceMatchesActiveLease(mismatched, lease), field).toBe(false);
      expect(
        evaluateHostCapability(
          {
            ...host,
            capabilities: {
              ...host.capabilities,
              capabilityEvidence: mismatched,
            },
          },
          lease,
          { kind: "data_plane_media", requireWorkspaceFileRef: true },
        ),
        field,
      ).toEqual({ allowed: false, reason: "evidence_stale_or_missing" });
    }
  });

  it("applies default-unset domain feature flags for specialist, librarian, space, and task", () => {
    const qualified = directHost({
      dataPlane: DATA_PLANE,
      capabilityEvidence: freshDirectEvidence(),
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
    });
    const runner = { adapter: "claude", model: "claude-sonnet-4-6" };

    for (const domain of ["specialist", "librarian", "space", "task"] as const) {
      expect(
        evaluateHostCapability(qualified, null, {
          kind: "ai_file_question",
          runner,
          domain,
        }),
        domain,
      ).toEqual({ allowed: false, reason: "domain_flag_disabled" });
    }
    for (const domain of ["flow", "scratch"] as const) {
      expect(
        evaluateHostCapability(qualified, null, {
          kind: "ai_file_question",
          runner,
          domain,
        }),
        domain,
      ).toEqual({ allowed: true, reason: "allowed" });
    }
  });
});
