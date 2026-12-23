import type { Pool } from "pg";
import type { Db } from "@/lib/execution-host/db";
import type { RemoteOperationalHostPair } from "@/test-support/remote-operational";

import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { lstat, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { and, eq, inArray } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { enrollmentProofBytes, parseEnrollmentInvitation } from "../../../runtime/execution-host-enrollment";
import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { POST as archiveRunRoute } from "@/app/api/runs/[runId]/archive/route";
import { GET as getRunIsolationRoute } from "@/app/api/runs/[runId]/isolation/route";
import { GET as getTaskLaunchOptionsRoute } from "@/app/api/task-launch-intents/options/route";
import { POST as createTaskLaunchIntentRoute } from "@/app/api/task-launch-intents/route";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { reserveCompanyAgentRun } from "@/lib/agents/company-agent-launch";
import { settlePendingOperationalFailureInTx } from "@/lib/agents/operational-remote-launch";
import {
  companies,
  companyGrants,
  executionAssignments,
  executionCommands,
  executionHostCompanyGrants,
  executionHostInstances,
  executionHostProjectGrants,
  platformAcpRunners,
  projectMembers,
  projects,
  runs,
  spaceDiscussionMessages,
  spaceDiscussionTurns,
  spaceDiscussions,
  spaceMembers,
  spaceProjects,
  spaces,
  taskLaunchIntents,
  users,
  workspaces,
} from "@/lib/db/schema";
import {
  createExecutionHosts,
  setDefaultTransportForTests,
} from "@/lib/execution-host";
import {
  acknowledgeCompanyBinding,
  requireAppliedCompanyBinding,
} from "@/lib/execution-host/company-bindings";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  isHostGrantedToCompany,
  revokeCompanyHostGrant,
  upsertCompanyHostGrant,
} from "@/lib/execution-host/company-grants";
import { selectCompanyExecutionHost } from "@/lib/execution-host/company-placement";
import {
  issueEnrollmentChallenge,
  redeemInvitation,
} from "@/lib/execution-host/enrollment/redemption";
import { issueInvitation } from "@/lib/execution-host/enrollment/invitations";
import {
  bindingDigest as projectBindingDigest,
  projectSource,
} from "@/lib/execution-host/project-bindings";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { evaluateSpaceReferenceAccess } from "@/lib/spaces/access";
import {
  listSpaceRepositoryTree,
  readSpaceRepositoryFile,
} from "@/lib/spaces/repository-sources";
import { issueSpaceLibrarianTurnToken } from "@/lib/spaces/turn-authority";
import { COMPANY_ACTIONS } from "@/lib/company/types";
import { dispatchTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
} from "@/lib/tasks/launch-v2-receipt";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { git } from "@/test-support/git-fixture";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import {
  grantAndBindCompanyHost,
  seedCompanySpecialistPackage,
} from "@/test-support/remote-company";
import { startRemoteOperationalHostPair } from "@/test-support/remote-operational";

const sessionState = vi.hoisted(() => ({
  db: null as Db | null,
  userId: "",
}));

vi.mock("@/auth", () => ({
  auth: async () =>
    sessionState.userId ? { user: { id: sessionState.userId } } : null,
}));

vi.mock("@/lib/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/client")>();
  return {
    ...actual,
    getDb: () => (sessionState.db as never) ?? actual.getDb(),
  };
});

function poolConnectionFromDb(db: Db): { pool: Pool; databaseUrl: string } {
  const pool = (
    db as unknown as {
      $client: Pool & {
        options?: {
          connectionString?: string;
          host?: string;
          port?: number;
          user?: string;
          password?: string;
          database?: string;
        };
      };
    }
  ).$client;
  const opts = pool.options ?? {};
  if (opts.connectionString) {
    return { pool, databaseUrl: opts.connectionString };
  }
  const user = encodeURIComponent(opts.user ?? "postgres");
  const password = opts.password ? `:${encodeURIComponent(opts.password)}` : "";
  const host = opts.host ?? "localhost";
  const port = opts.port ?? 5432;
  const database = opts.database ?? "postgres";
  return { pool, databaseUrl: `postgres://${user}${password}@${host}:${port}/${database}` };
}

