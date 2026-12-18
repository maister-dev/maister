import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { executionHostWssOperations } from "../../../../runtime/execution-host-control";
import {
  connectorCapabilities,
  workloadTokens,
} from "../../../../runtime/execution-host-profile";
import { buildDiscoveryPreview } from "../../../../runtime/execution-host-registration";
import {
  projectTransferAuthorization,
  projectTransferPath,
} from "../../../../runtime/project-transfer";
import { objectDigest } from "../../../../runtime/object-integrity";
import { redeemProjectWindow } from "@/lib/execution-host/project-transfers";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import { closeDb } from "@/lib/db/client";
import {
  projects,
  projectMembers,
  projectDependencyAttempts,
  projectRegistrationIntents,
  users,
} from "@/lib/db/schema";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { projectWorkloadControl } from "@/lib/execution-host/project-operations";
import {
  beginRegistration,
  readRegistration,
  cancelRegistration,
  retryRegistration,
  decideConsent,
  reviewConsent,
} from "@/lib/project-registration-intent";
import { withEnrolledSupervisors } from "@/test-support/enrolled-supervisor";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

import {
  applicationLifecycle,
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import { pinnedExecutionHostTransport } from "@/lib/execution-host/default-transport";
import { claimDependency } from "@/lib/project-dependencies/claims";
import {
  offerPersonalHostToProject,
  withdrawPersonalHostOffer,
} from "@/lib/execution-host/project-offers";
import {
  getProjectBindingSettings,
  changeProjectBinding,
} from "@/lib/execution-host/project-bindings";
import {
  acknowledgeBinding,
  bindingControl,
} from "@/lib/execution-host/project-binding-delivery";
const session = vi.hoisted(() => ({ id: "" }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.id } }) }));

