import type {
  ChangeIntent,
  PromotionChange,
} from "@/lib/agent-conversations/change-contract";
import type { AgentDefinitionView } from "@/lib/agents/activity-access";
import type { View } from "./agent-memory-requests";
import type { ConversationFailure } from "./conversation-request";

import { memoryNotePath } from "@/lib/agent-memory-vault/paths";
import { sha256Hex } from "@/lib/client-crypto";
import { isMaisterError } from "@/lib/errors-core";

import {
  noteQuery,
  vaultRequest,
  VaultRequestError,
} from "./agent-memory-requests";

export type ChangeForm = {
  action: ChangeIntent["action"] | "";
  path: string;
  body: string;
  rationale: string;
  sourceHandles: string[];
  destination: PromotionChange["destination"];
};

export function readyForReview(draft: ChangeForm): boolean {
  const { action, path, body, rationale, sourceHandles } = draft;

  if (!action || !rationale.trim() || !sourceHandles.length) return false;
  if (action === "prompt_restore") return true;
  if (action === "prompt_replace") return Boolean(body.trim());

  return Boolean(
    path.trim() &&
    (action === "promote" || action === "vault_retire" || body.trim()),
  );
}

type Result =
  | { intent: ChangeIntent }
  | { error: ConversationFailure | "missingNote" | "noOverride" };

/** Read native guards for the explicit destination. The server rechecks them on both requests. */
export async function prepareChange(
  base: string,
  draft: ChangeForm,
  signal: AbortSignal,
): Promise<Result> {
  const { action, body, rationale, sourceHandles, destination } = draft;

  if (!action) return { error: "failed" };
  const common = { rationale, sourceHandles };
  const api = "/api" + base;

  try {
    if (action === "prompt_replace" || action === "prompt_restore") {
      const { instance, prompt } = await vaultRequest<AgentDefinitionView>(
        api + "/definition",
        { signal },
      );
      const guard = instance?.review;

      if (
        !guard?.installRevision ||
        !guard.linkId ||
        !guard.expectedRevision ||
        guard.schedulesRevision === null ||
        prompt === null
      )
        return { error: "stale" };
      if (action === "prompt_restore" && !instance?.promptOverridden)
        return { error: "noOverride" };
      const priorPromptSha256 = instance?.promptOverridden
        ? await sha256Hex(prompt)
        : null;
      const base = {
        ...guard,
        installRevision: guard.installRevision,
        linkId: guard.linkId,
        expectedRevision: guard.expectedRevision,
        schedulesRevision: guard.schedulesRevision,
        priorPromptSha256,
      };

      return {
        intent:
          action === "prompt_replace"
            ? { ...common, action, base, prompt: body }
            : { ...common, action, base, prompt: null },
      };
    }
    const path = draft.path.trim();
    const canonical = memoryNotePath(
      path.startsWith("/") ? path : "/memories/" + path,
    );

    if (action === "vault_create")
      return { intent: { ...common, action, path, base: null, body } };
    const note = await vaultRequest<View>(
      noteQuery(api + "/memory", canonical),
      { signal },
    );

    if (note.kind !== "note" || note.path !== canonical)
      return { error: "missingNote" };
    const noteBase = {
      noteId: note.noteId,
      revisionId: note.revisionId,
      contentSha256: note.hash,
    };
    const target = { ...common, path, base: noteBase };

    if (action === "promote")
      return { intent: { ...target, action, destination } };

    return {
      intent:
        action === "vault_retire"
          ? { ...target, action }
          : { ...target, action, body },
    };
  } catch (error) {
    if (error instanceof VaultRequestError) {
      if (error.issue.status === 404)
        return {
          error:
            action === "prompt_replace" || action === "prompt_restore"
              ? "unavailable"
              : "missingNote",
        };
      if ([401, 403].includes(error.issue.status))
        return { error: "unavailable" };
      if (error.issue.status === 409) return { error: "stale" };

      return { error: "failed" };
    }
    if (
      isMaisterError(error) ||
      signal.aborted ||
      error instanceof SyntaxError ||
      error instanceof TypeError
    )
      return { error: "failed" };
    throw error;
  }
}
