import "server-only";

import type { SelectedSkill } from "@/lib/capabilities/package-skill-tokens";

import pino from "pino";

import {
  appendPackageSkillsPrompt,
  workspacePackageSkillsPrompt,
} from "@/lib/capabilities/package-skills";
import { MaisterError } from "@/lib/errors";
import { type AdapterId } from "@/lib/acp-runners/adapter-support";
import { normalizeCapabilityTokens } from "@/lib/capabilities/token-normalizer";

const log = pino({
  name: "scratch-events",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * Normalize canonical capability tokens in a scratch prompt to the run's runner
 * wire form (FR-E2). Web-side only — the supervisor forwards the result
 * verbatim. A capability the runner cannot honor is degraded + WARNed (FR-E5),
 * never a hard fail. No-op on token-free text (verbatim-forward).
 */
export function normalizeScratchPrompt(
  rawPrompt: string,
  agent: AdapterId | string | null | undefined,
  meta: { runId: string },
): string {
  const resolved = (agent ?? "claude") as AdapterId;
  const { text, warnings } = normalizeCapabilityTokens(rawPrompt, resolved);

  if (warnings.length > 0) {
    log.warn(
      { runId: meta.runId, agent: resolved, warnings },
      "[capability-tokens] referenced capability not available on runner — proceeding",
    );
  }

  return text;
}

/**
 * Discriminated Scratch workspace model separating Web-local worktrees
 * (non-null local filesystem paths) from supervisor-owned remote workspaces
 * (`worktreePath: null`, `parentRepoPath: null`).
 */
export type ScratchWorkspaceTarget =
  | Readonly<{
      ownershipKind: "local";
      worktreePath: string;
      parentRepoPath: string;
      removedAt: Date | null;
    }>
  | Readonly<{
      ownershipKind: "host_owned";
      worktreePath: null;
      parentRepoPath: null;
      executionHostId: string | null;
      executionWorkspaceId: string | null;
      workspaceGeneration: number | null;
      removedAt: Date | null;
    }>;

export type WorkspaceRowLike = Readonly<{
  ownershipKind?: string | null;
  worktreePath: string | null;
  parentRepoPath: string | null;
  executionHostId?: string | null;
  executionWorkspaceId?: string | null;
  workspaceGeneration?: number | null;
  removedAt: Date | null;
}>;

export function toScratchWorkspaceTarget(
  row: WorkspaceRowLike,
  runId: string,
): ScratchWorkspaceTarget {
  if (row.ownershipKind === "host_owned") {
    return {
      ownershipKind: "host_owned",
      worktreePath: null,
      parentRepoPath: null,
      executionHostId: row.executionHostId ?? null,
      executionWorkspaceId: row.executionWorkspaceId ?? null,
      workspaceGeneration: row.workspaceGeneration ?? null,
      removedAt: row.removedAt,
    };
  }
  if (!row.worktreePath || !row.parentRepoPath) {
    throw new MaisterError(
      "PRECONDITION",
      `local workspace is missing required paths: ${runId}`,
    );
  }
  return {
    ownershipKind: "local",
    worktreePath: row.worktreePath,
    parentRepoPath: row.parentRepoPath,
    removedAt: row.removedAt,
  };
}

/**
 * Resolve optional package-skill instructions for a Scratch turn.
 *
 * - Local workspaces keep reading Web-materialized package skills from disk.
 * - Host-owned workspaces NEVER touch the Web filesystem; their skills are
 *   verified and materialized on the selected supervisor during preparation.
 */
export async function resolveScratchWorkspaceSkillsPrompt(
  workspace: ScratchWorkspaceTarget,
  runId: string,
  skills: readonly SelectedSkill[] | undefined,
): Promise<string> {
  if (workspace.ownershipKind === "host_owned") {
    return "";
  }

  return workspacePackageSkillsPrompt(
    workspace.worktreePath,
    runId,
    undefined,
    skills,
  );
}

/**
 * Centralized Scratch prompt assembly shared by initial local turns, initial
 * host-owned turns, immediate subsequent turns, and queued subsequent turns.
 */
export function assembleScratchTurnPrompt(args: {
  rawPrompt: string;
  capabilityAgent: string | null;
  runId: string;
  skillsPrompt: string;
  ambientPromptBlock?: string | null;
}): string {
  const normalized = normalizeScratchPrompt(
    args.rawPrompt,
    args.capabilityAgent,
    { runId: args.runId },
  );
  const withSkills = appendPackageSkillsPrompt(normalized, args.skillsPrompt);
  if (args.ambientPromptBlock && args.ambientPromptBlock.length > 0) {
    return `${withSkills}\n\n${args.ambientPromptBlock}`;
  }
  return withSkills;
}
