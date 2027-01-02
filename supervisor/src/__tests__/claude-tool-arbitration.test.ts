// An addressed Claude session runs in the mode the host asks for. Without a
// declared mode claude-agent-acp may start in `auto`, where its own classifier
// decides tool calls instead of the host's permission path.
import { describe, expect, it } from "vitest";

import {
  addressedClaudeSettings,
  claudeModeToPin,
  conversationClaudeSettings,
  reportedSessionMode,
} from "../claude-tool-arbitration";

describe("addressed Claude permission mode", () => {
  it("seals the project conversation SDK surface and disables persistent and discovered state", () => {
    const options = conversationClaudeSettings("claude-test");

    expect(options).toMatchObject({
      model: "claude-test",
      tools: [],
      allowedTools: [],
      mcpServers: {},
      strictMcpConfig: true,
      agents: {},
      settingSources: [],
      persistSession: false,
      permissionMode: "default",
      allowDangerouslySkipPermissions: false,
      settings: {
        permissions: {
          allow: [],
          ask: ["*"],
          defaultMode: "default",
          disableBypassPermissionsMode: "disable",
          disableAutoMode: "disable",
        },
      },
    });
    expect(options.disallowedTools).toEqual(options.settings.permissions.deny);
    expect(options.disallowedTools).toEqual(
      expect.arrayContaining([
        "Read",
        "Glob",
        "Grep",
        "WebSearch",
        "WebFetch",
        "Write",
        "Edit",
        "Bash",
        "Task",
        "Agent",
        "Subagent",
        "Skill",
        "ToolSearch",
        "TodoWrite",
        "AskUserQuestion",
      ]),
    );
  });
  it("falls back to default when the node declares no mode", () => {
    expect(addressedClaudeSettings({ mustArbitrate: false })).toMatchObject({
      mode: undefined,
      fallbackMode: "default",
    });
    expect(addressedClaudeSettings({ mustArbitrate: true })).toMatchObject({
      mode: undefined,
      fallbackMode: "default",
    });
  });

  it("keeps a declared mode and arbitration's precedence over bypass", () => {
    const declared = (
      defaultMode: "plan" | "bypassPermissions",
      mustArbitrate: boolean,
    ) =>
      addressedClaudeSettings({ permissions: { defaultMode }, mustArbitrate });

    expect(declared("plan", false)).toMatchObject({
      mode: "plan",
      fallbackMode: undefined,
    });
    expect(declared("bypassPermissions", false).mode).toBe("bypassPermissions");
    expect(declared("bypassPermissions", true).mode).toBe("default");
  });

  it("leaves the start mode to a runner that skips permissions", () => {
    expect(
      addressedClaudeSettings({ mustArbitrate: false, skipsPermissions: true }),
    ).toMatchObject({ mode: undefined, fallbackMode: undefined });
  });

  it("switches a session that started in another mode to the fallback", () => {
    const settings = addressedClaudeSettings({ mustArbitrate: false });

    expect(claudeModeToPin(settings, "auto")).toBe("default");
    expect(claudeModeToPin(settings, "acceptEdits")).toBe("default");
    expect(claudeModeToPin(settings, "default")).toBeUndefined();
    expect(claudeModeToPin(settings, undefined)).toBeUndefined();
    expect(claudeModeToPin(undefined, "auto")).toBeUndefined();
  });

  it("always applies a declared mode", () => {
    const settings = addressedClaudeSettings({
      permissions: { defaultMode: "plan" },
      mustArbitrate: false,
    });

    expect(claudeModeToPin(settings, undefined)).toBe("plan");
    expect(claudeModeToPin(settings, "plan")).toBe("plan");
  });

  it("reads the mode a session response reports", () => {
    expect(
      reportedSessionMode({
        modes: { currentModeId: "auto" },
        configOptions: [{ id: "mode", currentValue: "acceptEdits" }],
      }),
    ).toBe("acceptEdits");
    expect(reportedSessionMode({ modes: { currentModeId: "auto" } })).toBe(
      "auto",
    );
    expect(reportedSessionMode({ configOptions: [] })).toBeUndefined();
    expect(reportedSessionMode({})).toBeUndefined();
  });
});
