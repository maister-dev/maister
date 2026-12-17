// ADR-166 T3.3 — the bound client through the REAL wire (D1–D2): a real
// supervisor child with the fake ACP adapter, real git worktree adoption.

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { createHash, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as fullSchema from "@/lib/db/schema";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import {
  startProjectionWorker,
  type ProjectionWorker,
} from "@/lib/execution-host/events/projection-worker";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { ensureAdditionalExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { assertCurrentSessionBinding } from "@/lib/execution-host/session-binding";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { buildEnvelope } from "@/lib/execution-host/ledger";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { listCommandsForRun } from "@/lib/execution-host/commands";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import {
  publishRuntimeObject,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { issueNativeNodeRunToken } from "@/lib/agents/tokens";
import { authorizeProductPublisher } from "@/lib/product-workspace/artifact-publisher";
import {
  publishProductArtifact,
  readProductPublication,
  reconcileProductArtifactPublications,
} from "@/lib/product-workspace/artifact-publication";
import { verifyToken } from "@/lib/tokens/verify";
import { scratchUploadLogicalName } from "@/lib/scratch-runs/attachments";
import {
  seedProjectRow,
  seedRun,
  seedWorkspace,
} from "@/test-support/execution-host-seed";
import { addWorktree, initRepo } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
} from "@/test-support/real-supervisor";
import { seedNodePromptOwner } from "@/test-support/prompt-owner-fixture";
import { publishViaProductMcp } from "@/test-support/product-artifact-mcp";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let projectionWorker: ProjectionWorker;
let db: Db;
let sup: RealSupervisor;
let restoreUrl: () => void = () => {};
let hosts: ExecutionHosts;
let project: { id: string; slug: string; repoPath: string };

vi.mock("@/lib/db/client", async (load) => ({
  ...(await load<typeof import("@/lib/db/client")>()),
  getDb: () => db,
}));

const CREATE_PAYLOAD = {
  stepId: "s1",
  executor: { agent: "claude" as const, model: "mock" },
};

async function seedFlowRun(name: string, status = "Running") {
  const runId = await seedRun(testDatabase.db, {
    projectId: project.id,
    status,
  });
  const worktreePath = await addWorktree(
    project.repoPath,
    `${sup.runtimeRoot}/wt-${name}`,
    `maister/${name}`,
  );

  await seedWorkspace(testDatabase.db, {
    runId,
    projectId: project.id,
    worktreePath,
    parentRepoPath: project.repoPath,
  });

  return runId;
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "eh_deliverer_test",
  });
  db = testDatabase.db as unknown as Db;
  // `--hang` keeps the adapter alive after its prompt turn so cancel /
  // checkpoint / delete land on a LIVE session.
  sup = await startRealSupervisor({ fixtureArgs: ["--hang"] });
  restoreUrl = useRealSupervisorUrl(sup.url);
  resetRegistrarStateForTests();
  resetResolverForTests();
  project = await seedProjectRow(testDatabase.db, {
    repoPath: await initRepo(`${sup.runtimeRoot}/repo`),
  });
  hosts = createExecutionHosts({ db });
  projectionWorker = startProjectionWorker({
    db,
    projectors: canonicalProjectors,
  });
}, 180_000);

afterAll(async () => {
  restoreUrl();
  await stopRuntimeEventConsumers();
  await projectionWorker?.stop();
  await sup?.kill();
  await testDatabase?.stop();
});