async function seedCompanyTriagerWorkspace(
  db: Db,
  userId: string,
): Promise<{
  companyId: string;
  runnerId: string;
}> {
  await db.insert(companies).values({}).onConflictDoNothing();
  const [company] = await db.select().from(companies).limit(1);
  const companyId = company!.id;

  for (const action of COMPANY_ACTIONS) {
    await db
      .insert(companyGrants)
      .values({
        id: randomUUID(),
        companyId,
        principalType: "user",
        principalId: userId,
        action,
        createdBy: userId,
      })
      .onConflictDoNothing();
  }

  const [runner] = await db
    .select({ id: platformAcpRunners.id })
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.adapter, "claude"))
    .limit(1);
  if (runner) return { companyId, runnerId: runner.id };

  const runnerId = randomUUID();
  await db
    .insert(platformAcpRunners)
    .values({
      ...testPlatformRunnerRow(runnerId, "claude"),
      model: "claude-sonnet-4-5",
      enabled: true,
    });
  return { companyId, runnerId };
}

async function seedEnrolledOutboundHost(
  db: Db,
  actorId: string,
  ownerUserId: string | null,
  label: string,
): Promise<{ hostId: string; instanceId: string }> {
  const [existingInst] = await db
    .select({ instanceId: executionHostInstances.instanceId })
    .from(executionHostInstances)
    .limit(1);
  const instanceId = existingInst?.instanceId ?? randomUUID();
  const origin = process.env.AUTH_URL ?? "https://maister.example.test";
  await db
    .insert(executionHostInstances)
    .values({
      id: "singleton",
      instanceId,
      origin,
      personalRegistrationEnabled: true,
    })
    .onConflictDoUpdate({
      target: executionHostInstances.id,
      set: { personalRegistrationEnabled: true },
    });

  const {
    body: { invitation, instanceOrigin },
  } = await issueInvitation(db, actorId, {
    label: `T36 Host ${label}`,
    owner: ownerUserId
      ? { kind: "personal", userId: ownerUserId }
      : { kind: "instance" },
    ttlSeconds: 300,
  });
  const token = parseEnrollmentInvitation(invitation);
  if (!token) throw new Error("Failed to parse enrollment invitation");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyB64 = publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64url");
  const enrollAttemptId = randomUUID();
  const challenge = await issueEnrollmentChallenge(db, {
    instanceId: token.instanceId,
    attemptId: enrollAttemptId,
    action: "enroll",
  });
  const regPayload = {
    instanceId: token.instanceId,
    attemptId: enrollAttemptId,
    challengeId: challenge.challengeId,
    hostKey: `eh_${randomUUID()}`,
    storeId: randomUUID(),
    publicKey: publicKeyB64,
  };
  const { body: scope } = await redeemInvitation(db, {
    ...regPayload,
    invitation,
    signature: sign(
      null,
      enrollmentProofBytes({
        ...regPayload,
        instanceOrigin,
        nonce: challenge.nonce,
        invitationDigest: token.digest,
      }),
      privateKey,
    ).toString("base64url"),
  });
  return { hostId: scope.hostId, instanceId: scope.instanceId };
}

