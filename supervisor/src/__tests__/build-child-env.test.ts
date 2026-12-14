import type { StartSessionRequest } from "../types";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { buildChildEnv } from "../spawn";

function makeRequest(
  over: Partial<StartSessionRequest> = {},
): StartSessionRequest {
  return {
    executionWorkspaceId: "ws_5f3a8a2b7e344f6d9d2c1d4e5f6a7b8c",
    stepId: "step-1",
    executor: { agent: "claude", model: "claude-sonnet-4-6" },
    ...over,
  };
}

describe("buildChildEnv — env layering precedence", () => {
  it("includes process.env as the baseline layer", () => {
    process.env.MAISTER_BCE_BASELINE = "baseline-value";

    try {
      const env = buildChildEnv(makeRequest());

      expect(env.MAISTER_BCE_BASELINE).toBe("baseline-value");
    } finally {
      delete process.env.MAISTER_BCE_BASELINE;
    }
  });

  it("executor.env overrides process.env on key collision", () => {
    process.env.SHARED_KEY = "from-process";
    const env = buildChildEnv(
      makeRequest({
        executor: {
          agent: "claude",
          model: "claude-sonnet-4-6",
          env: { SHARED_KEY: "from-executor" },
        },
      }),
    );

    expect(env.SHARED_KEY).toBe("from-executor");
    delete process.env.SHARED_KEY;
  });

  it("adapterLaunch.env overrides executor.env on key collision", () => {
    const env = buildChildEnv(
      makeRequest({
        executor: {
          agent: "claude",
          model: "claude-sonnet-4-6",
          env: { SHARED_KEY: "from-executor" },
        },
        adapterLaunch: { env: { SHARED_KEY: "from-adapter" } },
      }),
    );

    expect(env.SHARED_KEY).toBe("from-adapter");
  });

  it.each([
    { allow: ["mcp__maister__stand_operation_observe"], expected: "false" },
    { allow: ["ToolSearch"], expected: "true" },
  ])(
    "uses direct Claude tools when the strict profile excludes discovery: $allow",
    ({ allow, expected }) => {
      const env = buildChildEnv(
        makeRequest({
          adapterLaunch: { env: { ENABLE_TOOL_SEARCH: "true" } },
          enforcementProfile: {
            tools: { allow },
            enforcedClasses: ["tools"],
            escalationThreshold: 3,
          },
        }),
      );

      expect(env.ENABLE_TOOL_SEARCH).toBe(expected);
    },
  );

  it("sets MAISTER_CAPABILITY_PROFILE_PATH from the server-derived runtime object path", () => {
    const profilePath = `${process.cwd()}/profile.json`;
    const instructionsPath = `${process.cwd()}/instructions.md`;
    const env = buildChildEnv(makeRequest(), {
      capabilityProfilePath: profilePath,
      capabilityInstructionsPath: instructionsPath,
    });

    expect(env.MAISTER_CAPABILITY_PROFILE_PATH).toBe(profilePath);
    expect(env.MAISTER_CAPABILITY_INSTRUCTIONS_PATH).toBe(instructionsPath);
  });

  it("omits MAISTER_CAPABILITY_PROFILE_PATH when capabilityProfilePath is absent", () => {
    delete process.env.MAISTER_CAPABILITY_PROFILE_PATH;

    const env = buildChildEnv(makeRequest());

    expect("MAISTER_CAPABILITY_PROFILE_PATH" in env).toBe(false);
  });

  it("server-derived object paths override untrusted child environment collisions", () => {
    const profilePath = `${process.cwd()}/profile.json`;
    const instructionsPath = `${process.cwd()}/instructions.md`;
    const env = buildChildEnv(
      makeRequest({
        adapterLaunch: {
          env: {
            MAISTER_CAPABILITY_PROFILE_PATH: "from-adapter",
            MAISTER_CAPABILITY_INSTRUCTIONS_PATH: "from-adapter",
            MAISTER_PLAN_DOCUMENT_FILE: "from-adapter",
          },
        },
      }),
      {
        capabilityProfilePath: profilePath,
        capabilityInstructionsPath: instructionsPath,
        outputPaths: {
          MAISTER_PLAN_DOCUMENT_FILE: `${process.cwd()}/plan.md`,
        },
      },
    );

    expect(env.MAISTER_CAPABILITY_PROFILE_PATH).toBe(profilePath);
    expect(env.MAISTER_CAPABILITY_INSTRUCTIONS_PATH).toBe(instructionsPath);
    expect(env.MAISTER_PLAN_DOCUMENT_FILE).toBe(`${process.cwd()}/plan.md`);
  });

  it("adds no spurious keys beyond the configured layers", () => {
    const profilePath = `${process.cwd()}/profile.json`;
    const withEmpty = buildChildEnv(
      makeRequest({
        executor: {
          agent: "claude",
          model: "claude-sonnet-4-6",
          env: { A: "1" },
        },
        adapterLaunch: { env: { B: "2" } },
      }),
      { capabilityProfilePath: profilePath },
    );

    const expected: NodeJS.ProcessEnv = {
      ...process.env,
      A: "1",
      MAISTER_CAPABILITY_PROFILE_PATH: profilePath,
      B: "2",
      ANTHROPIC_MODEL: "claude-sonnet-4-6",
    };

    expect(withEmpty).toEqual(expected);
  });
});

it("withholds workload credentials when any layer overrides the provider endpoint with mixed casing", () => {
  const root = mkdtempSync(join(tmpdir(), "maister-child-"));
  try {
    writeFileSync(join(root, "anthropic-api-key"), "test-key", { mode: 0o600 });
    vi.stubEnv("MAISTER_WORKLOAD_CREDENTIAL_ROOT", root);
    const hostEnvironment = { Maister_Access_Token: "private", maister_mcp_secret_test: "private" };
    const overrides = { Anthropic_Base_Url: "https://custom.invalid" };
    expect(buildChildEnv(makeRequest(), { hostEnvironment }).ANTHROPIC_API_KEY).toBe("test-key");
    const request = makeRequest({ adapterLaunch: { env: overrides } });
    const env = buildChildEnv(request, { hostEnvironment });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(Object.values(env)).not.toContain("private");
    expect(buildChildEnv(makeRequest({ executor: { ...request.executor, env: overrides } }),
      { hostEnvironment }).ANTHROPIC_API_KEY).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
