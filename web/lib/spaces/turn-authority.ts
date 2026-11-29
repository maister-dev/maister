import "server-only";

import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { generateToken } from "@/lib/tokens/secret";
import { isTokenScope, TOKEN_SCOPE_ALL } from "@/types/token-scopes";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projectTokens } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "spaces.turn-authority",
  level: process.env.LOG_LEVEL ?? "info",
});

// ADR-229: reserved machine-token prefix for scoped Space Librarian turns.
// Human issuance and edit paths refuse it via `RESERVED_TOKEN_NAME_PATTERN`.
export const SPACE_LIBRARIAN_TOKEN_NAME_PREFIX = "space-librarian-turn:";

// Read-only discovery/source scopes only — NEVER `*`, NEVER mutating scopes
// (`tasks:create`, `tasks:update`, `runs:launch`, etc.), and NEVER personal
// Librarian private scopes (`librarian:*`).
export const SPACE_LIBRARIAN_TOKEN_SCOPES = [
  "projects:read",
  "tasks:read",
  "comments:read",
  "relations:read",
  "runs:read",
  "activity:read",
  "readiness:read",
  "memory:read",
  "knowledge:read",
] as const;

export type SpaceLibrarianTokenScope =
  (typeof SPACE_LIBRARIAN_TOKEN_SCOPES)[number];

const ALLOWED_SPACE_LIBRARIAN_SCOPES: ReadonlySet<string> = new Set(
  SPACE_LIBRARIAN_TOKEN_SCOPES,
);

export function spaceLibrarianTokenName(turnId: string): string {
  return `${SPACE_LIBRARIAN_TOKEN_NAME_PREFIX}${turnId}`;
}

export type IssuedSpaceLibrarianToken = {
  tokenId: string;
  secret: string;
  expiresAt: Date;
};

/**
 * ADR-229: mint one ephemeral, read-only `space_librarian` turn token bound to
 * a single `space_discussion_turns` row and its initiating human actor.
 */
export async function issueSpaceLibrarianTurnToken(
  tx: Db,
  input: {
    turnId: string;
    discussionId: string;
    ownerUserId: string;
    expiresAt: Date;
    scopes?: readonly string[];
  },
): Promise<IssuedSpaceLibrarianToken> {
  const scopes = input.scopes ?? SPACE_LIBRARIAN_TOKEN_SCOPES;

  if (
    scopes.length === 0 ||
    scopes.some(
      (scope) =>
        scope === TOKEN_SCOPE_ALL ||
        !isTokenScope(scope) ||
        !ALLOWED_SPACE_LIBRARIAN_SCOPES.has(scope),
    )
  ) {
    throw new MaisterError(
      "CONFIG",
      "a space_librarian token may only carry explicit read-only Space Librarian scopes",
    );
  }

  const { secret, prefix, hash } = generateToken();
  const tokenId = randomUUID();

  await tx.insert(projectTokens).values({
    id: tokenId,
    project_id: null,
    name: spaceLibrarianTokenName(input.turnId),
    token_kind: "space_librarian",
    owner_user_id: input.ownerUserId,
    agent_id: null,
    librarian_turn_id: null,
    space_discussion_turn_id: input.turnId,
    prefix,
    token_hash: hash,
    scopes: [...new Set(scopes)],
    created_by: null,
    expires_at: input.expiresAt,
  });

  log.info(
    {
      turnId: input.turnId,
      discussionId: input.discussionId,
      tokenId,
      expiresAt: input.expiresAt.toISOString(),
    },
    "space-librarian-token-issued",
  );

  return { tokenId, secret, expiresAt: input.expiresAt };
}

/** Idempotent revocation of all live `space_librarian` tokens for a turn. */
export async function revokeSpaceLibrarianTurnToken(
  tx: Db,
  turnId: string,
): Promise<number> {
  const revoked = await tx
    .update(projectTokens)
    .set({ revoked_at: new Date(), revocation_reason: "revoked" })
    .where(
      and(
        eq(projectTokens.space_discussion_turn_id, turnId),
        eq(projectTokens.token_kind, "space_librarian"),
        isNull(projectTokens.revoked_at),
      ),
    )
    .returning({ id: projectTokens.id });

  if (revoked.length > 0) {
    log.info(
      { turnId, tokenIds: revoked.map((row: { id: string }) => row.id) },
      "space-librarian-token-revoked",
    );
  }

  return revoked.length;
}
