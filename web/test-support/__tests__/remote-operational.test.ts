import { describe, expect, it } from "vitest";

import {
  assertNoCanaryLeak,
  createCanaryTokenSet,
  createDeterministicBarrier,
  isStreamIdle,
  operationalPackageFixture,
  REMOTE_OPERATIONAL_TRANSPORT_MODES,
} from "../remote-operational";

import { MaisterError } from "@/lib/errors";
import { requireLocalProjectPath } from "@/lib/project-source";

describe("remote-operational test-support harness", () => {
  it("ends an idle page only for its own stream cancellation before or after headers", () => {
    const reason = new DOMException("Idle", "TimeoutError");
    const idle = AbortSignal.abort(reason);
    const network = (cause: Error) =>
      new MaisterError("EXECUTOR_UNAVAILABLE", "streamRuntimeEvents", {
        cause,
      });

    expect(isStreamIdle(reason, idle)).toBe(true);
    expect(isStreamIdle(network(reason), idle)).toBe(true);
    expect(
      isStreamIdle(network(new DOMException("Idle", "TimeoutError")), idle),
    ).toBe(false);
    expect(isStreamIdle(network(reason), new AbortController().signal)).toBe(
      false,
    );
    expect(
      isStreamIdle(
        new MaisterError("ACP_PROTOCOL", "Invalid event", { cause: reason }),
        idle,
      ),
    ).toBe(false);
  });

  it("supports all three remote operational transport modes and builds valid operational_v1 fixtures", () => {
    expect(REMOTE_OPERATIONAL_TRANSPORT_MODES).toEqual([
      "direct",
      "wss",
      "httpsPoll",
    ]);

    const noneFixture = operationalPackageFixture({ workspace: "none" });
    const repoReadFixture = operationalPackageFixture({
      workspace: "repo_read",
      workspaceRef: "task_target",
      extraFrontmatter: "task_qualification: {contract: v1, role: qualifier}",
      platformMcp: true,
    });
    const worktreeFixture = operationalPackageFixture({
      workspace: "worktree",
      platformMcp: true,
    });

    expect(noneFixture.parsed.kind).toBe("operational");
    expect(noneFixture.parsed.workspace).toBe("none");
    expect(noneFixture.contract.kind).toBe("agent_operational");

    expect(repoReadFixture.parsed.workspace).toBe("repo_read");
    expect(repoReadFixture.parsed.workspaceRef).toBe("task_target");

    expect(worktreeFixture.parsed.workspace).toBe("worktree");
    expect(worktreeFixture.parsed.riskTier).toBe("standard");
  });

  it("coordinates deterministic barriers cleanly without sleep polling", async () => {
    const barrier = createDeterministicBarrier("barrier-self-test");
    let afterBarrier = false;

    const worker = (async () => {
      await barrier.enter();
      afterBarrier = true;
    })();

    await barrier.awaitReached(5_000);
    expect(barrier.isReached).toBe(true);
    expect(afterBarrier).toBe(false);

    barrier.release();
    await worker;
    expect(barrier.isSettled).toBe(true);
    expect(afterBarrier).toBe(true);
  });

  it("detects canary secret, token, host path, and prompt leaks across surfaces", () => {
    const canaries = createCanaryTokenSet("canary-self-test");

    expect(() =>
      assertNoCanaryLeak(
        canaries,
        {
          log: {
            runId: "run-1",
            reason: "operational_integrity_refused",
            verdict: "changed",
          },
          sse: JSON.stringify({
            type: "run.operational_pending_stage",
            pendingStage: "capture",
          }),
        },
        "canary-self-test",
      ),
    ).not.toThrow();

    expect(() =>
      assertNoCanaryLeak(
        canaries,
        { leakedLog: `failed at ${canaries.privateHostPath}` },
        "canary-self-test",
      ),
    ).toThrow(/canary privateHostPath leaked/);

    expect(() =>
      assertNoCanaryLeak(
        canaries,
        { leakedError: { message: canaries.bearerToken } },
        "canary-self-test",
      ),
    ).toThrow(/canary bearerToken leaked/);
  });

  it("records baseline remote-project null-path witness (B01)", () => {
    expect(() =>
      requireLocalProjectPath(null, "agents/launch:operational"),
    ).toThrow(/remote|local|path/i);
  });
});
