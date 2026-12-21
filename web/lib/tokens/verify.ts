import "server-only";

import type { TokenKind } from "@/lib/tokens/issue";

import { and, eq, inArray } from "drizzle-orm";

import {
  requireCompanyRunCredentialOwner,
  requireCompanyFlowNodeKnowledgeOwner,
} from "@/lib/agents/company-run-credential-owner";
import { requireInstallationRunAuthority } from "@/lib/agents/installation-authority";
import { isMaisterError } from "@/lib/errors";
import { companyRunHostGrantStillApplies } from "@/lib/execution-host/company-run-credentials";
import { runHostGrantStillApplies } from "@/lib/execution-host/project-run-credentials";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { hashToken, safeEqualHex, tokenPrefix } from "@/lib/tokens/secret";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  librarianTurns,
  projects,
  projectTokens,
  spaceDiscussions,
  spaceDiscussionTurns,
  spaceMembers,
  spaceProjects,
  spaces,
  users,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

export type TokenAuthKind =
  "invalid" | "expired" | "revoked" | "wrong-project" | "owner-unavailable";

export class TokenAuthError extends Error {
  readonly kind: TokenAuthKind;
  readonly tokenId?: string;
  readonly projectId?: string | null;

  constructor(
    kind: TokenAuthKind,
    message?: string,
    meta?: { tokenId?: string; projectId?: string | null },
  ) {
    super(message ?? kind);
    this.name = "TokenAuthError";
    this.kind = kind;
    this.tokenId = meta?.tokenId;
    this.projectId = meta?.projectId;
  }
}

export type PublicCredential = "P" | "U" | "S";

export function classifyPublicCredential(
  row: typeof schemaModule.projectTokens.$inferSelect,
): PublicCredential | undefined {
  // Require SQL NULL for every binding. A partial projection proves nothing.
  if (row.origin_kind !== null || row.bound_run_id !== null || row.agent_id !== null ||
      row.knowledge_node_attempt_id !== null || row.company_id !== null ||
      row.company_run_id !== null || row.installation_run_id !== null ||
      row.librarian_turn_id !== null || row.space_discussion_turn_id !== null ||
      !row.name || /^(agent|orchestrator)-run:/.test(row.name)) return undefined;
  if (row.token_kind === "user" && row.owner_user_id) {
    if (row.project_id === null) return "P";
    if (row.project_id) return "U";
  }
  if (row.token_kind === "project" && row.project_id && row.owner_user_id === null) return "S";
  return undefined;
}

export type TokenActor = {
  publicCredential?: PublicCredential;
  tokenId: string;
  projectId: string | null;
  companyId?: string;
  installationScope?: true;
  tokenKind: TokenKind;
  ownerUserId: string | null;
  agentId: string | null;
  actorLabel: string;
  scopes: string[];
  originKind?: NonNullable<
    (typeof schemaModule.projectTokens.$inferSelect)["origin_kind"]
  >;
  // Server-stamped immutable Run identity for new machine credentials; only
  // fully unstamped live legacy rows use their reserved-name decoder.
  // Delegation reads the parent here, never from the request body.
  boundRunId: string | null;
  // ADR-186: the librarian turn a `librarian` token was minted for; absent or
  // null for every other kind.
  librarianTurnId?: string | null;
  // ADR-229: the Space discussion turn and selected project subset a
  // `space_librarian` token was minted for; absent/null for every other kind.
  spaceDiscussionTurnId?: string | null;
  spaceDiscussionSelectedProjectIds?: readonly string[];
};

// Compatibility decoder for fully unstamped legacy ephemeral credentials.
// New machine-token authority comes from immutable server-owned columns.
export function parseBoundRunId(name: string): string | null {
  const match = /^(?:orchestrator-run|agent-run):(.+)$/.exec(name);

  return match ? match[1] : null;
}

/**
 * Verify a presented token string against the DB.
 * Lookup by prefix → timingSafeEqual hash check → revocation → expiry.
 * Throws TokenAuthError; NEVER logs the secret or hash.
 */
