import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { createHmac, timingSafeEqual } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import pino from "pino";
import { z } from "zod";

import {
  browserAuthorizationDecisionWitness,
  browserCookieDigest,
  liveBrowserLaunch,
  readBrowserAuthorizationCode,
} from "./browser-authorization";
import {
  configuredBrowserAuthorizationKeys,
  digestBrowserAuthorizationCode,
  normalizeBrowserAuthorizationCode,
} from "./browser-crypto";
import { chargeHostAuthorizationBudget } from "./browser-limits";
import { configuredOrigin } from "./instance";
import { databaseNow } from "./invitations";
import { EnrollmentProblem } from "./problem";
import { hasActiveDeliveryLease } from "./session-lease";

import { isOidcSessionRevoked } from "@/lib/auth/revocation";
import { MaisterError } from "@/lib/errors";
import {
  executionHostBrowserAuthorizations as authorizations,
  executionHostBrowserCandidates as candidates,
  executionHostEnrollments,
  executionHostInstances as instances,
  users,
} from "@/lib/db/schema";
import {
  hasActiveGlobalRole,
  requireActiveSessionWithIssueTime,
} from "@/lib/authz";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Authorization = typeof authorizations.$inferSelect;
type Actor = Readonly<{
  id: string;
  issuedAt: number;
  provider?: string;
  oidcSub?: string;
  oidcSid?: string;
}>;

const log = pino({
  name: "personal-host-browser-review",
  level: process.env.LOG_LEVEL ?? "info",
});
const ref = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const reviewRevision = z.number().int().positive().max(2_147_483_647);
const outcomeMs = 15 * 60_000;

export const browserReviewInput = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("bound"), flowToken: ref }),
  z.strictObject({
    mode: z.literal("manual"),
    userCode: z.string().min(12).max(32),
  }),
]);
export const browserDecisionInput = z.strictObject({
  reviewId: z.uuidv4(),
  reviewRevision,
  decisionNonce: ref,
  expectedDisplayDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  decision: z.enum(["connect", "reject"]),
});

export async function requireHostReviewActor(): Promise<Actor> {
  const { user, issuedAt, provider, oidcSub, oidcSid } =
    await requireActiveSessionWithIssueTime();

  if (user.role !== "member" && user.role !== "admin") throw ineligible();

  if (
    typeof issuedAt !== "number" ||
    !Number.isSafeInteger(issuedAt) ||
    issuedAt <= 0
  )
    throw new MaisterError(
      "UNAUTHENTICATED",
      "Sign in again before connecting this computer",
      { details: { reason: "authentication_required" } },
    );

  return { id: user.id, issuedAt, provider, oidcSub, oidcSid };
}

function ineligible(): EnrollmentProblem {
  return new EnrollmentProblem(
    403,
    "personal_registration_ineligible",
    "The current MAIster account cannot register this computer",
  );
}

function unavailable(): EnrollmentProblem {
  return new EnrollmentProblem(
    404,
    "authorization_unavailable",
    "The browser authorization request is unavailable",
  );
}

function hmac(purpose: string, value: readonly unknown[]): string {
  return createHmac("sha256", configuredBrowserAuthorizationKeys().binding)
    .update(purpose)
    .update("\0")
    .update(JSON.stringify(value))
    .digest("base64url");
}

function match(left: string | null, right: string): boolean {
  return (
    left !== null &&
    left.length === right.length &&
    timingSafeEqual(Buffer.from(left), Buffer.from(right))
  );
}

export function hostReviewSessionTag(actor: Actor): string {
  return hmac("review-page", [
    actor.id,
    actor.issuedAt,
    actor.provider,
    actor.oidcSub,
    actor.oidcSid,
  ]);
}

export function assertHostReviewSession(
  actor: Actor,
  tag: string | null,
): void {
  if (
    !tag ||
    !ref.safeParse(tag).success ||
    !match(tag, hostReviewSessionTag(actor))
  ) {
    log.warn(
      { reason: "session_changed" },
      "[FIX] refused stale browser review page",
    );
    throw ineligible();
  }
}

function rotatedCookie(
  row: Authorization,
  actor: Actor,
  accountRevision: bigint,
): string {
  return hmac("review-cookie", [
    row.id,
    hostReviewSessionTag(actor),
    accountRevision.toString(),
  ]);
}

function sessionBinding(
  row: Authorization,
  actor: Actor,
  accountRevision: bigint,
  cookie: string,
): string {
  return hmac("review-session", [
    row.id,
    actor.id,
    actor.issuedAt,
    accountRevision.toString(),
    browserCookieDigest(cookie),
  ]);
}

