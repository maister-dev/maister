import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  reconcileProjectOperation,
  recoverProjectOperations,
} from "@/lib/execution-host/project-operation-recovery";
import { sourceLocatorDigest } from "@/lib/project-source";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { replaceProjectSource } from "@/lib/execution-host/replace-project-source";
import {
  beginRegistration,
  readRegistration,
} from "@/lib/project-registration-intent";
import {
  applicationLifecycle,
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import { pinnedExecutionHostTransport } from "@/lib/execution-host/default-transport";
import { buildDiscoveryPreview } from "../../../../runtime/execution-host-registration";
import { readManagedRemote } from "@/lib/execution-host/managed-remotes";
import { objectDigest } from "../../../../runtime/object-integrity";
import {
  projectTransferAuthorization,
  projectTransferPath,
} from "../../../../runtime/project-transfer";
import {
  redeemProjectWindow,
  readSealedProjectObject,
} from "@/lib/execution-host/project-transfers";
import { Client } from "pg";
import { createWssReadRelay } from "@/lib/execution-host/transports/wss-read-relay";
import { projectLookup } from "../../../../runtime/execution-host-project-operation";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { executionHostWssOperations } from "../../../../runtime/execution-host-control";
import {
  connectorCapabilities,
  workloadTokens,
} from "../../../../runtime/execution-host-profile";
import {
  projectHostOperations,
  projects,
  projectTransferObjects,
  projectTransferWindows,
  executionHostDelivery,
} from "@/lib/db/schema";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  changeProjectBinding,
  getProjectBindingSettings,
  projectSource,
} from "@/lib/execution-host/project-bindings";
import {
  acknowledgeBinding,
  bindingControl,
} from "@/lib/execution-host/project-binding-delivery";
import {
  applyStoredResult,
  queueProjectFetch,
  queueManagedRemote,
  claimProjectOperation,
  renewProjectClaim,
  projectWorkloadControl,
  recordProjectReply,
  readProjectStatus,
} from "@/lib/execution-host/project-operations";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { withEnrolledSupervisors } from "@/test-support/enrolled-supervisor";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

it.each(["replace", "revoke"] as const)(
  "IT-RPS-07 IT-EDGE-RPS-07 reconciles the original writer and checks source authority on %s",
  checkManagedAuthority,
  180_000,
);

