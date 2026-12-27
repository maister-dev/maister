import type { NodeAttempt, Run } from "@/lib/db/schema";
import type { SupervisorEvent } from "@/lib/execution-host";
import type {
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../../../runtime/workspace-output-verification";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { asc, eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { closeDb } from "@/lib/db/client";
import type { Db } from "@/lib/execution-host/db";
import { asAssignmentId, asCommandId } from "@/lib/execution-host/types";
import { MaisterError } from "@/lib/errors";
import { startFlowContinuationWorker } from "@/lib/flows/graph/continuation-worker";
import { runFlow } from "@/lib/flows/runner";
import {
  readWssCommand,
  readWssReply,
} from "../../../../../runtime/execution-host-control";
import {
  planObjectUploadWindows,
} from "../../../../../runtime/object-transfer-windows";
import {
  findMissingMarkdownSections,
  workspaceOutputVerificationRequestDigest,
} from "../../../../../runtime/workspace-output-verification";
import {
  workspaceOutputVerificationControl,
} from "@/lib/execution-host/workspace-output-verification-control";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { canonicalRuntimeObjectProjector } from "@/lib/execution-host/events/runtime-object-projector";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
} from "@/test-support/fake-execution-host";
import {
  schema,
  seedGraphRun as seedGraphRunShared,
  type SeedGraphRunOptions,
  type SeededGraphRun,
} from "@/test-support/graph-run-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { createOutboundExecutionHostTransport } from "@/lib/execution-host/transports/outbound";

const FIXTURE_PATH = resolve(__dirname, "_fixtures/m26-output-flow");
const SCHEMA = "./schemas/result.json";
const OPEN = "```json maister:output";
const CLOSE = "```";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
const tempDirs: string[] = [];

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "output_repair_files_test",
  });
  db = testDatabase.db;
  await declareCurrentTestDatabaseWriter(testDatabase);
}, 180_000);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeDb();
  await testDatabase?.stop();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function block(obj: unknown): string {
  return `${OPEN}\n${JSON.stringify(obj)}\n${CLOSE}`;
}

function seedRun(
  manifest: unknown,
  options: SeedGraphRunOptions = {},
): Promise<SeededGraphRun> {
  return seedGraphRunShared(db, manifest, {
    flowRefId: "orf",
    installedPath: FIXTURE_PATH,
    flowRevision: true,
    ...options,
  });
}

async function getRun(runId: string): Promise<Run> {
  const [row] = (await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))) as unknown as Run[];
  return row;
}

async function getAttempts(runId: string): Promise<NodeAttempt[]> {
  return (await db
    .select()
    .from(schema.nodeAttempts)
    .where(eq(schema.nodeAttempts.runId, runId))
    .orderBy(asc(schema.nodeAttempts.attempt))) as unknown as NodeAttempt[];
}

async function getArtifacts(runId: string) {
  return db
    .select()
    .from(schema.artifactInstances)
    .where(eq(schema.artifactInstances.runId, runId));
}

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  await mkdir(dir, { recursive: true });
  return dir;
}

type VirtualFile =
  | { kind: "present"; content: string; mimeType?: string }
  | { kind: "error"; status: WorkspaceOutputVerificationResponse["entries"][number]["status"] };

