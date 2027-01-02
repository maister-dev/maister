import type { SessionRecord } from "../types";

import { ChildProcess, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { signalOwnedSessionProcess } from "../execution-fence";
import { conversationAdapterEnvironment } from "../workspace-adapter-environment";

describe("conversation adapter environment and native-handle signal guards", () => {
  it("strips ambient credentials and proxy/runtime variables and requires ANTHROPIC_API_KEY", () => {
    const home = mkdtempSync(join(tmpdir(), "conversation-env-unit-"));

    try {
      const source = {
        HOME: "/ambient",
        CLAUDE_CONFIG_DIR: "/ambient/settings",
        OPENAI_API_KEY: "other",
        ANTHROPIC_API_KEY: "provider",
        ANTHROPIC_AUTH_TOKEN: "ambient",
        ANTHROPIC_BASE_URL: "https://invalid.example",
        HTTPS_PROXY: "http://proxy.invalid",
        SSH_AUTH_SOCK: "/ambient/socket",
        NODE_OPTIONS: "--invalid",
        PATH: "/ambient",
        MAISTER_SUPERVISOR_TOKEN: "private",
      };
      const observed = JSON.parse(
        execFileSync(
          process.execPath,
          ["-e", "console.log(JSON.stringify(process.env))"],
          {
            env: conversationAdapterEnvironment(home, source),
            encoding: "utf8",
          },
        ),
      );

      expect(observed).toMatchObject({
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        ANTHROPIC_API_KEY: "provider",
      });
      expect(Object.values(observed)).not.toContain("other");
      expect(JSON.stringify(observed)).not.toMatch(
        /ambient|invalid|private|SSH_AUTH_SOCK/u,
      );
      expect(() =>
        conversationAdapterEnvironment(home, {
          ANTHROPIC_AUTH_TOKEN: "fallback",
        }),
      ).toThrow(/provider/iu);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a bare Node signal for a protected record missing its native handle", () => {
    const child = new ChildProcess();
    const kill = vi.spyOn(child, "kill");
    const record: SessionRecord = {
      sessionId: randomUUID(),
      runId: "run-missing-native-handle",
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      createdByCommandId: randomUUID(),
      executionWorkspaceId: `ws_${"a".repeat(32)}`,
      workspaceGeneration: 1,
      isolationExpiresAt: new Date().toISOString(),
      adapter: "codex",
      sessionName: "default",
      projectSlug: "fixture",
      stepId: "step",
      status: "live",
      pid: 42,
      startedAt: new Date().toISOString(),
      logPath: "",
      worktreePath: "",
      monotonicId: 0,
    };

    expect(() =>
      signalOwnedSessionProcess({ child, record }, "SIGTERM"),
    ).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          reason: "session_process_owner_unconfirmed",
          sessionId: record.sessionId,
        }),
      }),
    );
    expect(kill).not.toHaveBeenCalled();
  });
});
