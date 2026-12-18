import { afterEach, describe, expect, it, vi } from "vitest";

import { SupervisorError } from "../types";
import { workspaceSessionMcpServers } from "../workspace-session-inputs";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("workspaceSessionMcpServers (IT-SID-03)", () => {
  const validToken = `mai_${"a".repeat(43)}`;
  const fakeHostState = {
    getWorkspaceExecutionState: () => ({ inputDigest: "a".repeat(64) }),
    listWorkspaceMcp: () => [],
    hostKey: "eh_test",
    bootId: "boot_test",
  } as never;

  const expectWorkspaceRejected = (fn: () => unknown) => {
    try {
      fn();
      expect.unreachable("Expected SupervisorError");
    } catch (error) {
      expect(error).toBeInstanceOf(SupervisorError);
      expect(error).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "workspace_rejected" },
      });
    }
  };

  it("accepts trusted scratch-ask v2 and rejects forged toolset/version combinations", () => {
    vi.stubEnv("MAISTER_API_BASE_URL", "https://maister.example.test");
    vi.stubEnv("MAISTER_MCP_FACADE_COMMAND", process.execPath);

    const accepted = workspaceSessionMcpServers(
      fakeHostState,
      "ws-scratch-1",
      [
        {
          name: "maister-ask",
          platformOrigin: "maister_facade",
          transport: "stdio",
          command: process.execPath,
          args: [],
          env: {
            MAISTER_API_BASE_URL: "https://maister.example.test",
            MAISTER_PROJECT_TOKEN: validToken,
            MAISTER_MCP_TOOLSET: "scratch-ask",
            MAISTER_SCOPED_ASK_VERSION: "2",
          },
        },
      ],
      undefined,
    );
    expect(accepted).toHaveLength(1);
    expect(accepted?.[0]?.env?.MAISTER_MCP_TOOLSET).toBe("scratch-ask");
    expect(accepted?.[0]?.env?.MAISTER_SCOPED_ASK_VERSION).toBe("2");

    const forgedEnvs: Record<string, string>[] = [
      {
        MAISTER_API_BASE_URL: "https://maister.example.test",
        MAISTER_PROJECT_TOKEN: validToken,
        MAISTER_MCP_TOOLSET: "scratch-ask",
        MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
        MAISTER_SCOPED_ASK_VERSION: "2",
      },
      {
        MAISTER_API_BASE_URL: "https://maister.example.test",
        MAISTER_PROJECT_TOKEN: validToken,
        MAISTER_MCP_TOOLSET: "project-run",
        MAISTER_SCOPED_ASK_VERSION: "2",
      },
      {
        MAISTER_API_BASE_URL: "https://maister.example.test",
        MAISTER_PROJECT_TOKEN: validToken,
        MAISTER_MCP_TOOLSET: "scratch-ask",
        MAISTER_SCOPED_ASK_VERSION: "3",
      },
    ];
    for (const forgedEnv of forgedEnvs) {
      expectWorkspaceRejected(() =>
        workspaceSessionMcpServers(
          fakeHostState,
          "ws-scratch-1",
          [
            {
              name: "maister-ask",
              platformOrigin: "maister_facade",
              transport: "stdio",
              command: process.execPath,
              args: [],
              env: forgedEnv,
            },
          ],
          undefined,
        ),
      );
    }
  });

  it("enforces HTTPS-only enrolled connectorOrigin trust", () => {
    vi.stubEnv("MAISTER_API_BASE_URL", "http://local-dev.example.test");
    vi.stubEnv("MAISTER_MCP_FACADE_COMMAND", process.execPath);

    const makeServer = (origin: string) => [
      {
        name: "maister-ask",
        platformOrigin: "maister_facade" as const,
        transport: "stdio" as const,
        command: process.execPath,
        args: [],
        env: {
          MAISTER_API_BASE_URL: origin,
          MAISTER_PROJECT_TOKEN: validToken,
          MAISTER_MCP_TOOLSET: "scratch-ask",
          MAISTER_SCOPED_ASK_VERSION: "2",
        },
      },
    ];

    expect(
      workspaceSessionMcpServers(
        fakeHostState,
        "ws-scratch-1",
        makeServer("https://enrolled.example.test"),
        "https://enrolled.example.test",
      ),
    ).toHaveLength(1);

    expectWorkspaceRejected(() =>
      workspaceSessionMcpServers(
        fakeHostState,
        "ws-scratch-1",
        makeServer("http://enrolled.example.test"),
        "http://enrolled.example.test",
      ),
    );

    expectWorkspaceRejected(() =>
      workspaceSessionMcpServers(
        fakeHostState,
        "ws-scratch-1",
        makeServer("https://other.example.test"),
        "https://enrolled.example.test",
      ),
    );
  });
});
