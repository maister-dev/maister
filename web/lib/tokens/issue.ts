import "server-only";

import { randomUUID } from "node:crypto";

import pino from "pino";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  assertTokenNameAllowed,
  recordTokenLifecycleEvent,
} from "@/lib/tokens/lifecycle";
import { generateToken } from "@/lib/tokens/secret";
import { normalizeTokenScopes, type TokenScope } from "@/lib/tokens/scopes";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projectTokens } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "tokens-issue",
  level: process.env.LOG_LEVEL ?? "info",
});

export type TokenKind =
  | "project"
  | "user"
  | "agent"
  | "librarian"
  | "space_librarian";

export type IssueTokenInput = {
  projectId: string | null;
  name: string;
  tokenKind?: TokenKind;
  ownerUserId?: string | null;
  scopes?: TokenScope[];
  createdByUserId?: string | null;
  expiresAt?: Date | null;
};

export type IssueUserAccessTokenInput = {
  ownerUserId: string;
  name: string;
  scopes?: TokenScope[];
  createdByUserId?: string | null;
  expiresAt?: Date | null;
};

export type IssuedToken = {
  tokenId: string;
  secret: string;
  prefix: string;
  name: string;
  tokenKind: TokenKind;
  ownerUserId: string | null;
  scopes: string[];
  createdAt: Date;
  expiresAt: Date | null;
};

/**
 * Insert a project_tokens row storing ONLY the hash (never the secret).
 * Returns the plaintext secret exactly once — never persisted.
 */
export async function issueToken(
  input: IssueTokenInput,
  db?: Db,
): Promise<IssuedToken> {
  const d = db ?? getDb();
  const { secret, prefix, hash } = generateToken();
  const id = randomUUID();
  const now = new Date();
  const tokenKind = input.tokenKind ?? "project";
  const ownerUserId = input.ownerUserId ?? null;
  const scopes = normalizeTokenScopes(input.scopes);

  // ADR-186 / ADR-229: librarian and space_librarian tokens exist only for a
  // single turn and are minted by their dedicated turn-authority modules —
  // never through the human issuance path.
  if (tokenKind === "librarian") {
    throw new MaisterError(
      "CONFIG",
      "librarian tokens are issued per librarian turn only",
    );
  }

  if (tokenKind === "space_librarian") {
    throw new MaisterError(
      "CONFIG",
      "space_librarian tokens are issued per Space discussion turn only",
    );
  }

  if (tokenKind !== "user" && input.projectId === null) {
    throw new MaisterError(
      "CONFIG",
      "projectId is required for project and agent tokens",
    );
  }

  if (tokenKind === "user" && ownerUserId === null) {
    throw new MaisterError("CONFIG", "ownerUserId is required for user tokens");
  }

  // ADR-168 D4: this module is the ONLY human-issuance path (both token POST
  // routes call it), so guarding here cannot be forgotten at a call site. The
  // machine minters in lib/agents/tokens.ts insert directly and are untouched —
  // they legitimately write exactly these reserved names.
  assertTokenNameAllowed(input.name);

  const row = {
    id,
    project_id: input.projectId,
    name: input.name,
    token_kind: tokenKind,
    owner_user_id: ownerUserId,
    origin_kind: null,
    bound_run_id: null,
    prefix,
    token_hash: hash,
    scopes,
    created_by: input.createdByUserId ?? null,
    created_at: now,
    expires_at: input.expiresAt ?? null,
  };

  await d.transaction(async (tx: Db) => {
    await tx.insert(projectTokens).values(row);

    await recordTokenLifecycleEvent(
      {
        token: row,
        event: "issued",
        actor: {
          userId: input.createdByUserId ?? null,
          label: input.createdByUserId
            ? `user:${input.createdByUserId}`
            : "system",
        },
        after: {
          name: input.name,
          scopes,
          expiresAt: input.expiresAt?.toISOString() ?? null,
        },
      },
      tx,
    );
  });

  log.info(
    {
      tokenId: id,
      ownerUserId,
      scopeCount: scopes.length,
      global: input.projectId === null,
      hasExpiry: input.expiresAt !== null && input.expiresAt !== undefined,
    },
    "api token issued",
  );

  return {
    tokenId: id,
    secret,
    prefix,
    name: input.name,
    tokenKind,
    ownerUserId,
    scopes,
    createdAt: now,
    expiresAt: input.expiresAt ?? null,
  };
}

export function issueUserAccessToken(
  input: IssueUserAccessTokenInput,
  db?: Db,
): Promise<IssuedToken> {
  return issueToken(
    {
      projectId: null,
      name: input.name,
      tokenKind: "user",
      ownerUserId: input.ownerUserId,
      scopes: input.scopes,
      createdByUserId: input.createdByUserId ?? input.ownerUserId,
      expiresAt: input.expiresAt ?? null,
    },
    db,
  );
}
