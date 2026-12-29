import type { Db } from "@/lib/execution-host/db";
import type { ProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import type { NativeHost } from "#darwin-host";

import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { isolationCapabilityDigest } from "../../../runtime/execution-isolation";

import { verifyNativeCompactionAcrossRestart } from "./compaction.mts";
import { registerNativeDatabaseTemplate } from "./native-database.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { bootNativeHost, reopenNativeReceiptHost } from "#darwin-host";
import { admitInitialAgentPrompt } from "@/lib/agents/prompt-owner";
import {
  executionCommands,
  executionEventConsumers,
  executionIsolationBindings,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { ensurePrimaryExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { readAddressedWorkspaceReviewSnapshot } from "@/lib/execution-host/workspace-review";
import { git } from "@/test-support/git-fixture";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";
import { startMainPostgresTestDbTemplate } from "@/test-support/pg-container";

const startOwnedSessionDatabase = registerNativeDatabaseTemplate(() =>
  startMainPostgresTestDbTemplate({
    databaseName: "darwin_offline_agent_template",
  }),
);

it("T15/T16 Web recovers the Darwin edit and compacts its protected receipt across a supervisor restart", async () => {
  if (
    process.platform !== "darwin" ||
    (process.arch !== "arm64" && process.arch !== "x64")
  )
    throw new Error(
      "The native Darwin isolation lane requires a supported Mac",
    );
  const { database, resources } = await startOwnedSessionDatabase(
    "darwin_offline_agent",
  );
  const db = database.db as unknown as Db;
  const root = await realpath(await mkdtemp("/tmp/ms-web."));
  const checkout = join(root, "checkout");
  let host: Pick<NativeHost, "stop"> | undefined;
  let projection: ProjectionWorker | undefined;

  try {
    vi.stubEnv(
      "MAISTER_WORKSPACE_DIRECTORIES",
      JSON.stringify({ fixture: checkout }),
    );
    const supervisor = await bootNativeHost(root);

    host = supervisor;
    const { capability, offlineEdit, offlineEditPath } = supervisor;
    const capabilityDigest = isolationCapabilityDigest(capability);

    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", capability.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    const wire = defaultTransport();
    const observed = await wire.capabilities();

    expect(observed?.isolation).toEqual(capability);
    if (!observed?.isolation)
      throw new Error("Protected HTTP capability missing");
    const { fixture, workspace, baseCommit, owner, payload, assignment } =
      await seedOwnedCreate(database, root, {
        capability: observed.isolation,
        async prepareSource(project) {
          await writeFile(join(project.repo, offlineEditPath), "original\n", {
            flag: "wx",
          });
          await git(project.repo, "add", "--", offlineEditPath);
          await git(project.repo, "commit", "-qm", "offline fixture");
        },
        async materialize({ owner, handle, project, baseCommit, inputDigest }) {
          await git(
            project.repo,
            "worktree",
            "add",
            "--detach",
            checkout,
            baseCommit,
          );
          await chmod(checkout, 0o700);
          await supervisor.registerCheckout({
            owner,
            handle,
            project,
            checkout,
            inputDigest,
          });
          const dataPlane = await ensurePrimaryExecutionDataPlane({
            db,
            transport: wire,
            refreshDirectRunners: false,
          });

          expect(dataPlane.status).toBe("registered");
          projection = startProjectionWorker({
            db,
            projectors: canonicalProjectors,
          });
          const recovered = await recoverExecutionCommands({
            db,
            graceMs: 0,
            transport: wire,
          });

          expect(recovered.errors).toEqual([]);
          await expect
            .poll(
              async () => {
                const [materialized] = await db
                  .select()
                  .from(executionCommands)
                  .where(eq(executionCommands.kind, "workspace.materialize"));

                return materialized?.state;
              },
              { timeout: 8000, interval: 100 },
            )
            .toBe("succeeded");
          await stopRuntimeEventConsumers();
        },
      });

    // Drop only the ACK after the real supervisor committed it. Recovery must not start another process.
    const interrupted = await createExecutionHosts({
      db,
      transport: {
        ...wire,
        async createSession(...args) {
          await wire.createSession(...args);
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "Lost create reply", {
            details: { transport: "unknown_outcome" },
          });
        },
      },
    }).forAssignment(assignment);

    await expect(
      interrupted.createOwnedSession(owner, async () => payload),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending" },
    });
    const [binding] = await db.select().from(executionIsolationBindings);

    expect(binding.state).toBe("pending");
    expect(supervisor.launches()).toBe(1);
    expect(
      await recoverExecutionCommands({ db, graceMs: 0, transport: wire }),
    ).toMatchObject({
      folded: 1,
      redelivered: 0,
      errors: [],
    });
    const registration = await ensurePrimaryExecutionDataPlane({
      db,
      transport: wire,
      refreshDirectRunners: false,
    });

    expect(registration.status).toBe("registered");
    const client = await createExecutionHosts({ db }).forAssignment(assignment);
    const created = await client.createOwnedSession(owner, async () => {
      throw new Error("Recovery cannot prepare a replacement");
    });
    const applied = created.isolationApplied;

    if (!applied) throw new Error("No admitted isolation proof");
    expect(applied.target).toMatchObject({
      storeId: capability.storeId,
      bootId: capability.bootId,
      capabilityDigest,
    });
    expect(supervisor.launches()).toBe(1);
    expect(await db.select().from(executionIsolationBindings)).toMatchObject([
      {
        id: binding.id,
        state: "applied",
        executionId: applied.executionId,
      },
    ]);
    expect(await readFile(join(checkout, offlineEditPath), "utf8")).toBe(
      "original\n",
    );
    const prompt = {
      stepId: payload.stepId,
      prompt: "Edit the assigned offline fixture",
    };
    const admitOwner = (tx: Db) =>
      admitInitialAgentPrompt(tx, client, created.hostSessionId);
    const handle = await client.prompt(created.hostSessionId, prompt, {
      admitOwner,
    });

    await expect(
      client.waitForPrompt(handle, { signal: AbortSignal.timeout(15_000) }),
    ).resolves.toMatchObject({ stopReason: "end_turn" });
    await expect(
      client.prompt(created.hostSessionId, prompt, { admitOwner }),
    ).resolves.toEqual(handle);
    expect(
      await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.kind, "session.prompt")),
    ).toMatchObject([{ id: handle.commandId, state: "succeeded" }]);
    expect(supervisor.phase(applied.executionId)).toBe("applied");

    const review = await readAddressedWorkspaceReviewSnapshot({
      db,
      workspace,
      range: { base: baseCommit },
      signal: AbortSignal.timeout(10_000),
    });

    expect(review.files.map((file) => file.path)).toEqual([offlineEditPath]);
    expect(review.patch).toMatch(/^\+Darwin offline ACP edit$/mu);
    expect(await readFile(join(checkout, offlineEditPath), "utf8")).toBe(
      offlineEdit,
    );
    expect(await readFile(join(fixture.repo, offlineEditPath), "utf8")).toBe(
      "original\n",
    );
    expect(await readFile(supervisor.outsideFile, "utf8")).toBe(
      "parent only\n",
    );
    await client.deleteSession(created.hostSessionId);
    await verifyNativeRetirement(db, supervisor, assignment.runId);
    await expect(
      client.createOwnedSession(owner, async () => {
        throw new Error("A retired create cannot prepare a replacement");
      }),
    ).rejects.toMatchObject({ details: { reason: "assignment_fenced" } });
    expect(supervisor.launches()).toBe(1);
    await expect
      .poll(
        async () => {
          const [prompt] = await db
            .select({ terminal: executionCommands.terminalEventId })
            .from(executionCommands)
            .where(eq(executionCommands.id, handle.commandId));

          return prompt.terminal;
        },
        { timeout: 5_000 },
      )
      .toEqual(expect.any(String));
    expect(
      await db
        .select()
        .from(executionEventConsumers)
        .where(eq(executionEventConsumers.state, "poisoned")),
    ).toEqual([]);
    await verifyNativeCompactionAcrossRestart(db, supervisor, assignment.runId, async () => {
      await stopRuntimeEventConsumers();
      await projection?.stop();
      projection = undefined;
      await supervisor.stop();
      host = undefined;
      resetRegistrarStateForTests();
      resetResolverForTests();
      const reopened = await reopenNativeReceiptHost(root);

      host = reopened;
      vi.stubEnv("MAISTER_SUPERVISOR_URL", reopened.url);
      return reopened;
    });
  } finally {
    try {
      try {
        await stopRuntimeEventConsumers();
        await projection?.stop();
      } finally {
        await host?.stop();
      }
    } finally {
      resetRegistrarStateForTests();
      resetResolverForTests();
      vi.unstubAllEnvs();
      await resources.disposeAsync();
      if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
        await rm(root, { recursive: true });
    }
  }
}, 180_000);