export async function verifyToken(
  presented: string,
  db?: Db,
): Promise<TokenActor> {
  const d = db ?? getDb();
  const prefix = tokenPrefix(presented);

  // The 12-char prefix carries ~48 bits of random entropy, so prefix
  // collisions are statistically impossible in any realistic token population;
  // the limit is a defensive cap, and the hash compare below still gates a match.
  const rows = await d
    .select()
    .from(projectTokens)
    .where(eq(projectTokens.prefix, prefix))
    .limit(10);

  // Find the matching row via constant-time hash compare.
  const presentedHash = hashToken(presented);
  const row = rows.find((r: any) => safeEqualHex(presentedHash, r.token_hash));

  if (!row) {
    throw new TokenAuthError("invalid");
  }

  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    throw new TokenAuthError("revoked", undefined, {
      tokenId: row.id,
      projectId: row.project_id,
    });
  }

  if (
    row.expires_at !== null &&
    row.expires_at !== undefined &&
    row.expires_at <= new Date()
  ) {
    throw new TokenAuthError("expired", undefined, {
      tokenId: row.id,
      projectId: row.project_id,
    });
  }

  const tokenKind: TokenKind = row.token_kind ?? "project";
  const agentId: string | null = row.agent_id ?? null;
  const ownerUserId: string | null = row.owner_user_id ?? null;
  const hasRunBinding =
    row.bound_run_id !== null && row.bound_run_id !== undefined;
  const hasRunOrigin =
    row.origin_kind !== null && row.origin_kind !== undefined;

  const projectlessScratchRead =
    row.origin_kind === "scratch_personal_memory" &&
    row.project_id === null &&
    tokenKind === "user" &&
    ownerUserId !== null &&
    agentId === null &&
    Array.isArray(row.scopes) &&
    row.scopes.length === 1 &&
    row.scopes[0] === "scratch:personal-memory:read";

  if (
    hasRunBinding !== hasRunOrigin ||
    (hasRunOrigin &&
      (!row.bound_run_id ||
        (!projectlessScratchRead &&
          (!row.project_id ||
            ![
              "orchestrator_run",
              "agent_run",
              "product_scratch",
              "scratch_question",
              "scratch_knowledge",
            ].includes(row.origin_kind) ||
            ((row.origin_kind === "orchestrator_run" ||
              row.origin_kind === "product_scratch" ||
              row.origin_kind === "scratch_question" ||
              row.origin_kind === "scratch_knowledge") &&
              (tokenKind !== "project" || agentId !== null)) ||
            (row.origin_kind === "agent_run" &&
              (tokenKind !== "agent" || agentId === null))))))
  )
    throw new TokenAuthError("invalid");

  if (
    hasRunBinding &&
    !projectlessScratchRead &&
    !(await runHostGrantStillApplies(d, {
      tokenId: row.id,
      runId: row.bound_run_id,
      projectId: row.project_id,
    }))
  )
    throw new TokenAuthError("revoked", "The Run's host grant has changed", {
      tokenId: row.id,
      projectId: row.project_id,
    });

  if (
    row.company_run_id &&
    row.company_id &&
    !(await companyRunHostGrantStillApplies(d, {
      tokenId: row.id,
      runId: row.company_run_id,
      companyId: row.company_id,
    }))
  )
    throw new TokenAuthError(
      "revoked",
      "The company Run's host grant has changed",
      {
        tokenId: row.id,
        projectId: null,
      },
    );

  // ADR-186 / ADR-229: librarian and space_librarian tokens act for their
  // owner, so they inherit the user token's per-request owner checks —
  // deactivation or a pending password change refuses the next request.
  if (
    tokenKind === "user" ||
    tokenKind === "librarian" ||
    tokenKind === "space_librarian"
  ) {
    if (ownerUserId === null) {
      throw new TokenAuthError("owner-unavailable", "token owner unavailable", {
        tokenId: row.id,
        projectId: row.project_id ?? null,
      });
    }

    const ownerRows = await d
      .select({
        id: users.id,
        accountStatus: users.accountStatus,
        mustChangePassword: users.mustChangePassword,
      })
      .from(users)
      .where(eq(users.id, ownerUserId))
      .limit(1);
    const owner = ownerRows[0];

    if (
      !owner ||
      owner.accountStatus !== "active" ||
      owner.mustChangePassword === true
    ) {
      throw new TokenAuthError("owner-unavailable", "token owner unavailable", {
        tokenId: row.id,
        projectId: row.project_id ?? null,
      });
    }
  }

  // ADR-186: a turn token is good only while its turn runs. The turn-end
  // transaction revokes it; this is the backstop for a stop, a deadline or a
  // host loss that ended the turn by another path.
  if (tokenKind === "librarian") {
    const turnRows = await d
      .select({ status: librarianTurns.status })
      .from(librarianTurns)
      .where(eq(librarianTurns.id, row.librarian_turn_id))
      .limit(1);

    if (turnRows[0]?.status !== "running") {
      throw new TokenAuthError("revoked", "librarian turn is not running", {
        tokenId: row.id,
        projectId: null,
      });
    }
  }

  // ADR-229: a space_librarian turn token is valid ONLY while its turn is
  // running, its discussion's scope_generation still matches, and (for Space
  // discussions) the owner is still a member of the active Space and selected
  // projects are still enrolled.
  let spaceDiscussionSelectedProjectIds: readonly string[] | undefined;

  if (tokenKind === "space_librarian") {
    if (
      typeof row.space_discussion_turn_id !== "string" ||
      row.space_discussion_turn_id.length === 0
    ) {
      throw new TokenAuthError("revoked", "space discussion turn is missing", {
        tokenId: row.id,
        projectId: null,
      });
    }

    const turnRows = await d
      .select({
        turnStatus: spaceDiscussionTurns.status,
        turnScopeGeneration: spaceDiscussionTurns.scopeGeneration,
        requestedByUserId: spaceDiscussionTurns.requestedByUserId,
        selectedProjectIds: spaceDiscussionTurns.selectedProjectIds,
        discussionScopeKind: spaceDiscussions.scopeKind,
        discussionStatus: spaceDiscussions.status,
        discussionScopeGeneration: spaceDiscussions.scopeGeneration,
        discussionSpaceId: spaceDiscussions.spaceId,
        discussionProjectId: spaceDiscussions.projectId,
        discussionOwnerUserId: spaceDiscussions.ownerUserId,
      })
      .from(spaceDiscussionTurns)
      .innerJoin(
        spaceDiscussions,
        eq(spaceDiscussions.id, spaceDiscussionTurns.discussionId),
      )
      .where(eq(spaceDiscussionTurns.id, row.space_discussion_turn_id))
      .limit(1);
    const turnRow = turnRows[0];

    if (
      !turnRow ||
      turnRow.turnStatus !== "running" ||
      turnRow.discussionStatus !== "open" ||
      turnRow.requestedByUserId !== ownerUserId ||
      turnRow.discussionScopeGeneration !== turnRow.turnScopeGeneration
    ) {
      throw new TokenAuthError(
        "revoked",
        "space discussion turn is not running or scope changed",
        {
          tokenId: row.id,
          projectId: null,
        },
      );
    }

    const selected: string[] = Array.isArray(turnRow.selectedProjectIds)
      ? turnRow.selectedProjectIds.filter(
          (id: unknown): id is string => typeof id === "string",
        )
      : [];

    if (turnRow.discussionScopeKind === "space") {
      if (!turnRow.discussionSpaceId) {
        throw new TokenAuthError("revoked", "space discussion lost its space", {
          tokenId: row.id,
          projectId: null,
        });
      }

      const [spaceRow] = await d
        .select({ status: spaces.status, retiredAt: spaces.retiredAt })
        .from(spaces)
        .where(eq(spaces.id, turnRow.discussionSpaceId))
        .limit(1);

      if (!spaceRow || spaceRow.status !== "active" || spaceRow.retiredAt) {
        throw new TokenAuthError("revoked", "space is no longer active", {
          tokenId: row.id,
          projectId: null,
        });
      }

      const [memberRow] = await d
        .select({ role: spaceMembers.role })
        .from(spaceMembers)
        .where(
          and(
            eq(spaceMembers.spaceId, turnRow.discussionSpaceId),
            eq(spaceMembers.userId, ownerUserId),
          ),
        )
        .limit(1);

      if (!memberRow) {
        throw new TokenAuthError(
          "owner-unavailable",
          "space membership revoked",
          {
            tokenId: row.id,
            projectId: null,
          },
        );
      }

      if (selected.length > 0) {
        const activeEnrolled = await d
          .select({ projectId: spaceProjects.projectId })
          .from(spaceProjects)
          .where(
            and(
              eq(spaceProjects.spaceId, turnRow.discussionSpaceId),
              eq(spaceProjects.status, "active"),
              inArray(spaceProjects.projectId, selected),
            ),
          );
        const enrolledSet = new Set(
          activeEnrolled.map((entry: { projectId: string }) => entry.projectId),
        );

        if (selected.some((projectId) => !enrolledSet.has(projectId))) {
          throw new TokenAuthError(
            "revoked",
            "selected project withdrawn from space",
            {
              tokenId: row.id,
              projectId: null,
            },
          );
        }
      }
    } else if (turnRow.discussionScopeKind === "unbound") {
      if (turnRow.discussionOwnerUserId !== ownerUserId) {
        throw new TokenAuthError(
          "owner-unavailable",
          "discussion owner mismatch",
          {
            tokenId: row.id,
            projectId: null,
          },
        );
      }
    } else if (turnRow.discussionScopeKind === "project") {
      if (!turnRow.discussionProjectId) {
        throw new TokenAuthError("revoked", "discussion project missing", {
          tokenId: row.id,
          projectId: null,
        });
      }

      const [projectRow] = await d
        .select({ id: projects.id, archivedAt: projects.archivedAt })
        .from(projects)
        .where(eq(projects.id, turnRow.discussionProjectId))
        .limit(1);

      if (!projectRow || projectRow.archivedAt) {
        throw new TokenAuthError("revoked", "discussion project unavailable", {
          tokenId: row.id,
          projectId: null,
        });
      }
    }

    spaceDiscussionSelectedProjectIds = selected;
  }

  const companyId: string | null = row.company_id ?? null;

  const isInstallation = typeof row.installation_run_id === "string";

  if (companyId !== null) {
    if (
      tokenKind !== "agent" ||
      typeof row.company_run_id !== "string" ||
      row.name !== `agent-run:${row.company_run_id}` ||
      row.project_id !== null
    )
      throw new TokenAuthError(
        "owner-unavailable",
        "company credential binding is unavailable",
        { tokenId: row.id, projectId: null },
      );
    try {
      const installation = await requireInstallationRunAuthority(
        d,
        row.company_run_id,
      );

      if (isInstallation) {
        const manualUser =
          installation?.principal.kind === "manual"
            ? installation.principal.userId
            : null;

        if (
          !installation ||
          row.installation_run_id !== row.company_run_id ||
          row.knowledge_node_attempt_id != null ||
          installation.companyId !== companyId ||
          installation.agentId !== agentId ||
          ownerUserId !== manualUser ||
          !Array.isArray(row.scopes) ||
          !(row.scopes as string[]).every((value) =>
            installation.scopes.some((scope) => scope === value),
          )
        )
          throw new TokenAuthError(
            "owner-unavailable",
            "The installation credential is no longer current",
            { tokenId: row.id, projectId: null },
          );
      } else {
        if (installation)
          throw new TokenAuthError(
            "owner-unavailable",
            "The installation run requires its dedicated credential",
            { tokenId: row.id, projectId: null },
          );
        const rootOwner = await requireCompanyRunCredentialOwner(
          d,
          row.company_run_id,
        );
        const owner =
          typeof row.knowledge_node_attempt_id === "string"
            ? await requireCompanyFlowNodeKnowledgeOwner(
                d,
                rootOwner,
                row.knowledge_node_attempt_id,
              )
            : rootOwner;

        if (
          (rootOwner.snapshot.schemaVersion === 2) !==
          (typeof row.knowledge_node_attempt_id === "string")
        )
          throw new TokenAuthError(
            "owner-unavailable",
            "The company credential has no exact execution/node binding",
            { tokenId: row.id, projectId: null },
          );

        if (
          owner.companyId !== companyId ||
          owner.userId !== ownerUserId ||
          owner.agentId !== agentId
        )
          throw new TokenAuthError(
            "owner-unavailable",
            "company credential owner is unavailable",
            { tokenId: row.id, projectId: null },
          );
      }
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "UNAUTHORIZED") throw error;
      throw new TokenAuthError(
        "owner-unavailable",
        "company credential owner is unavailable",
        { tokenId: row.id, projectId: null },
      );
    }
  }

  return {
    publicCredential: classifyPublicCredential(row),
    tokenId: row.id,
    projectId: row.project_id ?? null,
    ...(companyId === null ? {} : { companyId }),
    ...(isInstallation && { installationScope: true as const }),
    tokenKind,
    ownerUserId,
    agentId,
    // ADR-089: agent tokens carry the agent identity into token_audit_log.
    actorLabel:
      tokenKind === "agent" && agentId
        ? `agent:${agentId}`
        : tokenKind === "librarian"
          ? `librarian:${ownerUserId}`
          : tokenKind === "space_librarian"
            ? `space_librarian:${ownerUserId}`
            : `token:${row.name}`,
    scopes: (row.scopes as string[]) ?? ["*"],
    ...(hasRunOrigin && { originKind: row.origin_kind }),
    boundRunId: hasRunBinding
      ? row.bound_run_id
      : parseBoundRunId(row.name ?? ""),
    librarianTurnId:
      tokenKind === "librarian" ? (row.librarian_turn_id ?? null) : null,
    spaceDiscussionTurnId:
      tokenKind === "space_librarian"
        ? (row.space_discussion_turn_id ?? null)
        : null,
    ...(tokenKind === "space_librarian"
      ? { spaceDiscussionSelectedProjectIds }
      : {}),
  };
}

