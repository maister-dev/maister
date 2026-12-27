import type { IsolationCapability } from "../../../runtime/execution-isolation";
import type { SupervisorRelease } from "../release-manifest";

import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CAPABILITY_PROFILE_V2 } from "../../../runtime/execution-host-address";
import {
  EXECUTION_ISOLATION,
  WORKSPACE_ANSWER_FILES,
} from "../../../runtime/execution-host-profile";
import { PROTECTED_WORKSPACE_INPUTS } from "../../../runtime/execution-host-control";

import { pairedWorkloadProfile } from "../connector/channel";
import { supportsProtectedWorkspaceInputs } from "../workspace-platform";
import {
  currentIsolationCapability,
  describeHostProcessWorkload,
  workloadProfileShape,
} from "../workload-profile";

function linuxRelease(buildId = "linux-build-1"): SupervisorRelease {
  return {
    schemaVersion: 1,
    release: "2.3.4",
    buildId,
    revision: "a".repeat(40),
    target: "linux-x64",
    backend: { id: "host-process", version: "1" },
  };
}

function linuxCapability(
  identity: { hostKey: string; storeId: string; bootId: string },
  build = "linux-build-1",
): IsolationCapability {
  return {
    version: 1,
    hostKey: identity.hostKey,
    storeId: identity.storeId,
    bootId: identity.bootId,
    build,
    os: "linux",
    osVersion: "24.04",
    arch: "x64",
    driver: "linux_bwrap",
    driverVersion: "0.9.0",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "worktree",
        network: "none",
        hardLimits: [],
      },
    ],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("workload-profile Linux driver availability", () => {
  it("omits EXECUTION_ISOLATION on Linux without a verified isolation driver while preserving legacy workspace.run and ACP operations", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const identity = {
      hostKey: "eh_" + "a".repeat(32),
      storeId: randomUUID(),
      bootId: randomUUID(),
    };
    const continuity = {
      streamId: identity.bootId,
      nextSequence: "1",
      acknowledgedThrough: null,
    };
    const release = linuxRelease();
    // The legacy input sandbox can be present without a verified execution driver.
    const protectedInputs = supportsProtectedWorkspaceInputs();

    expect(currentIsolationCapability(identity, release)).toBeUndefined();
    expect(
      currentIsolationCapability(identity, release, () => null),
    ).toBeUndefined();
    expect(
      currentIsolationCapability(identity, null, () =>
        linuxCapability(identity),
      ),
    ).toBeUndefined();
    expect(
      currentIsolationCapability(
        identity,
        release,
        () =>
          ({
            ...linuxCapability(identity),
            driver: "darwin_seatbelt",
          }) as unknown as IsolationCapability,
      ),
    ).toBeUndefined();
    expect(
      currentIsolationCapability(identity, release, () =>
        linuxCapability(identity, "other-build"),
      ),
    ).toBeUndefined();
    expect(
      currentIsolationCapability(identity, release, () =>
        linuxCapability({ ...identity, bootId: randomUUID() }),
      ),
    ).toBeUndefined();

    for (const source of [undefined, () => null] as const) {
      const profile = describeHostProcessWorkload(
        identity,
        release,
        continuity,
        source,
      );

      expect(workloadProfileShape.safeParse(profile).success).toBe(true);
      expect(profile.operations).not.toContain(EXECUTION_ISOLATION);
      // Legacy ACP & workspace.run operations remain advertised.
      expect(profile.operations).toContain("capabilities");
      expect(profile.operations).toContain(CAPABILITY_PROFILE_V2);
      expect(profile.operations).toContain("createSession");
      expect(profile.operations).toContain("startPrompt");
      expect(profile.operations).toContain("deliverInput");
      expect(profile.operations).toContain("sendWorkspaceWorkload");
      expect(profile.operations.includes(PROTECTED_WORKSPACE_INPUTS)).toBe(
        protectedInputs,
      );
      expect(profile.operations.includes(WORKSPACE_ANSWER_FILES)).toBe(
        protectedInputs,
      );

      const paired = pairedWorkloadProfile(profile, release);

      expect(paired).not.toBeNull();
      expect(paired!.operations).not.toContain(EXECUTION_ISOLATION);
      expect(paired!.operations).toContain("createSession");
      expect(paired!.operations).toContain("sendWorkspaceWorkload");
    }

    const verified = describeHostProcessWorkload(
      identity,
      release,
      continuity,
      () => linuxCapability(identity),
    );

    expect(verified.operations).toContain(EXECUTION_ISOLATION);
    expect(pairedWorkloadProfile(verified, release)?.operations).toContain(
      EXECUTION_ISOLATION,
    );
    expect(
      pairedWorkloadProfile(verified, linuxRelease("different-build"))
        ?.operations,
    ).not.toContain(EXECUTION_ISOLATION);
  });
});
