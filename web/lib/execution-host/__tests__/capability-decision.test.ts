import { afterEach, describe, expect, it, vi } from "vitest";

import { MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY } from "../../../../runtime/object-transfer-windows";
import {
  evaluateHostCapability,
  type CapabilityHostSnapshot,
} from "@/lib/execution-host/capability-decision";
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
  it("UT-SID-03 separates data_plane_media from ai_file_question so host-only publication and CLI/check forms work without MAISTER_STRUCTURED_ASK_FILE_RUNNERS", () => {
    const direct = directHost({ dataPlane: DATA_PLANE });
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
});
