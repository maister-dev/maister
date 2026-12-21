import type { Db } from "@/lib/execution-host/db";
import type { IsolationApplied } from "../../../../runtime/execution-isolation";

import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";

import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { commandRequestDigest } from "../../../../supervisor/src/command-receipts";

import {
  executionAssignments,
  executionCommands,
  executionHosts,
  platformAcpRunners,
  projects,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { admitInitialAgentPrompt } from "@/lib/agents/prompt-owner";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";

it("IT-EDGE-ISO-15 rechecks the retained authority and host before each protected follow-up", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "isolation_follow_up",
  });
  const root = await mkdtempReal("isolation-follow-up-");

  try {
    await declareCurrentTestDatabaseWriter(database);
    const db = database.db as unknown as Db;
    const { fixture, host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const assignmentId = assignment.id;
    const handle = assignment.executionWorkspaceId;
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    const sessionId = randomUUID();
    const executionId = randomUUID();
    const createSession = vi.fn<typeof fake.transport.createSession>(
      async (request) => {
        const intent = request.payload.isolationIntent;

        if (!intent) throw new Error("Expected a protected create");
        const isolationApplied: IsolationApplied = {
          version: 1,
          owner: intent.owner,
          target: intent.target,
          policyDigest: intent.policyDigest,
          authorityDigest: intent.authorityDigest,
          hostSessionId: sessionId,
          executionId,
          driver: "darwin_seatbelt",
          class: "isolated",
          appliedAt: request.command.issuedAt,
        };

        return {
          sessionId,
          acpSessionId: "fixture-acp",
          steeringSupported: true,
          isolationApplied,
        };
      },
    );
    const startPrompt = vi.fn<typeof fake.transport.startPrompt>(
      async (_sessionId, request) => ({
        commandId: request.command.id,
        state: "accepted",
      }),
    );
    const deliverInput = vi.fn<typeof fake.transport.deliverInput>(
      async () => ({ ok: true, replayed: false }),
    );
    const steer = vi.fn<typeof fake.transport.steer>(
      async (_sessionId, request) => ({
        outcome: "injected",
        parentCommandId: request.payload.parentCommandId,
        latencyMs: 0,
        replayed: false,
      }),
    );
    const hosts = createExecutionHosts({
      db,
      transport: {
        ...fake.transport,
        startPrompt,
        deliverInput,
        steer,
        createSession,
      },
    });

    const client = await hosts.forAssignment(assignment);

    await client.createOwnedSession(owner, async () => payload);
    const [create] = createSession.mock.calls[0];
    const expectedBinding = {
      version: 1,
      createCommandId: create.command.id,
      executionId,
      policyDigest: create.payload.isolationIntent!.policyDigest,
    };
    const admitOwner = (tx: Db) =>
      admitInitialAgentPrompt(tx, client, sessionId);

    // Policy edits affect future launches. This binding keeps its accepted policy.
    await db
      .update(projects)
      .set({ isolationRevision: 2n, isolationPolicy: null })
      .where(eq(projects.id, fixture.projectId));
    const prompt = { stepId: "s1", prompt: "protected follow-up" };
    const promptHandle = await client.prompt(sessionId, prompt, { admitOwner });
    const promptSent = startPrompt.mock.calls[0][1];

    expect(promptSent.payload).toMatchObject({
      isolationBinding: expectedBinding,
    });
    const readEffect = async (id: string) =>
      (
        await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, id))
      )[0];
    const promptRow = await readEffect(promptHandle.commandId);

    expect(promptRow.requestSha256).toBe(
      commandRequestDigest(promptSent, sessionId),
    );
    expect(promptRow.payload).not.toHaveProperty("isolationBinding");
    await expect(
      client.prompt(sessionId, prompt, { admitOwner }),
    ).resolves.toEqual(promptHandle);
    expect(startPrompt).toHaveBeenCalledTimes(1);

    const preparedSteer = await db.transaction((tx) =>
      client.prepareSteer(tx, sessionId, {
        parentCommandId: promptHandle.commandId,
        contentBlocks: [{ type: "text", text: "steer the fixture" }],
      }),
    );

    await preparedSteer.deliver();
    expect(steer.mock.calls[0][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });
    expect(
      (await readEffect(preparedSteer.commandId)).payload,
    ).not.toHaveProperty("isolationBinding");

    const permission = {
      kind: "permission",
      action: "select",
      requestId: "request",
      optionId: "option",
    } as const;
    const prepared = await db.transaction((tx) =>
      client.prepareInput(tx, sessionId, permission),
    );
    const reopened = await hosts.forAssignment(assignment);
    const replay = await db.transaction((tx) =>
      reopened.reattachPermissionInput(
        tx,
        prepared.commandId,
        sessionId,
        permission,
      ),
    );

    await replay.deliver();
    expect(deliverInput.mock.calls[0][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });
    const inputRow = await readEffect(prepared.commandId);

    expect(inputRow.payload).not.toHaveProperty("isolationBinding");
    expect(inputRow.payload.isolationRequestDigest).toBe(
      commandRequestDigest(deliverInput.mock.calls[0][1], sessionId),
    );

    await expect(
      reopened.deliverInput(randomUUID(), permission),
    ).rejects.toMatchObject({
      details: { reason: "isolation_unavailable", transport: "not_sent" },
    });
    const changed = await db.transaction((tx) =>
      reopened.prepareInput(tx, sessionId, permission),
    );
    const changedRow = await readEffect(changed.commandId);

    await db
      .update(executionCommands)
      .set({
        payload: {
          ...changedRow.payload,
          isolationRequestDigest: "e".repeat(64),
        },
      })
      .where(eq(executionCommands.id, changed.commandId));
    await expect(
      db.transaction((tx) =>
        reopened.reattachPermissionInput(
          tx,
          changed.commandId,
          sessionId,
          permission,
        ),
      ),
    ).rejects.toMatchObject({
      details: { reason: "isolation_unavailable", transport: "not_sent" },
    });
    expect(await readEffect(changed.commandId)).toMatchObject({
      state: "queued",
      attempts: 0,
    });

    const otherWorkspace = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );

    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: otherWorkspace })
      .where(eq(executionAssignments.id, assignmentId));
    try {
      await expect(
        reopened.deliverInput(sessionId, permission),
      ).rejects.toMatchObject({
        details: { reason: "isolation_unavailable", transport: "not_sent" },
      });
    } finally {
      await db
        .update(executionAssignments)
        .set({ executionWorkspaceId: handle })
        .where(eq(executionAssignments.id, assignmentId));
    }

    const waiting = await db.transaction((tx) =>
      reopened.prepareInput(tx, sessionId, permission),
    );

    await db
      .update(executionHosts)
      .set({ lastBootId: randomUUID() })
      .where(eq(executionHosts.id, host.id));
    try {
      await expect(waiting.deliver()).rejects.toMatchObject({
        details: { reason: "isolation_unavailable", transport: "not_sent" },
      });
      expect(deliverInput).toHaveBeenCalledTimes(1);
    } finally {
      await db
        .update(executionHosts)
        .set({ lastBootId: bootId })
        .where(eq(executionHosts.id, host.id));
    }

    const unavailable = {
      details: { reason: "isolation_unavailable", transport: "not_sent" },
    };
    const withheld = await db.transaction((tx) =>
      reopened.prepareInput(tx, sessionId, permission),
    );

    await writeFile(
      fixture.source,
      fixture.definition.replace(
        "Edit the assigned workspace.",
        "Edit another file.",
      ),
    );
    await expect(withheld.deliver()).rejects.toMatchObject(unavailable);
    await writeFile(fixture.source, fixture.definition);
    const revoked = await db.transaction((tx) =>
      reopened.prepareSteer(tx, sessionId, {
        parentCommandId: promptHandle.commandId,
        contentBlocks: [{ type: "text", text: "withheld" }],
      }),
    );

    await db
      .update(platformAcpRunners)
      .set({ enabled: false })
      .where(eq(platformAcpRunners.id, fixture.runnerId));
    await expect(revoked.deliver()).rejects.toMatchObject(unavailable);
    expect(steer).toHaveBeenCalledTimes(1);
    await db
      .update(platformAcpRunners)
      .set({ enabled: true })
      .where(eq(platformAcpRunners.id, fixture.runnerId));

    const { capabilities } = client.host;
    const readiness = capabilities.directProjectRunners;
    const capability = capabilities.isolation;

    if (
      !readiness ||
      typeof readiness !== "object" ||
      !capability ||
      typeof capability !== "object"
    )
      throw new Error("Missing host fixture");
    for (const stale of [
      {
        directProjectRunners: {
          ...readiness,
          checkedAt: new Date(0).toISOString(),
        },
      },
      { isolation: { ...capability, driverVersion: "2" } },
    ]) {
      await db
        .update(executionHosts)
        .set({ capabilities: { ...capabilities, ...stale } })
        .where(eq(executionHosts.id, host.id));
      await expect(
        reopened.deliverInput(sessionId, permission),
      ).rejects.toMatchObject(unavailable);
    }
    await db
      .update(executionHosts)
      .set({ capabilities })
      .where(eq(executionHosts.id, host.id));
    expect(deliverInput).toHaveBeenCalledTimes(1);

    // The first send is uncertain. Revocation blocks the resend, preserving the receipt debt.
    const retry = await db.transaction((tx) =>
      reopened.prepareInput(tx, sessionId, permission),
    );

    deliverInput.mockImplementationOnce(async () => {
      await writeFile(
        fixture.source,
        fixture.definition.replace("platform_mcp: false\n", ""),
      );
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "Receipt unavailable", {
        details: { transport: "unknown_outcome" },
      });
    });
    await expect(retry.deliver()).rejects.toMatchObject({
      details: { reason: "effect_unconfirmed", commandId: retry.commandId },
    });
    expect(deliverInput).toHaveBeenCalledTimes(2);
    expect(await readEffect(retry.commandId)).toMatchObject({
      attempts: 2,
      transportState: "reconciliation_required",
    });
  } finally {
    resetResolverForTests();
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
