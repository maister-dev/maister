import { describe, expect, it } from "vitest";

import {
  classifyResumeModes,
  evaluateAutoRetryEligibility,
  resolveForwardShipOutcome,
  restoreContinuationState,
  selectNextRepairFallbackMode,
  type ContinuationAttemptInput,
} from "@/lib/flows/graph/runner/graph-utils";
import type { CompiledNode } from "@/lib/flows/graph/compile";

describe("classifyResumeModes", () => {
  const base = {
    runStatus: "Running" as const,
    currentStepId: "implement",
    hasDriver: false,
    hasOpenNodePrompt: false,
    hasOpenGatePrompt: false,
    hasPendingTakeover: false,
    priorAttemptsCount: 0,
  };

  it("classifies a fresh Running launch with no attempts as non-resume", () => {
    const result = classifyResumeModes(base);

    expect(result.isResume).toBe(false);
    expect(result.resumeNodeId).toBeNull();
    expect(result.isDurableContinuation).toBe(false);
  });

  it("classifies NeedsInput without open permission prompts as NeedsInputResume and detects completedResume", () => {
    const result = classifyResumeModes({
      ...base,
      runStatus: "NeedsInput",
      currentStepId: "review",
      hasDriver: true,
      completedResumeTargetStepId: "review",
    });

    expect(result.isInFlightPermissionContinuation).toBe(false);
    expect(result.isNeedsInputResume).toBe(true);
    expect(result.isExternallyCompletedResume).toBe(true);
    expect(result.isResume).toBe(true);
    expect(result.resumeNodeId).toBe("review");
  });

  it("treats NeedsInput with open node or gate permission prompt as in-flight permission continuation instead of NeedsInputResume", () => {
    const nodePerm = classifyResumeModes({
      ...base,
      runStatus: "NeedsInput",
      currentStepId: "implement",
      hasDriver: true,
      hasOpenNodePrompt: true,
      priorAttemptsCount: 1,
    });

    expect(nodePerm.isInFlightNodePermissionContinuation).toBe(true);
    expect(nodePerm.isInFlightPermissionContinuation).toBe(true);
    expect(nodePerm.isNeedsInputResume).toBe(false);
    expect(nodePerm.isDurableContinuation).toBe(true);
    expect(nodePerm.resumeNodeId).toBe("implement");

    const gatePerm = classifyResumeModes({
      ...base,
      runStatus: "NeedsInput",
      currentStepId: "implement",
      hasDriver: true,
      hasOpenGatePrompt: true,
      priorAttemptsCount: 1,
    });

    expect(gatePerm.isInFlightNodePermissionContinuation).toBe(false);
    expect(gatePerm.isInFlightPermissionContinuation).toBe(true);
    expect(gatePerm.isNeedsInputResume).toBe(false);
    expect(gatePerm.isDurableContinuation).toBe(true);
  });

  it("orders explicit crash, orchestrator, consensus, takeover, and durable continuation flags mutually exclusively", () => {
    const crash = classifyResumeModes({
      ...base,
      hasDriver: true,
      hasPendingTakeover: true,
      priorAttemptsCount: 2,
      crashResume: { targetStepId: "implement", freshSession: true },
      orchestratorResume: { targetStepId: "implement" },
      consensusResume: { targetStepId: "implement" },
    });

    expect(crash.isCrashResume).toBe(true);
    expect(crash.isFailedNodeRestart).toBe(true);
    expect(crash.isOrchestratorResume).toBe(false);
    expect(crash.isConsensusResume).toBe(false);
    expect(crash.isTakeoverResume).toBe(false);
    expect(crash.isDurableContinuation).toBe(false);

    const orch = classifyResumeModes({
      ...base,
      hasPendingTakeover: true,
      orchestratorResume: { targetStepId: "implement" },
      consensusResume: { targetStepId: "implement" },
    });

    expect(orch.isOrchestratorResume).toBe(true);
    expect(orch.isConsensusResume).toBe(false);
    expect(orch.isTakeoverResume).toBe(false);

    const takeover = classifyResumeModes({
      ...base,
      hasDriver: true,
      hasPendingTakeover: true,
      priorAttemptsCount: 1,
    });

    expect(takeover.isTakeoverResume).toBe(true);
    expect(takeover.isDurableContinuation).toBe(false);

    const durable = classifyResumeModes({
      ...base,
      hasDriver: true,
      priorAttemptsCount: 1,
    });

    expect(durable.isDurableContinuation).toBe(true);
    expect(durable.isResume).toBe(true);
    expect(durable.resumeNodeId).toBe("implement");
  });
});