async function checkManagedAuthority(
  scenario: "replace" | "revoke",
): Promise<void> {
  const database = await startMainPostgresTestDb({
    databaseName: "rpe_project_operations",
  });
  const root = await mkdtemp(join(tmpdir(), "project-operations-"));
  vi.stubEnv("AUTH_URL", "https://maister.example.test");
  try {
    const fixture = await seedTaskLaunchFixture(database, root);
    const { userId: actorId } = fixture;
    const projectId = randomUUID();
    const db = database.db;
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
          throw new Error("Missing project delivery offer");
        const { privateKey } = await target.activate(
          second,
          "wss",
          offer.body.offerId,
        );
        const lease = await readActiveDeliveryLease(db, hostId);
        const repoUrl = "https://example.test/verified.git";
        const [project] = await db
          .insert(projects)
          .values({
            id: projectId,
            slug: "verified",
            taskKey: "VER",
            name: "Verified",
            sourceKind: "remote",
            repoPath: null,
            repoUrl,
            sourceLocatorDigest: sourceLocatorDigest(repoUrl),
            mainBranch: "main",
            taskQualificationBaseline: "required",
          })
          .returning();
        if (!lease || !project) throw new Error("Missing lease or project");
        const authority = { projectId, actorId };
        const { etag } = await getProjectBindingSettings(db, authority);
        const source = projectSource(project);
        const revision = await changeProjectBinding(db, authority, etag, {
          kind: "approveBinding",
          binding: {
            hostId,
            repositoryId: source.repositoryId,
            sourceRevision: source.sourceRevision,
          },
        });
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
            repositoryId: source.repositoryId,
            revision,
            action: update.kind,
            digest: update.digest,
            outcome: "applied",
          },
        });
        const request = {
          ...authority,
          hostId,
          decisionId: randomUUID(),
          expectedHead: "d".repeat(40),
        };
        const id = await queueProjectFetch(db, request);
        expect(await queueProjectFetch(second, request)).toBe(id);
        await expect(
          queueProjectFetch(second, {
            ...request,
            expectedHead: "e".repeat(40),
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(
          db
            .delete(projectHostOperations)
            .where(eq(projectHostOperations.id, id)),
        ).rejects.toThrow();
        const deliveries = await Promise.all([
          claimProjectOperation(db, id),
          claimProjectOperation(second, id),
        ]);
        const active = deliveries.find((r) => r !== null);
        expect(deliveries.filter(Boolean)).toHaveLength(1);
        if (!active) throw new Error("Missing claim");
        expect(JSON.stringify(active)).not.toContain(project.repoUrl);
        expect(await renewProjectClaim(second, active)).toBe(true);
        const payload = await projectWorkloadControl(second, lease, active);
        expect(payload).toMatchObject({
          operation: "manageProjectRemotes",
          arguments: [
            { operationId: id, projectId, hostId, grantRevision: revision },
          ],
        });
        const unexpected = async (): Promise<never> => {
          throw new Error("Project operation reached an unrelated transport");
        };
        const endpoints = {
          createListener: () =>
            new Client({ connectionString: database.databaseUrl }),
          readLocal: unexpected,
          dispatchBindingLocal: unexpected,
          dispatchLedgerCommandLocal: unexpected,
          dispatchObjectReadLocal: unexpected,
          dispatchObjectUploadLocal: unexpected,
        };
        const sender = createWssReadRelay({
          ...endpoints,
          db,
          gatewayId: randomUUID(),
        });
        const receiver = createWssReadRelay({
          ...endpoints,
          db: second,
          gatewayId: lease.gatewayId,
          async dispatchProjectLocal(current, reference) {
            expect(reference).toEqual(active);
            const command = await projectWorkloadControl(
              second,
              current,
              reference,
            );
            if (command.operation !== "manageProjectRemotes")
              throw new Error("Wrong operation");
            expect(command).toEqual(payload);
            return {
              status: 202,
              body: {
                ...projectLookup(command.arguments[0]),
                phase: "accepted",
              },
            };
          },
        });
        try {
          // Lose this delivered acknowledgement before writing it to the operation ledger.
          expect(await sender.request(hostId, lease, active)).toMatchObject({
            status: 202,
            body: { operationId: id, phase: "accepted" },
          });
        } finally {
          await Promise.all([sender.shutdown(), receiver.shutdown()]);
        }
        await expect(
          projectWorkloadControl(db, { ...lease, storeId: "changed" }, active),
        ).rejects.toThrow();
        await expect(
          readProjectStatus(
            second,
            { ...authority, projectId: randomUUID() },
            id,
          ),
        ).rejects.toThrow();
        await db
          .update(projectHostOperations)
          .set({
            leaseExpiresAt: sql`now()-interval '1 second'`,
            nextAttemptAt: sql`now()-interval '1 second'`,
          })
          .where(eq(projectHostOperations.id, id));
        const recovery = await claimProjectOperation(second, id);
        await expect(
          db
            .update(projectHostOperations)
            .set({ state: "delivering" })
            .where(eq(projectHostOperations.id, id)),
        ).rejects.toThrow();
        if (!recovery) throw new Error("Lost pending receipt");
        expect(await renewProjectClaim(db, active)).toBe(false);
        expect(recovery.operation).toBe("getProjectOperationReceipt");
        await expect(
          projectWorkloadControl(db, lease, active),
        ).rejects.toThrow();
        const lookup = await projectWorkloadControl(db, lease, recovery);
        expect(lookup.operation).toBe("getProjectOperationReceipt");
        const receipt = { ...lookup.arguments[0], phase: "accepted" };
        await expect(
          recordProjectReply(db, active, { status: 202, body: receipt }),
        ).rejects.toThrow();
        await recordProjectReply(second, recovery, {
          status: 200,
          body: receipt,
        });
        expect(await readProjectStatus(db, authority, id)).toMatchObject({
          state: "accepted",
        });
        const data = Buffer.from(
          JSON.stringify({
            operationId: id,
            projectId,
            checkoutGeneration: 1,
            branch: "refs/heads/" + project.mainBranch,
            fence: 1,
            head: request.expectedHead,
            observed: request.expectedHead,
          }),
        );
        const sha256 = createHash("sha256").update(data).digest("hex");
        const result = {
          objectId: randomUUID(),
          byteLength: data.length,
          sha256,
        };
        await db
          .update(projectHostOperations)
          .set({ nextAttemptAt: sql`now()` })
          .where(eq(projectHostOperations.id, id));
        const poll = await claimProjectOperation(db, id);
        if (!poll) throw new Error("Receipt lookup missing");
        expect(poll.operation).toBe("manageProjectRemotes");
        expect(await projectWorkloadControl(second, lease, poll)).toEqual(
          payload,
        );
        await recordProjectReply(second, poll, {
          status: 202,
          body: { ...receipt, phase: "completed", result },
        });
        const delivery = await claimProjectOperation(second, id);
        if (!delivery || delivery.operation !== "transferProjectWindow")
          throw new Error("Missing result transfer");
        const transfer = await projectWorkloadControl(db, lease, delivery);
        if (transfer.operation !== "transferProjectWindow")
          throw new Error("Missing transfer window");
        const window = transfer.arguments[0];
        const redemption = (bytes: Buffer, offer = window, key = privateKey) =>
          new Request(
            "https://maister.example.test" +
              projectTransferPath(offer.ticketId),
            {
              method: "PUT",
              headers: {
                authorization: projectTransferAuthorization(offer, key),
                "content-type": "application/octet-stream",
                "content-length": String(bytes.length),
                "content-digest": objectDigest(offer.sha256),
              },
              body: new Uint8Array(bytes),
            },
          );
        await expect(
          redeemProjectWindow(
            second,
            redemption(Buffer.alloc(data.length)),
            window.ticketId,
          ),
        ).rejects.toThrow();
        await expect(
          redeemProjectWindow(
            second,
            redemption(data, window, generateKeyPairSync("ed25519").privateKey),
            window.ticketId,
          ),
        ).rejects.toMatchObject({ status: 401 });
        const [session] = await db
          .select()
          .from(executionHostDelivery)
          .where(eq(executionHostDelivery.hostId, hostId));
        if (!session) throw new Error("Missing delivery");
        await db
          .update(executionHostDelivery)
          .set({ sessionId: randomUUID() })
          .where(eq(executionHostDelivery.hostId, hostId));
        await expect(
          redeemProjectWindow(second, redemption(data), window.ticketId),
        ).rejects.toThrow();
        await db
          .update(executionHostDelivery)
          .set({ sessionId: session.sessionId })
          .where(eq(executionHostDelivery.hostId, hostId));
        const [issued] = await db
          .select()
          .from(projectTransferWindows)
          .where(eq(projectTransferWindows.ticketId, window.ticketId));
        if (!issued) throw new Error("Missing transfer ticket");
        const expired = {
          ...window,
          ticketId: randomUUID(),
          expiresAt: new Date(Date.now() - 10000).toISOString(),
        };
        await db
          .delete(projectTransferWindows)
          .where(eq(projectTransferWindows.ticketId, window.ticketId));
        await db.insert(projectTransferWindows).values({
          ...issued,
          ticketId: expired.ticketId,
          expiresAt: new Date(expired.expiresAt),
        });
        await expect(
          redeemProjectWindow(db, redemption(data, expired), expired.ticketId),
        ).rejects.toThrow();
        await db
          .delete(projectTransferWindows)
          .where(eq(projectTransferWindows.ticketId, expired.ticketId));
        await db.insert(projectTransferWindows).values(issued);
        await redeemProjectWindow(second, redemption(data), window.ticketId);
        await expect(
          db
            .delete(projectTransferObjects)
            .where(eq(projectTransferObjects.id, window.objectId)),
        ).rejects.toThrow();
        await expect(
          db
            .delete(projectTransferWindows)
            .where(eq(projectTransferWindows.ticketId, window.ticketId)),
        ).rejects.toThrow();
        await expect(
          redeemProjectWindow(db, redemption(data), window.ticketId),
        ).rejects.toThrow();
        expect(await readSealedProjectObject(db, id, result)).toEqual(data);
        // Web lost the connector acknowledgement after committing the signed PUT.
        await db
          .update(projectHostOperations)
          .set({
            leaseExpiresAt: sql`now()-interval '1 second'`,
            nextAttemptAt: sql`now()-interval '1 second'`,
          })
          .where(eq(projectHostOperations.id, id));
        await recoverProjectOperations(second);
        expect(await readProjectStatus(db, authority, id)).toMatchObject({
          state: "succeeded",
          appliedAt: expect.any(Date),
          retiredAt: null,
        });
        const retirement = await claimProjectOperation(db, id);
        if (!retirement || retirement.operation !== "retireProjectOperation")
          throw new Error("Missing retirement");
        await db
          .delete(projectTransferObjects)
          .where(eq(projectTransferObjects.id, window.objectId));
        expect(
          await db
            .select()
            .from(projectTransferWindows)
            .where(eq(projectTransferWindows.ticketId, window.ticketId)),
        ).toHaveLength(0);
        if (!source.branch) throw new Error("Missing source branch");
        const inspection = {
          ...request,
          decisionId: randomUUID(),
          checkoutGeneration: 1,
          sourceRevision: source.sourceRevision,
          grantRevision: revision,
          branch: source.branch,
          change: {
            action: "inspect" as const,
            remoteId: "origin",
            expectedHead: request.expectedHead,
          },
        };
        await expect(
          queueManagedRemote(second, {
            ...inspection,
            checkoutGeneration: 2,
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        const inspectId = await queueManagedRemote(db, inspection);
        const deliveryClaim = await claimProjectOperation(second, inspectId);
        if (!deliveryClaim) throw new Error("Missing inspection");
        const outgoing = await projectWorkloadControl(db, lease, deliveryClaim);
        if (outgoing.operation !== "manageProjectRemotes")
          throw new Error("Missing manage command");
        const [inspect] = outgoing.arguments;
        expect(inspect.action).toBe("inspect");
        const state = {
          head: request.expectedHead,
          branch: source.branch,
          upstream: null,
          clean: true,
          indexDigest: "1".repeat(64),
          remotes: [
            {
              name: "origin",
              host: "example.test",
              locatorDigest: sourceLocatorDigest(repoUrl),
            },
          ],
        };
        const snapshot = workspaceEvidenceDigest([
          "managed-checkout.v1",
          state,
        ]);
        const data2 = Buffer.from(
          JSON.stringify({
            ...state,
            operationId: inspectId,
            action: "inspect",
            projectId,
            checkoutGeneration: 1,
            fence: inspect.fence,
            observed: request.expectedHead,
            snapshot,
          }),
        );
        const descriptor = {
          objectId: randomUUID(),
          byteLength: data2.length,
          sha256: createHash("sha256").update(data2).digest("hex"),
        };
        await recordProjectReply(db, deliveryClaim, {
          status: 202,
          body: {
            ...projectLookup(inspect),
            phase: "completed",
            result: descriptor,
          },
        });
        const transferClaim = await claimProjectOperation(second, inspectId);
        if (!transferClaim) throw new Error("Missing inspection result");
        const control = await projectWorkloadControl(
          second,
          lease,
          transferClaim,
        );
        if (control.operation !== "transferProjectWindow")
          throw new Error("Missing snapshot ticket");
        const [w] = control.arguments;
        await redeemProjectWindow(second, redemption(data2, w), w.ticketId);
        await recordProjectReply(db, transferClaim, {
          status: 204,
          body: null,
        });
        expect(
          await readManagedRemote(second, authority, inspectId),
        ).toMatchObject({ snapshot, ...state });
        await expect(
          readManagedRemote(
            db,
            { ...authority, actorId: randomUUID() },
            inspectId,
          ),
        ).rejects.toThrow();
        await expect(
          queueManagedRemote(db, {
            ...inspection,
            decisionId: randomUUID(),
            reviewId: inspectId,
            change: {
              action: "pull",
              remoteId: "origin",
              snapshot: "2".repeat(64),
              expectedHead: request.expectedHead,
            },
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        if (scenario === "replace") {
          const previous = applicationLifecycle();
          const locator = "https://example.test/replacement.git";
          const observing = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          try {
            registerApplicationLifecycle({
              quiesce() {},
              async drain() {},
              outboundExecutionHostTransport() {
                return {
                  ...pinnedExecutionHostTransport({
                    hostKey: target.hostKey,
                    url: target.host.url,
                  }),
                  async inspectRegistrationSource(request) {
                    const command = await projectWorkloadControl(
                      second,
                      lease,
                      request,
                    );
                    if (command.operation !== "inspectRegistrationSource")
                      throw new Error("Expected inspection");
                    const [q] = command.arguments;
                    expect(q.locator).toBe(locator);
                    if (q.step === "confirm") {
                      observing.resolve();
                      await resume.promise;
                    }
                    return {
                      status: 200,
                      body: buildDiscoveryPreview(
                        q.intentId,
                        q.previewRevision,
                        "refs/heads/reviewed",
                        "d".repeat(40),
                      ),
                    };
                  },
                };
              },
            });
            const retire = await claimProjectOperation(second, inspectId);
            if (!retire || retire.operation !== "retireProjectOperation")
              throw new Error("Inspection not applied");
            await recordProjectReply(db, retire, {
              status: 200,
              body: { ...projectLookup(inspect), phase: "retired" },
            });
            const { intentId } = await beginRegistration(db, actorId, {
              hostId,
              locator,
              idempotencyKey: randomUUID(),
            });
            const pending = await db.execute<{ id: string }>(
              sql`SELECT id FROM project_host_operations WHERE registration_intent_id=${intentId}`,
            );
            await reconcileProjectOperation(second, pending.rows[0].id);
            const view = await readRegistration(db, actorId, intentId);
            if (!view.preview) throw new Error("Inspection missing");
            const decision = {
              intentId,
              hostId,
              decisionId: randomUUID(),
              previewRevision: view.previewRevision,
              previewDigest: view.preview.previewDigest,
              reviewId: inspectId,
              snapshot,
              checkoutGeneration: 1,
              grantRevision: revision,
              sourceRevision: source.sourceRevision,
            };

            await expect(
              replaceProjectSource(second, authority, {
                ...decision,
                snapshot: "a".repeat(64),
              }),
            ).rejects.toMatchObject({ code: "CONFLICT" });
            const confirmation = replaceProjectSource(db, authority, decision);
            await Promise.race([observing.promise, confirmation]);
            try {
              // A second replica can read the project and join the same pending confirmation.
              await second.execute(
                sql`SELECT id FROM projects WHERE id=${projectId} FOR UPDATE NOWAIT`,
              );
              await expect(
                replaceProjectSource(second, authority, decision),
              ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
            } finally {
              resume.resolve();
            }
            const operationId = await confirmation;
            expect(
              await replaceProjectSource(second, authority, decision),
            ).toBe(operationId);
            await expect(
              replaceProjectSource(second, authority, {
                ...decision,
                decisionId: randomUUID(),
              }),
            ).rejects.toMatchObject({ code: "CONFLICT" });
            const [changed] = await db
              .select()
              .from(projects)
              .where(eq(projects.id, projectId));
            expect(changed).toMatchObject({
              repoUrl: locator,
              sourceLocatorDigest: sourceLocatorDigest(locator),
              mainBranch: "reviewed",
              managedCheckoutGeneration: 2,
              executionHostSourceRevision:
                project.executionHostSourceRevision + 1n,
            });
            await expect(
              queueProjectFetch(db, { ...request, decisionId: randomUUID() }),
            ).rejects.toThrow();
            await expect(
              readManagedRemote(db, authority, inspectId),
            ).rejects.toThrow();
            const issue = await claimProjectOperation(second, operationId);
            if (!issue || issue.operation !== "disposeProjectCheckout")
              throw new Error("Missing cleanup operation");
            const payload = await projectWorkloadControl(db, lease, issue);
            if (payload.operation !== "disposeProjectCheckout")
              throw new Error("Invalid cleanup");
            const [disposal] = payload.arguments;
            expect(disposal).toMatchObject({
              quiescenceId: inspectId,
              checkoutGeneration: 1,
              preservationDigest: snapshot,
              sourceRevision: source.sourceRevision,
            });
            await expect(
              projectWorkloadControl(second, lease, {
                ...issue,
                operation: "manageProjectRemotes",
              }),
            ).rejects.toThrow();
            await recordProjectReply(second, issue, {
              status: 202,
              body: {
                ...projectLookup(disposal),
                phase: "completed",
                result: {
                  objectId: operationId,
                  byteLength: 0,
                  sha256: createHash("sha256").digest("hex"),
                },
              },
            });
            const final = await claimProjectOperation(db, operationId);
            if (!final) throw new Error("Missing cleanup receipt");
            expect(await applyStoredResult(second, final)).toBe(true);
            expect(
              await readProjectStatus(db, authority, operationId),
            ).toMatchObject({ state: "succeeded" });
          } finally {
            if (previous) registerApplicationLifecycle(previous);
          }
          return;
        }
        const withheld = await queueProjectFetch(db, {
          ...request,
          decisionId: randomUUID(),
        });
        const secondClaim = await claimProjectOperation(second, withheld);
        if (!secondClaim) throw new Error("Missing second claim");
        const secondControl = await projectWorkloadControl(
          db,
          lease,
          secondClaim,
        );
        if (secondControl.operation !== "manageProjectRemotes")
          throw new Error("Missing fetch");
        const completed = {
          ...receipt,
          operationId: withheld,
          requestDigest: secondControl.arguments[0].requestDigest,
          phase: "completed",
          result: { ...result, objectId: randomUUID() },
        };
        await recordProjectReply(db, secondClaim, {
          status: 202,
          body: completed,
        });
        const after = await claimProjectOperation(second, withheld);
        if (!after) throw new Error("Missing second receipt");
        const ticket = await projectWorkloadControl(db, lease, after);
        if (ticket.operation !== "transferProjectWindow")
          throw new Error("Missing second window");
        await db
          .update(projects)
          .set({ mainBranch: "other" })
          .where(eq(projects.id, projectId));
        const denied = ticket.arguments[0];
        await expect(
          redeemProjectWindow(
            second,
            redemption(data, denied),
            denied.ticketId,
          ),
        ).rejects.toThrow();
        await db
          .update(projectHostOperations)
          .set({
            leaseExpiresAt: sql`now()-interval '1 second'`,
            nextAttemptAt: sql`now()`,
          })
          .where(eq(projectHostOperations.id, withheld));
        await reconcileProjectOperation(second, withheld);
        expect(await readProjectStatus(db, authority, withheld)).toMatchObject({
          state: "failed",
          errorReason: "source_access_revoked",
        });
        await expect(
          queueProjectFetch(db, { ...request, decisionId: randomUUID() }),
        ).rejects.toThrow();
        await expect(
          readSealedProjectObject(second, id, result),
        ).rejects.toThrow();
        expect(
          (await projectWorkloadControl(second, lease, retirement)).operation,
        ).toBe("retireProjectOperation");
        await recordProjectReply(db, retirement, {
          status: 200,
          body: { ...receipt, phase: "retired" },
        });
        expect(await readProjectStatus(second, authority, id)).toMatchObject({
          state: "succeeded",
          retiredAt: expect.any(Date),
        });
      },
    );
  } finally {
    vi.unstubAllEnvs();
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}