function nonceFor(
  row: Authorization,
  session: string,
  revision: number,
): string {
  return hmac("review-decision", [
    row.id,
    row.displayDigest,
    session,
    revision,
  ]);
}

export function hostReviewCookieName(id: string): string {
  return `__Host-maister-host-review-${id}`;
}

export function browserAuthorizationCookie(
  request: Request,
  name: string,
): string | null {
  const incoming = new NextRequest(request.url, { headers: request.headers });
  const cookie = incoming.cookies.get(name)?.value;

  return cookie && ref.safeParse(cookie).success ? cookie : null;
}

async function lockInteractiveInstance(tx: Transaction) {
  const [instance] = await tx
    .select()
    .from(instances)
    .where(eq(instances.id, "singleton"))
    .for("update");

  if (
    !instance ||
    instance.origin !== configuredOrigin() ||
    !instance.personalRegistrationEnabled
  )
    throw ineligible();

  return instance;
}

async function lockReviewAuthority(tx: Transaction, actor: Actor) {
  const [user] = await tx
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      accountStatus: users.accountStatus,
      role: users.role,
      mustChangePassword: users.mustChangePassword,
      hasLocalPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
      accountRevision: users.accountSecurityRevision,
    })
    .from(users)
    .where(eq(users.id, actor.id))
    .for("share");

  if (!user || !hasActiveGlobalRole(user, "member")) throw ineligible();

  // Back-channel logout is independent of the account revision and may have
  // committed while this request waited for the instance or account locks.
  if (
    await isOidcSessionRevoked(
      actor.provider,
      actor.oidcSub,
      actor.oidcSid,
      actor.issuedAt,
      tx,
    )
  ) {
    log.warn(
      { reason: "session_revoked" },
      "[FIX] browser authorization session ended during review",
    );
    throw new MaisterError(
      "UNAUTHENTICATED",
      "Sign in again before connecting this computer",
    );
  }

  return user;
}

function reviewResponse(
  row: Authorization,
  session: string,
  cookie: string,
  owner: string,
) {
  return {
    cookie,
    body: {
      owner,
      reviewId: row.id,
      reviewRevision: row.revision,
      decisionNonce: nonceFor(row, session, row.revision),
      displayDigest: row.displayDigest,
      expiresAt: row.expiresAt,
      state: row.state,
      display: {
        label: row.displayLabel,
        platform: row.platform,
        arch: row.arch,
        keyFingerprint: row.keyFingerprint,
        userCode: readBrowserAuthorizationCode(row),
      },
    },
  };
}