describe("restoreContinuationState", () => {
  const makeAttempt = (
    overrides: Partial<ContinuationAttemptInput> & {
      id: string;
      nodeId: string;
    },
  ): ContinuationAttemptInput => ({
    status: "Succeeded",
    finishContinuation: null,
    ...overrides,
  });

  it("starts at graphEntry for a fresh launch", () => {
    const restored = restoreContinuationState({
      priorAttempts: [],
      isDurableContinuation: false,
      isCrashResume: false,
      isFailedNodeRestart: false,
      isExternallyCompletedResume: false,
      hasWaitContinuation: false,
      resumeNodeId: null,
      currentStepId: null,
      graphEntry: "plan",
    });

    expect(restored.currentNodeId).toBe("plan");
    expect(restored.pendingInjectedVars).toBeUndefined();
    expect(restored.classifiedFailure).toBeNull();
    expect(restored.pendingSessionPolicy).toBeNull();
  });

  it("restores finishContinuation fields when targetNodeId matches currentStepId on durable continuation", () => {
    const attempts: ContinuationAttemptInput[] = [
      makeAttempt({
        id: "att-1",
        nodeId: "review",
        finishContinuation: {
          version: 1,
          targetNodeId: "implement",
          classifiedFailure: "wait_timeout",
          injectedVars: { review_comments: "Fix tests" },
          sessionPolicy: "new_session",
          freshAttemptExcludeNodeId: "implement",
          autoRetry: true,
        },
      }),
    ];

    const restored = restoreContinuationState({
      priorAttempts: attempts,
      isDurableContinuation: true,
      isCrashResume: false,
      isFailedNodeRestart: false,
      isExternallyCompletedResume: false,
      hasWaitContinuation: false,
      resumeNodeId: "implement",
      currentStepId: "implement",
      graphEntry: "plan",
    });

    expect(restored.currentNodeId).toBe("implement");
    expect(restored.pendingInjectedVars).toEqual({
      review_comments: "Fix tests",
    });
    expect(restored.classifiedFailure).toEqual({
      nodeAttemptId: "att-1",
      reason: "wait_timeout",
    });
    expect(restored.pendingAutoRetryNodeId).toBe("implement");
    expect(restored.pendingFreshAttemptExcludeNodeId).toBe("implement");
    expect(restored.pendingSessionPolicy).toEqual({
      nodeId: "implement",
      policy: "new_session",
    });
    expect(restored.pendingDurableResumeNodeId).toBe("implement");
  });

  it("clears freshAttemptExcludeNodeId once the target node already succeeded after the rework", () => {
    const attempts: ContinuationAttemptInput[] = [
      makeAttempt({
        id: "att-review",
        nodeId: "review",
        finishContinuation: {
          version: 1,
          targetNodeId: "implement",
          injectedVars: {},
          sessionPolicy: "new_session",
          freshAttemptExcludeNodeId: "implement",
          autoRetry: false,
        },
      }),
      makeAttempt({
        id: "att-impl",
        nodeId: "implement",
        status: "Succeeded",
        finishContinuation: {
          version: 1,
          targetNodeId: "verify",
          injectedVars: {},
          sessionPolicy: null,
          autoRetry: false,
        },
      }),
    ];

    const restored = restoreContinuationState({
      priorAttempts: attempts,
      isDurableContinuation: true,
      isCrashResume: false,
      isFailedNodeRestart: false,
      isExternallyCompletedResume: false,
      hasWaitContinuation: false,
      resumeNodeId: "implement",
      currentStepId: "implement",
      graphEntry: "plan",
    });

    expect(restored.pendingFreshAttemptExcludeNodeId).toBeNull();
  });

  it("sets crash-resume session policy to resume or new_session based on isFailedNodeRestart", () => {
    const resumeCrash = restoreContinuationState({
      priorAttempts: [],
      isDurableContinuation: false,
      isCrashResume: true,
      isFailedNodeRestart: false,
      isExternallyCompletedResume: false,
      hasWaitContinuation: false,
      resumeNodeId: "implement",
      currentStepId: "implement",
      graphEntry: "plan",
    });

    expect(resumeCrash.pendingSessionPolicy).toEqual({
      nodeId: "implement",
      policy: "resume",
    });

    const freshRestart = restoreContinuationState({
      priorAttempts: [],
      isDurableContinuation: false,
      isCrashResume: true,
      isFailedNodeRestart: true,
      isExternallyCompletedResume: false,
      hasWaitContinuation: false,
      resumeNodeId: "implement",
      currentStepId: "implement",
      graphEntry: "plan",
    });

    expect(freshRestart.pendingSessionPolicy).toEqual({
      nodeId: "implement",
      policy: "new_session",
    });
  });

  it("sets pendingCompletedResumeNodeId on external completion or wait continuation", () => {
    const restored = restoreContinuationState({
      priorAttempts: [],
      isDurableContinuation: false,
      isCrashResume: false,
      isFailedNodeRestart: false,
      isExternallyCompletedResume: true,
      hasWaitContinuation: false,
      resumeNodeId: "wait_ci",
      currentStepId: "wait_ci",
      graphEntry: "plan",
    });

    expect(restored.pendingCompletedResumeNodeId).toBe("wait_ci");
  });
});

