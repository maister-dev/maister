import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";

import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { lockCurrentNativeKnowledgeToken } from "@/lib/brain/knowledge-token-lock";
import { MaisterError } from "@/lib/errors";
import {
  structuredAskDeclaration,
  structuredAskNoteSchema,
} from "@/lib/structured-ask";
import { humanHitlSessionOnly } from "@/lib/instance-config";

export const HUMAN_HITL_SCOPE = "hitl:respond:human";
export const PERSONAL_MEDIA_READ_SCOPE = "runs:media:read";
export const PERSONAL_ANSWER_UPLOAD_SCOPE = "hitl:attachments:upload";

export async function lockPersonalMediaGrant(
  tx: SqlTransaction,
  tokenId: string,
  scope: typeof PERSONAL_MEDIA_READ_SCOPE | typeof PERSONAL_ANSWER_UPLOAD_SCOPE,
): Promise<string> {
  const token = await lockCurrentNativeKnowledgeToken(tx, tokenId);
  if (token.token_kind !== "user" || token.project_id !== null || token.company_id !== null ||
      token.bound_run_id !== null || !token.owner_user_id || !token.scopes?.includes(scope))
    throw new MaisterError("UNAUTHORIZED", "An exact global personal media grant is required", {
      details: { reason: "personal_media_scope_required" },
    });
  return token.owner_user_id;
}

export type PersonalHumanAnswerAttribution = Extract<
  HumanAnswerAttribution,
  { answeredVia: "personal_token" }
>;

/** Both new decisions and replays require current access to the source. */
export async function authorizePersonalHumanAnswerSource(
  tx: SqlTransaction,
  attribution: HumanAnswerAttribution | null,
  runId: string,
): Promise<void> {
  if (attribution?.answeredVia === "personal_token")
    await authorizeRunKnowledgeDisclosure(
      tx,
      {
        kind: "token",
        tokenId: attribution.tokenId,
      },
      runId,
    );
}

export function assertPersonalHumanAnswerAllowed(
  attribution: HumanAnswerAttribution | null,
): void {
  if (attribution?.answeredVia === "personal_token" && humanHitlSessionOnly())
    throw new MaisterError(
      "UNAUTHORIZED",
      "This Human request requires a browser session",
      {
        details: { reason: "human_hitl_session_only" },
      },
    );
}

/** Resolve live credential identity inside the owner transaction. */
export async function lockPersonalHumanAnswer(
  tx: SqlTransaction,
  tokenId: string,
): Promise<PersonalHumanAnswerAttribution> {
  const token = await lockCurrentNativeKnowledgeToken(tx, tokenId);

  if (
    token.token_kind !== "user" ||
    token.project_id !== null ||
    token.company_id !== null ||
    token.owner_user_id === null ||
    !token.scopes?.includes(HUMAN_HITL_SCOPE)
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "An exact personal Human answer grant is required",
    );

  return {
    version: 1,
    answeredVia: "personal_token",
    ownerUserId: token.owner_user_id,
    tokenId: token.id,
    tokenLabel: token.name,
  };
}

export function requiresPersonalHumanGrant(
  kind: unknown,
  schema: unknown,
): boolean {
  return (
    kind === "human" ||
    kind === "agent_question" ||
    (kind === "form" && structuredAskDeclaration(schema) !== undefined)
  );
}

export function parseHumanAnswerNote(value: unknown): string | null {
  const result = structuredAskNoteSchema.safeParse(value);

  if (!result.success)
    throw new MaisterError("NEEDS_INPUT", "Invalid additional note");

  return result.data ?? null;
}
