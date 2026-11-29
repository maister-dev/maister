import { mkdir } from "node:fs/promises";
import path from "node:path";

import pino from "pino";

import { resolveFacadeLaunch } from "@/lib/agents/facade-launch";
import { atomicWriteText } from "@/lib/atomic";
import { MaisterError } from "@/lib/errors";
import { LIBRARIAN_PROJECT_SLUG } from "@/lib/librarian/workspace";
import { runtimeRoot } from "@/lib/runtime-root";

const log = pino({
  name: "spaces.toolset",
  level: process.env.LOG_LEVEL ?? "info",
});

// ADR-229: strict read-only discovery/source tools exposed to scoped Space
// Librarian turns (`MAISTER_MCP_TOOLSET=space-librarian`). Mirrored in
// `mcp/src/toolsets.ts` and drift-checked by `web/lib/spaces/__tests__/toolset.test.ts`.
// All mutating, task-create, relation-add, launch, HITL, personal-librarian,
// and vault tools are strictly excluded.
export const SPACE_LIBRARIAN_TOOLSET = [
  "project_list",
  "project_get",
  "task_list",
  "task_get",
  "task_search",
  "comment_list",
  "relation_list",
  "run_get",
  "run_activity",
  "readiness_get",
  "memory_recall",
  "knowledge_search",
  "knowledge_get",
  "knowledge_evidence",
  "knowledge_witness_get",
  "knowledge_conflicts",
] as const;

export type SpaceLibrarianTool = (typeof SPACE_LIBRARIAN_TOOLSET)[number];

/** The MCP server name the Space Librarian facade is attached under. */
export const SPACE_LIBRARIAN_MCP_SERVER = "maister";

/** The ACP tool names admitted by the supervisor's L1 capability guard. */
export function spaceLibrarianAllowedToolNames(): string[] {
  return SPACE_LIBRARIAN_TOOLSET.map(
    (tool) => `mcp__${SPACE_LIBRARIAN_MCP_SERVER}__${tool}`,
  );
}

/** Supervisor L1 guard profile: admits ONLY SPACE_LIBRARIAN_TOOLSET on `maister`. */
export function spaceLibrarianEnforcementProfile(): {
  tools: { allow: string[] };
  mcps: { allowServers: string[] };
  enforcedClasses: ("tools" | "mcps")[];
  escalationThreshold: number;
} {
  return {
    tools: { allow: spaceLibrarianAllowedToolNames() },
    mcps: { allowServers: [SPACE_LIBRARIAN_MCP_SERVER] },
    enforcedClasses: ["tools", "mcps"],
    escalationThreshold: 3,
  };
}

/** L2 built-in tool deny list for Claude adapter settings. */
export const SPACE_LIBRARIAN_BUILTIN_DENY = [
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "Bash",
  "BashOutput",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "Task",
] as const;

const CLAUDE_SETTINGS_RELATIVE = path.join(".claude", "settings.local.json");

/** Writes L2 adapter settings denying all built-in tools in the turn's empty dir. */
export async function materializeSpaceLibrarianAdapterSettings(
  cwd: string,
  capabilityAgent: string,
): Promise<{ materialized: boolean }> {
  if (capabilityAgent !== "claude") {
    log.debug(
      { cwd, capabilityAgent },
      "space_librarian L2: no settings surface",
    );

    return { materialized: false };
  }
  await atomicWriteText(
    path.join(cwd, CLAUDE_SETTINGS_RELATIVE),
    `${JSON.stringify(
      {
        permissions: {
          allow: [`mcp__${SPACE_LIBRARIAN_MCP_SERVER}`],
          deny: [...SPACE_LIBRARIAN_BUILTIN_DENY],
        },
      },
      null,
      2,
    )}\n`,
  );

  return { materialized: true };
}

export type SpaceLibrarianFacadeServer = {
  platformOrigin?: "maister_facade";
  name: string;
  transport: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
};

/** One MCP facade process per Space Librarian turn with `MAISTER_MCP_TOOLSET=space-librarian`. */
export function spaceLibrarianFacadeServer(
  tokenSecret: string,
): SpaceLibrarianFacadeServer {
  const launch = resolveFacadeLaunch();

  if (!launch) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The MAIster MCP facade is not runnable in this deployment",
      { details: { reason: "facade_unavailable" } },
    );
  }

  return {
    name: SPACE_LIBRARIAN_MCP_SERVER,
    transport: "stdio",
    command: launch.command,
    args: launch.args,
    env: {
      MAISTER_API_BASE_URL:
        process.env.MAISTER_API_BASE_URL ?? "http://localhost:3000",
      MAISTER_PROJECT_TOKEN: tokenSecret,
      MAISTER_MCP_TOOLSET: "space-librarian",
    },
  };
}

/**
 * Isolated empty working directory per Space discussion turn.
 * Placed directly under `.maister/_librarian/` with a `space-turn-` prefix so
 * it stays strictly separated from personal Librarian UUID directories while
 * satisfying supervisor's `_librarian` workspace parent-dir invariant.
 */
export function spaceLibrarianWorkspacePath(
  discussionId: string,
  turnId: string,
): string {
  return path.join(
    runtimeRoot(),
    ".maister",
    LIBRARIAN_PROJECT_SLUG,
    `space-turn-${discussionId}-${turnId}`,
  );
}

export async function ensureSpaceLibrarianWorkspace(
  discussionId: string,
  turnId: string,
): Promise<string> {
  const dir = spaceLibrarianWorkspacePath(discussionId, turnId);

  await mkdir(dir, { recursive: true, mode: 0o700 });

  return dir;
}