async function attachHostOwnedRun(input: {
  manifest: unknown;
  initialFiles?: Record<string, VirtualFile>;
  onTurn: (ctx: {
    turn: number;
    prompt: string;
    files: Map<string, VirtualFile>;
    emit: (text: string) => void;
  }) => Promise<void>;
  overrideVerify?: (
    req: WorkspaceOutputVerificationRequest,
    defaultImpl: () => Promise<WorkspaceOutputVerificationResponse>,
  ) => Promise<WorkspaceOutputVerificationResponse>;
  seedPriorCurrentArtifact?: { artifactDefId: string; nodeId: string };
}) {
  const runtimeRoot = await makeTempRoot("orf-rt-");
  const seeded = await seedRun(input.manifest);
  const fake = createFakeExecutionHost();
  const storeId = randomUUID();
  fake.transport.capabilities = async () => ({
    dataPlaneVersion: "execution-host-data-plane.v1",
    hostKey: fake.identity.hostKey,
    bootId: fake.identity.bootId,
    storeId,
    eventStream: true,
    asyncPrompt: true,
    runtimeObjects: true,
    workspaceProtocol: [1] as [1],
    workspaceOutputVerification: 1 as const,
    limits: {
      maxEventBytes: 1_048_576,
      maxObjectBytes: 26_214_400,
      maxReplayBatch: 500,
    },
  });
  let handle = `ws_${randomUUID().replace(/-/g, "")}`;
  const files = new Map<string, VirtualFile>(Object.entries(input.initialFiles ?? {}));
  const sealedObjects = new Map<string, { sha256: string; sizeBytes: number; mimeType: string }>();
  const verifyCalls: WorkspaceOutputVerificationRequest[] = [];
  const prompts: string[] = [];
  const seqBySession = new Map<string, number>();

  const nextSeq = (sid: string) => {
    const n = (seqBySession.get(sid) ?? 0) + 1;
    seqBySession.set(sid, n);
    return n;
  };

  fake.setPromptBehavior(async (ctx) => {
    const turn = prompts.length;
    const prompt = ctx.envelope.payload.prompt;
    prompts.push(prompt);
    await input.onTurn({
      turn,
      prompt,
      files,
      emit: (text) => {
        fake.pushEvent(ctx.sessionId, {
          type: "session.update",
          sessionId: ctx.sessionId,
          monotonicId: nextSeq(ctx.sessionId),
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        } as SupervisorEvent);
      },
    });
    return { stopReason: "end_turn", meta: null };
  });

  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", fake.identity.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:19999");

  const { hosts, hostId, assignment } = await fakeExecutionHosts(db, {
    fake,
    runId: seeded.runId,
  });
  const assignmentId = assignment!.id;
  const assignmentEpoch = assignment!.epoch;

  const adopted = await fake.transport.adoptWorkspace({
    command: { id: asCommandId(randomUUID()), kind: "workspace.adopt", issuedAt: new Date().toISOString() },
    fence: {
      hostKey: fake.identity.hostKey,
      assignmentId: asAssignmentId(assignmentId),
      assignmentEpoch,
      runId: seeded.runId,
    },
    payload: {
      runId: seeded.runId,
      projectSlug: "orf",
      kind: "directory",
      path: join(runtimeRoot, "remote-ws"),
    },
  });
  handle = adopted.executionWorkspaceId;

  await db
    .update(schema.executionHosts)
    .set({
      capabilities: {
        protocolVersion: 1,
        supervisorVersion: "fake",
        adapters: ["claude"],
        workspaceProtocol: [1],
        workspaceOutputVerification: 1,
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          bootId: fake.identity.bootId,
          storeId,
          observedAt: new Date().toISOString(),
        },
        dataPlane: {
          version: "execution-host-data-plane.v1",
          eventStream: true,
          asyncPrompt: true,
          runtimeObjects: true,
          limits: { maxEventBytes: 1_048_576, maxObjectBytes: 26_214_400, maxReplayBatch: 500 },
        },
      },
    })
    .where(eq(schema.executionHosts.id, hostId));

  await db
    .update(schema.executionAssignments)
    .set({ executionWorkspaceId: handle })
    .where(eq(schema.executionAssignments.id, assignmentId));

  const [runOwner] = await db
    .select({ createdByUserId: schema.runs.createdByUserId })
    .from(schema.runs)
    .where(eq(schema.runs.id, seeded.runId));

  const [wsRow] = await db
    .update(schema.workspaces)
    .set({
      ownershipKind: "host_owned",
      worktreePath: null,
      parentRepoPath: null,
      executionHostId: hostId,
      executionWorkspaceId: null,
      workspaceGeneration: 1,
      workspaceInputDigest: "a".repeat(64),
      preparationAssignmentId: assignmentId,
      baseCommit: "b".repeat(40),
    })
    .where(eq(schema.workspaces.runId, seeded.runId))
    .returning({ id: schema.workspaces.id });

  await db
    .insert(schema.workspaceInputCaptures)
    .values({
      workspaceId: wsRow.id,
      originUserId: runOwner?.createdByUserId ?? null,
      files: [],
      contentDigest: "a".repeat(64),
      requirementProbeCount: 0,
    })
    .onConflictDoNothing();

  await db
    .update(schema.workspaces)
    .set({
      executionWorkspaceId: handle,
      workspaceMaterializationGeneration: 1,
    })
    .where(eq(schema.workspaces.id, wsRow.id));

  await db
    .update(schema.runs)
    .set({
      executionAssignmentId: assignmentId,
      ...(input.seedPriorCurrentArtifact
        ? { currentStepId: input.seedPriorCurrentArtifact.nodeId }
        : {}),
    })
    .where(eq(schema.runs.id, seeded.runId));

  if (input.seedPriorCurrentArtifact) {
    const priorAttemptId = randomUUID();
    await db.insert(schema.nodeAttempts).values({
      id: priorAttemptId,
      runId: seeded.runId,
      nodeId: input.seedPriorCurrentArtifact.nodeId,
      nodeType: "ai_coding",
      attempt: 1,
      status: "Reworked",
      startedAt: new Date(Date.now() - 10_000),
      endedAt: new Date(Date.now() - 9_000),
    });
    await db.insert(schema.artifactInstances).values({
      id: `run:${priorAttemptId}:${input.seedPriorCurrentArtifact.artifactDefId}`,
      runId: seeded.runId,
      nodeAttemptId: priorAttemptId,
      nodeId: input.seedPriorCurrentArtifact.nodeId,
      attempt: 1,
      artifactDefId: input.seedPriorCurrentArtifact.artifactDefId,
      kind: "generic_file",
      producer: "runner",
      locator: { kind: "inline", text: "prior-current" },
      validity: "current",
      visibility: "internal",
      retention: "run",
    });
  }

  fake.transport.verifyWorkspaceOutputs = async (_h, req) => {
    verifyCalls.push(req);
    const defaultImpl = async (): Promise<WorkspaceOutputVerificationResponse> => {
      const entries: WorkspaceOutputVerificationResponse["entries"] extends readonly (infer T)[] ? T[] : never = [];
      for (const f of req.payload.files) {
        const entry = files.get(f.path);
        if (!entry) {
          entries.push({ id: f.id, path: f.path, status: "missing" });
          continue;
        }
        if (entry.kind === "error") {
          entries.push({ id: f.id, path: f.path, status: entry.status });
          continue;
        }
        const bytes = Buffer.from(entry.content, "utf8");
        const digest = sha(entry.content);
        if (req.payload.mode === "baseline") {
          entries.push({ id: f.id, path: f.path, status: "baseline", sizeBytes: bytes.byteLength, sha256: digest });
          continue;
        }
        if (
          f.priorCandidate &&
          f.priorCandidate.sha256 === digest &&
          sealedObjects.has(f.priorCandidate.objectId)
        ) {
          const prev = sealedObjects.get(f.priorCandidate.objectId)!;
          entries.push({
            id: f.id,
            path: f.path,
            status: "sealed",
            sizeBytes: prev.sizeBytes,
            sha256: prev.sha256,
            mimeType: prev.mimeType,
            objectId: f.priorCandidate.objectId,
            reusedCandidate: true,
          });
          continue;
        }
        if (f.baselineSha256 && f.baselineSha256 === digest) {
          entries.push({ id: f.id, path: f.path, status: "stale_unchanged", sizeBytes: bytes.byteLength, sha256: digest });
          continue;
        }
        if (!f.allowEmpty && bytes.byteLength === 0) {
          entries.push({ id: f.id, path: f.path, status: "empty_file", sizeBytes: 0, sha256: digest });
          continue;
        }
        if (f.requiredSections?.length) {
          const missing = findMissingMarkdownSections(
            entry.content,
            f.requiredSections,
          );
          if (missing.length > 0) {
            entries.push({
              id: f.id,
              path: f.path,
              status: "missing_sections",
              sizeBytes: bytes.byteLength,
              sha256: digest,
              missingSections: missing,
            });
            continue;
          }
        }
        const objectId = randomUUID();
        const mimeType = entry.mimeType ?? (f.path.endsWith(".md") ? "text/markdown" : "application/octet-stream");
        sealedObjects.set(objectId, { sha256: digest, sizeBytes: bytes.byteLength, mimeType });
        await db.insert(schema.executionRuntimeObjects).values({
          id: objectId,
          runId: seeded.runId,
          executionHostId: hostId,
          executionAssignmentId: assignmentId,
          assignmentEpoch,
          kind: "diagnostic",
          logicalName: f.path.split("/").at(-1) ?? "out",
          mimeType,
          sizeBytes: BigInt(bytes.byteLength),
          sha256: digest,
          generation: 1,
          retentionClass: "run",
          state: "available",
          createdAt: new Date(),
          sealedAt: new Date(),
        });
        entries.push({
          id: f.id,
          path: f.path,
          status: "sealed",
          sizeBytes: bytes.byteLength,
          sha256: digest,
          mimeType,
          objectId,
          reusedCandidate: false,
        });
      }
      return {
        commandId: req.commandId,
        mode: req.payload.mode,
        workspaceGeneration: req.payload.workspaceGeneration,
        replayed: false,
        entries,
      };
    };
    return input.overrideVerify ? input.overrideVerify(req, defaultImpl) : defaultImpl();
  };

  return {
    seeded,
    runtimeRoot,
    hosts,
    hostId,
    storeId,
    handle,
    assignmentId,
    assignmentEpoch,
    fake,
    files,
    prompts,
    verifyCalls,
  };
}