export async function reviewBrowserAuthorization(
  db: Db,
  actor: Actor,
  input: z.infer<typeof browserReviewInput>,
  originalCookie: string | null,
) {
  if (input.mode === "manual") {
    await chargeHostAuthorizationBudget(db, "browserManualAccount", actor.id);
    await chargeHostAuthorizationBudget(db, "browserManual", "shared");
  }

  return db.transaction(async (tx) => {
    const instance = await lockInteractiveInstance(tx);
    let row: Authorization | undefined;
    let candidateCookie: string | undefined;

    if (input.mode === "manual") {
      const normalized = normalizeBrowserAuthorizationCode(input.userCode);

      if (!normalized) throw unavailable();
      [row] = await tx
        .select()
        .from(authorizations)
        .where(
          and(
            eq(
              authorizations.userCodeLookupDigest,
              digestBrowserAuthorizationCode(
                configuredBrowserAuthorizationKeys(),
                normalized,
              ),
            ),
            sql`${authorizations.state} IN ('pending','browser_bound','reviewing')`,
          ),
        )
        .for("update");
    } else {
      if (!originalCookie) throw unavailable();
      const [candidate] = await tx
        .select()
        .from(candidates)
        .where(eq(candidates.publicChallenge, input.flowToken));

      if (
        !candidate?.boundAt ||
        !match(candidate.cookieDigest, browserCookieDigest(originalCookie))
      )
        throw unavailable();
      [row] = await tx
        .select()
        .from(authorizations)
        .where(eq(authorizations.id, candidate.authorizationId))
        .for("update");
      if (!row || row.launchGeneration !== candidate.launchGeneration)
        throw unavailable();
      candidateCookie = candidate.cookieDigest;
    }
    const user = await lockReviewAuthority(tx, actor);
    const now = await databaseNow(tx);

    if (
      !row ||
      row.instanceId !== instance.instanceId ||
      row.policyRevision !== instance.personalRegistrationPolicyRevision
    )
      throw unavailable();
    const owner = user.email ?? user.name ?? user.id;
    const cookie = rotatedCookie(row, actor, user.accountRevision);
    const session = sessionBinding(row, actor, user.accountRevision, cookie);

    if (row.state === "reviewing") {
      if (
        row.reviewedByUserId !== actor.id ||
        row.reviewedAccountSecurityRevision !== user.accountRevision ||
        !match(row.sessionBindingDigest, session)
      )
        throw unavailable();
      if (row.expiresAt <= now)
        throw new EnrollmentProblem(
          410,
          "authorization_expired",
          "Restart authorization on your computer",
        );

      return reviewResponse(row, session, cookie, owner);
    }
    if (row.expiresAt <= now) throw unavailable();
    if (input.mode === "manual") {
      if (row.state !== "pending" || liveBrowserLaunch(row, now))
        throw unavailable();
    } else if (
      row.state !== "browser_bound" ||
      row.browserCookieDigest !== candidateCookie
    )
      throw unavailable();

    const revision = row.revision + 1;
    const [updated] = await tx
      .update(authorizations)
      .set({
        state: "reviewing",
        revision,
        reviewedByUserId: actor.id,
        reviewedAccountSecurityRevision: user.accountRevision,
        browserCookieDigest: browserCookieDigest(cookie),
        sessionBindingDigest: session,
        decisionNonceDigest: browserCookieDigest(
          nonceFor(row, session, revision),
        ),
      })
      .where(eq(authorizations.id, row.id))
      .returning();

    if (!updated)
      throw new Error("Postgres did not return the claimed browser review");

    log.info(
      { mode: input.mode },
      "[FIX] browser review claimed for verified page session",
    );

    return reviewResponse(updated, session, cookie, owner);
  });
}

export async function decideBrowserAuthorization(
  db: Db,
  actor: Actor,
  input: z.infer<typeof browserDecisionInput>,
  cookie: string | null,
) {
  const result = await db.transaction(async (tx) => {
    const instance = await lockInteractiveInstance(tx);
    const [row] = await tx
      .select()
      .from(authorizations)
      .where(
        and(
          eq(authorizations.id, input.reviewId),
          eq(authorizations.instanceId, instance.instanceId),
        ),
      )
      .for("update");
    const user = await lockReviewAuthority(tx, actor);
    const now = await databaseNow(tx);

    if (
      !row ||
      !cookie ||
      row.reviewedByUserId !== actor.id ||
      row.reviewedAccountSecurityRevision !== user.accountRevision ||
      row.policyRevision !== instance.personalRegistrationPolicyRevision ||
      !match(cookie, rotatedCookie(row, actor, user.accountRevision))
    )
      throw unavailable();
    const session = sessionBinding(row, actor, user.accountRevision, cookie);

    if (row.displayDigest !== input.expectedDisplayDigest)
      throw new EnrollmentProblem(
        409,
        "review_revision_stale",
        "Review the current computer details",
      );
    const nonce = nonceFor(row, session, input.reviewRevision);

    if (!match(input.decisionNonce, nonce))
      throw new EnrollmentProblem(
        409,
        "decision_nonce_invalid",
        "Review the current computer details",
      );
    if (
      row.state === "approved" ||
      row.state === "rejected" ||
      row.state === "committed"
    ) {
      const accepted = row.state !== "rejected";
      const decisionRevision = input.reviewRevision + 1;

      if (
        row.revision !==
          decisionRevision + (row.state === "committed" ? 1 : 0) ||
        accepted !== (input.decision === "connect")
      )
        throw new EnrollmentProblem(
          409,
          "review_revision_stale",
          "The authorization decision is already settled",
        );
      if (!row.outcomeExpiresAt || row.outcomeExpiresAt <= now)
        throw new EnrollmentProblem(
          410,
          "authorization_terminal",
          "Restart authorization on your computer",
        );

      return {
        replay: true,
        body: {
          state: accepted ? "approved" : "rejected",
          reviewRevision: decisionRevision,
          settledAt: row.approvedAt ?? row.settledAt,
          outcomeExpiresAt: row.outcomeExpiresAt,
        },
      };
    }
    if (row.state !== "reviewing" || row.expiresAt <= now)
      throw new EnrollmentProblem(
        410,
        "authorization_expired",
        "Restart authorization on your computer",
      );
    if (
      row.revision !== input.reviewRevision ||
      !match(row.decisionNonceDigest, browserCookieDigest(nonce)) ||
      !match(row.sessionBindingDigest, session) ||
      !match(row.browserCookieDigest, browserCookieDigest(cookie))
    )
      throw new EnrollmentProblem(
        409,
        "decision_nonce_invalid",
        "Review the current computer details",
      );
    const nextRevision = row.revision + 1;
    const state = input.decision === "connect" ? "approved" : "rejected";
    const outcomeExpiresAt = new Date(now.getTime() + outcomeMs);

    if (state === "approved") {
      const approval = {
        approvedByUserId: actor.id,
        approvedAccountSecurityRevision: user.accountRevision,
        approvedAt: now,
        revision: nextRevision,
      };
      const witness = browserAuthorizationDecisionWitness({
        ...row,
        ...approval,
      });

      await tx
        .update(authorizations)
        .set({
          ...approval,
          state,
          outcomeExpiresAt,
          decisionNonceDigest: null,
          decisionWitnessDigest: browserCookieDigest(witness),
          userCodeLookupDigest: null,
        })
        .where(eq(authorizations.id, row.id));
    } else {
      await tx
        .update(authorizations)
        .set({
          state,
          revision: nextRevision,
          settledAt: now,
          outcomeExpiresAt,
          userCodeLookupDigest: null,
          browserCookieDigest: null,
          sessionBindingDigest: null,
          decisionNonceDigest: null,
          decisionWitnessDigest: null,
        })
        .where(eq(authorizations.id, row.id));
    }
    await tx.delete(candidates).where(eq(candidates.authorizationId, row.id));

    return {
      replay: false,
      body: {
        state,
        reviewRevision: nextRevision,
        settledAt: now,
        outcomeExpiresAt,
      },
    };
  });

  if (!result.replay)
    log.info(
      { state: result.body.state },
      "personal host browser decision recorded",
    );

  return result.body;
}