describe("evaluateAutoRetryEligibility", () => {
  it("rejects non-ai_coding/non-cli node types", () => {
    const res = evaluateAutoRetryEligibility({
      nodeType: "human",
      retrySafe: true,
      executionPolicy: {
        preset: "supervised",
        overrides: { crashRetry: "auto_retry" },
      },
      maxAutoRetryAttempts: 3,
      code: "ACP_PROTOCOL",
      nodeAttemptNumber: 1,
    });

    expect(res).toEqual({
      eligible: false,
      decision: "fail",
      exhausted: false,
    });
  });

  it("allows synthesized auto_retry for retry_safe nodes on transient error codes before budget exhaustion", () => {
    const res = evaluateAutoRetryEligibility({
      nodeType: "ai_coding",
      retrySafe: true,
      executionPolicy: {
        preset: "supervised",
        overrides: { crashRetry: "auto_retry" },
      },
      maxAutoRetryAttempts: 3,
      code: "EXECUTOR_UNAVAILABLE",
      nodeAttemptNumber: 1,
    });

    expect(res.eligible).toBe(true);
    if (res.eligible) {
      expect(res.isExplicitPolicy).toBe(false);
      expect(res.retryPolicy.attempts).toBe(3);
      expect(res.retryPolicy.workspace).toBe("keep");
    }
  });

  it("escalates synthesized auto_retry on exhaustion, whereas explicit retry_policy fails", () => {
    const synthesizedExhausted = evaluateAutoRetryEligibility({
      nodeType: "cli",
      retrySafe: true,
      executionPolicy: {
        preset: "supervised",
        overrides: { crashRetry: "auto_retry" },
      },
      maxAutoRetryAttempts: 2,
      code: "SPAWN",
      nodeAttemptNumber: 2,
    });

    expect(synthesizedExhausted).toEqual({
      eligible: false,
      decision: "escalate",
      exhausted: true,
      attempts: 2,
    });

    const explicitExhausted = evaluateAutoRetryEligibility({
      nodeType: "cli",
      retrySafe: false,
      explicitRetryPolicy: {
        attempts: 2,
        on_errors: ["SPAWN"],
        workspace: "rewind-to-node-checkpoint",
      },
      executionPolicy: null,
      maxAutoRetryAttempts: 5,
      code: "SPAWN",
      nodeAttemptNumber: 2,
    });

    expect(explicitExhausted).toEqual({
      eligible: false,
      decision: "fail",
      exhausted: true,
      attempts: 2,
    });
  });

  it("supports explicit on_reasons matching for ACP_PROTOCOL failures", () => {
    const res = evaluateAutoRetryEligibility({
      nodeType: "ai_coding",
      retrySafe: false,
      explicitRetryPolicy: {
        attempts: 3,
        on_errors: [],
        on_reasons: ["context_exhausted"],
        workspace: "keep",
      },
      executionPolicy: null,
      maxAutoRetryAttempts: 1,
      code: "ACP_PROTOCOL",
      nodeAttemptNumber: 1,
      errorReason: "context_exhausted",
    });

    expect(res.eligible).toBe(true);
    if (res.eligible) {
      expect(res.isExplicitPolicy).toBe(true);
    }
  });
});