describe("Phase 4 host-authoritative AI file output repair & promotion", () => {
  it("IT-EDGE-ISO-19 replays the original verification after repeated reply loss without a new turn", async () => {
    let baseline: WorkspaceOutputVerificationResponse | undefined;
    let receipt: WorkspaceOutputVerificationResponse | undefined;
    let disconnected: "baseline" | "verify" | null = "baseline";
    const host = await attachHostOwnedRun({
      manifest: {
        schemaVersion: 1,
        name: "lost-verification",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "gen",
            type: "ai_coding",
            action: { prompt: "write the report" },
            output: {
              produces: [
                { id: "report", kind: "generic_file", path: "report.md" },
              ],
              repair: { enabled: true, max_turns: 1 },
            },
            transitions: { success: "done" },
          },
        ],
      },
      onTurn: async ({ files, emit }) => {
        files.set("report.md", { kind: "present", content: "original" });
        emit("done");
      },
      overrideVerify: async (request, verify) => {
        const mode = request.payload.mode;
        const retained =
          mode === "baseline"
            ? (baseline ??= await verify())
            : (receipt ??= await verify());

        if (disconnected === mode)
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "Verification reply lost",
            {
              details: { transport: "unknown_outcome" },
            },
          );

        return { ...retained, replayed: true };
      },
    });
    const { runId } = host.seeded;
    const run = () =>
      runFlow(runId, {
        db: db as unknown as Db,
        runtimeRoot: host.runtimeRoot,
        executionHosts: host.hosts,
      });

    await run();
    const [initial] = await getAttempts(runId);
    const [capture] = host.verifyCalls;

    expect(initial.status).toBe("Running");
    expect(host.prompts).toEqual([]);
    expect(host.verifyCalls).toEqual([capture, capture]);
    expect(initial.outputRepairSnapshot?.pendingVerification).toMatchObject({
      mode: "baseline",
      commandId: capture.commandId,
    });

    disconnected = "verify";
    await run();
    const [pending] = await getAttempts(runId);

    expect(pending.id).toBe(initial.id);
    expect(pending.status).toBe("Running");
    expect(pending.outputRepair).toBeNull();
    const first = host.verifyCalls[3];

    expect(host.verifyCalls.slice(0, 3)).toEqual([capture, capture, capture]);
    expect(host.verifyCalls.slice(3)).toEqual([first, first]);
    expect(pending.outputRepairSnapshot?.pendingVerification).toMatchObject({
      commandId: first.commandId,
      requestDigest: workspaceOutputVerificationRequestDigest(
        host.handle,
        first,
      ),
      promptOrdinal: 0,
    });
    expect(await getArtifacts(runId)).toEqual([]);

    const capabilities = await host.fake.transport.capabilities();

    if (!capabilities) throw new Error("Missing host capabilities");

    const registerStore = async (storeId: string): Promise<void> => {
      host.fake.transport.capabilities = async () => ({
        ...capabilities,
        storeId,
      });
      await db
        .update(schema.executionHosts)
        .set({
          capabilities: sql`jsonb_set(${schema.executionHosts.capabilities},
            '{capabilityEvidence,storeId}', to_jsonb(${storeId}::text))`,
        })
        .where(eq(schema.executionHosts.id, host.hostId));
    };

    await registerStore(randomUUID());
    await run();
    expect(host.verifyCalls.slice(3)).toEqual([first, first]);
    const [held] = await getAttempts(runId);

    expect(held.outputRepairSnapshot?.pendingVerification).toEqual(
      pending.outputRepairSnapshot?.pendingVerification,
    );
    await registerStore(host.storeId);

    disconnected = null;
    host.files.delete("report.md");
    const workerOptions = {
      db: db as unknown as Db,
      runtimeRoot: host.runtimeRoot,
      executionHosts: host.hosts,
    };
    const workers = [
      startFlowContinuationWorker(workerOptions),
      startFlowContinuationWorker(workerOptions),
    ];

    try {
      await vi.waitFor(
        async () => {
          expect((await getRun(runId)).status).toBe("Review");
        },
        { timeout: 15_000, interval: 100 },
      );
    } finally {
      await Promise.all(workers.map((worker) => worker.stop()));
    }
    expect((await getRun(runId)).status).toBe("Review");
    expect(host.prompts).toHaveLength(1);
    expect(host.verifyCalls.slice(3)).toEqual([first, first, first]);
    expect(await getAttempts(runId)).toMatchObject([
      {
        id: pending.id,
        outputRepairSnapshot: { pendingVerification: null },
      },
    ]);
    expect(await getArtifacts(runId)).toMatchObject([
      {
        artifactDefId: "report",
        validity: "current",
        locator: {
          kind: "execution-object",
          objectId: receipt?.entries[0].objectId,
        },
      },
    ]);
  });

  it("IT-AOV-04 IT-AOV-05 IT-AOV-08 repairs 2/3 missing files + stale baseline + keeps prior current artifact intact mid-repair + promotes atomically", async () => {
    const manifest = {
      schemaVersion: 1,
      name: "three-files",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "author",
          type: "ai_coding",
          action: { prompt: "Write arch, plan, and ac." },
          output: {
            produces: [
              { id: "arch", kind: "generic_file", path: "docs/arch.md", allow_empty: false },
              { id: "plan", kind: "generic_file", path: "docs/plan.md", allow_empty: false },
              { id: "ac", kind: "generic_file", path: "docs/ac.md", allow_empty: false },
            ],
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "done" },
        },
      ],
    };

    let midRepairPriorValidity: string | undefined;
    const h = await attachHostOwnedRun({
      manifest,
      initialFiles: {
        "docs/arch.md": { kind: "present", content: "# Stale Arch\n" },
      },
      seedPriorCurrentArtifact: { artifactDefId: "plan", nodeId: "author" },
      onTurn: async ({ turn, prompt, files, emit }) => {
        if (turn === 0) {
          // Leave arch.md unchanged (stale), write valid plan.md, omit ac.md.
          files.set("docs/plan.md", { kind: "present", content: "# Fresh Plan\n" });
          emit("wrote plan");
        } else {
          // Mid-repair: prior attempt's current artifact MUST remain current (not failed).
          const midArts = await getArtifacts(h.seeded.runId);
          midRepairPriorValidity = midArts.find((a) => a.artifactDefId === "plan" && a.attempt === 1)?.validity;
          expect(prompt).toContain("docs/arch.md");
          expect(prompt).toContain("docs/ac.md");
          expect(prompt).toContain("file_stale_unchanged");
          expect(prompt).toContain("file_missing");
          // Update arch.md, create ac.md, leave plan.md untouched (candidate reuse).
          files.set("docs/arch.md", { kind: "present", content: "# New Arch\n" });
          files.set("docs/ac.md", { kind: "present", content: "# AC\n" });
          emit("repaired arch and ac");
        }
      },
    });

    await runFlow(h.seeded.runId, {
      db: db as unknown as Db,
      runtimeRoot: h.runtimeRoot,
      executionHosts: h.hosts,
    });

    const run = await getRun(h.seeded.runId);
    expect(run.status).toBe("Review");
    expect(midRepairPriorValidity).toBe("current");
    // Baseline ran before turn 0, verify ran for ordinal 0 and ordinal 1.
    expect(h.verifyCalls.map((c) => `${c.payload.mode}:${c.payload.promptOrdinal}`)).toEqual([
      "baseline:0",
      "verify:0",
      "verify:1",
    ]);
    // On turn 1 verify, plan carried priorCandidate from round 0.
    const planReq = h.verifyCalls[2].payload.files.find((f) => f.id === "plan");
    expect(planReq?.priorCandidate).toBeTruthy();

    const arts = await getArtifacts(h.seeded.runId);
    const current = arts.filter((a) => a.validity === "current");
    expect(current.map((a) => a.artifactDefId).sort()).toEqual(["ac", "arch", "plan"]);
    for (const a of current) {
      expect(a.locator).toMatchObject({ kind: "execution-object" });
    }
    const attempts = await getAttempts(h.seeded.runId);
    const last = attempts[attempts.length - 1];
    expect(last.outputRepair?.status).toBe("repaired");
    expect(last.outputRepair?.usedTurns).toBe(1);
    expect(last.outputRepair?.rounds[0].verifiedArtifacts?.map((v) => v.id)).toEqual(["plan"]);
    expect(last.outputRepairSnapshot?.pendingVerification).toBeNull();
  });

  it("IT-AOV-04 IT-AOV-06 IT-EDGE-AOV-01 handles combined structured+file repair, disappearing candidate, 0-byte allow_empty, required_sections, and 25 MiB window plan", async () => {
    // 25 MiB multi-window boundary (<= 8 MiB windows)
    const windows = planObjectUploadWindows(25 * 1024 * 1024);
    expect(windows.length).toBe(4);
    expect(windows.every((w) => w.length <= 8 * 1024 * 1024)).toBe(true);
    const zeroWindows = planObjectUploadWindows(0);
    expect(zeroWindows).toHaveLength(1);
    expect(zeroWindows[0].length).toBe(0);

    const manifest = {
      schemaVersion: 1,
      name: "combined-files",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "Produce structured result, spec, and marker." },
          output: {
            result: { schema: SCHEMA, required: true },
            produces: [
              { id: "spec", kind: "generic_file", path: "spec.md", allow_empty: false, required_sections: ["Summary", "Tests"] },
              { id: "marker", kind: "generic_file", path: "marker.bin", allow_empty: true },
            ],
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "done" },
        },
      ],
    };

    const h = await attachHostOwnedRun({
      manifest,
      onTurn: async ({ turn, prompt, files, emit }) => {
        if (turn === 0) {
          // Valid 0-byte marker.bin, spec missing section, structured output missing required `verdict`.
          files.set("marker.bin", { kind: "present", content: "" });
          files.set("spec.md", { kind: "present", content: "# Summary\nok\n" });
          emit(block({ summary: "partial" }));
        } else if (turn === 1) {
          expect(prompt).toContain("file_missing_sections");
          expect(prompt).toContain("structured_field_missing");
          // Fix spec & structured output, BUT delete marker.bin!
          files.set("spec.md", { kind: "present", content: "# Summary\n# Tests\nok\n" });
          files.delete("marker.bin");
          emit(block({ verdict: "pass", summary: "complete" }));
        } else {
          expect(prompt).toContain("file_disappeared");
          expect(prompt).toContain("marker.bin");
          // Restore 0-byte marker.bin; do NOT re-emit structured block (retained!).
          files.set("marker.bin", { kind: "present", content: "" });
          emit("restored marker");
        }
      },
    });

    await runFlow(h.seeded.runId, {
      db: db as unknown as Db,
      runtimeRoot: h.runtimeRoot,
      executionHosts: h.hosts,
    });

    expect((await getRun(h.seeded.runId)).status).toBe("Review");
    const [attempt] = await getAttempts(h.seeded.runId);
    expect(attempt.outputRepair?.status).toBe("repaired");
    expect(attempt.outputRepair?.usedTurns).toBe(2);
    expect(attempt.outputRepair?.rounds[1].deficiencies.map((d) => d.code)).toContain("file_disappeared");
    const current = (await getArtifacts(h.seeded.runId)).filter((a) => a.validity === "current");
    expect(current.find((a) => a.artifactDefId === "marker")?.sizeBytes).toBe(0);
    expect(attempt.vars).toMatchObject({ verdict: "pass", summary: "complete" });
  });

  it("IT-AOV-03 IT-AOV-09 fails closed on legacy non-host_owned local worktrees, mixed unsafe evidence, stale fence, and validates W/H outbound relay codecs & pinned rehydration", async () => {
    // 1. Legacy non-host_owned workspace fails closed with workspace_host_owned_required (0 prompts, 0 Web fs).
    const manifest = {
      schemaVersion: 1,
      name: "legacy-local",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "gen",
          type: "ai_coding",
          action: { prompt: "write out.md" },
          output: { produces: [{ id: "out", kind: "generic_file", path: "out.md" }] },
          transitions: { success: "done" },
        },
      ],
    };
    const seeded = await seedRun(manifest);
    const fake = createFakeExecutionHost();
    let promptCount = 0;
    fake.setPromptBehavior(async () => {
      promptCount += 1;
      return { stopReason: "end_turn", meta: null };
    });
    const { hosts } = await fakeExecutionHosts(db, { fake, runId: seeded.runId });
    await runFlow(seeded.runId, {
      db: db as unknown as Db,
      runtimeRoot: await makeTempRoot("orf-leg-"),
      executionHosts: hosts,
    });
    expect(promptCount).toBe(0);
    const legRun = await getRun(seeded.runId);
    expect(legRun.status).toBe("Failed");
    const [legAttempt] = await getAttempts(seeded.runId);
    expect(legAttempt.errorCode).toBe("PRECONDITION");
    expect(legAttempt.stdout).toContain("workspace_host_owned_required");

    // 2. Mixed batch (missing + symlink_or_escape) aborts repair and retains valid partial as failed.
    const mixedManifest = {
      schemaVersion: 1,
      name: "mixed-unsafe",
      compat: { engine_min: "3.18.0" },
      nodes: [
        {
          id: "gen",
          type: "ai_coding",
          action: { prompt: "write a and b and c" },
          output: {
            produces: [
              { id: "a", kind: "generic_file", path: "a.md" },
              { id: "b", kind: "generic_file", path: "b.md" },
              { id: "c", kind: "generic_file", path: "c.md" },
            ],
            repair: { enabled: true, max_turns: 2 },
          },
          transitions: { success: "done" },
        },
      ],
    };
    const hMixed = await attachHostOwnedRun({
      manifest: mixedManifest,
      onTurn: async ({ files, emit }) => {
        files.set("a.md", { kind: "present", content: "ok" });
        // b.md missing
        files.set("c.md", { kind: "error", status: "symlink_or_escape" });
        emit("done");
      },
    });
    await runFlow(hMixed.seeded.runId, {
      db: db as unknown as Db,
      runtimeRoot: hMixed.runtimeRoot,
      executionHosts: hMixed.hosts,
    });
    expect(hMixed.prompts).toHaveLength(1);
    expect((await getRun(hMixed.seeded.runId)).status).toBe("Failed");
    const [mAttempt] = await getAttempts(hMixed.seeded.runId);
    expect(mAttempt.outputRepair?.status).toBe("non_recoverable");
    const mArts = await getArtifacts(hMixed.seeded.runId);
    expect(mArts.find((a) => a.artifactDefId === "a")?.validity).toBe("failed");

    // 3. Stale fence / generation error from post-turn verification yields cleanly
    // (ADR-166 E-EH-11 / S27): zero repair turns, zero terminal DB writes.
    const hFence = await attachHostOwnedRun({
      manifest: {
        schemaVersion: 1,
        name: "fenced-verify",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "gen",
            type: "ai_coding",
            action: { prompt: "write a" },
            output: {
              produces: [{ id: "a", kind: "generic_file", path: "a.md" }],
              repair: { enabled: true, max_turns: 2 },
            },
            transitions: { success: "done" },
          },
        ],
      },
      onTurn: async ({ emit }) => emit("done"),
      overrideVerify: async (req, def) => {
        if (req.payload.mode === "baseline") return def();
        throw new MaisterError("CONFLICT", "stale", { details: { reason: "workspace_generation_mismatch" } });
      },
    });
    await runFlow(hFence.seeded.runId, {
      db: db as unknown as Db,
      runtimeRoot: hFence.runtimeRoot,
      executionHosts: hFence.hosts,
    });
    expect(hFence.prompts).toHaveLength(1);
    const fRun = await getRun(hFence.seeded.runId);
    expect(fRun.status).toBe("Running");
    const [fAttempt] = await getAttempts(hFence.seeded.runId);
    expect(fAttempt.status).toBe("Running");
    expect(fAttempt.outputRepair).toBeNull();

    // 4. Outbound transport (W/H) codec & fail-closed rehydration for unknown commandId.
    const sampleReq: WorkspaceOutputVerificationRequest = {
      commandId: randomUUID(),
      runId: "run-remote-1",
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      storeId: randomUUID(),
      payload: {
        mode: "verify",
        workspaceGeneration: 1,
        nodeAttemptId: "att-1",
        promptOrdinal: 0,
        files: [{ id: "a", path: "a.md", allowEmpty: true }],
      },
    };
    const sampleHandle = `ws_${"a".repeat(32)}`;
    const cmdFrame = readWssCommand({
      kind: "command",
      sessionId: "s1",
      generation: "1",
      correlationId: "c1",
      payload: { operation: "verifyWorkspaceOutputs", arguments: [sampleHandle, sampleReq] },
    });
    expect(cmdFrame.payload.operation).toBe("verifyWorkspaceOutputs");
    const replyBody: WorkspaceOutputVerificationResponse = {
      commandId: sampleReq.commandId,
      mode: "verify",
      workspaceGeneration: 1,
      replayed: false,
      entries: [{ id: "a", path: "a.md", status: "missing" }],
    };
    const replyFrame = readWssReply({
      kind: "reply",
      sessionId: "s1",
      generation: "1",
      correlationId: "c1",
      payload: { operation: "verifyWorkspaceOutputs", result: { status: 200, body: replyBody } },
    });
    expect(replyFrame.payload.operation).toBe("verifyWorkspaceOutputs");

    const outbound = createOutboundExecutionHostTransport("host-out-remote", {
      verifyWorkspaceOutputs: async () => ({ status: 200, body: replyBody }),
    } as never);
    expect(await outbound.verifyWorkspaceOutputs!(sampleHandle, sampleReq)).toEqual(replyBody);

    await expect(
      workspaceOutputVerificationControl(db as unknown as Db, hMixed.hostId, {
        operation: "verifyWorkspaceOutputs",
        arguments: [randomUUID()],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("IT-AOV-06 projects >8 MiB (up to 25 MiB) workspaceDeclaredOutput and baseOutputObjectId events via canonicalRuntimeObjectProjector", async () => {
    const h = await attachHostOwnedRun({
      manifest: {
        schemaVersion: 1,
        name: "large-projector",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "gen",
            type: "ai_coding",
            action: { prompt: "write large artifact" },
            output: {
              produces: [{ id: "big", kind: "generic_file", path: "big.bin" }],
              repair: { enabled: true, max_turns: 1 },
            },
            transitions: { success: "done" },
          },
        ],
      },
      onTurn: async ({ emit }) => emit("done"),
    });
    const nineMiB = 9 * 1024 * 1024;
    const declaredObjId = randomUUID();
    const basePlanId = randomUUID();
    const revPlanId = randomUUID();
    const attemptId = randomUUID();

    await db.insert(schema.executionRuntimeObjects).values({
      id: basePlanId,
      runId: h.seeded.runId,
      executionHostId: h.hostId,
      executionAssignmentId: h.assignmentId,
      assignmentEpoch: h.assignmentEpoch,
      kind: "plan_review",
      logicalName: "plan-document.md",
      mimeType: "text/markdown",
      sizeBytes: 128n,
      sha256: "b".repeat(64),
      generation: 1,
      retentionClass: "run",
      state: "available",
      sealedAt: new Date(),
    });

    const eventStreamId = randomUUID();
    await db.insert(schema.executionEventStreams).values({
      id: eventStreamId,
      executionHostId: h.hostId,
      streamId: eventStreamId,
      state: "active",
    });

    await db.insert(schema.executionEvents).values([
      {
        id: randomUUID(),
        source: "host",
        runId: h.seeded.runId,
        eventStreamId,
        hostSequence: 100n,
        runSequence: 100n,
        executionHostId: h.hostId,
        hostBootId: h.fake.identity.bootId,
        envelopeVersion: 1,
        executionAssignmentId: h.assignmentId,
        assignmentEpoch: h.assignmentEpoch,
        ingestDisposition: "accepted",
        eventType: "runtime_object.available",
        payloadSchema: "maister.runtime_object.available.v1",
        payload: {
          objectId: declaredObjId,
          kind: "diagnostic",
          logicalName: "big.bin",
          mimeType: "application/octet-stream",
          sizeBytes: nineMiB,
          sha256: "c".repeat(64),
          generation: 1,
          retentionClass: "run",
          state: "available",
          sealedAt: new Date().toISOString(),
          expiresAt: null,
          workspaceDeclaredOutput: {
            handle: h.handle,
            generation: 1,
            attemptId,
            promptOrdinal: 0,
            artifactId: "big",
          },
        },
        occurredAt: new Date(),
      },
      {
        id: randomUUID(),
        source: "host",
        runId: h.seeded.runId,
        eventStreamId,
        hostSequence: 101n,
        runSequence: 101n,
        executionHostId: h.hostId,
        hostBootId: h.fake.identity.bootId,
        envelopeVersion: 1,
        executionAssignmentId: h.assignmentId,
        assignmentEpoch: h.assignmentEpoch,
        ingestDisposition: "accepted",
        eventType: "runtime_object.available",
        payloadSchema: "maister.runtime_object.available.v1",
        payload: {
          objectId: revPlanId,
          kind: "plan_review",
          logicalName: "plan-document.md",
          mimeType: "text/markdown",
          sizeBytes: nineMiB,
          sha256: "d".repeat(64),
          generation: 1,
          retentionClass: "run",
          state: "available",
          sealedAt: new Date().toISOString(),
          expiresAt: null,
          baseOutputObjectId: basePlanId,
        },
        occurredAt: new Date(),
      },
    ]);

    await projectExecutionEvents({
      db: db as unknown as Db,
      runId: h.seeded.runId,
      projector: canonicalRuntimeObjectProjector,
    });

    const projected = await db
      .select({ id: schema.executionRuntimeObjects.id, sizeBytes: schema.executionRuntimeObjects.sizeBytes, state: schema.executionRuntimeObjects.state })
      .from(schema.executionRuntimeObjects)
      .where(eq(schema.executionRuntimeObjects.runId, h.seeded.runId));

    expect(projected.find((r) => r.id === declaredObjId)).toMatchObject({
      sizeBytes: BigInt(nineMiB),
      state: "available",
    });
    expect(projected.find((r) => r.id === revPlanId)).toMatchObject({
      sizeBytes: BigInt(nineMiB),
      state: "available",
    });
  }, 60_000);

  it("IT-AOV-03 rehydrates empty verifiedArtifacts after a previously valid file disappears so W/H relay matches runner digest", async () => {
    let rehydratedOnOrdinal2: WorkspaceOutputVerificationRequest | null = null;
    let liveReqOnOrdinal2: WorkspaceOutputVerificationRequest | null = null;
    let hostIdRef = "";
    let handleRef = "";

    const h = await attachHostOwnedRun({
      manifest: {
        schemaVersion: 1,
        name: "relay-empty-staged",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "gen",
            type: "ai_coding",
            action: { prompt: "write a and b" },
            output: {
              produces: [
                { id: "a", kind: "generic_file", path: "a.md" },
                { id: "b", kind: "generic_file", path: "b.md" },
              ],
              repair: { enabled: true, max_turns: 3 },
            },
            transitions: { success: "done" },
          },
        ],
      },
      onTurn: async ({ turn, files, emit }) => {
        if (turn === 0) {
          // Turn 0 creates A only -> round 1 stages verifiedArtifacts: [A]
          files.set("a.md", { kind: "present", content: "a v1" });
        } else if (turn === 1) {
          // Turn 1 deletes A and still omits B -> round 2 stages verifiedArtifacts: []
          files.delete("a.md");
        } else {
          files.set("a.md", { kind: "present", content: "a v2" });
          files.set("b.md", { kind: "present", content: "b v1" });
        }
        emit(`turn ${turn}`);
      },
      overrideVerify: async (req, def) => {
        if (req.payload.mode === "verify" && req.payload.promptOrdinal === 2) {
          liveReqOnOrdinal2 = req;
          const rehydrated = await workspaceOutputVerificationControl(
            db as unknown as Db,
            hostIdRef,
            { operation: "verifyWorkspaceOutputs", arguments: [req.commandId] },
          );
          rehydratedOnOrdinal2 = rehydrated
            .arguments[1] as WorkspaceOutputVerificationRequest;
        }
        return def();
      },
    });
    hostIdRef = h.hostId;
    handleRef = h.handle;

    await runFlow(h.seeded.runId, {
      db: db as unknown as Db,
      runtimeRoot: h.runtimeRoot,
      executionHosts: h.hosts,
    });

    const [attempt] = await getAttempts(h.seeded.runId);
    expect(attempt.outputRepair?.rounds[0].verifiedArtifacts).toHaveLength(1);
    // Round 2 explicitly records verifiedArtifacts: [] (not omitted) so relay never resurrects round 1's A.
    expect(attempt.outputRepair?.rounds[1].verifiedArtifacts).toEqual([]);
    expect(liveReqOnOrdinal2).not.toBeNull();
    expect(rehydratedOnOrdinal2).not.toBeNull();
    expect(
      rehydratedOnOrdinal2!.payload.files.every((f) => f.priorCandidate === undefined),
    ).toBe(true);
    // Exact canonical requestDigest parity between runner and W/H relay rehydration (no 409 command_digest_mismatch!).
    expect(
      workspaceOutputVerificationRequestDigest(handleRef, rehydratedOnOrdinal2!),
    ).toBe(workspaceOutputVerificationRequestDigest(handleRef, liveReqOnOrdinal2!));
  }, 60_000);

  it("rejects reserved logicalNames and colliding markers in canonicalRuntimeObjectProjector, and fails closed when baseline verification omits a declared file", async () => {
    const h = await attachHostOwnedRun({
      manifest: {
        schemaVersion: 1,
        name: "projector-and-baseline-guards",
        compat: { engine_min: "3.18.0" },
        nodes: [
          {
            id: "gen",
            type: "ai_coding",
            action: { prompt: "write a and b" },
            output: {
              produces: [
                { id: "a", kind: "generic_file", path: "a.md" },
                { id: "b", kind: "generic_file", path: "b.md" },
              ],
              repair: { enabled: true, max_turns: 1 },
            },
            transitions: { success: "done" },
          },
        ],
      },
      onTurn: async ({ emit }) => emit("done"),
      overrideVerify: async (req, def) => {
        if (req.payload.mode === "baseline") {
          const res = await def();
          return { ...res, entries: res.entries.slice(0, 1) };
        }
        return def();
      },
    });

    // 1. Baseline verification omitting declared file `b` fails closed with ACP_PROTOCOL.
    await runFlow(h.seeded.runId, {
      db: db as unknown as Db,
      runtimeRoot: h.runtimeRoot,
      executionHosts: h.hosts,
    });
    const [failedRun] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, h.seeded.runId));
    expect(failedRun.status).toBe("Failed");
    const [failedAttempt] = await getAttempts(h.seeded.runId);
    expect(failedAttempt.status).toBe("Failed");
    expect(failedAttempt.errorCode).toBe("ACP_PROTOCOL");

    // 2. Projector rejects workspaceDeclaredOutput events carrying reserved internal logicalName
    //    or mixing baseOutputObjectId / mediaCaptureCommandId markers.
    const badLogicalObjId = randomUUID();
    const mixedMarkerObjId = randomUUID();
    const baseRevId = randomUUID();
    const now = new Date();
    const existingEvents = await db
      .select({ runSequence: schema.executionEvents.runSequence })
      .from(schema.executionEvents)
      .where(eq(schema.executionEvents.runId, h.seeded.runId));
    const maxSeq = existingEvents.reduce(
      (max, row) =>
        row.runSequence !== null && row.runSequence > max
          ? row.runSequence
          : max,
      0n,
    );
    const seqBase = maxSeq + 100n;
    const shaHex = createHash("sha256").update("bad").digest("hex");
    const eventStreamId = randomUUID();
    await db.insert(schema.executionEventStreams).values({
      id: eventStreamId,
      executionHostId: h.hostId,
      streamId: eventStreamId,
      state: "active",
    });

    await db.insert(schema.executionEvents).values([
      {
        id: randomUUID(),
        source: "host",
        runId: h.seeded.runId,
        eventStreamId,
        executionHostId: h.hostId,
        hostBootId: h.fake.identity.bootId,
        envelopeVersion: 1,
        executionAssignmentId: h.assignmentId,
        assignmentEpoch: h.assignmentEpoch,
        hostSessionId: null,
        runSequence: seqBase,
        hostSequence: seqBase,
        eventType: "runtime_object.available",
        payloadSchema: "maister.runtime_object.available.v1",
        payload: {
          objectId: badLogicalObjId,
          kind: "diagnostic",
          logicalName: "structured-ask-upload",
          mimeType: "text/plain",
          retentionClass: "run",
          generation: 1,
          sizeBytes: 3,
          sha256: shaHex,
          state: "available",
          sealedAt: now.toISOString(),
          expiresAt: null,
          workspaceDeclaredOutput: {
            handle: h.handle,
            generation: 1,
            attemptId: failedAttempt.id,
            promptOrdinal: 0,
            artifactId: "a",
          },
        },
        occurredAt: now,
        ingestDisposition: "accepted",
      },
      {
        id: randomUUID(),
        source: "host",
        runId: h.seeded.runId,
        eventStreamId,
        executionHostId: h.hostId,
        hostBootId: h.fake.identity.bootId,
        envelopeVersion: 1,
        executionAssignmentId: h.assignmentId,
        assignmentEpoch: h.assignmentEpoch,
        hostSessionId: null,
        runSequence: seqBase + 1n,
        hostSequence: seqBase + 1n,
        eventType: "runtime_object.available",
        payloadSchema: "maister.runtime_object.available.v1",
        payload: {
          objectId: mixedMarkerObjId,
          kind: "diagnostic",
          logicalName: "safe.md",
          mimeType: "text/markdown",
          retentionClass: "run",
          generation: 1,
          sizeBytes: 3,
          sha256: shaHex,
          state: "available",
          sealedAt: now.toISOString(),
          expiresAt: null,
          workspaceDeclaredOutput: {
            handle: h.handle,
            generation: 1,
            attemptId: failedAttempt.id,
            promptOrdinal: 0,
            artifactId: "a",
          },
          baseOutputObjectId: baseRevId,
        },
        occurredAt: now,
        ingestDisposition: "accepted",
      },
    ]);

    const summary = await projectExecutionEvents({
      db: db as unknown as Db,
      runId: h.seeded.runId,
      projector: canonicalRuntimeObjectProjector,
    });
    expect(summary.poisoned).toBe(true);
    const projected = await db
      .select({ id: schema.executionRuntimeObjects.id })
      .from(schema.executionRuntimeObjects)
      .where(eq(schema.executionRuntimeObjects.runId, h.seeded.runId));
    expect(projected.map((p) => p.id)).not.toContain(badLogicalObjId);
    expect(projected.map((p) => p.id)).not.toContain(mixedMarkerObjId);
  }, 60_000);
});