export function actorUserIdForToken(actor: TokenActor): string | null {
  return actor.tokenKind === "user" ||
    actor.tokenKind === "librarian" ||
    actor.tokenKind === "space_librarian"
    ? actor.ownerUserId
    : null;
}

// Token → polymorphic social actor (ADR-083/ADR-089): agent tokens act as the
// agent, user-owned tokens act as that user, ownerless project tokens act as
// system. Shape matches lib/social/activity.ts SocialActor structurally.
export function socialActorForToken(
  actor: TokenActor,
):
  | { type: "user"; id: string }
  | { type: "agent"; id: string }
  | { type: "system"; id: null } {
  if (actor.tokenKind === "agent" && actor.agentId) {
    return { type: "agent", id: actor.agentId };
  }

  if (
    (actor.tokenKind === "user" ||
      actor.tokenKind === "librarian" ||
      actor.tokenKind === "space_librarian") &&
    actor.ownerUserId
  ) {
    return { type: "user", id: actor.ownerUserId };
  }

  return { type: "system", id: null };
}

/** Map TokenAuthKind to HTTP status code. */
export function httpStatusForTokenAuth(kind: TokenAuthKind): number {
  switch (kind) {
    case "wrong-project":
      return 404;
    case "owner-unavailable":
      return 403;
    default:
      return 401;
  }
}