it("IT-RPS-05 IT-EDGE-RPS-05 confirms the current head once, hands off to the owner and fences dependencies until ACK", async () => {
  const previous = applicationLifecycle();
  const database = await startMainPostgresTestDb({
    databaseName: "remote_registration",
  });
  const root = await mkdtemp(join(tmpdir(), "remote-registration-"));
  vi.stubEnv("DB_URL", database.databaseUrl);
  vi.stubEnv("AUTH_URL", "https://maister.example.test");
  try {
    const fixture = await seedTaskLaunchFixture(database, root);
    const { userId: admin } = fixture;
    const owner = randomUUID();
    const other = randomUUID();
    await database.db.insert(users).values({
      id: other,
      email: other + "@test.local",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    });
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
      async ({ target, second }) => {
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

        const api = await import("@/app/api/projects/route");
        const origin = "https://maister.example.test";
        const send = (body: unknown) =>
          api.POST(
            new NextRequest(origin + "/api/projects", {
              method: "POST",
              headers: {
                origin,
                host: "maister.example.test",
                "content-type": "application/json",
              },
              body: JSON.stringify(body),
            }),
          );
        const bytes = Buffer.from(
          "schemaVersion: 2\nproject: {name: Private fixture, main_branch: main}\nflows: [{id: common, source: https://example.test/flow.git, version: v1}]\n",
        );
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        let head = "d".repeat(40);
        let present = false;
        const observing = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let confirmations = 0;
        registerApplicationLifecycle({
          quiesce() {},
          async drain() {},
          outboundExecutionHostTransport(id) {
            expect(id).toBe(hostId);
            return {
              ...pinnedExecutionHostTransport({
                hostKey: target.hostKey,
                url: target.host.url,
              }),
              async inspectRegistrationSource(request) {
                const control = await projectWorkloadControl(
                  second,
                  lease,
                  request,
                );
                if (control.operation !== "inspectRegistrationSource")
                  throw new Error("Expected inspection");
                const [q] = control.arguments;
                if (q.step === "confirm") {
                  confirmations++;
                  if (present) {
                    observing.resolve();
                    await resume.promise;
                  }
                }
                const object = present
                  ? { objectId: randomUUID(), sha256, byteLength: bytes.length }
                  : undefined;
                return {
                  status: 200,
                  body: buildDiscoveryPreview(
                    q.intentId,
                    q.previewRevision,
                    "refs/heads/main",
                    head,
                    object,
                  ),
                };
              },
              async transferProjectWindow(request) {
                const control = await projectWorkloadControl(
                  second,
                  lease,
                  request,
                );
                if (control.operation !== "transferProjectWindow")
                  throw new Error("Expected window");
                const [w] = control.arguments;
                await redeemProjectWindow(
                  second,
                  new Request(origin + projectTransferPath(w.ticketId), {
                    method: "PUT",
                    headers: {
                      authorization: projectTransferAuthorization(
                        w,
                        privateKey,
                      ),
                      "content-type": "application/octet-stream",
                      "content-length": String(bytes.length),
                      "content-digest": objectDigest(sha256),
                    },
                    body: new Uint8Array(bytes),
                  }),
                  w.ticketId,
                );
                return { status: 204, body: null };
              },
              async retireProjectOperation(request) {
                return {
                  status: 200,
                  body: {
                    hostId,
                    storeId: lease.storeId,
                    operationId: request.arguments[0],
                    requestDigest: request.arguments[1],
                    phase: "retired",
                  },
                };
              },
            };
          },
        });
        async function preview() {
          const { intentId, locatorDigest } = await beginRegistration(
            db,
            admin,
            { ...input, idempotencyKey: randomUUID() },
          );
          await decideConsent(second, owner, intentId, {
            intentId,
            locatorDigest,
            previewRevision: 1,
            consentEpoch: 0,
            decision: "grant",
          });
          const { rows } = await db.execute<{ id: string }>(
            sql`select id from project_host_operations where registration_intent_id=${intentId}`,
          );
          await reconcileProjectOperation(second, rows[0].id);
          const view = await readRegistration(db, admin, intentId);
          expect(view.state).toBe("reviewed");
          if (!view.preview) throw new Error("Missing preview");
          return {
            mode: "remote",
            intentId,
            previewRevision: 1,
            previewDigest: view.preview.previewDigest,
          };
        }
        session.id = admin;
        const stale = {
          ...(await preview()),
          slug: "remote",
          taskKey: "RE",
          manifestDecision: "defaults",
          name: "Remote",
        };
        for (const patch of [
          { repoPath: root },
          { token: "never" },
          { name: " " },
          { name: undefined },
          { slug: "not-remote" },
        ])
          expect((await send({ ...stale, ...patch })).status).toBe(400);
        expect(confirmations).toBe(0);
        head = "e".repeat(40);
        expect(await (await send(stale)).json()).toMatchObject({
          status: 409,
          reason: "registration_preview_stale",
        });
        const defaults = { ...stale, ...(await preview()) };
        const first = await send(defaults);
        expect(first.status).toBe(201);
        expect(first.headers.get("cache-control")).toContain("no-store");
        const accepted = await first.json();
        expect(accepted).toEqual({
          projectId: expect.any(String),
          binding: "pending",
        });
        expect(confirmations).toBe(2);
        expect(await (await send(defaults)).json()).toEqual(accepted);
        expect(confirmations).toBe(2);
        expect(
          await (await send({ ...defaults, taskKey: "RR" })).json(),
        ).toMatchObject({
          status: 409,
          reason: "idempotency_payload_mismatch",
        });
        session.id = other;
        expect((await send(defaults)).status).toBe(404);
        session.id = admin;
        expect(
          await cancelRegistration(db, admin, defaults.intentId),
        ).toMatchObject({
          state: "committed",
          committedProjectId: accepted.projectId,
        });
        const collision = { ...defaults, ...(await preview()) };
        const slugCollision = await send({ ...collision, taskKey: "RC" });
        expect(slugCollision.status).toBe(409);
        expect(await slugCollision.json()).toMatchObject({
          status: 409,
          code: "CONFLICT",
        });
        const taskKeyCollision = await send({
          ...collision,
          slug: "other",
          name: "Other",
        });
        expect(taskKeyCollision.status).toBe(409);
        expect(await taskKeyCollision.json()).toMatchObject({
          status: 409,
          code: "CONFLICT",
        });
        await cancelRegistration(second, admin, collision.intentId);
        const cancelledRes = await send({
          ...collision,
          slug: "other",
          name: "Other",
          taskKey: "RC",
        });
        expect(cancelledRes.status).toBe(409);
        expect(await cancelledRes.json()).toMatchObject({
          status: 409,
          code: "CONFLICT",
          reason: "registration_preview_stale",
        });
        const old = await preview();
        expect(
          await retryRegistration(
            second,
            admin,
            old.intentId,
            old.previewRevision,
          ),
        ).toMatchObject({
          state: "pending_consent",
          previewRevision: 2,
        });
        const unconsentedRes = await send({ ...defaults, ...old });
        expect(unconsentedRes.status).toBe(403);
        expect(await unconsentedRes.json()).toMatchObject({
          status: 403,
          code: "UNAUTHORIZED",
          reason: "registration_consent_required",
        });
        present = true;
        const imported = {
          ...(await preview()),
          slug: "private-fixture",
          taskKey: "PR",
          manifestDecision: "import",
        };
        // Hold the first request inside the connector, after authentication.
        // The second caller must observe the durable in-flight reservation.
        const firstConfirmation = send(imported);
        await observing.promise;
        try {
          const competing = await send(imported);
          expect(competing.status).toBe(429);
          expect(await competing.json()).toMatchObject({
            reason: "project_operation_busy",
          });
        } finally {
          resume.resolve();
        }
        const committed = await firstConfirmation;
        expect(committed.status).toBe(201);
        const created = await committed.json();
        expect(created).toMatchObject({
          projectId: expect.any(String),
          binding: "pending",
        });
        expect(await (await send(imported)).json()).toEqual(created);
        expect(await reviewConsent(db, owner, imported.intentId)).toEqual({ decision: "committed" });
        const { projectId } = created;
        const [project] = await db
          .select()
          .from(projects)
          .where(eq(projects.id, projectId));
        expect(project).toMatchObject({
          repoPath: null,
          maisterYamlPath: null,
          sourceKind: "remote",
          repoUrl: input.locator,
          mainBranch: "main",
          defaultExecutionHostId: null,
          executionHostAutoPlacement: false,
        });
        const [committedIntent] = await db
          .select({ manifestSnapshot: projectRegistrationIntents.manifestSnapshot })
          .from(projectRegistrationIntents)
          .where(eq(projectRegistrationIntents.id, imported.intentId));
        expect(committedIntent?.manifestSnapshot).toBeNull();
        const [attempt] = await db
          .select()
          .from(projectDependencyAttempts)
          .where(eq(projectDependencyAttempts.projectId, projectId));
        expect(attempt.status).toBe("pending");
        expect(await claimDependency(second, attempt.id)).toBeNull();
        const share = {
          projectId,
          hostId,
          actorId: owner,
          expectedRevision: 0n,
        };
        await expect(
          offerPersonalHostToProject(db, share),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        await db
          .insert(projectMembers)
          .values({ projectId, userId: owner, role: "member" });
        const offerId = await offerPersonalHostToProject(db, share);
        const authority = { actorId: admin, projectId };
        const { etag } = await getProjectBindingSettings(db, authority);
        const revision = await changeProjectBinding(db, authority, etag, {
          kind: "approveBinding",
          binding: {
            hostId,
            repositoryId: projectId,
            sourceRevision: project.executionHostSourceRevision.toString(),
            offerId,
          },
        });
        expect(await claimDependency(second, attempt.id)).toBeNull();
        const relay = {
          operation: "applyProjectBinding" as const,
          arguments: [projectId, revision] as [string, string],
        };
        const {
          arguments: [update],
        } = await bindingControl(second, hostId, relay);
        await acknowledgeBinding(second, lease, relay, {
          status: 200,
          body: {
            projectId,
            repositoryId: projectId,
            revision,
            action: update.kind,
            digest: update.digest,
            outcome: "applied",
          },
        });
        expect(await (await send(imported)).json()).toEqual({
          projectId,
          binding: "applied",
        });
        await withdrawPersonalHostOffer(db, {
          ...share,
          expectedRevision: BigInt(offerId),
        });
        expect(await (await send(imported)).json()).toEqual(created);
        expect(await claimDependency(second, attempt.id)).toBeNull();
      },
      { targetOwnerId: owner },
    );
  } finally {
    session.id = "";
    if (previous) registerApplicationLifecycle(previous);
    else
      Reflect.deleteProperty(
        globalThis,
        Symbol.for("maister.application-lifecycle.v1"),
      );
    await closeDb();
    vi.unstubAllEnvs();
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
