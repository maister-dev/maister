import { expect, it } from "vitest";

import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";

import { projectRunnerRevision } from "@/lib/acp-runners/readiness";

it("invalidates addressed runner readiness after a policy edit or clear", () => {
  const launchFields = {
    adapter: "codex",
    capabilityAgent: "codex",
    enabled: true,
    env: {},
    model: "gpt-5",
    permissionPolicy: "default",
    provider: { kind: "openai" },
  } as const;
  const runner = {
    ...launchFields,
    id: "codex-default",
    readinessStatus: "Ready",
    readinessReasons: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as const;
  const before = { ...runner, readinessReasons: [], isolationRevision: 0n };
  const edited = {
    ...before,
    isolationRevision: 1n,
    isolationPolicy: { required: true, network: "none" },
  };
  const cleared = { ...edited, isolationRevision: 2n, isolationPolicy: null };

  expect(projectRunnerRevision(before)).toBe(
    workspaceEvidenceDigest(launchFields),
  );
  expect(projectRunnerRevision(edited)).not.toBe(projectRunnerRevision(before));
  expect(projectRunnerRevision(cleared)).not.toBe(
    projectRunnerRevision(edited),
  );
  expect(projectRunnerRevision(cleared)).not.toBe(
    projectRunnerRevision(before),
  );
});
