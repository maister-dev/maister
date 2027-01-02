import "server-only";

import type {
  ChangeContext,
  ChangeDraft,
  ChangeReceipt,
  VaultChange,
} from "./change-contract";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import {
  prepareReviewedProjectVault,
  projectVaultReviewPreview,
} from "@/lib/agent-memory-vault/project-access";
import { searchMemory } from "@/lib/agent-memory-vault/search";
import {
  applyVaultMutationInTransaction,
  previewVaultMutation,
} from "@/lib/agent-memory-vault/store";
import { isMaisterError } from "@/lib/errors";

import { conversationRefusal } from "./http-errors";
import { reviewedNotePath } from "./change-contract";

function vaultMutation(intent: VaultChange, requestKey: string) {
  const common = {
    path: reviewedNotePath(intent.path),
    ifRevisionId: intent.base?.revisionId ?? null,
    ifHash: intent.base?.contentSha256 ?? null,
    requestKey,
  };

  return parseAgentMemoryMutation(
    intent.action === "vault_retire"
      ? { ...common, command: "delete" }
      : { ...common, command: "create", file_text: intent.body },
  );
}

export function vaultInput(ctx: ChangeContext) {
  return {
    ...ctx,
    sourceRestrictions: [
      { kind: "project_context" as const, projectId: ctx.projectId },
      ...ctx.restrictions,
    ],
  };
}

export function vaultChangeError(error: unknown): never {
  if (isMaisterError(error)) {
    if (error.code === "CONFIG") throw conversationRefusal("invalid_body");
    if (error.code === "CONFLICT")
      throw conversationRefusal("base_revision_stale");
    if (
      error.code === "PRECONDITION" &&
      !["base_revision_stale", "source_not_exportable"].includes(
        String(error.details?.reason),
      )
    )
      throw conversationRefusal("conversation_resource_not_found");
  }
  throw error;
}

/** Only export the explicitly reviewed note bytes. Suggestions, rationale and chat handles remain private. */
export async function previewVaultChange(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: VaultChange,
): Promise<ChangeDraft> {
  const command = vaultMutation(intent, "preview-only");
  const access = await projectVaultReviewPreview(tx, vaultInput(ctx));
  const display = {
    destination: "vault" as const,
    audience: "project_agent_memory",
  };

  if (!access) {
    if (intent.action !== "vault_create")
      throw conversationRefusal("base_revision_stale");

    return { ...display, before: null, after: intent.body, limitations: [] };
  }
  const { preview, dependencies } = await previewVaultMutation(
    tx,
    access,
    command,
  );
  const [diff] = preview;
  const base = intent.base;

  if (
    !diff ||
    preview.length !== 1 ||
    diff.path !== reviewedNotePath(intent.path) ||
    diff.revisionId !== (base?.revisionId ?? null) ||
    diff.beforeSha256 !== (base?.contentSha256 ?? null) ||
    (base &&
      !dependencies.some(
        (ref) =>
          ref.noteId === base.noteId &&
          ref.revisionId === base.revisionId &&
          ref.contentSha256 === base.contentSha256,
      ))
  )
    throw conversationRefusal("base_revision_stale");
  const query = diff.path
    .split("/")
    .at(-1)!
    .replace(/\.md$/u, "")
    .replace(/[-_]/gu, " ")
    .trim();
  const related = query
    ? (
        await searchMemory(
          tx,
          { q: query, mode: "lexical", limit: 4 },
          async () => access,
        )
      ).hits
        .filter((hit) => hit.path !== diff.path)
        .map((hit) => hit.path)
    : [];

  return {
    ...display,
    before: diff.before,
    after: diff.after,
    limitations: related,
  };
}

export async function applyVaultChange(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: VaultChange,
  operationKey: string,
): Promise<ChangeReceipt> {
  const result = await applyVaultMutationInTransaction(
    tx,
    vaultMutation(intent, operationKey),
    prepareReviewedProjectVault(vaultInput(ctx)),
    agentMemoryVaultLimits(),
  );

  if (result.status !== "pending")
    throw conversationRefusal("base_revision_stale");

  return {
    destination: "vault",
    id: result.proposalId,
    state: "pending",
    revision: null,
  };
}