describe("bound client over the real wire", () => {
  it("AT-08: a delayed create ACK cannot replace the successor assignment's session binding", async () => {
    const runId = await seedFlowRun("late-create-ack");
    const nodeAttemptId = randomUUID();

    await db.insert(fullSchema.nodeAttempts).values({
      id: nodeAttemptId,
      runId,
      nodeId: CREATE_PAYLOAD.stepId,
      nodeType: "ai_coding",
      status: "Running",
    });
    const payload = { ...CREATE_PAYLOAD, nodeAttemptId };
    const transport = defaultTransport();
    let releaseAck: () => void = () => {};
    let announceAck: () => void = () => {};
    const ackHeld = new Promise<void>((resolve) => {
      announceAck = resolve;
    });
    const ackRelease = new Promise<void>((resolve) => {
      releaseAck = resolve;
    });
    const delayed = createExecutionHosts({
      db,
      transport: {
        ...transport,
        async createSession(envelope, options) {
          const result = await transport.createSession(envelope, options);

          announceAck();
          await ackRelease;

          return result;
        },
      },
    });
    const original = await delayed.forRun(runId, { reason: "launch" });
    const pending = original.createSession(payload);

    try {
      await Promise.race([ackHeld, pending]);
      await expect
        .poll(
          async () => {
            const [incarnation] = await db
              .select()
              .from(fullSchema.runSessionIncarnations)
              .where(eq(fullSchema.runSessionIncarnations.runId, runId));

            return incarnation?.state;
          },
          { timeout: 15_000 },
        )
        .toBe("active");
      const successorAssignment = await db.transaction((tx) =>
        mintAssignment(tx, {
          runId,
          hostId: original.host.id,
          reason: "resume",
        }),
      );
      const successor = await hosts.forAssignment(successorAssignment);
      const created = await successor.createSession(payload);

      await expect
        .poll(
          async () => {
            const [incarnation] = await db
              .select()
              .from(fullSchema.runSessionIncarnations)
              .where(
                eq(
                  fullSchema.runSessionIncarnations.hostSessionId,
                  created.sessionId,
                ),
              );

            return incarnation?.state;
          },
          { timeout: 15_000 },
        )
        .toBe("active");

      const recovery = await recoverExecutionCommands({ db, graceMs: 0 });

      expect(recovery.errors).toEqual([]);
      const beforeLiveAck = await listCommandsForRun(db, runId);

      expect(
        beforeLiveAck.find(
          (command) =>
            command.kind === "session.create" &&
            command.executionAssignmentId === original.assignment.id,
        )?.state,
      ).toBe("succeeded");
      await expect(
        db.transaction((tx) =>
          assertCurrentSessionBinding(tx, {
            runId,
            sessionName: "default",
            assignmentId: original.assignment.id,
            hostSessionId: "late-callback",
            acpSessionId: "late-acp",
          }),
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_fenced" },
      });
      await expect(
        db.transaction((tx) =>
          assertCurrentSessionBinding(tx, {
            runId,
            sessionName: "default",
            assignmentId: successorAssignment.id,
            hostSessionId: created.sessionId,
            acpSessionId: created.acpSessionId,
          }),
        ),
      ).resolves.toBeUndefined();
      releaseAck();
      await expect(pending).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "assignment_fenced" },
      });
      const [bound] = await db
        .select()
        .from(fullSchema.runSessions)
        .where(eq(fullSchema.runSessions.runId, runId));

      expect(bound).toMatchObject({
        executionAssignmentId: successorAssignment.id,
        hostSessionId: created.sessionId,
        acpSessionId: created.acpSessionId,
      });
      const [attempt] = await db
        .select()
        .from(fullSchema.nodeAttempts)
        .where(eq(fullSchema.nodeAttempts.id, nodeAttemptId));
      const [run] = await db
        .select()
        .from(fullSchema.runs)
        .where(eq(fullSchema.runs.id, runId));

      expect(attempt).toMatchObject({
        executionAssignmentId: successorAssignment.id,
        status: "Running",
      });
      expect(run).toMatchObject({
        executionAssignmentId: successorAssignment.id,
        status: "Running",
      });
      const commands = await listCommandsForRun(db, runId);
      const historical = commands.find(
        (command) =>
          command.kind === "session.create" &&
          command.executionAssignmentId === original.assignment.id,
      );

      expect(historical).toMatchObject({ state: "succeeded" });
      expect(historical?.result?.sessionId).not.toBe(created.sessionId);
      await successor.deleteSession(created.sessionId);
    } finally {
      releaseAck();
      await pending.catch(() => undefined);
    }
  });

  it("D1: create / prompt / input / cancel / checkpoint / delete through the real supervisor", async () => {
    const runId = await seedFlowRun("d1");
    const client = await hosts.forRun(runId, { reason: "launch" });

    const hostId = client.host.id;

    const created = await client.createSession(CREATE_PAYLOAD);
    const sessions = await hosts.local().listSessions();
    const [sessionRow] = (await db
      .select()
      .from(schema.runSessions)
      .where(eq(schema.runSessions.runId, runId))) as unknown as Array<{
      hostSessionId: string | null;
      acpSessionId: string | null;
    }>;

    expect(sessions.map((s) => s.sessionId)).toContain(created.sessionId);
    expect(sessionRow.hostSessionId).toBe(created.sessionId);
    expect(sessionRow.hostSessionId).toBe(
      sessions.find((s) => s.runId === runId)?.sessionId,
    );
    expect(sessionRow.acpSessionId).toBe(created.acpSessionId);

    const handle = await client.prompt(
      created.hostSessionId,
      {
        stepId: "s1",
        prompt: "hello",
      },
      {
        admitOwner: await seedNodePromptOwner(
          db,
          client,
          created.hostSessionId,
        ),
      },
    );

    expect(
      (
        await client.waitForPrompt(handle, {
          signal: AbortSignal.timeout(15_000),
        })
      ).stopReason,
    ).toBe("end_turn");

    // Input: the lifecycle fixture never asks for a permission, so the only
    // input a live session can take is the cancel of an unknown request —
    // the supervisor answers 410 → definitive HITL_TIMEOUT (one attempt).
    await expect(
      client.deliverInput(created.hostSessionId, {
        kind: "permission",
        action: "cancel",
        requestId: randomUUID(),
        reason: "test",
      }),
    ).rejects.toSatisfy(
      (err: unknown) => isMaisterError(err) && err.code === "HITL_TIMEOUT",
    );

    // The hang fixture keeps the adapter alive, so whether the host still
    // counts a live turn is its call — the ledger outcome is what is pinned.
    expect(
      typeof (await client.cancelPrompt(created.hostSessionId)).cancelled,
    ).toBe("boolean");

    const checkpoint = await client.checkpoint(created.hostSessionId);

    expect(checkpoint.sessionId).toBe(created.sessionId);
    expect(checkpoint.alreadyCheckpointed).toBe(false);

    // The checkpointed session has exited: the host either still holds its
    // record (200 → terminated) or has dropped it (404 → gone) — both are
    // successful outcomes, never failures.
    expect(["terminated", "gone"]).toContain(
      (await client.deleteSession(created.hostSessionId)).outcome,
    );

    const second = await client.createSession({
      ...CREATE_PAYLOAD,
      sessionName: "second",
    });

    const peer = await hosts.forAssignment({ id: client.assignment.id });
    const results = await Promise.all([
      client.deleteSession(second.hostSessionId),
      peer.deleteSession(second.hostSessionId),
    ]);
    expect(results).toEqual([{ outcome: "terminated" }, { outcome: "terminated" }]);

    const rows = await listCommandsForRun(db, runId);
    const byKind = Object.fromEntries(
      rows.map((r) => [
        `${r.kind}:${r.state}`,
        rows.filter((x) => x.kind === r.kind && x.state === r.state).length,
      ]),
    );

    expect(byKind).toMatchObject({
      "workspace.adopt:succeeded": 1,
      "session.create:succeeded": 2,
      "session.prompt:succeeded": 1,
      "session.input:failed": 1,
      "session.cancel:succeeded": 1,
      "session.checkpoint:succeeded": 1,
      "session.delete:succeeded": 2,
    });
    expect(rows.every((r) => r.completedAt !== null)).toBe(true);
    expect(rows.every((r) => r.executionHostId === hostId)).toBe(true);
  }, 120_000);

  it("D2 IT-EDGE-RPC-02 fences the first assignment locally and rejects an already dispatched command on the wire", async () => {
    const runId = await seedFlowRun("d2");
    const clientOne = await hosts.forRun(runId, { reason: "launch" });
    const first = clientOne.assignment;
    const hostId = clientOne.host.id;
    const createdOne = await clientOne.createSession(CREATE_PAYLOAD);

    const second = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, { runId, hostId, reason: "resume" }),
    );

    expect(second.epoch).toBe(first.epoch + 1);
    const clientTwo = await hosts.forAssignment(second);

    // Any epoch-2 command advances the host's fence for the run.
    await clientTwo.createSession({ ...CREATE_PAYLOAD, sessionName: "epoch2" });

    await expect(
      clientOne.checkpoint(createdOne.hostSessionId),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "assignment_fenced", local: true },
    });

    // Independently exercise the supervisor's fence for an in-flight command.
    await expect(
      defaultTransport().checkpointSession(
        createdOne.hostSessionId,
        buildEnvelope({
          commandId: randomUUID(),
          kind: "session.checkpoint",
          hostKey: clientOne.host.hostKey,
          assignmentId: first.id,
          assignmentEpoch: first.epoch,
          runId,
          payload: {},
        }),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isMaisterError(err) &&
        err.code === "CONFLICT" &&
        err.details?.reason === "assignment_fenced" &&
        err.details?.local !== true,
    );

    const fenced = (await listCommandsForRun(db, runId)).filter(
      (r) => r.kind === "session.checkpoint",
    );

    expect(fenced).toHaveLength(1);
    expect(fenced[0]).toMatchObject({ state: "fenced", attempts: 0 });
    expect(await defaultTransport().getCommandReceipt(fenced[0].id)).toBeNull();
    expect(fenced[0].assignmentEpoch).toBe(first.epoch);
  }, 120_000);

  it("PW-07 seals the authorized Flow result on the secondary with the primary address unavailable and keeps v1 addressable after v2", async () => {
    const secondarySupervisor = await startRealSupervisor({
      workspaceRoots: [sup.runtimeRoot],
      env: {
        MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({
          qualification: project.repoPath,
        }),
      },
    });
    const health = async (
      url: string,
    ): Promise<{ host: { hostKey: string } }> =>
      (await fetch(`${url}/health?includeStream=false`)).json();

    try {
      const [{ host: primaryHost }, { host: peerHost }] = await Promise.all([
        health(sup.url),
        health(secondarySupervisor.url),
      ]);
      const peer = {
        url: secondarySupervisor.url,
        hostKey: peerHost.hostKey,
        displayName: "Product secondary",
      };

      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", primaryHost.hostKey);
      vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([peer]));
      vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
      const secondary = await ensureAdditionalExecutionDataPlane(peer, { db });

      if (secondary.status !== "registered")
        throw new Error(
          `Secondary supervisor did not register: ${secondary.status === "unavailable" ? secondary.reason : secondary.status}`,
        );
      const runId = await seedRun(testDatabase.db, {
        projectId: project.id,
        runKind: "flow",
      });

      await db
        .update(fullSchema.runs)
        .set({ currentStepId: "write-preview" })
        .where(eq(fullSchema.runs.id, runId));
      const turnId = randomUUID();

      await db.insert(fullSchema.nodeAttempts).values({
        id: turnId,
        runId,
        nodeId: "write-preview",
        nodeType: "ai_coding",
        status: "Running",
      });
      const assignment = await db.transaction((tx) =>
        mintAssignment(tx, {
          runId,
          hostId: secondary.host.id,
          reason: "launch",
        }),
      );
      const client = await hosts.forAssignment(assignment);
      const token = await issueNativeNodeRunToken({
        db,
        runId,
        projectId: project.id,
        nodeAttemptId: turnId,
        publicationAssignmentId: client.assignment.id,
      });
      const actor = await verifyToken(token.secret, db);
      const publisher = await authorizeProductPublisher(db, actor, runId);

      expect(publisher.assignmentId).toBe(client.assignment.id);
      const { GET: getPublicationReceipt } =
        await import("@/app/api/v1/ext/runs/[runId]/product-artifacts/intents/[intentKey]/route");
      const invalidIntent = {
        params: Promise.resolve({ runId, intentKey: "invalid key" }),
      };

      expect(
        (
          await getPublicationReceipt(
            new Request("http://localhost/receipt"),
            invalidIntent,
          )
        ).status,
      ).toBe(401);
      const authorizedReceiptRequest = new Request("http://localhost/receipt", {
        headers: { Authorization: `Bearer ${token.secret}` },
      });

      expect(
        (await getPublicationReceipt(authorizedReceiptRequest, invalidIntent))
          .status,
      ).toBe(400);
      await expect(
        authorizeProductPublisher(db, actor, randomUUID()),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      const v1 = {
        version: 1 as const,
        intentKey: randomUUID(),
        turnId: "current",
        title: "Design",
        html: "<h1>First version</h1>",
      };

      await testDatabase.pool.query(
        "ALTER TABLE product_artifact_revisions ADD CONSTRAINT test_pause_manager_seal CHECK (artifact_id IS NULL) NOT VALID",
      );
      try {
        // The host may acknowledge before the projection is visible. Both
        // orders must retain the original intent and exact sealed bytes.
        await publishProductArtifact(db, publisher, v1).catch(
          (error: unknown) => {
            const cause = error instanceof Error ? error.cause : undefined;

            if (!(
              cause &&
              typeof cause === "object" &&
              "constraint" in cause &&
              cause.constraint === "test_pause_manager_seal"
            ))
              throw error;
          },
        );
        await expect
          .poll(
            async () =>
              (
                await testDatabase.pool.query(
                  "SELECT o.state FROM execution_runtime_objects o JOIN product_artifact_revisions r ON r.object_id=o.id WHERE r.run_id=$1 AND r.intent_key=$2",
                  [runId, v1.intentKey],
                )
              ).rows[0]?.state,
            { timeout: 15_000 },
          )
          .toBe("available");
        await expect(
          readProductPublication(db, publisher, v1.intentKey),
        ).rejects.toMatchObject({
          cause: { code: "23514", constraint: "test_pause_manager_seal" },
        });
      } finally {
        await testDatabase.pool.query(
          "ALTER TABLE product_artifact_revisions DROP CONSTRAINT test_pause_manager_seal",
        );
      }
      const first = (await publishProductArtifact(db, publisher, v1)).receipt;

      if (first?.state !== "sealed")
        throw new Error("Expected a sealed first version");
      expect((await publishProductArtifact(db, publisher, v1)).receipt).toEqual(
        first,
      );
      await expect(
        publishProductArtifact(db, publisher, { ...v1, html: "different" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const v2 = {
        ...v1,
        intentKey: randomUUID(),
        resultId: first.resultId,
        expectedRevisionId: first.revisionId,
        html: "<h1>Second version</h1>",
      };
      const { version: _version, turnId: _turn, ...toolInput } = v2;
      const toolReply = await publishViaProductMcp(token.secret, {
        runId,
        ...toolInput,
      });

      await expect
        .poll(
          async () =>
            (await readProductPublication(db, publisher, v2.intentKey))?.state,
          { timeout: 15_000 },
        )
        .toBe("sealed");
      expect(toolReply).toMatchObject({
        intentId: (await readProductPublication(db, publisher, v2.intentKey))
          ?.intentId,
      });
      await expect(
        publishProductArtifact(db, publisher, {
          ...v2,
          intentKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const [row] = await db
        .select()
        .from(fullSchema.productArtifactRevisions)
        .where(eq(fullSchema.productArtifactRevisions.id, first.revisionId));
      const object = await readRuntimeObjectContent({
        db,
        runId,
        objectId: row.objectId,
      });

      expect(object.object.executionHostId).toBe(client.host.id);
      expect(new TextDecoder().decode(object.content.bytes)).toBe(v1.html);
      const unavailableHost = vi.fn((host: { id: string }) => {
        expect(host.id).toBe(client.host.id);
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Assigned test host is offline",
        );
      });

      await expect(
        readRuntimeObjectContent({
          db,
          runId,
          objectId: row.objectId,
          transportForHost: unavailableHost,
        }),
      ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      expect(unavailableHost).toHaveBeenCalledTimes(1);

      const detached = { ...v1, intentKey: randomUUID() };
      const poison = {
        ...v1,
        intentKey: randomUUID(),
        title: "Temporarily unreconcilable",
      };

      await testDatabase.pool.query(
        "ALTER TABLE product_artifact_revisions ADD CONSTRAINT test_detached_seal CHECK (artifact_id IS NULL) NOT VALID",
      );
      try {
        for (const input of [poison, detached]) {
          await publishProductArtifact(db, publisher, input).catch(
            (error: unknown) => {
              expect(error).toMatchObject({
                cause: { code: "23514", constraint: "test_detached_seal" },
              });
            },
          );
          await expect
            .poll(async () => {
              const { rows } = await testDatabase.pool.query(
                "SELECT o.state FROM execution_runtime_objects o JOIN product_artifact_revisions r ON r.object_id=o.id WHERE r.run_id=$1 AND r.intent_key=$2",
                [runId, input.intentKey],
              );

              return rows[0]?.state;
            })
            .toBe("available");
        }
      } finally {
        await testDatabase.pool.query(
          "ALTER TABLE product_artifact_revisions DROP CONSTRAINT test_detached_seal",
        );
      }
      const second = await readProductPublication(db, publisher, v2.intentKey);

      if (second?.state !== "sealed")
        throw new Error("Expected a sealed predecessor");
      const failedId = randomUUID();
      const failedIntent = randomUUID();

      // Retain the reservation left by an upload that failed before the host
      // recorded an object. The wire-tested successor uses a new assignment.
      await db.insert(fullSchema.productArtifactRevisions).values({
        id: failedId,
        runId,
        resultId: second.resultId,
        revision: 3,
        predecessorId: second.revisionId,
        turnId,
        assignmentId: publisher.assignmentId,
        assignmentEpoch: publisher.assignmentEpoch,
        title: "Upload failed before host receipt",
        objectId: randomUUID(),
        intentKey: failedIntent,
        contentDigest: "0".repeat(64),
        requestDigest: "0".repeat(64),
      });
      const resumed = await db.transaction((tx) =>
        mintAssignment(tx, {
          runId,
          hostId: secondary.host.id,
          reason: "resume",
        }),
      );

      await expect(
        authorizeProductPublisher(db, actor, runId),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await testDatabase.pool.query(
        "ALTER TABLE product_artifact_revisions ADD CONSTRAINT test_poison_seal CHECK (title <> 'Temporarily unreconcilable' OR artifact_id IS NULL) NOT VALID",
      );
      try {
        expect(await reconcileProductArtifactPublications(db)).toBe(1);
        expect(await reconcileProductArtifactPublications(db)).toBe(0);
        const {
          rows: [blocked],
        } = await testDatabase.pool.query(
          "SELECT artifact_id, reconcile_after FROM product_artifact_revisions WHERE run_id=$1 AND intent_key=$2",
          [runId, poison.intentKey],
        );

        expect(blocked.artifact_id).toBeNull();
        expect(blocked.reconcile_after).toBeInstanceOf(Date);
      } finally {
        await testDatabase.pool.query(
          "ALTER TABLE product_artifact_revisions DROP CONSTRAINT test_poison_seal",
        );
      }
      const {
        rows: [retained],
      } = await testDatabase.pool.query(
        "SELECT id, artifact_id AS artifact FROM product_artifact_revisions WHERE run_id=$1 AND intent_key=$2",
        [runId, detached.intentKey],
      );

      expect(retained.artifact).toBe(retained.id);

      const resumedToken = await issueNativeNodeRunToken({
        db,
        runId,
        projectId: project.id,
        nodeAttemptId: turnId,
        publicationAssignmentId: resumed.id,
      });
      const nextPublisher = await authorizeProductPublisher(
        db,
        await verifyToken(resumedToken.secret, db),
        runId,
      );
      const successor = {
        ...v2,
        intentKey: randomUUID(),
        expectedRevisionId: second.revisionId,
        html: "<h1>Recovered publication</h1>",
      };

      await publishProductArtifact(db, nextPublisher, successor);
      await expect
        .poll(
          async () =>
            readProductPublication(db, nextPublisher, successor.intentKey),
          { timeout: 15_000 },
        )
        .toMatchObject({ state: "sealed", resultId: second.resultId });
      const {
        rows: [latest],
      } = await testDatabase.pool.query(
        "SELECT revision, predecessor_id FROM product_artifact_revisions WHERE run_id=$1 AND intent_key=$2",
        [runId, successor.intentKey],
      );

      expect(latest).toEqual({
        revision: 4,
        predecessor_id: second.revisionId,
      });
      const [abandoned] = await db
        .select()
        .from(fullSchema.productArtifactRevisions)
        .where(eq(fullSchema.productArtifactRevisions.id, failedId));

      expect(abandoned).toMatchObject({
        artifactId: null,
        abandonedAt: expect.any(Date),
      });
      await expect(
        readProductPublication(db, nextPublisher, failedIntent),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      vi.unstubAllEnvs();
      await secondarySupervisor.stop();
    }
  }, 90_000);

  it("D3: runtime-object reserve, upload, and delete use the assignment-bound command ledger", async () => {
    const runId = await seedFlowRun("runtime-object");
    const client = await hosts.forRun(runId, { reason: "launch" });
    const objectId = randomUUID();
    const bytes = new TextEncoder().encode("host-owned object");
    const reservedName = scratchUploadLogicalName({
      scope: `message:${randomUUID()}`,
      fileName: "result with spaces.txt",
    });
    await expect(publishRuntimeObject({
      client, objectId, kind: "generated_artifact", logicalName: reservedName,
      mimeType: "text/plain", retentionClass: "run", bytes,
    })).rejects.toMatchObject({ details: { reason: "runtime_object_logical_name_reserved" } });
    const published = await publishRuntimeObject({
      client,
      objectId,
      kind: "generated_artifact",
      logicalName: "flow-upload-fixture.bin",
      mimeType: "text/plain",
      retentionClass: "run",
      bytes,
    });

    expect(published.metadata).toMatchObject({
      objectId,
      state: "available",
      sizeBytes: bytes.byteLength,
      sha256:
        "ffd0fa81553b1c5d3b8c49b553605b64ed2be239e167f442ea8cdc77769a8a7a",
    });

    const nextAssignment = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: client.host.id,
        reason: "resume",
      }),
    );

    expect(nextAssignment.epoch).toBe(client.assignment.epoch + 1);
    await (
      await hosts.forAssignment(nextAssignment)
    ).createSession({
      ...CREATE_PAYLOAD,
      sessionName: "runtime-object-next-epoch",
    });

    // An ACK seal never makes the manager's row `available` — only the projected
    // canonical event does — so a delete issued before that projection is
    // refused `pending`. Under load the projection trails the ACK.
    await expect
      .poll(
        async () =>
          (
            await testDatabase.pool.query(
              "select state from execution_runtime_objects where id = $1",
              [objectId],
            )
          ).rows[0]?.state,
        { timeout: 30_000 },
      )
      .toBe("available");
    // Runtime-object cleanup is object-scoped: the original assignment may
    // delete its own immutable object after a newer run epoch is active.
    await client.deleteRuntimeObject({ objectId, generation: 1 });

    const commands = await listCommandsForRun(db, runId);

    expect(
      commands
        .filter((row) => row.kind.startsWith("runtime_object."))
        .map((row) => [row.kind, row.state]),
    ).toEqual([
      ["runtime_object.reserve", "succeeded"],
      ["runtime_object.upload", "succeeded"],
      ["runtime_object.delete", "succeeded"],
    ]);
    expect(
      commands
        .filter((row) => row.kind.startsWith("runtime_object."))
        .every((row) => row.executionAssignmentId === client.assignment.id),
    ).toBe(true);
    const catalog = await testDatabase.pool.query(
      `select state, size_bytes, sha256, deleted_at is not null as has_deleted_at
       from execution_runtime_objects
       where id = $1 and run_id = $2`,
      [objectId, runId],
    );
    const reserveCommand = commands.find(
      (row) => row.kind === "runtime_object.reserve",
    );

    expect(catalog.rows).toEqual([
      {
        state: "deleted",
        size_bytes: String(bytes.byteLength),
        sha256: published.metadata.sha256,
        has_deleted_at: true,
      },
    ]);
    expect(reserveCommand?.payload).toMatchObject({
      objectId,
      sizeBytes: bytes.byteLength,
      sha256: published.metadata.sha256,
    });
  }, 120_000);

  it("C9: flow runs cannot reserve or publish the scratch-upload- prefix even with allowScratchUploadPrefix", async () => {
    const runId = await seedRun(testDatabase.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Running",
    });
    const client = await hosts.forRun(runId, { reason: "launch" });
    const bytes = new TextEncoder().encode("denied-scratch-prefix");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const logicalName = scratchUploadLogicalName({
      scope: `message:${randomUUID()}`,
      fileName: "spoofed.txt",
    });
    const refusal = {
      code: "PRECONDITION",
      details: { reason: "runtime_object_logical_name_reserved" },
    };

    await expect(
      client.reserveRuntimeObject(
        {
          objectId: randomUUID(),
          kind: "attachment",
          logicalName,
          mimeType: "text/plain",
          sizeBytes: bytes.byteLength,
          sha256,
          generation: 1,
          retentionClass: "run",
        },
        { allowScratchUploadPrefix: true },
      ),
    ).rejects.toMatchObject(refusal);

    await expect(
      publishRuntimeObject({
        client,
        objectId: randomUUID(),
        kind: "generated_artifact",
        logicalName,
        mimeType: "text/plain",
        retentionClass: "run",
        bytes,
        allowScratchUploadPrefix: true,
      }),
    ).rejects.toMatchObject(refusal);

    const rows = await testDatabase.pool.query(
      "select id from execution_runtime_objects where run_id = $1",
      [runId],
    );

    expect(rows.rows).toEqual([]);
  }, 60_000);
});
