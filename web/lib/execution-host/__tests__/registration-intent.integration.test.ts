import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { executionHostWssOperations } from "../../../../runtime/execution-host-control";
import {
  connectorCapabilities,
  workloadTokens,
} from "../../../../runtime/execution-host-profile";
import {
  buildDiscoveryPreview,
  discoveryReceipt,
} from "../../../../runtime/execution-host-registration";
import {
  projectTransferAuthorization,
  projectTransferPath,
} from "../../../../runtime/project-transfer";
import { objectDigest } from "../../../../runtime/object-integrity";
import { redeemProjectWindow } from "@/lib/execution-host/project-transfers";
import {
  reconcileProjectOperation,
  recoverProjectOperations,
} from "@/lib/execution-host/project-operation-recovery";
import { closeDb } from "@/lib/db/client";
import {
  projectRegistrationIntents,
  projectRegistrationTombstones,
  projectHostOperations,
  users,
} from "@/lib/db/schema";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { registerRemoteProject } from "@/lib/remote-registration";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  claimProjectOperation,
  recordProjectReply,
  applyStoredResult,
  projectWorkloadControl,
} from "@/lib/execution-host/project-operations";
import {
  beginRegistration,
  readRegistration,
  reviewConsent,
  decideConsent,
  retryRegistration,
} from "@/lib/project-registration-intent";
import { withEnrolledSupervisors } from "@/test-support/enrolled-supervisor";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

const session = vi.hoisted(() => ({ id: "" }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.id } }) }));