describe("selectNextRepairFallbackMode", () => {
  it("prefers session_resume from live_reuse when adapter supports resume and sessionId is non-empty", () => {
    expect(
      selectNextRepairFallbackMode({
        dispatchMode: "live_reuse",
        adapterSupportsRepairResume: true,
        resumeSessionId: "sess-1",
        onSessionUnavailable: "new_session",
        fallbackPromptSha256: "abc",
      }),
    ).toBe("session_resume");
  });

  it("falls back to fresh_fallback when resume is unsupported or sessionId is empty and new_session is allowed", () => {
    expect(
      selectNextRepairFallbackMode({
        dispatchMode: "live_reuse",
        adapterSupportsRepairResume: false,
        resumeSessionId: "sess-1",
        onSessionUnavailable: "new_session",
        fallbackPromptSha256: "abc",
      }),
    ).toBe("fresh_fallback");

    expect(
      selectNextRepairFallbackMode({
        dispatchMode: "live_reuse",
        adapterSupportsRepairResume: true,
        resumeSessionId: "",
        onSessionUnavailable: "new_session",
        fallbackPromptSha256: "abc",
      }),
    ).toBe("fresh_fallback");

    expect(
      selectNextRepairFallbackMode({
        dispatchMode: "session_resume",
        adapterSupportsRepairResume: true,
        resumeSessionId: "sess-1",
        onSessionUnavailable: "new_session",
        fallbackPromptSha256: "abc",
      }),
    ).toBe("fresh_fallback");
  });

  it("returns null when onSessionUnavailable is fail, fallbackPromptSha256 is absent, or already in fresh_fallback", () => {
    expect(
      selectNextRepairFallbackMode({
        dispatchMode: "live_reuse",
        adapterSupportsRepairResume: false,
        resumeSessionId: "sess-1",
        onSessionUnavailable: "fail",
        fallbackPromptSha256: "abc",
      }),
    ).toBeNull();

    expect(
      selectNextRepairFallbackMode({
        dispatchMode: "session_resume",
        adapterSupportsRepairResume: true,
        resumeSessionId: "sess-1",
        onSessionUnavailable: "new_session",
      }),
    ).toBeNull();

    expect(
      selectNextRepairFallbackMode({
        dispatchMode: "fresh_fallback",
        adapterSupportsRepairResume: true,
        resumeSessionId: "sess-1",
        onSessionUnavailable: "new_session",
        fallbackPromptSha256: "abc",
      }),
    ).toBeNull();
  });
});

describe("resolveForwardShipOutcome", () => {
  function stubNode(
    transitions: CompiledNode["transitions"],
    allowedTargets?: string[],
  ): CompiledNode {
    return {
      id: "review",
      type: "review_human",
      transitions,
      ...(allowedTargets ? { rework: { allowedTargets } } : {}),
    } as unknown as CompiledNode;
  }

  it("prefers the literal 'success' transition when present", () => {
    expect(
      resolveForwardShipOutcome(
        stubNode({
          rework: "implement",
          approve: "deploy",
          success: "done",
        }),
      ),
    ).toBe("success");
  });

  it("skips failure targets and rework targets when selecting the first forward outcome", () => {
    expect(
      resolveForwardShipOutcome(
        stubNode(
          {
            reject: { end: "failed", reason: "rework_exhausted" },
            rework: "implement",
            ship: "release",
          },
          ["implement"],
        ),
      ),
    ).toBe("ship");
  });

  it("returns undefined when only failure and rework transitions exist", () => {
    expect(
      resolveForwardShipOutcome(
        stubNode(
          {
            reject: { end: "failed", reason: "rework_exhausted" },
            rework: "implement",
          },
          ["implement"],
        ),
      ),
    ).toBeUndefined();
  });
});