it(
  "T36 cross-owner Triager places on company authority, emits downstream Flow onto Darwin native host B with project authority, enforces Space repo_read permissions, and performs targeted disposal",
  async () => {
    const pairs: RemoteOperationalHostPair[] = [];
    const cleanupDirs: string[] = [];
    try {
      await withNativeBoardHost(
        "darwin_company_t36_triager",
        seedOfflineAgentProject,
        async ({ db, root, project, host, executionHostId }) => {
          sessionState.db = db;
          sessionState.userId = project.userId;

          await writeFile(join(project.repo, host.offlineEditPath), "original\n", {
            flag: "wx",
          });
          await git(project.repo, "add", "--", host.offlineEditPath);
          await git(project.repo, "commit", "-qm", "t36 offline fixture");

          const { companyId } = await seedCompanyTriagerWorkspace(
            db,
            project.userId,
          );
          const coPkg = await seedCompanySpecialistPackage({
            db,
            companyId,
            actorId: project.userId,
          });
          const runnerId = coPkg.runnerId;
          cleanupDirs.push(coPkg.tmpDir);

          // Host A (enrolled WSS company host) vs Host B (`executionHostId`, Darwin native Seatbelt host with project grant ONLY)
          const { pool, databaseUrl } = poolConnectionFromDb(db);
          const webOrigin = "https://maister.example.test";
          vi.stubEnv("AUTH_URL", webOrigin);
          vi.stubEnv("MAISTER_API_BASE_URL", webOrigin);
          const pairA = await startRemoteOperationalHostPair({
            db,
            pool,
            databaseUrl,
            actorId: project.userId,
            mode: "wss",
            webOrigin,
            ownerSlots: 4,
            env: {
              MAISTER_API_BASE_URL: webOrigin,
              MAISTER_MCP_FACADE_COMMAND: process.execPath,
              MAISTER_MCP_FACADE_ARGS: "--version",
            },
          });
          pairs.push(pairA);

          // 1a. Refuses project-only grant (enrolled outbound host has executionHostProjectGrants only, no company grant;
          //     Darwin native Seatbelt host B also has no company grant)
          expect(
            await isHostGrantedToCompany(db, companyId, executionHostId),
          ).toBe(false);
          const enrolled = await seedEnrolledOutboundHost(
            db,
            project.userId,
            null,
            "stale-ack",
          );
          const [projectRow] = await db
            .select()
            .from(projects)
            .where(eq(projects.id, project.projectId));
          const source = projectSource(projectRow!);
          await db.insert(executionHostProjectGrants).values({
            hostId: enrolled.hostId,
            projectId: project.projectId,
            revision: 1n,
            approvedByUserId: project.userId,
            repositoryId: source.repositoryId,
            sourceRevision: source.sourceRevision,
            bindingDigest: projectBindingDigest(projectRow!, enrolled.hostId, null),
            bindingAckGeneration: null,
            bindingAckAction: null,
            appliedAt: new Date(),
          });
          expect(
            await selectCompanyExecutionHost(db, {
              companyId,
              placement: { kind: "pinned", executionHostId: enrolled.hostId },
              runnerIds: [runnerId],
            }),
          ).toMatchObject({
            ok: false,
            reason: "company_host_grant_required",
          });

          // 1b. Revoked company authority refused on enrolled host
          const revokedGrant = await upsertCompanyHostGrant(db, {
            hostId: enrolled.hostId,
            companyId,
            actorId: project.userId,
            expectedRevision: 0n,
          });
          await revokeCompanyHostGrant(db, {
            hostId: enrolled.hostId,
            companyId,
            actorId: project.userId,
            expectedRevision: BigInt(revokedGrant.revision),
          });
          expect(
            await selectCompanyExecutionHost(db, {
              companyId,
              placement: { kind: "pinned", executionHostId: enrolled.hostId },
              runnerIds: [runnerId],
            }),
          ).toMatchObject({
            ok: false,
            reason: "company_host_grant_required",
          });

          // 1c. Grant + ACK + readiness on Host A, then verify stale delivery ACK is refused
          await grantAndBindCompanyHost(db, pairA, {
            companyId,
            actorId: project.userId,
            runnerIds: [runnerId],
          });
          const [grantOnA] = await db
            .select()
            .from(executionHostCompanyGrants)
            .where(eq(executionHostCompanyGrants.hostId, pairA.hostId));
          const liveLease = await readActiveDeliveryLease(db, pairA.hostId);
          expect(liveLease).toBeTruthy();
          const staleDigest = createHash("sha256")
            .update("stale-digest")
            .digest("hex");
          await expect(
            acknowledgeCompanyBinding(
              db,
              liveLease!,
              {
                operation: "applyCompanyBinding",
                arguments: [
                  companyId,
                  Number(grantOnA!.revision),
                ],
              },
              {
                status: 200,
                body: {
                  applied: true,
                  revision: Number(grantOnA!.revision),
                  action: "install",
                  digest: staleDigest,
                },
              },
            ),
          ).rejects.toMatchObject({
            code: "PRECONDITION",
            details: { reason: "company_binding_required" },
          });
          await expect(
            requireAppliedCompanyBinding(db, pairA.hostId, companyId),
          ).resolves.toMatchObject({ companyId });
          const hostsA = createExecutionHosts({ db, transport: pairA.transport });
          const triagerAssign = await coPkg.createAssignment();
          const triagerRun = await reserveCompanyAgentRun(
            db,
            project.userId,
            {
              companyId,
              assignmentId: triagerAssign.assignmentId,
              assignmentRevision: 1,
              inputRevision: 1,
              bindingId: coPkg.bindingId,
              bindingRevision: 1,
              triggerSource: "manual",
            },
            hostsA,
          );
          const [triagerAssignRow] = await db
            .select({ executionHostId: executionAssignments.executionHostId })
            .from(executionAssignments)
            .where(eq(executionAssignments.runId, triagerRun.runId));
          expect(triagerAssignRow?.executionHostId).toBe(pairA.hostId);
          const [triagerRunRow] = await db
            .select({
              isolationCaptureVersion: runs.isolationCaptureVersion,
              isolationDecisions: runs.isolationDecisions,
            })
            .from(runs)
            .where(eq(runs.id, triagerRun.runId));
          expect(triagerRunRow?.isolationCaptureVersion).toBe(1);
          expect(triagerRunRow?.isolationDecisions?.slots[0]).toMatchObject({
            required: false,
            policy: { workspace: "none", network: "none", hardLimits: [] },
          });

          // 2. Downstream Flow emitted onto Darwin native Host B with project authority (NO company grant on B)
          const placement = { kind: "pinned", executionHostId } as const;
          const query = new URLSearchParams({
            taskId: project.taskId,
            ...project.selection,
            placement: placement.kind,
            executionHostId,
          });
          const optRes = await getTaskLaunchOptionsRoute(
            new Request(`http://localhost/api/task-launch-intents/options?${query}`, {
              headers: {
                Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json`,
              },
            }),
          );
          expect(optRes.status).toBe(200);
          const optionsSnap = (await optRes.json()) as {
            taskRevision: string;
            settingsToken: string;
          };

          const intentRes = await createTaskLaunchIntentRoute(
            new Request(`${webOrigin}/api/task-launch-intents`, {
              method: "POST",
              headers: {
                Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
                "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
                Origin: webOrigin,
                "Idempotency-Key": randomUUID(),
              },
              body: JSON.stringify({
                taskId: project.taskId,
                ...project.selection,
                placement,
                expectedTaskRevision: optionsSnap.taskRevision,
                expectedSettingsToken: optionsSnap.settingsToken,
              }),
            }),
          );
          expect(intentRes.status).toBe(202);
          const { requestId } = (await intentRes.json()) as { requestId: string };
          await reconcilePendingTaskLaunchSources(db);
          const dispatched = await dispatchTaskLaunchIntent(db, requestId);
          expect(dispatched).toMatchObject({ state: "run_bound" });

          const [intentRow] = await db
            .select()
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, requestId));
          const flowRunId = intentRow!.runId!;

          // Drive native Host B until workspace exists and run reaches Review/Done
          let flowCheckout = "";
          await vi.waitUntil(
            async () => {
              const [ws] = await db
                .select()
                .from(workspaces)
                .where(eq(workspaces.runId, flowRunId));
              if (ws?.executionWorkspaceId) {
                flowCheckout = host.checkoutPath(ws.executionWorkspaceId);
              }
              const [run] = await db
                .select({ status: runs.status })
                .from(runs)
                .where(eq(runs.id, flowRunId));
              if (
                flowCheckout &&
                (run?.status === "Done" || run?.status === "Review")
              ) {
                return true;
              }
              await dispatchTaskLaunchIntent(db, requestId);
              return false;
            },
            { timeout: 30_000, interval: 150 },
          );
          expect(
            await isHostGrantedToCompany(db, companyId, executionHostId),
          ).toBe(false);
          // 4a. Create sibling checkout on Host B before targeted disposal, then settle & dispose Triager run
          const siblingCheckout = join(root, "sibling-checkout");
          await git(
            project.repo,
            "worktree",
            "add",
            "-b",
            "t36-sibling",
            siblingCheckout,
            "HEAD",
          );
          expect((await lstat(siblingCheckout)).isDirectory()).toBe(true);

          await db.transaction((tx) =>
            settlePendingOperationalFailureInTx(tx, {
              runId: triagerRun.runId,
              status: "Failed",
              reason: "t36_triager_cleanup",
            }),
          );
          // Drain Triager events around disposal so pairA settles cleanly before Host B's retirement check
          const stopTriagerPump = new AbortController();
          const triagerPump = (async () => {
            while (!stopTriagerPump.signal.aborted) {
              await pairA.drainEvents(triagerRun.runId).catch(() => {});
              await new Promise((r) => setTimeout(r, 40));
            }
          })();
          let disposed: Awaited<ReturnType<typeof disposeOperationalRun>>;
          try {
            disposed = await disposeOperationalRun(triagerRun.runId, {
              db,
              hosts: hostsA,
              transport: pairA.transport,
            });
          } finally {
            stopTriagerPump.abort();
            await triagerPump;
          }
          expect(["released", "skipped"]).toContain(disposed);
          const [triagerRunAfter] = await db
            .select({ status: runs.status })
            .from(runs)
            .where(eq(runs.id, triagerRun.runId));
          expect(triagerRunAfter?.status).toBe("Failed");
          await db
            .update(executionCommands)
            .set({
              state: "failed",
              completedAt: new Date(),
              lastError: { reason: "t36_triager_disposed" },
            })
            .where(
              and(
                eq(executionCommands.runId, triagerRun.runId),
                inArray(executionCommands.state, [
                  "queued",
                  "delivering",
                  "accepted",
                ]),
              ),
            );
          await verifyNativeRetirement(db, host, flowRunId);

          // Verify GET /api/runs/{flowRunId}/isolation reports verified Darwin Seatbelt isolation
          const flowIsoRes = await getRunIsolationRoute(
            new Request(`http://localhost/api/runs/${flowRunId}/isolation`),
            { params: Promise.resolve({ runId: flowRunId }) },
          );
          expect(flowIsoRes.status).toBe(200);
          expect(await flowIsoRes.json()).toMatchObject({
            isolation: {
              version: 1,
              slots: [
                {
                  class: "isolated",
                  os: "darwin",
                  workspace: "worktree",
                  status: "verified",
                  retirement: "verified",
                  limitingLayer: null,
                  action: null,
                },
              ],
            },
          });

          // 3. Space source permission enforcement (allow readRepoFiles member, refuse viewer lacking readRepoFiles)
          const viewerId = randomUUID();
          await db.insert(users).values({
            id: viewerId,
            email: `viewer-${viewerId.slice(0, 8)}@example.test`,
            name: "Viewer User",
            role: "member",
            accountStatus: "active",
            mustChangePassword: false,
          });
          await db.insert(projectMembers).values({
            projectId: project.projectId,
            userId: viewerId,
            role: "viewer",
          });

          const spaceId = randomUUID();
          await db.insert(spaces).values({
            id: spaceId,
            slug: `space-t36-${spaceId.slice(0, 8)}`,
            name: "T36 Cross-Owner Space",
            createdByUserId: project.userId,
          });
          await db.insert(spaceMembers).values([
            { spaceId, userId: project.userId, role: "owner" },
            { spaceId, userId: viewerId, role: "reader" },
          ]);
          await db.insert(spaceProjects).values({
            spaceId,
            projectId: project.projectId,
            addedByUserId: project.userId,
            addedInGeneration: 1,
          });

          const discussionId = randomUUID();
          await db.insert(spaceDiscussions).values({
            id: discussionId,
            scopeKind: "space",
            spaceId,
            projectId: null,
            ownerUserId: null,
            title: "T36 Source Access",
            status: "open",
            scopeGeneration: 1,
            contextEpoch: 1,
            lastEventSeq: 0n,
            revision: 1,
            createdByUserId: project.userId,
          });

          async function seedRunningTurnFor(actorId: string) {
            const msgId = randomUUID();
            const turnId = randomUUID();
            await db.insert(spaceDiscussionMessages).values({
              id: msgId,
              discussionId,
              seq: actorId === project.userId ? 1n : 2n,
              role: "user",
              authorUserId: actorId,
              scopeGeneration: 1,
              contextEpoch: 1,
              body: "Inspect repo",
              visibilityRefs: [],
              restrictedOnBind: false,
            });
            await db.insert(spaceDiscussionTurns).values({
              id: turnId,
              discussionId,
              triggerMessageId: msgId,
              attemptSeq: 1,
              requestedByUserId: actorId,
              status: "running",
              startedAt: new Date(),
              scopeGeneration: 1,
              contextEpoch: 1,
              selectedProjectIds: [project.projectId],
            });
            const issued = await db.transaction((tx) =>
              issueSpaceLibrarianTurnToken(tx, {
                turnId,
                discussionId,
                ownerUserId: actorId,
                expiresAt: new Date(Date.now() + 60_000),
              }),
            );
            return { turnId, tokenId: issued.tokenId, userId: actorId };
          }

          const ownerReader = await seedRunningTurnFor(project.userId);

          const tree = await listSpaceRepositoryTree(db, ownerReader, {
            projectId: project.projectId,
            path: "",
            cursor: 0,
          });
          expect(tree.entries.length).toBeGreaterThan(0);
          const fileRead = await readSpaceRepositoryFile(db, ownerReader, {
            projectId: project.projectId,
            path: host.offlineEditPath,
          });
          expect(fileRead.content).toContain("original");
          expect(
            await db.transaction((tx) =>
              evaluateSpaceReferenceAccess(
                tx,
                { id: project.userId, role: "admin" },
                {
                  refKind: "discussion",
                  projectId: project.projectId,
                  targetId: flowRunId,
                  targetRevision: null,
                },
              ),
            ),
          ).toBe(true);

          await db
            .update(spaceDiscussionTurns)
            .set({ status: "completed", finishedAt: new Date() })
            .where(eq(spaceDiscussionTurns.id, ownerReader.turnId));

          const viewerReader = await seedRunningTurnFor(viewerId);

          await expect(
            listSpaceRepositoryTree(db, viewerReader, {
              projectId: project.projectId,
              path: "",
              cursor: 0,
            }),
          ).rejects.toMatchObject({ code: "PRECONDITION" });
          await expect(
            readSpaceRepositoryFile(db, viewerReader, {
              projectId: project.projectId,
              path: host.offlineEditPath,
            }),
          ).rejects.toMatchObject({ code: "PRECONDITION" });
          await db
            .update(spaceDiscussionTurns)
            .set({ status: "completed", finishedAt: new Date() })
            .where(eq(spaceDiscussionTurns.id, viewerReader.turnId));
          expect(
            await db.transaction((tx) =>
              evaluateSpaceReferenceAccess(
                tx,
                { id: viewerId, role: "member" },
                {
                  refKind: "discussion",
                  projectId: project.projectId,
                  targetId: flowRunId,
                  targetRevision: null,
                },
              ),
            ),
          ).toBe(false);

          // 4b. Targeted disposal removes Flow checkout while leaving sibling checkout untouched
          const archRes = await archiveRunRoute(
            new Request(`http://localhost/api/runs/${flowRunId}/archive`, {
              method: "POST",
            }),
            { params: Promise.resolve({ runId: flowRunId }) },
          );
          expect(archRes.status).toBe(200);
          await expect(lstat(flowCheckout)).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect((await lstat(siblingCheckout)).isDirectory()).toBe(true);
        },
      );
    } finally {
      sessionState.db = null;
      sessionState.userId = "";
      setDefaultTransportForTests(null);
      while (pairs.length > 0) {
        await pairs.pop()!.close().catch(() => {});
      }
      for (const dir of cleanupDirs) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  },
  180_000,
);
