import "server-only";

import type { Db } from "@/lib/execution-host/db";

import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import { and, count, eq, gt, gte, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { browserAuthorizationPayloadDigest } from "../../../../runtime/execution-host-enrollment";

import {
  configuredBrowserAuthorizationKeys,
  deriveBrowserAuthorizationCode,
  digestBrowserAuthorizationCode,
} from "./browser-crypto";
import { chargeHostAuthorizationBudget, chargeHostAuthorizationTransactionBudget } from "./browser-limits";
import { configuredOrigin } from "./instance";
import { databaseNow } from "./invitations";
import { EnrollmentProblem } from "./problem";
import {
  consumeBrowserAuthorizationProof,
  enrollmentProofFields,
  readActiveEnrollmentReceipt,
  writeOutboundEnrollment,
} from "./redemption";

import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";
import {
  executionHostBrowserAuthorizations as authorizations,
  executionHostBrowserCandidates as candidates,
  executionHostInstances as instances,
  users,
} from "@/lib/db/schema";
import { hasActiveGlobalRole } from "@/lib/authz";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Authorization = typeof authorizations.$inferSelect;
const log = pino({
  name: "host-browser-authorization",
  level: process.env.LOG_LEVEL ?? "info",
});
const authorizationTtlSeconds = 600;
const pollingSeconds = 5;
const launchDurationMs = 30_000;
const protocolVersion = 1;
const publicRef = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const machineProof = {
  ...enrollmentProofFields,
  attemptId: z.uuidv4(),
  displayDigest: digest,
};
const actionScope = { ...machineProof, authorizationId: z.uuidv4().nullable() };

export const browserOptionsInput = z.strictObject({
  protocolVersions: z
    .array(z.number().int().positive().max(2_147_483_647))
    .min(1)
    .max(8),
});
const display = {
  label: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[^\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/u),
  platform: z.enum(["darwin", "linux", "win32"]),
  arch: z.enum(["arm64", "x64"]),
  protocolVersion: z.literal(protocolVersion),
};
const presentation = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("manual"),
    previousLaunchGeneration: publicRef.nullable(),
  }),
  z.strictObject({
    mode: z.literal("loopback"),
    launchGeneration: publicRef,
    loopbackPort: z.number().int().min(1024).max(65535),
    previousLaunchGeneration: publicRef.nullable(),
  }),
]);

export const browserBeginInput = z.strictObject({
  ...machineProof,
  ...display,
  discoveryAt: z.iso.datetime(),
  policyRevision: revision,
  presentation,
});
export const browserBindInput = z.strictObject({
  ...machineProof,
  authorizationId: z.uuidv4(),
  launchGeneration: publicRef,
  candidateChallenge: publicRef,
});
export const browserStatusInput = z.strictObject(actionScope);
export const browserCancelInput = z.strictObject(actionScope);
export const browserCompleteInput = z.strictObject({
  ...machineProof,
  authorizationId: z.uuidv4(),
  decisionWitness: publicRef,
});
export const browserCandidateInput = z.strictObject({
  publicLaunchRef: publicRef,
});

const unusedStates = new Set<Authorization["state"]>([
  "expired",
  "rejected",
  "cancelled",
  "policy_invalid",
]);

function policyUnavailable(): EnrollmentProblem {
  return new EnrollmentProblem(
    403,
    "personal_registration_disabled",
    "Personal host registration is unavailable on this instance",
  );
}

function authorizationConflict(): EnrollmentProblem {
  return new EnrollmentProblem(
    409,
    "authorization_conflict",
    "The original host authorization attempt could not be resolved",
  );
}

function unavailableCandidate(): EnrollmentProblem {
  return new EnrollmentProblem(
    404,
    "authorization_unavailable",
    "This browser authorization request is no longer available",
  );
}

function expiredChallenge(): EnrollmentProblem {
  return new EnrollmentProblem(
    401,
    "invalid_enrollment_proof",
    "Retry with a fresh authorization challenge",
  );
}