export async function readBrowserAuthorizationView(
  db: Db,
  actor: Actor,
  reviewId: string,
  cookie: string | null,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(authorizations)
      .where(eq(authorizations.id, reviewId))
      .for("share");

    if (!row || !cookie || row.reviewedByUserId !== actor.id)
      throw unavailable();
    const user = await lockReviewAuthority(tx, actor);

    if (
      row.reviewedAccountSecurityRevision !== user.accountRevision ||
      !match(cookie, rotatedCookie(row, actor, user.accountRevision))
    )
      throw unavailable();
    const now = await databaseNow(tx);
    const [instance] = await tx
      .select()
      .from(instances)
      .where(eq(instances.instanceId, row.instanceId));

    if (!instance || instance.origin !== configuredOrigin())
      throw unavailable();
    if (row.outcomeExpiresAt && row.outcomeExpiresAt <= now)
      throw new EnrollmentProblem(
        410,
        "authorization_terminal",
        "The browser outcome has expired",
      );
    const base = {
      type: "hostAuthorizationState" as const,
      revision: row.revision.toString(),
      occurredAt: (
        row.settledAt ??
        row.approvedAt ??
        row.createdAt
      ).toISOString(),
    };

    if (
      row.state === "cancelled" ||
      row.state === "rejected" ||
      row.state === "expired" ||
      row.state === "policy_invalid"
    )
      return { ...base, state: row.state };
    if (row.state !== "committed") {
      if (row.state !== "reviewing" && row.state !== "approved")
        throw unavailable();
      if (
        row.policyRevision !== instance.personalRegistrationPolicyRevision ||
        !instance.personalRegistrationEnabled
      )
        return { ...base, state: "policy_invalid" as const };
      if (row.expiresAt <= now) return { ...base, state: "expired" as const };

      return { ...base, state: row.state };
    }
    if (!row.committedHostId) throw unavailable();
    const [host] = await tx
      .select({
        revokedAt: executionHostEnrollments.credentialRevokedAt,
        connected: sql<boolean>`${hasActiveDeliveryLease(tx, executionHostEnrollments.hostId)}`,
      })
      .from(executionHostEnrollments)
      .where(
        and(
          eq(executionHostEnrollments.hostId, row.committedHostId),
          eq(executionHostEnrollments.ownerUserId, actor.id),
        ),
      );

    if (!host || host.revokedAt) throw unavailable();

    return {
      ...base,
      state: host.connected
        ? ("connected" as const)
        : ("disconnected" as const),
      hostId: row.committedHostId,
      connected: host.connected,
    };
  });
}