it("IT-RPS-04 IT-EDGE-RPS-04 binds private discovery to one administrator, one machine owner and a current consent epoch", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "remote_registration",
  });
  let root: string | undefined;
  vi.stubEnv("DB_URL", database.databaseUrl);
  vi.stubEnv("AUTH_URL", "https://maister.example.test");
  try {
    root = await mkdtemp(join(tmpdir(), "remote-registration-"));
    const fixture = await seedTaskLaunchFixture(database, root);
    const { userId: admin } = fixture;
    const owner = randomUUID();
    const { db } = database;
    await db.insert(users).values({
      id: owner,
      email: owner + "@test.local",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    await withEnrolledSupervisors(
      database,
      fixture,
      async ({ target, peer, second }) => {
        const { hostId } = target.scope;
        const offer = await target.offer(db, "wss", [
          ...executionHostWssOperations,
          ...workloadTokens,
          connectorCapabilities.slots,
        ]);
        if (!("offerId" in offer.body))
          throw new Error("Missing registration offer");
        const { privateKey } = await target.activate(
          second,
          "wss",
          offer.body.offerId,
        );
        const lease = await readActiveDeliveryLease(db, hostId);
        if (!lease) throw new Error("Missing lease");
        const input = {
          hostId,
          locator: "git@private.example.test:org/repo.git",
          idempotencyKey: randomUUID(),
        };
        for (const locator of [
          "/tmp/private",
          "file:///tmp/private",
          "https://token@example.test/org/repo.git",
          "ssh://actor:secret@example.test/org/repo.git",
          "ssh://git@example.test:0/org/repo.git",
        ])
          await expect(
            beginRegistration(db, admin, { ...input, locator }),
          ).rejects.toMatchObject({
            details: { reason: "source_locator_unapproved" },
          });
        await expect(beginRegistration(db, owner, input)).rejects.toMatchObject(
          { code: "UNAUTHORIZED" },
        );
        const [created, repeated] = await Promise.all([
          beginRegistration(db, admin, input),
          beginRegistration(second, admin, input),
        ]);
        expect(created).toEqual(repeated);
        expect(created).toMatchObject({
          hostId,
          consentRequired: true,
          state: "pending_consent",
          consentEpoch: 0,
          previewRevision: 1,
        });
        const { intentId, locatorDigest } = created;
        const operations = () =>
          db
            .select()
            .from(projectHostOperations)
            .where(eq(projectHostOperations.registrationIntentId, intentId));
        expect(await operations()).toHaveLength(0);
        // IT-EDGE-RPS-04: confirming a pending_consent intent fails with registration_consent_required.
        await expect(
          registerRemoteProject(db, admin, {
            mode: "remote",
            intentId,
            previewRevision: 1,
            previewDigest: "0".repeat(64),
            slug: "consent-blocked",
            taskKey: "CBK",
            manifestDecision: "defaults",
            name: "Consent Blocked",
          }),
        ).rejects.toMatchObject({
          code: "UNAUTHORIZED",
          details: { reason: "registration_consent_required" },
        });
        // Shared-host registration skips personal consent and queues inspection immediately.
        const peerOffer = await peer.offer(db, "wss", [
          ...executionHostWssOperations,
          ...workloadTokens,
          connectorCapabilities.slots,
        ]);
        if (!("offerId" in peerOffer.body))
          throw new Error("Missing shared peer registration offer");
        await peer.activate(second, "wss", peerOffer.body.offerId);
        const shared = await beginRegistration(db, admin, {
          hostId: peer.scope.hostId,
          locator: input.locator,
          idempotencyKey: randomUUID(),
        });
        expect(shared).toMatchObject({
          hostId: peer.scope.hostId,
          consentRequired: false,
          state: "inspecting",
        });
        const sharedOps = await db
          .select()
          .from(projectHostOperations)
          .where(
            eq(projectHostOperations.registrationIntentId, shared.intentId),
          );
        expect(sharedOps).toHaveLength(1);
        expect(sharedOps[0]?.purpose).toBe("registration_inspect");

        // Owner decline closes a pending intent cleanly and reviewConsent reports "declined".
        const toDecline = await beginRegistration(db, admin, {
          ...input,
          idempotencyKey: randomUUID(),
        });
        expect(
          await decideConsent(db, owner, toDecline.intentId, {
            intentId: toDecline.intentId,
            locatorDigest: toDecline.locatorDigest,
            consentEpoch: 0,
            previewRevision: 1,
            decision: "revoke",
          }),
        ).toMatchObject({ decision: "declined" });
        expect(await reviewConsent(db, owner, toDecline.intentId)).toMatchObject(
          { decision: "declined" },
        );

        // Expired tombstone replay: same payload -> registration_intent_expired, different payload -> idempotency_payload_mismatch.
        const tombstoneKey = randomUUID();
        const actorKeyDigest = workspaceEvidenceDigest([
          "registration-key.v1",
          admin,
          tombstoneKey,
        ]);
        const actorIntentDigest = workspaceEvidenceDigest([
          "registration-intent.v1",
          admin,
          randomUUID(),
        ]);
        const canonicalDigest = workspaceEvidenceDigest([
          "inspection.v1",
          admin,
          hostId,
          input.locator,
        ]);
        await db.insert(projectRegistrationTombstones).values({
          actorKeyDigest,
          actorIntentDigest,
          canonicalDigest,
          replayUntil: new Date(Date.now() + 60_000),
        });
        await expect(
          beginRegistration(db, admin, { ...input, idempotencyKey: tombstoneKey }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          details: { reason: "registration_intent_expired" },
        });
        await expect(
          beginRegistration(db, admin, {
            ...input,
            hostId: peer.scope.hostId,
            idempotencyKey: tombstoneKey,
          }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          details: { reason: "idempotency_payload_mismatch" },
        });
        const [stored] = await db
          .select()
          .from(projectRegistrationIntents)
          .where(eq(projectRegistrationIntents.id, intentId));
        const staleId = randomUUID();
        await db.insert(projectRegistrationIntents).values({
          ...stored,
          id: staleId,
          reservedProjectId: randomUUID(),
          idempotencyKey: randomUUID(),
          expiresAt: new Date(Date.now() - 5000),
        });
        expect(await readRegistration(second, admin, staleId)).toMatchObject({
          state: "expired",
        });
        await expect(reviewConsent(db, admin, staleId)).rejects.toMatchObject({
          details: { reason: "source_not_visible" },
        });
        expect(await reviewConsent(db, owner, staleId)).toEqual({ decision: "expired" });
        await expect(
          decideConsent(db, owner, staleId, {
            intentId: staleId,
            locatorDigest,
            consentEpoch: 0,
            previewRevision: 1,
            decision: "grant",
          }),
        ).rejects.toThrow();

        const expiringId = randomUUID();
        await db
          .insert(projectRegistrationIntents)
          .values({
            ...stored,
            id: expiringId,
            reservedProjectId: randomUUID(),
            idempotencyKey: randomUUID(),
            expiresAt: sql`statement_timestamp()-interval '1 second'`,
          });
        await recoverProjectOperations(second);
        const [expired] = await db
          .select()
          .from(projectRegistrationIntents)
          .where(eq(projectRegistrationIntents.id, expiringId));
        expect(expired.state).toBe("expired");
        const api = await import("@/app/api/projects/registrations/route");
        const consent =
          await import("@/app/api/projects/registrations/[intentId]/consent/route");
        const path = "https://maister.example.test/api/projects/registrations";
        const headers = {
          origin: "https://maister.example.test",
          "content-type": "application/json",
          host: "maister.example.test",
        };
        const post = (body: unknown) =>
          new Request(path, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          });
        session.id = "";
        const unauthRes = await api.POST(post(input));
        expect(unauthRes.status).toBe(401);
        expect(unauthRes.headers.get("cache-control")).toContain("no-store");
        expect(await unauthRes.json()).toEqual({
          status: 401, code: "UNAUTHENTICATED", reason: "session_required",
        });
        session.id = admin;
        const viaRoute = await api.POST(post(input));
        expect(viaRoute.status).toBe(202);
        expect(viaRoute.headers.get("cache-control")).toContain("no-store");
        expect(await viaRoute.json()).toEqual(created);
        expect(
          (await api.POST(post({ ...input, token: "never" }))).status,
        ).toBe(400);
        const foreign = post(input);
        foreign.headers.set("sec-fetch-site", "cross-site");
        const rejected = await api.POST(foreign);
        expect(rejected.status).toBe(403);
        expect(rejected.headers.get("cache-control")).toContain("no-store");
        expect(await rejected.json()).toEqual({
          status: 403, code: "UNAUTHORIZED", reason: "interactive_origin_required",
        });
        const wrongOrigin = post(input);
        wrongOrigin.headers.set("origin", "https://foreign.example.test");
        const wrongOriginRes = await api.POST(wrongOrigin);
        expect(wrongOriginRes.status).toBe(403);
        expect(wrongOriginRes.headers.get("cache-control")).toContain("no-store");
        expect(await wrongOriginRes.json()).toMatchObject({
          status: 403, reason: "interactive_origin_required",
        });
        const tooLargeRes = await api.POST(post({ locator: "x".repeat(262144) }));
        expect(tooLargeRes.status).toBe(413);
        expect(tooLargeRes.headers.get("cache-control")).toContain("no-store");
        expect(await tooLargeRes.json())
          .toMatchObject({ status: 413, reason: "json_body_too_large" });
        session.id = owner;
        const forbiddenRes = await api.POST(post(input));
        expect(forbiddenRes.status).toBe(403);
        expect(forbiddenRes.headers.get("cache-control")).toContain("no-store");
        expect(await forbiddenRes.json()).toMatchObject({
          status: 403, reason: "registration_forbidden",
        });
        session.id = admin;
        const ctx = { params: Promise.resolve({ intentId }) };
        const req = new Request(path + "/" + intentId + "/consent", {
          headers,
        });
        expect((await consent.GET(req, ctx)).status).toBe(404);
        session.id = owner;
        await db.update(users).set({ mustChangePassword: true, passwordHash: "fixture" }).where(eq(users.id, owner));
        const pwChangeRes = await consent.GET(req, ctx);
        expect(pwChangeRes.status).toBe(403);
        expect(pwChangeRes.headers.get("cache-control")).toContain("no-store");
        expect(await pwChangeRes.json()).toEqual({
          status: 403, code: "PASSWORD_CHANGE_REQUIRED", reason: "password_change_required",
        });
        await db.update(users).set({ mustChangePassword: false, passwordHash: null, accountStatus: "disabled" }).where(eq(users.id, owner));
        const disabledRes = await consent.GET(req, ctx);
        expect(disabledRes.status).toBe(403);
        expect(disabledRes.headers.get("cache-control")).toContain("no-store");
        expect(await disabledRes.json()).toEqual({
          status: 403, code: "ACCOUNT_INACTIVE", reason: "account_inactive",
        });
        await db.update(users).set({ accountStatus: "active" }).where(eq(users.id, owner));
        const authorized = await consent.GET(req, ctx);
        expect(authorized.status).toBe(200);
        expect(await authorized.json()).toEqual(
          await reviewConsent(db, owner, intentId),
        );
        await expect(reviewConsent(db, admin, intentId)).rejects.toMatchObject({
          details: { reason: "source_not_visible" },
        });
        await expect(readRegistration(db, owner, intentId)).rejects.toThrow();
        await expect(
          beginRegistration(db, admin, { ...input, hostId: peer.scope.hostId }),
        ).rejects.toMatchObject({
          details: { reason: "idempotency_payload_mismatch" },
        });
        const review = await reviewConsent(second, owner, intentId);
        expect(review).toMatchObject({
          scope: "registration_inspect",
          actorId: admin,
          actorEmail: admin + "@test.local",
          hostLabel: expect.any(String),
          decision: "pending",
          locator: input.locator,
          storeId: target.storeId,
        });
        expect(review).not.toHaveProperty("preview");
        const grant = {
          intentId,
          previewRevision: 1,
          decision: "grant" as const,
          locatorDigest,
          consentEpoch: 0,
        };
        await expect(
          decideConsent(db, owner, intentId, {
            ...grant,
            locatorDigest: "0".repeat(64),
          }),
        ).rejects.toMatchObject({
          details: { reason: "registration_preview_stale" },
        });
        expect(await decideConsent(db, owner, intentId, grant)).toMatchObject({
          consentEpoch: 1,
          decision: "granted",
        });
        await expect(
          decideConsent(second, owner, intentId, grant),
        ).rejects.toMatchObject({
          details: { reason: "registration_preview_stale" },
        });
        const facts = await operations();
        expect(facts).toHaveLength(1);
        const [operation] = facts;
        if (!operation) throw new Error("Missing consented inspection");
        const reference = await claimProjectOperation(second, operation.id);
        if (!reference) throw new Error("No inspection claim");
        expect(reference.operation).toBe("inspectRegistrationSource");
        expect(JSON.stringify(reference)).not.toContain(input.locator);
        expect(
          await projectWorkloadControl(db, lease, reference),
        ).toMatchObject({
          arguments: [
            {
              intentId,
              step: "preview",
              consentEpoch: 1,
              actorId: admin,
              locator: input.locator,
            },
          ],
        });
        await expect(
          projectWorkloadControl(
            db,
            { ...lease, storeId: peer.storeId },
            reference,
          ),
        ).rejects.toThrow();
        expect(
          await decideConsent(second, owner, intentId, {
            ...grant,
            decision: "revoke",
            consentEpoch: 1,
          }),
        ).toMatchObject({ decision: "revoked", consentEpoch: 2 });
        expect(await reviewConsent(second, owner, intentId)).toMatchObject({
          decision: "revoked",
        });
        await expect(
          projectWorkloadControl(db, lease, reference),
        ).rejects.toThrow();
        expect(await readRegistration(db, admin, intentId)).toMatchObject({
          state: "cancelled",
        });
        await expect(
          retryRegistration(db, admin, intentId, 1),
        ).rejects.toThrow();
        const observed = buildDiscoveryPreview(
          intentId,
          1,
          "refs/heads/main",
          "e".repeat(40),
        );
        await recordProjectReply(db, reference, {
          status: 200,
          body: observed,
        });
        await reconcileProjectOperation(second, operation.id);
        expect(
          await readRegistration(second, admin, intentId),
        ).not.toHaveProperty("preview");
        const [settled] = await operations();
        expect(settled).toMatchObject({
          state: "failed",
          errorReason: "source_access_revoked",
        });

        for (const kind of [
          "absent",
          "malformed",
          "invalidUtf8",
          "emptyPresent",
          "present",
        ] as const) {
          const staged = await beginRegistration(db, admin, {
            ...input,
            idempotencyKey: randomUUID(),
          });
          const id = staged.intentId;
          await decideConsent(second, owner, id, { ...grant, intentId: id });
          const [op] = await db
            .select()
            .from(projectHostOperations)
            .where(eq(projectHostOperations.registrationIntentId, id));
          const delivery = await claimProjectOperation(db, op.id);
          if (!delivery) throw new Error("Missing discovery delivery");
          const bytes =
            kind === "invalidUtf8"
              ? Buffer.from([0xff, 0xfe, 0x00, 0x80])
              : kind === "emptyPresent"
                ? Buffer.from("   \n")
                : Buffer.from(
                    kind === "malformed"
                      ? "[malformed"
                      : "schemaVersion: 2\nproject:\n  name: Private fixture\n  repo_path: /only-on-b\n  main_branch: main\n  branch_prefix: maister/\nflows: []\n",
                  );
          const object =
            kind === "absent"
              ? undefined
              : {
                  objectId: randomUUID(),
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  byteLength: bytes.length,
                };
          const preview = buildDiscoveryPreview(
            id,
            1,
            "refs/heads/main",
            "d".repeat(40),
            object,
          );
          // The original reply disappeared after the host stored its receipt.
          await db
            .update(projectHostOperations)
            .set({
              leaseExpiresAt: sql`now()-interval '1 second'`,
              nextAttemptAt: sql`now()`,
            })
            .where(eq(projectHostOperations.id, op.id));
          const lookup = await claimProjectOperation(second, op.id);
          if (lookup?.operation !== "getProjectOperationReceipt")
            throw new Error("Missing discovery lookup");
          const control = await projectWorkloadControl(db, lease, lookup);
          if (control.operation !== "getProjectOperationReceipt")
            throw new Error("Invalid lookup");
          await recordProjectReply(second, lookup, {
            status: 200,
            body: discoveryReceipt(control.arguments[0], preview),
          });
          const transfer = await claimProjectOperation(second, op.id);
          if (!transfer) throw new Error("Missing transfer");
          if (object && bytes.length > 0) {
            const send = await projectWorkloadControl(db, lease, transfer);
            if (send.operation !== "transferProjectWindow")
              throw new Error("Missing discovery ticket");
            const [w] = send.arguments;
            await redeemProjectWindow(
              db,
              new Request(
                "https://maister.example.test" +
                  projectTransferPath(w.ticketId),
                {
                  method: "PUT",
                  headers: {
                    authorization: projectTransferAuthorization(w, privateKey),
                    "content-type": "application/octet-stream",
                    "content-length": String(bytes.length),
                    "content-digest": objectDigest(object.sha256),
                  },
                  body: new Uint8Array(bytes),
                },
              ),
              w.ticketId,
            );
          }
          expect(await applyStoredResult(second, transfer)).toBe(true);
          const view = await readRegistration(db, admin, id);
          expect(await reviewConsent(second, owner, id)).not.toHaveProperty(
            "preview",
          );
          if (
            kind === "malformed" ||
            kind === "invalidUtf8" ||
            kind === "emptyPresent"
          ) {
            expect(view).toMatchObject({
              state: "failed",
              errorReason: "source_manifest_invalid",
            });
            expect(await retryRegistration(db, admin, id, 1)).toMatchObject({
              state: "pending_consent",
              previewRevision: 2,
            });
          } else expect(view).toMatchObject({ state: "reviewed", preview });
        }
      },
      { targetOwnerId: owner },
    );
  } finally {
    await closeDb();
    vi.unstubAllEnvs();
    await database.stop();
    if (root) await rm(root, { recursive: true, force: true });
  }
}, 120000);
