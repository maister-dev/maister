import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  projectPathExists,
  readProjectBlob,
  readProjectPage,
} from "@/lib/execution-host/repository-read";
import {
  browseProjectBranches,
  launchBranches,
  visibleRemoteBranches,
  remoteRepositorySelection,
  remoteDirectoryPage,
  remoteFilePreview,
} from "@/lib/execution-host/project-repository-view";
import { projectWorkloadControl } from "@/lib/execution-host/project-operations";
import {
  registerApplicationLifecycle,
  applicationLifecycle,
} from "@/lib/server-lifecycle";
import { pinnedExecutionHostTransport } from "@/lib/execution-host/default-transport";
import { sourceLocatorDigest } from "@/lib/project-source";
import { objectDigest } from "../../../../runtime/object-integrity";
import {
  projectTransferAuthorization,
  projectTransferPath,
} from "../../../../runtime/project-transfer";
import { redeemProjectWindow } from "@/lib/execution-host/project-transfers";
import {
  getHumanTaskAssessmentDraft,
  recordHumanTaskAssessment,
} from "@/lib/tasks/human-assessment";
import { prepareTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import { QUALIFICATION_DIMENSIONS } from "@/lib/tasks/qualification-types";
import type { HumanAssessmentWrite } from "@/lib/tasks/human-assessment-schema";
import { MaisterError } from "@/lib/errors";
import { eq } from "drizzle-orm";
import {
  projects,
  tasks,
  projectTransferObjects,
  projectHostOperations,
} from "@/lib/db/schema";
import { expect, it, vi } from "vitest";
import { executionHostWssOperations } from "../../../../runtime/execution-host-control";
import {
  connectorCapabilities,
  workloadTokens,
} from "../../../../runtime/execution-host-profile";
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
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { withEnrolledSupervisors } from "@/test-support/enrolled-supervisor";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

it("IT-RPS-06 IT-EDGE-RPS-06 IT-RPS-09 IT-RPS-10 IT-EDGE-RPS-08 verifies the private source and each sequential window across replicas without creating a Run", async () => {
  const previous = applicationLifecycle();
  const database = await startMainPostgresTestDb({
    databaseName: "rpe_repository_read",
  });
  const root = await mkdtemp(join(tmpdir(), "project-operations-"));
  vi.stubEnv("AUTH_URL", "https://maister.example.test");
  try {
    const fixture = await seedTaskLaunchFixture(database, root);
    const projectId = randomUUID();
    const { userId: actorId } = fixture;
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

        const data = Buffer.from("verified");
        const sha = (bytes: Buffer) =>
          createHash("sha256").update(bytes).digest("hex");
        const selection = {
          ...authority,
          hostId,
          ref: "refs/heads/main",
          commit: "d".repeat(40),
        };
        let mutation:
          | "clean"
          | "revoke"
          | "tamper"
          | "swap"
          | "drop"
          | "lostAck"
          | "hash"
          | "length"
          | "whole" = "clean";
        let tip = selection.commit;
        let windows = 0;
        let branchesOffline = true;
        let branchReads = 0;
        const cursors: (string | undefined)[] = [];

        const issued = new Map<string, Buffer>();
        registerApplicationLifecycle({
          quiesce() {},
          async drain() {},
          outboundExecutionHostTransport(host) {
            expect(host).toBe(hostId);
            return {
              ...pinnedExecutionHostTransport({
                hostKey: target.hostKey,
                url: target.host.url,
              }),
              async listWorkspaceSourceRefs(id, cursor) {
                expect(id).toBe(projectId);
                branchReads++;
                if (branchesOffline)
                  throw new MaisterError("EXECUTOR_UNAVAILABLE", "unavailable");
                cursors.push(cursor);
                return {
                  refs: cursor
                    ? ["refs/heads/topic"]
                    : [
                        "refs/heads/main",
                        "refs/heads/maister/private-scratch/other",
                      ],
                  defaultRef: "refs/heads/main",
                  nextCursor: cursor ? null : "continued",
                };
              },
              async resolveWorkspaceRevision(id, ref, pin) {
                return {
                  repositoryId: id,
                  ref,
                  commit: tip,
                  ...(pin ? { pinnedCommit: pin } : {}),
                };
              },
              async readRepositoryBlob(request) {
                if (request.operation !== "readRepositoryBlob")
                  throw new Error("Invalid method");
                const input = request.arguments[1],
                  { offset, size } = input;
                const bytes = input.path === "empty" ? Buffer.alloc(0) : data;
                const objectId = input.objectId ?? randomUUID();
                const part = bytes.subarray(offset, offset + size);
                issued.set(objectId, part);
                if (offset && mutation === "revoke") {
                  const { etag } = await getProjectBindingSettings(
                    second,
                    authority,
                  );
                  await changeProjectBinding(second, authority, etag, {
                    kind: "removeBinding",
                    hostId,
                    grantRevision: revision,
                  });
                }
                return {
                  status: 200,
                  body: {
                    ...(bytes.length ? { ticketId: randomUUID() } : {}),
                    objectId,
                    generation: 1,
                    offset,
                    length: part.length,
                    sha256:
                      offset && mutation === "hash"
                        ? "0".repeat(64)
                        : sha(part),
                    byteLength:
                      bytes.length + (offset && mutation === "length" ? 1 : 0),
                    representation:
                      mutation === "whole" ? "a".repeat(64) : sha(bytes),
                    etag:
                      offset && mutation === "swap" ? "changed" : "original",
                  },
                };
              },
              async listRepositoryTree(request) {
                const entries = Buffer.from(
                  JSON.stringify(
                    "view" in request.arguments[1]
                      ? [
                          {
                            name: "maister/private-scratch/hidden",
                            commit: selection.commit,
                          },
                          { name: "release", commit: selection.commit },
                        ]
                      : [{ name: "file", kind: "blob", oid: "e".repeat(40) }],
                  ),
                );
                const objectId = randomUUID();
                issued.set(objectId, entries);
                return {
                  status: 200,
                  body: {
                    commit: request.arguments[1].commit,
                    entries: {
                      objectId,
                      sha256: sha(entries),
                      byteLength: entries.length,
                    },
                  },
                };
              },
              async transferProjectWindow(request) {
                const correlationId = randomUUID();
                const control = await projectWorkloadControl(
                  second,
                  lease,
                  request,
                  correlationId,
                );
                if (control.operation !== "transferProjectWindow")
                  throw new Error("Invalid read ticket");
                const [w] = control.arguments;
                expect(w.correlationId).toBe(correlationId);
                const bytes = issued.get(w.objectId);
                if (!bytes) throw new Error("Missing held bytes");
                windows++;
                if (mutation === "drop" && w.offset) {
                  mutation = "clean";
                  throw new MaisterError(
                    "EXECUTOR_UNAVAILABLE",
                    "Connection closed before PUT",
                  );
                }
                const body =
                  w.offset && mutation === "tamper"
                    ? Buffer.alloc(bytes.length)
                    : bytes;
                const reply = await redeemProjectWindow(
                  second,
                  new Request(
                    "https://maister.example.test" +
                      projectTransferPath(w.ticketId),
                    {
                      method: "PUT",
                      headers: {
                        authorization: projectTransferAuthorization(
                          w,
                          privateKey,
                        ),
                        "content-type": "application/octet-stream",
                        "content-length": String(bytes.length),
                        "content-digest": objectDigest(w.sha256),
                      },
                      body: new Uint8Array(body),
                    },
                  ),
                  w.ticketId,
                );
                if (mutation === "lostAck" && w.offset) {
                  mutation = "clean";
                  throw new MaisterError(
                    "EXECUTOR_UNAVAILABLE",
                    "Connection closed after PUT",
                  );
                }
                return { status: reply.status, body: null };
              },
            };
          },
        });
        const file = { ...selection, path: "file", size: 3 };
        await expect(
          readProjectBlob(db, {
            ...file,
            ref: "refs/heads/maister/private-scratch/other",
          }),
        ).rejects.toThrow();
        await expect(
          readProjectBlob(db, { ...file, actorId: randomUUID() }),
        ).rejects.toThrow();
        expect(await readProjectBlob(db, { ...file, path: "empty" })).toEqual(
          Buffer.alloc(0),
        );
        expect(windows).toBe(0);
        expect(await readProjectBlob(db, file)).toEqual(data);
        expect(windows).toBe(3);
        expect(
          await readProjectPage(db, {
            ...selection,
            operation: "listRepositoryTree",
          }),
        ).toMatchObject({ entries: [{ name: "file", kind: "blob" }] });
        expect(await db.select().from(projectHostOperations)).toHaveLength(0);
        expect(
          await projectPathExists(db, { ...selection, path: "file" }),
        ).toBe(true);
        expect(
          await readProjectPage(db, {
            ...selection,
            operation: "listRepositoryTree",
            view: "tags",
          }),
        ).toMatchObject({ entries: [{ name: "release" }] });
        const browsing = { projectId, actorId, viewerUserId: actorId };
        await expect(
          visibleRemoteBranches(db, { ...browsing, actorId: randomUUID() }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        expect(branchReads).toBe(0);
        await expect(visibleRemoteBranches(db, browsing)).rejects.toMatchObject(
          { code: "EXECUTOR_UNAVAILABLE" },
        );
        await expect(
          browseProjectBranches(db, { ...authority, repoPath: null }),
        ).resolves.toEqual([]);
        await expect(
          launchBranches(db, {
            ...authority,
            repoPath: null,
            addressed: true,
            hostId,
          }),
        ).resolves.toMatchObject({ branches: [], branchesUnavailable: true });
        branchesOffline = false;
        const listed = await visibleRemoteBranches(db, browsing);
        expect(listed.branches).toEqual(["main", "topic"]);
        expect(cursors).toEqual([undefined, "continued"]);
        const pinned = await remoteRepositorySelection(db, {
          ...authority,
          branch: "topic",
          hostId: listed.hostId,
        });
        expect(pinned).toMatchObject({
          ...authority,
          hostId,
          ref: "refs/heads/topic",
          commit: selection.commit,
        });
        expect(await remoteDirectoryPage(db, pinned, "")).toEqual({
          path: "",
          entries: [{ name: "file", type: "file" }],
        });
        expect(
          await remoteFilePreview(db, pinned, "file", data.length),
        ).toEqual({ kind: "text", content: data.toString("utf8") });
        await expect(
          remoteRepositorySelection(db, {
            ...authority,
            branch: "maister/private-scratch/other",
          }),
        ).rejects.toThrow();
        await expect(
          remoteFilePreview(db, pinned, "file", data.length - 1),
        ).resolves.toEqual({ kind: "too-large", size: data.length });
        const scope = { taskId: randomUUID(), userId: actorId, projectId };
        await db
          .insert(tasks)
          .values({
            id: scope.taskId,
            projectId,
            number: 1,
            title: "Review private repository",
            prompt: "Review source before delivery",
            launchIntent: "none",
          });
        const draft = await getHumanTaskAssessmentDraft(db, scope, {
          repository: true,
        });
        expect(draft.repository).toMatchObject({
          ref: selection.commit,
          branch: "main",
        });
        const assessed: HumanAssessmentWrite = {
          contextToken: draft.contextToken,
          requestKey: randomUUID(),
          repositoryToken: draft.repository!.token,
          expectedInputRevision: draft.expectedInputRevision,
          expectedQualificationRevision: draft.expectedQualificationRevision,
          requestType: "feature",
          decision: "ready",
          checks: QUALIFICATION_DIMENSIONS.map((dimension) => ({
            dimension,
            state: dimension === "bug_evidence" ? "not_applicable" : "pass",
            rationale: "Reviewed the pinned feature evidence.",
            evidenceIndexes: [0],
          })),
          evidence: [{ kind: "file", path: "file" }],
          nextActions: [],
        };
        tip = "c".repeat(40);
        await expect(
          recordHumanTaskAssessment(db, scope, assessed),
        ).rejects.toMatchObject({ details: { reason: "qualification_stale" } });
        tip = selection.commit;
        const receipt = await recordHumanTaskAssessment(db, scope, assessed);
        expect(receipt).toMatchObject({
          decision: "ready",
          publicationState: "accepted",
        });
        expect(
          (await prepareTaskDeliveryAdmission(second, scope)).baseCommit,
        ).toBe(selection.commit);
        tip = "e".repeat(40);
        expect(
          (await recordHumanTaskAssessment(second, scope, assessed))
            .qualificationId,
        ).toBe(receipt.qualificationId);
        await expect(
          prepareTaskDeliveryAdmission(db, scope),
        ).rejects.toMatchObject({
          details: { reason: "qualification_evidence_stale" },
        });
        tip = selection.commit;
        const beforeOversize = windows;
        await expect(
          readProjectBlob(db, { ...file, maxBytes: 1 }),
        ).rejects.toMatchObject({ code: "PRECONDITION" });
        expect(windows).toBe(beforeOversize);
        for (const lost of ["drop", "lostAck"] as const) {
          mutation = lost;
          const before = windows;
          expect(await readProjectBlob(db, file)).toEqual(data);
          expect(windows - before).toBe(lost === "drop" ? 4 : 3);
        }
        for (const failure of [
          "swap",
          "length",
          "hash",
          "whole",
          "tamper",
          "revoke",
        ] as const) {
          mutation = failure;
          const before = windows;
          await expect(readProjectBlob(db, file)).rejects.toMatchObject(
            failure === "hash" || failure === "tamper"
              ? {
                  status: 409,
                  reason: "project_transfer_expired",
                }
              : {
                  name: "MaisterError",
                  code: expect.stringMatching(/^(ACP_PROTOCOL|UNAUTHORIZED|CONFLICT)$/u),
                },
          );
          expect(windows - before).toBe(
            failure === "whole"
              ? 3
              : failure === "tamper" || failure === "hash"
                ? 2
                : 1,
          );
        }
        const catalog = await db
          .select()
          .from(projectTransferObjects)
          .where(eq(projectTransferObjects.projectId, projectId));
        expect(catalog.filter((o) => o.sealedAt)).toHaveLength(10);
        expect(catalog.every((o) => o.operationId === null)).toBe(true);
      },
    );
  } finally {
    if (previous) registerApplicationLifecycle(previous);
    else
      Reflect.deleteProperty(
        globalThis,
        Symbol.for("maister.application-lifecycle.v1"),
      );
    vi.unstubAllEnvs();
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
