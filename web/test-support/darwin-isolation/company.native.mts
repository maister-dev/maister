import type { Pool } from "pg";
import type { Db } from "@/lib/execution-host/db";
import type { RemoteOperationalHostPair } from "@/test-support/remote-operational";

import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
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
import { reserveCompanyFlowRun } from "@/lib/agents/company-flow-launch";
import { startAgentSession } from "@/lib/agents/launch";
import { settlePendingOperationalFailureInTx } from "@/lib/agents/operational-remote-launch";
import {
  acceptAgentRetry,
  getAgentRetryOptions,
} from "@/lib/agents/retry";
import { issueCompanyAgentRunToken } from "@/lib/agents/tokens";
import { companyAgentWorkdirPath } from "@/lib/agents/workspace-paths";
import {
  companies,
  companyGrants,
  executionAssignments,
  executionCommands,
  executionHostCompanyGrants,
  executionHostInstances,
  executionHostProjectGrants,
  executionHosts,
  executionIsolationBindings,
  platformAcpRunners,
  platformRuntimeSettings,
  projectMembers,
  projects,
  runSessionIncarnations,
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
  createKnowledgeProposal,
  reviewKnowledgeProposal,
} from "@/lib/brain/knowledge-proposals";
import { captureKnowledgeSource } from "@/lib/brain/knowledge-source-capture";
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
import {
  offerPersonalHostToCompany,
  withdrawPersonalHostCompanyOffer,
} from "@/lib/execution-host/company-offers";
import { selectCompanyExecutionHost } from "@/lib/execution-host/company-placement";
import {
  issueEnrollmentChallenge,
  redeemInvitation,
} from "@/lib/execution-host/enrollment/redemption";
import { issueInvitation } from "@/lib/execution-host/enrollment/invitations";
import { ensureLocalExecutionHost } from "@/lib/execution-host/registrar";
import {
  bindingDigest as projectBindingDigest,
  projectSource,
} from "@/lib/execution-host/project-bindings";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import {
  captureCompanyAgentIsolation,
  preflightCompanyAgentIsolation,
} from "@/lib/execution-isolation/company-agent-admission";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { promoteNextPending } from "@/lib/scheduler";
import { createOrActivateAssignmentQuestion } from "@/lib/services/assignment-question";
import { pinStructuredAskAuthorMedia } from "@/lib/services/structured-ask-media";
import {
  readStructuredAskUpload,
  reserveStructuredAskUpload,
  uploadStructuredAskMedia,
} from "@/lib/services/structured-ask-uploads";
import { evaluateSpaceReferenceAccess } from "@/lib/spaces/access";
import {
  listSpaceRepositoryTree,
  readSpaceRepositoryFile,
} from "@/lib/spaces/repository-sources";
import { issueSpaceLibrarianTurnToken } from "@/lib/spaces/turn-authority";
import { reserveCompanyManualAssignment } from "@/lib/specialist-assignments/company-manual-intake";
import {
  assertCompanyStandTargetsRoutable,
  resolveStandTargetTransport,
  saveStandTarget,
} from "@/lib/stand-operations/target-registry";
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
  declareCurrentTestDatabaseWriter,
  startMainAndBrainPostgresTestDb,
} from "@/test-support/pg-container";
import {
  driveCompanyWorkspaceToReady,
  grantAndBindCompanyHost,
  seedCompanySpecialistPackage,
  withCompanyEventDrain,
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

it(
  "T36 company specialist emptyDirectory under protected settings, personal host offer, scoped answer media, Intake retry, stand-connector boundary, and Run isolation projection",
  async () => {
    const database = await startMainAndBrainPostgresTestDb({
      databaseName: "darwin_company_specialist_t36",
    });
    const db = database.db as unknown as Db;
    const pairs: RemoteOperationalHostPair[] = [];
    const cleanupDirs: string[] = [];
    try {
      await declareCurrentTestDatabaseWriter(database);
      resetResolverForTests();
      sessionState.db = db;
      const webOrigin = "https://maister.example.test";
      vi.stubEnv("AUTH_URL", webOrigin);
      vi.stubEnv("MAISTER_API_BASE_URL", webOrigin);

      // Initialize singleton in prepare so we can capture a legacy company Flow before switching to active
      await db
        .insert(platformRuntimeSettings)
        .values({ id: "singleton" })
        .onConflictDoNothing();

      const adminId = randomUUID();
      const personalOwnerId = randomUUID();
      const outsiderId = randomUUID();
      await db.insert(users).values([
        {
          id: adminId,
          email: `co-admin-${adminId.slice(0, 8)}@example.test`,
          name: "Company Admin",
          role: "admin",
          accountStatus: "active",
          mustChangePassword: false,
        },
        {
          id: personalOwnerId,
          email: `personal-${personalOwnerId.slice(0, 8)}@example.test`,
          name: "Personal Host Owner",
          role: "member",
          accountStatus: "active",
          mustChangePassword: false,
        },
        {
          id: outsiderId,
          email: `outsider-${outsiderId.slice(0, 8)}@example.test`,
          name: "Foreign Outsider",
          role: "member",
          accountStatus: "active",
          mustChangePassword: false,
        },
      ]);

      const { companyId } = await seedCompanyTriagerWorkspace(
        db,
        adminId,
      );
      await db.insert(companyGrants).values({
        id: randomUUID(),
        companyId,
        principalType: "user",
        principalId: personalOwnerId,
        action: "knowledge:read",
        createdBy: adminId,
      });
      const coPkg = await seedCompanySpecialistPackage({
        db,
        companyId,
        actorId: adminId,
        includeFlow: true,
      });
      const runnerId = coPkg.runnerId;
      cleanupDirs.push(coPkg.tmpDir);

      // 1. Personal host owner offer + withdrawal lifecycle
      const personalHost = await seedEnrolledOutboundHost(
        db,
        adminId,
        personalOwnerId,
        "personal",
      );
      await expect(
        offerPersonalHostToCompany(db, {
          hostId: personalHost.hostId,
          companyId,
          actorId: outsiderId,
          expectedRevision: 0n,
        }),
      ).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "host_owner_required" },
      });

      const offered = await offerPersonalHostToCompany(db, {
        hostId: personalHost.hostId,
        companyId,
        actorId: personalOwnerId,
        expectedRevision: 0n,
      });
      expect(offered.revision).toBe(1);
      await upsertCompanyHostGrant(db, {
        hostId: personalHost.hostId,
        companyId,
        actorId: adminId,
        expectedRevision: 0n,
      });
      expect(
        await isHostGrantedToCompany(db, companyId, personalHost.hostId),
      ).toBe(true);
      await withdrawPersonalHostCompanyOffer(db, {
        hostId: personalHost.hostId,
        companyId,
        actorId: personalOwnerId,
        expectedRevision: BigInt(offered.revision),
      });
      expect(
        await isHostGrantedToCompany(db, companyId, personalHost.hostId),
      ).toBe(false);

      // 2. Separate local_direct stand connector (Host A) + company specialist host (Host B)
      const standPair = await startRemoteOperationalHostPair({
        db,
        pool: database.pool,
        databaseUrl: database.databaseUrl,
        actorId: adminId,
        mode: "direct",
        ownerSlots: 2,
      });
      pairs.push(standPair);
      vi.stubEnv("MAISTER_SUPERVISOR_URL", standPair.supervisor.url);

      // Ensure local_direct stand connector routes stand operations without exposing egress on sandbox isolation
      const localHost = await ensureLocalExecutionHost();
      expect(localHost.host?.id).toBe(standPair.hostId);
      const companyOwner = { kind: "company" as const, companyId };
      const adminPrincipal = { kind: "user" as const, userId: adminId };
      const runbookSource = await captureKnowledgeSource(db as never, adminPrincipal, {
        owner: companyOwner,
        title: "T36 stand runbook",
        content: "Inspect maister-t36.service via stand connector.",
        idempotencyKey: `t36-rb-src-${randomUUID().slice(0, 12)}`,
      });
      const runbookProposal = await createKnowledgeProposal(db as never, {
        owner: companyOwner,
        principal: adminPrincipal,
        kind: "knowledge_add",
        idempotencyKey: `t36-rb-prop-${randomUUID().slice(0, 12)}`,
        draft: {
          title: "T36 stand runbook",
          kind: "procedure",
          assertion: "Inspect maister-t36.service via stand connector.",
          basis: "observed",
          evidence: [
            {
              relation: "supports",
              reference: {
                kind: "witness",
                id: runbookSource.witness.id,
                sha256: runbookSource.witness.sha256!,
                version: runbookSource.witness.sourceVersion!,
              },
            },
          ],
          missingEvidence: [],
          limitations: [],
        },
      });
      const acceptedRunbook = await reviewKnowledgeProposal(db as never, {
        principal: adminPrincipal,
        proposalId: runbookProposal.id,
        expectedRevision: 1,
        decision: "accept",
        reason: "Approve T36 stand runbook",
        idempotencyKey: `t36-rb-acc-${randomUUID().slice(0, 12)}`,
      });
      const standTarget = await saveStandTarget(
        db,
        adminId,
        `stand-t36-${randomUUID().slice(0, 8)}`,
        {
          owner: companyOwner,
          incarnationId: randomUUID(),
          endpoint: "https://stand.internal:8443",
          serverIdentity: "stand.internal",
          caEnv: "env:STAND_CA",
          certificateEnv: "env:STAND_CERT",
          keyEnv: "env:STAND_KEY",
          platformCredentialEnv: "env:STAND_PLAT",
          helperCredentialEnv: "env:STAND_HELPER",
          helperCertificateSha256: "2".repeat(64),
          enabled: true,
          components: [
            {
              id: `comp-${randomUUID().slice(0, 8)}`,
              serviceManager: "systemd",
              scope: "system",
              user: null,
              unit: "maister-t36.service",
              actions: ["inspect", "logs", "restart", "verify"],
              runbook: {
                recordId: acceptedRunbook.acceptedRecordId!,
                revision: acceptedRunbook.acceptedRecordRevision!,
                witnessId: runbookSource.witness.id,
              },
              healthProbe: {
                kind: "systemd",
                expectedState: "active",
              },
            },
          ],
        },
      );
      const standTargetId = standTarget.target.id;
      const resolvedStand = await resolveStandTargetTransport(
        db,
        standTargetId,
      );
      expect(resolvedStand.host?.kind).toBe("local_direct");
      expect(resolvedStand.host?.id).toBe(localHost.host?.id);
      await expect(
        assertCompanyStandTargetsRoutable(db, companyId, [standTargetId]),
      ).resolves.toBeUndefined();

      const pair = await startRemoteOperationalHostPair({
        db,
        pool: database.pool,
        databaseUrl: database.databaseUrl,
        actorId: adminId,
        mode: "wss",
        webOrigin,
        ownerSlots: 4,
        env: {
          MAISTER_API_BASE_URL: webOrigin,
          MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
        },
      });
      pairs.push(pair);
      setDefaultTransportForTests(pair.transport);
      await grantAndBindCompanyHost(db, pair, {
        companyId,
        actorId: adminId,
        runnerIds: [runnerId],
      });

      const hosts = createExecutionHosts({ db, transport: pair.transport });

      // Reserve a company coordinator Flow under prepare, verify its isolation projection, then activate protected admission
      const flowAssign = await coPkg.createFlowAssignment!();
      const flowReserved = await reserveCompanyFlowRun(
        db,
        adminId,
        {
          companyId,
          assignmentId: flowAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.flowSpecialistBindingId!,
          bindingRevision: 1,
          coordinatorBindingId: coPkg.flowBindingId!,
          coordinatorBindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );
      const flowRunId = flowReserved.runId;

      await db
        .update(platformRuntimeSettings)
        .set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.id, "singleton"));

      // Under active protected settings, uncaptured company Flow launch refuses cleanly;
      // standalone emptyDirectory company specialist admission succeeds with optional capture!
      const blockedFlowAssign = await coPkg.createFlowAssignment!();
      await expect(
        reserveCompanyFlowRun(
          db,
          adminId,
          {
            companyId,
            assignmentId: blockedFlowAssign.assignmentId,
            assignmentRevision: 1,
            inputRevision: 1,
            bindingId: coPkg.flowSpecialistBindingId!,
            bindingRevision: 1,
            coordinatorBindingId: coPkg.flowBindingId!,
            coordinatorBindingRevision: 1,
            triggerSource: "manual",
          },
          hosts,
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });

      // Launch emptyDirectory company specialist under active protected settings
      const specIntake = await reserveCompanyManualAssignment(
        db,
        adminId,
        {
          owner: { kind: "company", companyId },
          specialistBindingId: coPkg.bindingId,
          objective: "T36 emptyDirectory specialist",
          expectedOutcome: "Valid operational_v1",
          input: "Inspect stand logs",
          targetIds: [standTargetId],
          inputRefs: [],
          constraints: [],
          verification: [],
          idempotencyKey: `t36-spec-${randomUUID().slice(0, 8)}`,
        },
        hosts,
      );
      const specRunId = specIntake.assignment.runIds[0]!;
      const [specWs] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, specRunId));
      expect(specWs).toMatchObject({
        ownershipKind: "host_owned",
        executionHostId: pair.hostId,
        worktreePath: null,
      });
      await expect(
        lstat(companyAgentWorkdirPath(companyId, specRunId)),
      ).rejects.toMatchObject({ code: "ENOENT" });

      const [specRunRow] = await db
        .select({
          isolationCaptureVersion: runs.isolationCaptureVersion,
          isolationDecisions: runs.isolationDecisions,
        })
        .from(runs)
        .where(eq(runs.id, specRunId));
      expect(specRunRow?.isolationCaptureVersion).toBe(1);
      expect(specRunRow?.isolationDecisions?.slots[0]).toMatchObject({
        required: false,
        policy: {
          workspace: "none",
          network: "none",
          hardLimits: [],
        },
      });
      expect(JSON.stringify(specRunRow?.isolationDecisions)).not.toContain(
        "stand.internal",
      );

      // Authorized company member sees isolation snapshot for both company specialist & Flow; foreign outsider receives 404
      sessionState.userId = adminId;
      const specIsoOk = await getRunIsolationRoute(
        new Request(`http://localhost/api/runs/${specRunId}/isolation`),
        { params: Promise.resolve({ runId: specRunId }) },
      );
      expect(specIsoOk.status).toBe(200);
      expect(await specIsoOk.json()).toMatchObject({
        isolation: {
          version: 1,
          slots: [
            {
              class: "legacy",
              status: "unverified",
              retirement: "unknown",
            },
          ],
        },
      });
      const flowIsoOk = await getRunIsolationRoute(
        new Request(`http://localhost/api/runs/${flowRunId}/isolation`),
        { params: Promise.resolve({ runId: flowRunId }) },
      );
      expect(flowIsoOk.status).toBe(200);
      expect(await flowIsoOk.json()).toMatchObject({
        isolation: {
          version: 1,
          slots: expect.any(Array),
        },
      });

      sessionState.userId = outsiderId;
      for (const runId of [specRunId, flowRunId]) {
        const deniedRes = await getRunIsolationRoute(
          new Request(`http://localhost/api/runs/${runId}/isolation`),
          { params: Promise.resolve({ runId }) },
        );
        expect(deniedRes.status).toBe(404);
      }
      sessionState.userId = adminId;

      // 3. Scoped Structured Ask v2 answer media visibility & foreign-owner refusal (using clean direct company host transport)
      await pair.close().catch(() => {});
      await revokeCompanyHostGrant(db, {
        hostId: pair.hostId,
        companyId,
        actorId: adminId,
        expectedRevision: 1n,
      }).catch(() => {});
      resetResolverForTests();
      const directCompanyRoot = dirname(
        dirname(companyAgentWorkdirPath(companyId, "probe")),
      );
      await mkdir(directCompanyRoot, { recursive: true });
      const directPair = await startRemoteOperationalHostPair({
        db,
        pool: database.pool,
        databaseUrl: database.databaseUrl,
        actorId: adminId,
        mode: "direct",
        webOrigin,
        ownerSlots: 4,
        env: {
          MAISTER_API_BASE_URL: webOrigin,
          MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-5",
          MAISTER_WORKSPACE_ROOTS: directCompanyRoot,
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
        },
      });
      pairs.push(directPair);
      setDefaultTransportForTests(directPair.transport);
      await grantAndBindCompanyHost(db, directPair, {
        companyId,
        actorId: adminId,
        runnerIds: [runnerId],
      });
      const directHosts = createExecutionHosts({
        db,
        transport: directPair.transport,
      });

      const mediaIntake = await reserveCompanyManualAssignment(
        db,
        adminId,
        {
          owner: { kind: "company", companyId },
          specialistBindingId: coPkg.bindingId,
          objective: "T36 emptyDirectory media probe",
          expectedOutcome: "Valid operational_v1",
          input: "Collect diagnostic upload",
          targetIds: [standTargetId],
          inputRefs: [],
          constraints: [],
          verification: [],
          idempotencyKey: `t36-media-${randomUUID().slice(0, 8)}`,
        },
        directHosts,
      );
      const mediaRunId = mediaIntake.assignment.runIds[0]!;

      vi.stubEnv("MAISTER_R3_SPECIALIST_FILE_QUESTIONS", "1");
      await db
        .update(runs)
        .set({ status: "NeedsInputIdle" })
        .where(
          and(
            ne(runs.id, mediaRunId),
            sql`${runs.status} IN ('Pending', 'Running')`,
          ),
        );
      const promoted = await promoteNextPending({
        db: db as never,
        pool: "agent",
        startAgentRun: async () => {},
      });
      expect(promoted.promotedRunId).toBe(mediaRunId);
      const [promotedSpecRow] = await db
        .select({ executionAssignmentId: runs.executionAssignmentId })
        .from(runs)
        .where(eq(runs.id, mediaRunId));
      expect(promotedSpecRow?.executionAssignmentId).toBeTruthy();

      const stopMediaPump = new AbortController();
      const mediaPump = (async () => {
        while (!stopMediaPump.signal.aborted) {
          await directPair.drainEvents(mediaRunId).catch(() => {});
          await new Promise((r) => setTimeout(r, 40));
        }
      })();
      const mediaSessionPromise = startAgentSession(mediaRunId, {
        db: db as never,
        assignmentId: promotedSpecRow!.executionAssignmentId!,
        executionHosts: directHosts,
      });
      let questionId: string;
      try {
        let activePromptReady = false;
        for (let i = 0; i < 100; i++) {
          const [inc] = await db
            .select()
            .from(runSessionIncarnations)
            .where(eq(runSessionIncarnations.runId, mediaRunId));
          const [cmd] = await db
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, mediaRunId),
                eq(executionCommands.kind, "session.prompt"),
              ),
            );
          if (inc?.acpSessionId && cmd) {
            activePromptReady = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(activePromptReady).toBe(true);

        const specToken = await issueCompanyAgentRunToken({
          db: db as never,
          runId: mediaRunId,
        });
        const v2Question = await createOrActivateAssignmentQuestion(
          db as never,
          { kind: "token", tokenId: specToken.tokenId },
          mediaIntake.assignment.id,
          {
            idempotencyKey: `t36-ask-${randomUUID().slice(0, 8)}`,
            expectedRevision: 3,
            inputRevision: 1,
            question: "Attach diagnostic file",
            schema: {
              kind: "structured_ask",
              version: 2,
              sections: [
                {
                  title: "Diagnostics",
                  questions: [
                    {
                      id: "evidence",
                      type: "file",
                      label: "Diagnostic log",
                      required: false,
                    },
                  ],
                },
              ],
            },
          },
          { executionHosts: directHosts },
        );
        questionId = v2Question.hitlRequestId;
        expect(v2Question.activationState).toBe("active");
        await Promise.race([
          mediaSessionPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 10_000)),
        ]);
      } finally {
        stopMediaPump.abort();
        await mediaPump;
      }

      const fileBytes = Buffer.from("t36-diag-ok\n");
      const fileSha256 = createHash("sha256").update(fileBytes).digest("hex");
      const uploadDecl = {
        intentKey: `t36-upload-${randomUUID().slice(0, 8)}`,
        expectedDraftVersion: 0,
        name: "diag.txt",
        byteSize: fileBytes.byteLength,
        sha256: fileSha256,
        declaredMediaType: "text/plain",
      };
      const reservedUpload = await reserveStructuredAskUpload(
        db,
        { runId: mediaRunId, requestId: questionId, fieldId: "evidence", userId: adminId },
        uploadDecl,
      );
      expect(reservedUpload.receipt.state).toBe("reserved");
      await withCompanyEventDrain(directPair, mediaRunId, () =>
        uploadStructuredAskMedia(
          db as never,
          { runId: mediaRunId, requestId: questionId, fieldId: "evidence", userId: adminId },
          reservedUpload.receipt.uploadId!,
          new Request("https://maister.example.test/upload", {
            method: "PUT",
            headers: {
              "content-type": "application/octet-stream",
              "content-digest": `sha-256=:${Buffer.from(fileSha256, "hex").toString("base64")}:`,
            },
            body: new Uint8Array(fileBytes),
          }),
          directHosts,
        ),
      );

      const visibleDraft = await readStructuredAskUpload(db, {
        runId: mediaRunId,
        requestId: questionId,
        fieldId: "evidence",
        userId: adminId,
      });
      expect(visibleDraft.uploadId).toBe(reservedUpload.receipt.uploadId);

      // Foreign owner refused on read, reserve, upload, and cross-run author media pinning
      await expect(
        readStructuredAskUpload(db, {
          runId: mediaRunId,
          requestId: questionId,
          fieldId: "evidence",
          userId: outsiderId,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        reserveStructuredAskUpload(
          db,
          { runId: mediaRunId, requestId: questionId, fieldId: "evidence", userId: outsiderId },
          uploadDecl,
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        uploadStructuredAskMedia(
          db,
          { runId: mediaRunId, requestId: questionId, fieldId: "evidence", userId: outsiderId },
          reservedUpload.receipt.uploadId!,
          new Request("http://localhost/upload", {
            method: "PUT",
            body: fileBytes,
          }),
          directHosts,
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        pinStructuredAskAuthorMedia(db, flowRunId, questionId, {
          kind: "structured_ask",
          version: 2,
          sections: [
            {
              title: "Author refs",
              questions: [
                {
                  id: "q1",
                  type: "boolean",
                  label: "Proceed?",
                  required: true,
                  attachments: [
                    { kind: "run_attachment", attachmentId: randomUUID() },
                  ],
                },
              ],
            },
          ],
        } as never),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "author_material_unavailable" },
      });

      // 4. Intake retry under active isolation settings + hardLimits guard
      const retrySpecIntake = await reserveCompanyManualAssignment(
        db,
        adminId,
        {
          owner: { kind: "company", companyId },
          specialistBindingId: coPkg.bindingId,
          objective: "T36 emptyDirectory specialist retry probe",
          expectedOutcome: "Valid operational_v1",
          input: "Inspect stand logs after retry",
          targetIds: [standTargetId],
          inputRefs: [],
          constraints: [],
          verification: [],
          idempotencyKey: `t36-retry-spec-${randomUUID().slice(0, 8)}`,
        },
        directHosts,
      );
      const retryProbeRunId = retrySpecIntake.assignment.runIds[0]!;
      await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx, {
          runId: retryProbeRunId,
          status: "Failed",
          reason: "t36_retry_probe",
        }),
      );
      const retryOpts = await getAgentRetryOptions(db, retryProbeRunId, adminId);
      expect(retryOpts.eligible).toBe(true);
      const retried = await acceptAgentRetry(db, retryProbeRunId, adminId, {
        requestKey: randomUUID(),
        previewFingerprint: retryOpts.previewFingerprint,
        runnerId,
      });
      expect(retried.intentState).toBe("launched");
      const [retriedRun] = await db
        .select({
          isolationCaptureVersion: runs.isolationCaptureVersion,
          isolationDecisions: runs.isolationDecisions,
        })
        .from(runs)
        .where(eq(runs.id, retried.runId!));
      expect(retriedRun?.isolationCaptureVersion).toBe(1);
      expect(retriedRun?.isolationDecisions?.slots[0]?.required).toBe(false);

      const [currentRunnerRow] = await db
        .select({ isolationRevision: platformAcpRunners.isolationRevision })
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, runnerId));
      const nextRunnerIsolationRev = (currentRunnerRow?.isolationRevision ?? 0n) + 1n;
      await db
        .update(platformAcpRunners)
        .set({
          isolationRevision: nextRunnerIsolationRev,
          isolationPolicy: { hardLimits: ["memoryBytes"] },
        })
        .where(eq(platformAcpRunners.id, runnerId));
      await expect(
        preflightCompanyAgentIsolation(db, runnerId),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
      await expect(
        db.transaction((tx) =>
          captureCompanyAgentIsolation(tx, {
            runner: {
              id: runnerId,
              adapter: "claude",
              model: "claude-sonnet-4-5",
              isolationRevision: nextRunnerIsolationRev,
              isolationPolicy: { hardLimits: ["memoryBytes"] },
            } as never,
            snapshot: {
              schemaVersion: 1,
              owner: { kind: "company", companyId },
              assignmentRevision: 1,
              assignment: {
                id: randomUUID(),
                inputRevision: 1,
                inputSha256: "a".repeat(64),
              },
              specialistBinding: {
                id: coPkg.bindingId,
                revision: 1,
                snapshotSha256: "b".repeat(64),
              },
              authority: {
                actor: {
                  kind: "user",
                  id: adminId,
                  runId: null,
                  attemptId: null,
                },
                witness: {
                  kind: "company_grant",
                  owner: { kind: "company", companyId },
                  authorityId: randomUUID(),
                  revision: 1,
                  action: "assignments:update",
                },
              },
            },
            definition: {
              kind: "operational",
              workspace: "emptyDirectory",
              mode: "session",
              riskTier: "read_only",
            } as never,
            installationGrant: false,
          }),
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
    } finally {
      sessionState.db = null;
      sessionState.userId = "";
      vi.unstubAllEnvs();
      setDefaultTransportForTests(null);
      while (pairs.length > 0) {
        await pairs.pop()!.close().catch(() => {});
      }
      for (const dir of cleanupDirs) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      await database.stop();
    }
  },
  180_000,
);