function secureMatch(actual: string, expected: string): boolean {
  return (
    actual.length === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}

export function browserCookieDigest(cookie: string): string {
  return createHmac("sha256", configuredBrowserAuthorizationKeys().binding)
    .update("browser-cookie\0")
    .update(cookie)
    .digest("hex");
}

export function browserAuthorizationDecisionWitness(
  row: Authorization,
): string {
  return createHmac("sha256", configuredBrowserAuthorizationKeys().binding)
    .update("decision-witness\0")
    .update(
      JSON.stringify([
        row.id,
        row.approvedByUserId,
        row.requestDigest,
        row.approvedAccountSecurityRevision?.toString(),
        row.policyRevision.toString(),
        row.revision,
        row.expiresAt.toISOString(),
      ]),
    )
    .digest("base64url");
}

export async function browserAuthorizationOptions(
  db: Db,
  input: z.infer<typeof browserOptionsInput>,
) {
  await chargeHostAuthorizationBudget(db, "browserOptions", "shared");
  const origin = configuredOrigin();
  const [instance] = await db
    .select()
    .from(instances)
    .where(eq(instances.id, "singleton"));

  if (!instance?.personalRegistrationEnabled || instance.origin !== origin)
    throw policyUnavailable();
  if (!input.protocolVersions.includes(protocolVersion))
    throw new EnrollmentProblem(
      426,
      "browser_auth_protocol_unsupported",
      "Update the CLI or use an administrator invitation",
    );
  configuredBrowserAuthorizationKeys();
  const serverTime = await db.transaction(databaseNow);

  return {
    protocolVersion,
    instanceId: instance.instanceId,
    instanceOrigin: origin,
    pollIntervalSeconds: pollingSeconds,
    ttlSeconds: authorizationTtlSeconds,
    policyRevision: instance.personalRegistrationPolicyRevision.toString(),
    serverTime,
  };
}

async function lockAttempt(
  tx: Transaction,
  input: z.infer<typeof browserStatusInput>,
): Promise<Authorization | undefined> {
  const [row] = await tx
    .select()
    .from(authorizations)
    .where(
      and(
        eq(authorizations.instanceId, input.instanceId),
        eq(authorizations.attemptId, input.attemptId),
      ),
    )
    .for("update");

  if (
    row &&
    (row.hostKey !== input.hostKey ||
      row.storeId !== input.storeId ||
      row.publicKey !== input.publicKey ||
      row.displayDigest !== input.displayDigest ||
      (input.authorizationId !== null && row.id !== input.authorizationId))
  )
    throw authorizationConflict();

  return row;
}

type Presentation = z.infer<typeof presentation>;

function launchRef(
  authorizationId: string,
  launchedAt: Date,
  selected: Presentation,
): string {
  const timestamp = Buffer.alloc(6);

  timestamp.writeUIntBE(launchedAt.getTime(), 0, 6);
  const opaque = createHmac(
    "sha256",
    configuredBrowserAuthorizationKeys().binding,
  )
    .update("desktop-presentation\0")
    .update(
      JSON.stringify([authorizationId, launchedAt.toISOString(), selected]),
    )
    .digest();

  return Buffer.concat([timestamp, opaque.subarray(0, 26)]).toString(
    "base64url",
  );
}

function launchStartedAt(row: Authorization): Date {
  return new Date(
    Buffer.from(row.publicLaunchRef, "base64url").readUIntBE(0, 6),
  );
}

export function liveBrowserLaunch(row: Authorization, now: Date): boolean {
  return (
    row.presentationMode === "loopback" &&
    row.expiresAt > now &&
    launchStartedAt(row).getTime() + launchDurationMs > now.getTime()
  );
}

function presentationValues(now: Date, id: string, selected: Presentation) {
  return {
    publicLaunchRef: launchRef(id, now, selected),
    presentationMode: selected.mode,
    launchGeneration:
      selected.mode === "loopback" ? selected.launchGeneration : null,
    loopbackPort: selected.mode === "loopback" ? selected.loopbackPort : null,
  };
}

function displayedCode(
  row: Pick<Authorization, "id" | "requestDigest" | "presentationGeneration">,
): string {
  return deriveBrowserAuthorizationCode(configuredBrowserAuthorizationKeys(), {
    authorizationId: row.id,
    requestDigest: row.requestDigest,
    presentationGeneration: row.presentationGeneration,
  });
}

export function readBrowserAuthorizationCode(row: Authorization): string {
  return displayedCode(row);
}

function codeLookup(
  row: Pick<Authorization, "id" | "requestDigest" | "presentationGeneration">,
): string {
  return digestBrowserAuthorizationCode(
    configuredBrowserAuthorizationKeys(),
    displayedCode(row).replaceAll("-", ""),
  );
}

function presentationReceipt(row: Authorization) {
  return {
    authorizationId: row.id,
    publicLaunchRef:
      row.presentationMode === "loopback" ? row.publicLaunchRef : null,
    userCode: displayedCode(row),
    expiresAt: row.expiresAt,
    pollIntervalSeconds: pollingSeconds,
    state: row.state,
    presentationGeneration: row.presentationGeneration,
  };
}

function terminalReason(
  row: Authorization,
  now: Date,
  instance: typeof instances.$inferSelect,
) {
  if (row.state === "cancelled") return "authorization_cancelled";
  if (row.state === "rejected") return "authorization_rejected";
  if (row.state === "expired" || row.expiresAt <= now)
    return "authorization_expired";
  if (
    row.state === "policy_invalid" ||
    row.policyRevision !== instance.personalRegistrationPolicyRevision ||
    !instance.personalRegistrationEnabled
  )
    return "personal_registration_disabled";

  return null;
}

const clearTransient = {
  userCodeLookupDigest: null,
  browserCookieDigest: null,
  sessionBindingDigest: null,
  decisionNonceDigest: null,
  decisionWitnessDigest: null,
} as const;

export async function beginBrowserAuthorization(
  db: Db,
  input: z.infer<typeof browserBeginInput>,
) {
  const displayDigest = browserAuthorizationPayloadDigest({
    label: input.label,
    platform: input.platform,
    arch: input.arch,
    protocolVersion: input.protocolVersion,
  });
  const { presentation: selected, discoveryAt, policyRevision } = input;
  const action = {
    discoveryAt,
    policyRevision,
    presentationMode: selected.mode,
    launchGeneration:
      selected.mode === "loopback" ? selected.launchGeneration : null,
    loopbackPort: selected.mode === "loopback" ? selected.loopbackPort : null,
    previousLaunchGeneration: selected.previousLaunchGeneration,
  };
  const requestDigest = browserAuthorizationPayloadDigest({
    discoveryAt,
    policyRevision,
    displayDigest,
  });
  const result = await consumeBrowserAuthorizationProof(
    db,
    input,
    { action: "browserBegin", payload: action },
    async (tx, context) => {
      const previous = await lockAttempt(tx, {
        ...input,
        authorizationId: null,
      });
      const now = await databaseNow(tx);

      if (context.challengeExpiresAt <= now) throw expiredChallenge();
      if (input.displayDigest !== displayDigest) throw authorizationConflict();
      if (
        !context.instance.personalRegistrationEnabled ||
        context.instance.personalRegistrationPolicyRevision.toString() !==
          policyRevision
      )
        throw policyUnavailable();
      if (previous) {
        const terminal = terminalReason(previous, now, context.instance);

        if (terminal)
          throw new EnrollmentProblem(
            terminal === "personal_registration_disabled" ? 403 : 410,
            terminal,
            "Start a new browser authorization",
          );
        if (
          previous.requestDigest !== requestDigest ||
          previous.state === "committed"
        )
          throw authorizationConflict();
        if (
          secureMatch(
            previous.publicLaunchRef,
            launchRef(previous.id, launchStartedAt(previous), selected),
          )
        )
          return { created: false, body: presentationReceipt(previous) };
        if (
          (previous.state !== "pending" &&
            previous.state !== "browser_bound") ||
          !previous.launchGeneration ||
          selected.previousLaunchGeneration !== previous.launchGeneration ||
          (selected.mode === "loopback" &&
            selected.launchGeneration === previous.launchGeneration)
        )
          throw authorizationConflict();
        const presentationGeneration = previous.presentationGeneration + 1;
        const [replaced] = await tx
          .update(authorizations)
          .set({
            ...presentationValues(now, previous.id, selected),
            ...clearTransient,
            state: "pending",
            userCodeLookupDigest: codeLookup({
              ...previous,
              presentationGeneration,
            }),
            presentationGeneration,
            revision: previous.revision + 1,
          })
          .where(eq(authorizations.id, previous.id))
          .returning();

        if (!replaced)
          throw new Error("Postgres did not return the replaced presentation");
        await tx
          .delete(candidates)
          .where(eq(candidates.authorizationId, previous.id));

        return { created: false, body: presentationReceipt(replaced) };
      }

      const discovered = new Date(discoveryAt);

      if (selected.previousLaunchGeneration !== null)
        throw authorizationConflict();
      if (discovered > now || now.getTime() - discovered.getTime() > 60_000)
        throw new EnrollmentProblem(
          409,
          "discovery_window_expired",
          "Discover the instance again before beginning authorization",
        );
      const [active] = await tx
        .select({ total: count() })
        .from(authorizations)
        .where(
          and(
            eq(authorizations.instanceId, input.instanceId),
            eq(authorizations.policyRevision, context.instance.personalRegistrationPolicyRevision),
            gt(authorizations.expiresAt, now),
            sql`${authorizations.state} IN ('pending','browser_bound','reviewing','approved')`,
          ),
        );

      if (!active || active.total >= 128)
        throw new EnrollmentProblem(
          429,
          "browser_auth_rate_limited",
          "Retry the request after the indicated delay",
          5,
        );
      await chargeHostAuthorizationTransactionBudget(tx, "browserBegin", "shared");
      const id = randomUUID();
      const [created] = await tx
        .insert(authorizations)
        .values({
          id,
          instanceId: input.instanceId,
          attemptId: input.attemptId,
          displayDigest,
          requestDigest,
          hostKey: input.hostKey,
          storeId: input.storeId,
          publicKey: input.publicKey,
          keyFingerprint: context.keyFingerprint,
          displayLabel: input.label,
          platform: input.platform,
          arch: input.arch,
          protocolVersion,
          discoveryAt: discovered,
          policyRevision: context.instance.personalRegistrationPolicyRevision,
          createdAt: now,
          expiresAt: new Date(now.getTime() + authorizationTtlSeconds * 1000),
          ...presentationValues(now, id, selected),
          state: "pending",
          userCodeLookupDigest: codeLookup({
            id,
            requestDigest,
            presentationGeneration: 1,
          }),
        })
        .returning();

      if (!created)
        throw new Error("Postgres did not return the new authorization");

      return { created: true, body: presentationReceipt(created) };
    },
  );

  if (result.created)
    log.info(
      { platform: input.platform },
      "personal host authorization started",
    );

  return result;
}

export async function createBrowserCandidate(
  db: Db,
  input: z.infer<typeof browserCandidateInput>,
) {
  await chargeHostAuthorizationBudget(db, "browserCandidate", "shared");
  const origin = configuredOrigin();

  return db.transaction(async (tx) => {
    const [instance] = await tx
      .select()
      .from(instances)
      .where(eq(instances.id, "singleton"))
      .for("update");
    const [row] = await tx
      .select()
      .from(authorizations)
      .where(eq(authorizations.publicLaunchRef, input.publicLaunchRef))
      .for("update");
    const now = await databaseNow(tx);

    if (
      !instance ||
      instance.origin !== origin ||
      !row ||
      row.instanceId !== instance.instanceId ||
      row.state !== "pending" ||
      !row.launchGeneration ||
      !row.loopbackPort ||
      !liveBrowserLaunch(row, now) ||
      terminalReason(row, now, instance)
    )
      throw unavailableCandidate();
    const [issued] = await tx
      .select({ total: count() })
      .from(candidates)
      .where(
        and(
          eq(candidates.authorizationId, row.id),
          eq(candidates.launchGeneration, row.launchGeneration),
        ),
      );

    if (!issued || issued.total >= 3)
      throw new EnrollmentProblem(
        429,
        "browser_auth_rate_limited",
        "The desktop launch has reached its review limit",
        5,
      );
    const cookie = randomBytes(32).toString("base64url");
    const publicChallenge = randomBytes(32).toString("base64url");
    const id = randomUUID();
    const expiresAt = new Date(
      Math.min(
        row.expiresAt.getTime(),
        launchStartedAt(row).getTime() + launchDurationMs,
      ),
    );

    await tx.insert(candidates).values({
      id,
      authorizationId: row.id,
      publicChallenge,
      cookieDigest: browserCookieDigest(cookie),
      launchGeneration: row.launchGeneration,
      loopbackPort: row.loopbackPort,
      createdAt: now,
      expiresAt: row.expiresAt,
    });

    return {
      cookie,
      cookieExpiresAt: row.expiresAt,
      body: {
        candidateId: id,
        publicChallenge,
        flowToken: publicChallenge,
        loopbackPort: row.loopbackPort,
        launchGeneration: row.launchGeneration,
        expiresAt,
      },
    };
  });
}

export async function bindBrowserAuthorization(
  db: Db,
  input: z.infer<typeof browserBindInput>,
) {
  const payload = {
    authorizationId: input.authorizationId,
    launchGeneration: input.launchGeneration,
    candidateChallenge: input.candidateChallenge,
  };

  return consumeBrowserAuthorizationProof(
    db,
    input,
    { action: "browserBind", payload },
    async (tx, context) => {
      const row = await lockAttempt(tx, input);

      if (!row || row.launchGeneration !== input.launchGeneration)
        throw authorizationConflict();
      const [candidate] = await tx
        .select()
        .from(candidates)
        .where(
          and(
            eq(candidates.authorizationId, row.id),
            eq(candidates.launchGeneration, input.launchGeneration),
            eq(candidates.publicChallenge, input.candidateChallenge),
          ),
        )
        .for("update");
      const now = await databaseNow(tx);

      if (context.challengeExpiresAt <= now) throw expiredChallenge();
      const terminal = terminalReason(row, now, context.instance);

      if (terminal)
        throw new EnrollmentProblem(
          terminal === "personal_registration_disabled" ? 403 : 410,
          terminal,
          "Restart browser authorization",
        );
      if (!candidate || candidate.loopbackPort !== row.loopbackPort)
        throw authorizationConflict();
      if (
        candidate.boundAt &&
        row.browserCookieDigest === candidate.cookieDigest
      )
        return {
          state: "browser_bound",
          boundAt: candidate.boundAt,
          expiresAt: row.expiresAt,
        };
      if (
        row.state !== "pending" ||
        candidate.expiresAt <= now ||
        !liveBrowserLaunch(row, now)
      )
        throw authorizationConflict();
      await tx
        .update(candidates)
        .set({ boundAt: now })
        .where(eq(candidates.id, candidate.id));
      await tx
        .update(authorizations)
        .set({
          state: "browser_bound",
          browserCookieDigest: candidate.cookieDigest,
          revision: row.revision + 1,
        })
        .where(eq(authorizations.id, row.id));

      return { state: "browser_bound", boundAt: now, expiresAt: row.expiresAt };
    },
  );
}

async function committedCredential(tx: Transaction, row: Authorization) {
  if (
    !row.committedHostId ||
    !row.committedCredentialId ||
    !row.approvedByUserId
  )
    throw new Error("Invalid committed authorization receipt");

  return readActiveEnrollmentReceipt(
    tx,
    row,
    row.committedHostId,
    row.committedCredentialId,
    row.approvedByUserId,
  );
}

export function browserAuthorizationStatus(
  db: Db,
  input: z.infer<typeof browserStatusInput>,
) {
  return consumeBrowserAuthorizationProof(
    db,
    input,
    {
      action: "browserStatus",
      payload: { authorizationId: input.authorizationId },
    },
    async (tx, context) => {
      const row = await lockAttempt(tx, input);
      const now = await databaseNow(tx);

      if (context.challengeExpiresAt <= now) throw expiredChallenge();
      if (!row) {
        // Committed receipts outlive retirement of unused attempts.
        if (input.authorizationId !== null)
          return { state: "terminal", reason: "authorization_expired" };
        throw authorizationConflict();
      }
      if (row.state === "committed")
        return {
          state: "committed",
          credential: await committedCredential(tx, row),
        };
      const reason = terminalReason(row, now, context.instance);

      if (reason) return { state: "terminal", reason };
      if (row.state === "approved")
        return {
          state: "approved",
          decisionWitness: browserAuthorizationDecisionWitness(row),
        };

      return { state: "pending", pollIntervalSeconds: pollingSeconds };
    },
  );
}

export function cancelBrowserAuthorization(
  db: Db,
  input: z.infer<typeof browserCancelInput>,
) {
  return consumeBrowserAuthorizationProof(
    db,
    input,
    {
      action: "browserCancel",
      payload: { authorizationId: input.authorizationId },
    },
    async (tx, context) => {
      const row = await lockAttempt(tx, input);
      const now = await databaseNow(tx);

      if (context.challengeExpiresAt <= now) throw expiredChallenge();
      if (row?.state === "committed") return committedCredential(tx, row);
      if (row && unusedStates.has(row.state)) return { state: row.state };
      if (row) {
        await tx
          .update(authorizations)
          .set({
            ...clearTransient,
            state: "cancelled",
            revision: row.revision + 1,
            settledAt: now,
          })
          .where(eq(authorizations.id, row.id));
        await tx
          .delete(candidates)
          .where(eq(candidates.authorizationId, row.id));
      } else {
        if (input.authorizationId !== null) return { state: "expired" };
        // A disabled policy fences any previously signed creation and needs no cancellation marker.
        if (!context.instance.personalRegistrationEnabled) return { state: "cancelled" };
        await chargeHostAuthorizationTransactionBudget(tx, "browserCancelBeforeBegin", "shared");
        // This terminal marker has no browser presentation or human-supplied display to disclose.
        const id = randomUUID();

        await tx.insert(authorizations).values({
          id,
          instanceId: input.instanceId,
          attemptId: input.attemptId,
          hostKey: input.hostKey,
          storeId: input.storeId,
          publicKey: input.publicKey,
          keyFingerprint: context.keyFingerprint,
          displayDigest: input.displayDigest,
          requestDigest: browserAuthorizationPayloadDigest({
            cancelledBeforeBegin: true,
          }),
          displayLabel: "Cancelled authorization",
          platform: "darwin",
          arch: "arm64",
          protocolVersion,
          policyRevision: context.instance.personalRegistrationPolicyRevision,
          discoveryAt: now,
          createdAt: now,
          expiresAt: new Date(now.getTime() + authorizationTtlSeconds * 1000),
          ...presentationValues(now, id, {
            mode: "manual",
            previousLaunchGeneration: null,
          }),
          state: "cancelled",
          settledAt: now,
        });
      }

      return { state: "cancelled" };
    },
  );
}

export async function completeBrowserAuthorization(
  db: Db,
  input: z.infer<typeof browserCompleteInput>,
) {
  const result = await consumeBrowserAuthorizationProof(
    db,
    input,
    {
      action: "browserComplete",
      payload: {
        authorizationId: input.authorizationId,
        decisionWitness: input.decisionWitness,
      },
    },
    async (tx, context) => {
      const row = await lockAttempt(tx, input);

      if (!row) throw authorizationConflict();
      if (row.state === "committed") {
        if (context.challengeExpiresAt <= (await databaseNow(tx)))
          throw expiredChallenge();

        return {
          created: false,
          credential: await committedCredential(tx, row),
        };
      }
      const [owner] = row.approvedByUserId
        ? await tx
            .select({
              id: users.id,
              role: users.role,
              accountStatus: users.accountStatus,
              mustChangePassword: users.mustChangePassword,
              hasLocalPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
              accountRevision: users.accountSecurityRevision,
            })
            .from(users)
            .where(eq(users.id, row.approvedByUserId))
            .for("share")
        : [];
      const now = await databaseNow(tx);

      if (context.challengeExpiresAt <= now) throw expiredChallenge();
      const terminal = terminalReason(row, now, context.instance);

      if (terminal)
        throw new EnrollmentProblem(
          terminal === "personal_registration_disabled" ? 403 : 410,
          terminal,
          "Restart browser authorization",
        );
      if (
        row.state !== "approved" ||
        !row.decisionWitnessDigest ||
        !secureMatch(
          row.decisionWitnessDigest,
          browserCookieDigest(input.decisionWitness),
        )
      ) {
        throw new EnrollmentProblem(
          409,
          "authorization_not_approved",
          "Confirm the computer in MAIster before connecting",
        );
      }
      if (
        !owner ||
        owner.accountRevision !== row.approvedAccountSecurityRevision ||
        !hasActiveGlobalRole(owner, "member")
      ) {
        throw new EnrollmentProblem(
          403,
          "host_owner_inactive",
          "The approved account can no longer register this computer",
        );
      }
      if (upgradeMaintenanceEngaged())
        throw new EnrollmentProblem(
          503,
          "upgrade_maintenance_fence",
          "Enrollment is paused during the Web upgrade",
          5,
        );
      const [recent] = await tx
        .select({ total: count() })
        .from(authorizations)
        .where(
          and(
            eq(authorizations.approvedByUserId, owner.id),
            eq(authorizations.state, "committed"),
            gte(
              authorizations.settledAt,
              new Date(now.getTime() - 24 * 60 * 60_000),
            ),
          ),
        );

      if (!recent || recent.total >= 5)
        throw new EnrollmentProblem(
          429,
          "browser_auth_rate_limited",
          "The account has reached its personal host registration limit",
          60,
        );
      const credential = await writeOutboundEnrollment(tx, {
        instanceId: row.instanceId,
        hostKey: row.hostKey,
        storeId: row.storeId,
        publicKey: row.publicKey,
        ownerUserId: owner.id,
        displayName: row.displayLabel,
        keyFingerprint: row.keyFingerprint,
        now,
      });

      await tx
        .update(authorizations)
        .set({
          ...clearTransient,
          state: "committed",
          revision: row.revision + 1,
          settledAt: now,
          committedHostId: credential.hostId,
          committedCredentialId: credential.credentialId,
        })
        .where(eq(authorizations.id, row.id));

      return { created: true, credential };
    },
  );

  log.info({ created: result.created }, "personal host credential receipt");

  return result;
}
