import type { NewSessionRequest } from "@agentclientprotocol/sdk/unstable";
import type { ClaudeNativePermissions } from "../../runtime/claude-native-permissions";

import { fileURLToPath } from "node:url";

// Defense in depth. Explicit tools: [] also closes the set to future built-ins.
const CONVERSATION_DENY = [
  "Agent",
  "AskUserQuestion",
  "Bash",
  "BashOutput",
  "CronCreate",
  "CronDelete",
  "CronList",
  "Edit",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitPlanMode",
  "ExitWorktree",
  "Glob",
  "Grep",
  "KillShell",
  "ListMcpResourcesTool",
  "LS",
  "LSP",
  "MultiEdit",
  "NotebookEdit",
  "PowerShell",
  "Read",
  "ReadMcpResourceTool",
  "RemoteTrigger",
  "SendMessage",
  "Skill",
  "SlashCommand",
  "Sleep",
  "Subagent",
  "Task",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskOutput",
  "TaskStop",
  "TaskUpdate",
  "TeamCreate",
  "TeamDelete",
  "TodoWrite",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
  "Write",
] as const;

/** Both the isolated HOME and the ACP handshake must use this supervisor-owned policy. */
export function conversationClaudeSettings(model: string) {
  return {
    ...claudeModelOptions(model),
    allowDangerouslySkipPermissions: false,
    permissionMode: "default",
    tools: [],
    allowedTools: [],
    disallowedTools: [...CONVERSATION_DENY],
    mcpServers: {},
    strictMcpConfig: true,
    agents: {},
    settingSources: [],
    persistSession: false,
    promptSuggestions: false,
    enableFileCheckpointing: false,
    settings: {
      permissions: {
        defaultMode: "default",
        disableBypassPermissionsMode: "disable",
        disableAutoMode: "disable",
        allow: [],
        deny: [...CONVERSATION_DENY],
        ask: ["*"],
      },
    },
  } as const;
}

/** Only explicit model pins override Claude's native environment/settings defaults. */
export function claudeModelOptions(model: string | undefined): {
  readonly model?: string;
} {
  const value = model?.trim();

  return value && value !== "default" ? { model: value } : {};
}

/** Native safe-tool shortcuts must still reach the platform permission seam. */
export function claudeToolArbitrationOptions(): {
  readonly allowDangerouslySkipPermissions: false;
  readonly settings: { readonly permissions: { readonly ask: string[] } };
} {
  return {
    allowDangerouslySkipPermissions: false,
    settings: { permissions: { ask: ["*"] } },
  };
}
export function claudeToolArbitrationMeta(): NewSessionRequest["_meta"] {
  return { claudeCode: { options: claudeToolArbitrationOptions() } };
}

function shellArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Resolve addressed settings from typed permissions and the existing guardrail lane. */
export function addressedClaudeSettings(
  input: Readonly<{
    permissions?: ClaudeNativePermissions;
    allowedPaths?: readonly string[];
    mustArbitrate: boolean;
    skipsPermissions?: boolean;
  }>,
) {
  const { permissions, allowedPaths, mustArbitrate, skipsPermissions } = input;
  const mode = permissions?.defaultMode;
  const effectiveMode =
    mustArbitrate && mode === "bypassPermissions" ? "default" : mode;
  const pathGuard = fileURLToPath(
    new URL("../../runtime/native-path-guard.mjs", import.meta.url),
  );
  const command = allowedPaths?.length
    ? [process.execPath, pathGuard, ...allowedPaths]
        .map(shellArgument)
        .join(" ")
    : undefined;

  return {
    mode: effectiveMode,
    // Without a declared mode claude-agent-acp may start in `auto`, where its
    // classifier decides tool calls instead of the host's permission path.
    fallbackMode:
      effectiveMode === undefined && !skipsPermissions
        ? ("default" as const)
        : undefined,
    settings:
      command || permissions || mustArbitrate
        ? {
            permissions: {
              ...(permissions?.allow ? { allow: permissions.allow } : {}),
              ...(mustArbitrate ? { ask: ["*"] } : {}),
            },
            ...(command
              ? {
                  hooks: {
                    PreToolUse: [
                      {
                        matcher: "Edit|Write|MultiEdit|NotebookEdit",
                        hooks: [{ type: "command", command }],
                      },
                    ],
                  },
                }
              : {}),
          }
        : undefined,
  };
}

/** The mode an addressed Claude session must be switched to, if any. */
export function claudeModeToPin(
  settings:
    | Pick<ReturnType<typeof addressedClaudeSettings>, "mode" | "fallbackMode">
    | undefined,
  startedIn: string | undefined,
): string | undefined {
  if (settings?.mode) return settings.mode;
  // An adapter that reports no mode has no `auto` to leave.
  if (startedIn === undefined || startedIn === settings?.fallbackMode)
    return undefined;

  return settings?.fallbackMode;
}

/** The permission mode a session/new or session/resume response reports. */
export function reportedSessionMode(
  response: Readonly<{
    modes?: { currentModeId: string } | null;
    configOptions?: ReadonlyArray<{
      id: string;
      currentValue?: unknown;
    }> | null;
  }>,
): string | undefined {
  const option = response.configOptions?.find(({ id }) => id === "mode");

  if (typeof option?.currentValue === "string") return option.currentValue;

  return response.modes?.currentModeId ?? undefined;
}
