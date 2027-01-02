import type { StartedPostgresTestDb } from "./pg-container";

import { randomUUID } from "node:crypto";

import pino from "pino";
import { and, eq } from "drizzle-orm";
import { expect, vi } from "vitest";

import {
  claimConversationTurn,
  preflightConversationClaim,
} from "@/lib/agent-conversations/admission";
import { startConversationTurn } from "@/lib/agent-conversations/dispatch";
import { resolveConversationProfile } from "@/lib/agent-conversations/profile";

import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { agentPromptOwners } from "@/lib/agents/prompt-owner";
import {
  executionCommands,
  executionHosts,
  platformAcpRunners,
  runSessionIncarnations,
  runs,
  workspaces,
} from "@/lib/db/schema";
import {
  defaultTransport,
  setDefaultTransportForTests,
} from "@/lib/execution-host/default-transport";
import { ingestRuntimeEventBatch } from "@/lib/execution-host/events/ingest";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { applyPromptOwner } from "@/lib/execution-host/prompt-owner-application";
import {
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";
import { recoverWorkspaceInputCaptures } from "@/lib/execution-host/workspace-input-recovery";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import { prepareConversationAdmission } from "./conversation-admission";

type RuntimeOutboxReader = Readonly<{
  getRuntimeEventStreamId: () => string;
  runtimeEventsAfter: (
    streamId: string,
    afterSequence: string | null,
    limit?: number,
  ) => readonly { sequence: string; envelope: unknown }[];
}>;

type ControlledSupervisorHandle = Readonly<{
  host: { hostState: RuntimeOutboxReader };
  url: string;
  hostKey: string;
  storeId: string;
  bootId: string;
  setAdapterFixture: (fixture: string, args?: string[]) => void;
  writeConversationSmoke: (input: {
    runner: unknown;
    isolationPolicyDigest: string;
  }) => Promise<void>;
  stop: () => Promise<void>;
}>;

const scopeHarness = vi.hoisted(() => ({
  launch: null as ((input: unknown) => Promise<unknown>) | null,
}));
vi.mock("../../supervisor/src/conversation-scope", async (original) => {
  const mod = (await original()) as {
    startConversationScope: (input: unknown) => Promise<unknown>;
    [key: string]: unknown;
  };

  return {
    ...mod,
    conversationAdapterPackageVersion: () => "0.109.1",
    startConversationScope: (input: unknown) => {
      if (!scopeHarness.launch) return mod.startConversationScope(input);

      return scopeHarness.launch(input);
    },
  };
});

export async function activateControlledConversation(
  database: StartedPostgresTestDb,
  fixture: Parameters<typeof prepareConversationAdmission>[1],
  resources: AsyncDisposableStack,
) {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  // Keep diagnostics real without launching unrelated developer adapters.
  for (const adapter of ["CODEX", "OPENCODE", "AGY", "GEMINI", "MIMO"])
    vi.stubEnv(
      "MAISTER_ADAPTER_BINARY_" + adapter,
      "/nonexistent/unused-adapter",
    );
  setDefaultTransportForTests(null);
  resetResolverForTests();
  resources.defer(() => {
    setDefaultTransportForTests(null);
    resetResolverForTests();
  });

  const controlledModulePath = new URL(
    "../../supervisor/src/__tests__/_fixtures/controlled-conversation-supervisor.ts",
    import.meta.url,
  ).href;
  const { startControlledConversationSupervisor } = (await import(
    /* @vite-ignore */ controlledModulePath
  )) as {
    startControlledConversationSupervisor: (opts: {
      fixture?: string;
      fixtureArgs?: string[];
      logger?: pino.Logger;
      bindScopeLauncher?: (
        launcher: ((input: unknown) => Promise<unknown>) | null,
      ) => void;
    }) => Promise<ControlledSupervisorHandle>;
  };
  const controlled = await startControlledConversationSupervisor({
    fixture: "mock-acp-guardrail.mjs",
    fixtureArgs: ["--scenario", "conversation_answer"],
    logger: pino({ name: "controlled-supervisor", level: "debug" }),
    bindScopeLauncher: (launcher) => {
      scopeHarness.launch = launcher;
    },
  });

  resources.defer(() => controlled.stop());
  const { actor, runnerId } = await prepareConversationAdmission(
    database,
    fixture,
  );
  const { db } = database;
  // Register the live Fastify supervisor host row using its real HTTP /capabilities.
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", controlled.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", controlled.url);
  const liveCapabilities = await defaultTransport().capabilities();

  expect(liveCapabilities?.isolation?.driver).toBe("linux_bwrap");
  expect(liveCapabilities?.conversationWorkspace).toBe(1);
  expect(liveCapabilities?.workspaceProtocol).toBeUndefined();
  const [runnerRow] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));
  const observedAt = new Date().toISOString();
  const [hostRow] = await db
    .insert(executionHosts)
    .values({
      id: randomUUID(),
      hostKey: controlled.hostKey,
      displayName: "controlled-real-supervisor",
      kind: "local_direct",
      transport: { kind: "local_direct" },
      readiness: "ready",
      lastBootId: controlled.bootId,
      capabilities: {
        ...liveCapabilities,
        directProjectRunners: {
          checkedAt: observedAt,
          revisions: { [runnerId]: projectRunnerRevision(runnerRow) },
        },
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId: controlled.storeId,
          bootId: controlled.bootId,
          observedAt,
        },
      },
      lastSeenAt: new Date(),
    })
    .returning();

  primeResolverForTests(hostRow);

  const profile = await resolveConversationProfile(db, actor);

  await controlled.writeConversationSmoke({
    runner: runnerSupervisorInput({
      snapshot: profile.resolution.runnerSnapshot,
    }),
    isolationPolicyDigest: profile.resolution.isolationDecision.policyDigest,
  });

  return { controlled, actor, hostRow };
}

export async function driveRealSupervisorTurn(args: {
  db: Parameters<typeof preflightConversationClaim>[0];
  hostId: string;
  hostState: RuntimeOutboxReader;
  runId: string;
  expectedPromptState: "succeeded" | "failed";
  onAccepted?: () => Promise<void>;
}) {
  const { db, hostId, hostState, runId, expectedPromptState } = args;
  const transport = defaultTransport();
  const streamId = hostState.getRuntimeEventStreamId();
  let lastSequence: string | null = null;
  const syncEvents = async () => {
    const events = hostState.runtimeEventsAfter(streamId, lastSequence, 500);

    if (events.length > 0) {
      await ingestRuntimeEventBatch({
        db,
        executionHostId: hostId,
        envelopes: events.map((row) => row.envelope),
      });
      lastSequence = events.at(-1)!.sequence;
    }
    let progressed = true;

    while (progressed) {
      progressed = false;
      for (const projector of canonicalProjectors) {
        const summary = await projectExecutionEvents({
          db,
          runId,
          projector,
        });

        if (summary.projected > 0) progressed = true;
      }
    }
  };
  const claim = await preflightConversationClaim(db, runId);

  if (!claim) throw new Error("Missing private turn claim");
  expect(await db.transaction((tx) => claimConversationTurn(tx, claim))).toBe(
    "preparing",
  );
  // Deliver real workspace.prepare (emptyDirectory) and workspace.materialize over HTTP.
  const [prepare] = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "workspace.prepare"),
      ),
    );

  expect(prepare).toBeTruthy();
  await recoverWorkspacePreparation(db, prepare, transport, new Date());
  await expect
    .poll(
      async () => {
        await syncEvents();
        const [ws] = await db
          .select({ handle: workspaces.executionWorkspaceId })
          .from(workspaces)
          .where(eq(workspaces.runId, runId));

        return ws?.handle ?? null;
      },
      { timeout: 10_000 },
    )
    .not.toBeNull();
  await recoverWorkspaceInputCaptures(
    db,
    transport,
    (_id, error) => {
      throw error;
    },
    runId,
  );
  const [materialize] = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "workspace.materialize"),
      ),
    );

  expect(materialize).toBeTruthy();
  if (materialize && materialize.state === "queued") {
    await recoverWorkspacePreparation(db, materialize, transport, new Date());
  }
  await expect
    .poll(
      async () => {
        await syncEvents();
        const [ws] = await db
          .select({ gen: workspaces.workspaceMaterializationGeneration })
          .from(workspaces)
          .where(eq(workspaces.runId, runId));

        return ws?.gen ?? null;
      },
      { timeout: 10_000 },
    )
    .not.toBeNull();
  await db.transaction(async (tx) => {
    expect(await claimConversationTurn(tx, claim)).toBe("running");
    await tx
      .update(runs)
      .set({ status: "Running", startedAt: new Date() })
      .where(eq(runs.id, runId));
  });
  const readPromptCmd = async () => {
    const [row] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );

    return row;
  };

  await startConversationTurn(db, runId);
  // If session creation is asynchronous, project its receipt first. When
  // creation is synchronous the prompt can already be terminal on the host,
  // so inspect the accepted client command before projecting any new events.
  if (!(await readPromptCmd())) {
    await expect
      .poll(
        async () => {
          await syncEvents();
          const rows = await db
            .select({ id: runSessionIncarnations.id })
            .from(runSessionIncarnations)
            .where(eq(runSessionIncarnations.runId, runId));

          return rows.length;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);
    await startConversationTurn(db, runId);
  }
  await args.onAccepted?.();
  await expect
    .poll(
      async () => {
        await syncEvents();

        // Prompt receipts and session exit are separate outbox events.
        // The single-use host session must retire before applying its owner.
        const incarnations = await db
          .select({ state: runSessionIncarnations.state })
          .from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.runId, runId));

        return {
          prompt: (await readPromptCmd())?.state,
          sessions: incarnations.map((row) => row.state),
        };
      },
      { timeout: 15_000 },
    )
    .toEqual({
      prompt: expectedPromptState,
      sessions: [expect.stringMatching(/^(exited|crashed)$/u)],
    });
  const promptCommand = await readPromptCmd();

  if (!promptCommand) throw new Error("Missing session.prompt command");
  const disposition = await applyPromptOwner({
    db,
    owners: agentPromptOwners,
    commandId: promptCommand.id,
    signal: new AbortController().signal,
  });

  expect(disposition).toBe("applied");

  return promptCommand;
}
