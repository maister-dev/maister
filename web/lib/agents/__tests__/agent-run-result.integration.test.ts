import type { SupervisorEvent } from "@/lib/execution-host";
import type { RunResultContract, RunResultRow } from "@/lib/run-results/types";
import type { AgentExecution } from "@/lib/agents/launch";

import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { asc, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as fullSchema from "@/lib/db/schema";
import { verifyAgentTaskNonArtifactEvidenceForViewer } from "@/lib/run-results/agent-task-evidence";
import { contentDigest } from "@/lib/evaluations/digest";
import { applyCreateAck } from "@/lib/execution-host/create-ack";
import { assertPackageOperationalContracts } from "@/lib/agents/package-contract";
import { parseAgentDefinition } from "@/lib/agents/definition";
import {
  buildOperationalContract,
  frozenOperationalDefinition,
} from "@/lib/agents/launch-contract";
import { maisterPackageManifestSchema } from "@/lib/config.schema";
import { inspectOperationalOutcomes } from "@/lib/run-results/operational-projection";
import { projectNativeFindings } from "@/lib/run-results/findings-projection";
import { buildEnvelope } from "@/lib/execution-host/ledger";
import { projectCanonicalSessionLifecycle } from "@/lib/execution-host/events/lifecycle-projector";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  fakeAgentExecution,
  fakeExecutionHosts,
} from "@/test-support/fake-execution-host";
import {
  operationalContractFixture,
  operationalSuccessFixture,
  operationalBlockedFixture,
} from "@/test-support/operational-agent";
import {
  captureOperationalBaseline,
  captureOperationalGeneration,
} from "@/lib/agents/operational-integrity";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase<typeof fullSchema>;
let projectId: string;
let runnerId: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let consumeAgentSession: typeof import("@/lib/agents/launch").consumeAgentSession;

const OPEN = "```json maister:output";
const CLOSE = "```";

const CONTRACT: RunResultContract = {
  kind: "agent_profile",
  profileName: "research",
  schemaRef: "rah@abcdef123456:research-result.v1",
  schemaVersion: 1,
  sha256: "f".repeat(64),
  required: true,
  schema: {
    schemaVersion: 1,
    fields: [
      { name: "summary", type: "string", required: true },
      {
        name: "outcome",
        type: "enum",
        required: true,
        options: ["completed", "blocked"],
      },
      { name: "payload", type: "json" },
    ],
  },
  sourceFlowRevisionId: "rev-1",
};

/**
 * A scripted supervisor stream. `events` are yielded in order, so a test can
 * drive a permission round-trip (which RESETS the per-turn buffer) as well as a
 * plain single-turn exit.
 */
// The scripted stream observes the Run's real current assignment; terminal
// result publication must satisfy the same generation fence as dispatch.
async function scriptedApi(
  runId: string,
  events: unknown[],
): Promise<AgentExecution> {
  const scriptedEvents = events as SupervisorEvent[];
  const scripted = fakeAgentExecution({
    runId,
    events: scriptedEvents,
  });
  const { hosts, assignment } = await fakeExecutionHosts(db, {
    runId,
    fake: scripted.fake,
  });

  if (!assignment)
    throw new Error("Scripted agent fixture has no active assignment");
  const execution = await hosts.executionFor(runId, {
    assignmentId: assignment.id,
  });
  const terminal = scriptedEvents.findLast(
    (event) =>
      event.type === "session.exited" || event.type === "session.crashed",
  );

  if (terminal) {
    const [session] = await db
      .select()
      .from(fullSchema.runSessions)
      .where(eq(fullSchema.runSessions.runId, runId));

    if (!session)
      throw new Error("Scripted agent fixture has no logical session");
    // Model the provider's already-ingested terminal observation through the
    // real reducers. No owned prompt may skip the legacy consumer under test.
    expect(
      await db.transaction((tx) =>
        applyCreateAck(tx, {
          runId,
          sessionName: session.sessionName,
          assignmentId: assignment.id,
          nodeAttemptId: null,
          result: {
            sessionId: terminal.sessionId,
            acpSessionId: session.acpSessionId,
            steeringSupported: null,
          },
        }),
      ),
    ).toBe("applied");
    const terminalObservation = {
      ...terminal,
      sessionName: session.sessionName,
    };

    await scripted.fake.publishCanonical(
      buildEnvelope({
        commandId: randomUUID(),
        kind: "session.create",
        hostKey: scripted.fake.identity.hostKey,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        runId,
        payload: {},
      }),
      terminal.sessionId,
      terminalObservation,
    );

    expect(await projectCanonicalSessionLifecycle({ db, runId })).toMatchObject(
      {
        deferred: false,
        poisoned: false,
      },
    );
    const [incarnation] = await db
      .select()
      .from(fullSchema.runSessionIncarnations)
      .where(eq(fullSchema.runSessionIncarnations.runId, runId));

    expect(incarnation).toMatchObject({
      executionAssignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      hostSessionId: terminal.sessionId,
      state: terminal.type === "session.crashed" ? "crashed" : "exited",
    });
  }

  return { client: execution.client, admin: scripted.admin };
}

function chunk(text: string): unknown {
  return {
    type: "session.update",
    sessionId: "sup-1",
    monotonicId: 1,
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    },
  };
}

function exited(exitCode = 0): unknown {
  return {
    type: "session.exited",
    sessionId: "sup-1",
    monotonicId: 9,
    exitCode,
  };
}

async function seedAgentRun(args: {
  contract: RunResultContract | null;
  parentRunId?: string | null;
  kind?: "operational";
  workspace?: "none" | "worktree";
}): Promise<string> {
  const runId = randomUUID();

  await pool.query(
    `INSERT INTO "runs" ("id", "run_kind", "project_id", "status", "flow_version", "flow_revision",
       "result_contract", "parent_run_id", "root_run_id", "agent_workspace", "agent_kind")
     VALUES ($1, 'agent', $2, 'Running', 'agent', 'manual', $3::jsonb, $4, $4, $5, $6)`,
    [
      runId,
      projectId,
      args.contract ? JSON.stringify(args.contract) : null,
      args.parentRunId ?? null,
      args.workspace ?? "none",
      args.kind ?? null,
    ],
  );
  await pool.query(
    `INSERT INTO "run_sessions" ("id", "run_id", "session_name", "runner_snapshot", "runner_id")
     VALUES ($1, $2, 'default', '{"capabilityAgent":"claude"}'::jsonb, $3)`,
    [randomUUID(), runId, runnerId],
  );

  return runId;
}

async function getStatus(runId: string): Promise<string> {
  const r = await pool.query(`SELECT "status" FROM "runs" WHERE id = $1`, [
    runId,
  ]);

  return r.rows[0].status;
}

async function getResults(runId: string): Promise<RunResultRow[]> {
  return (await db
    .select()
    .from(schema.runResults)
    .where(eq(schema.runResults.runId, runId))
    .orderBy(asc(schema.runResults.revision))) as unknown as RunResultRow[];
}

async function getEvents(
  runId: string,
): Promise<{ kind: string; payload: Record<string, unknown> }[]> {
  const r = await pool.query(
    `SELECT "kind", "payload" FROM "domain_events" WHERE "run_id" = $1`,
    [runId],
  );

  return r.rows;
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "agent_run_result_test",
  });
  pool = testDatabase.pool;
  db = testDatabase.db;
  ({ consumeAgentSession } = await import("@/lib/agents/launch"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  for (const t of [
    "domain_events",
    "webhook_events",
    "execution_commands",
    "runs",
    "run_results",
    "run_sessions",
    "projects",
  ]) {
    await pool.query(`DELETE FROM "${t}"`);
  }
  projectId = randomUUID();
  runnerId = randomUUID();
  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', $3, 'main', 'maister/', '/tmp/maister.yaml', $4, 1)`,
    [
      projectId,
      `p-${projectId.slice(0, 8)}`,
      `/repos/${projectId}`,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
    ],
  );
  await (db as any)
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
});

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function seedOperationalRun(
  contract = operationalContractFixture(),
): Promise<{ runId: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), "operational-result-"));

  temporaryRoots.push(root);
  const repo = join(root, "repo");
  const cwd = join(root, "worktree");

  await mkdir(repo);
  const exec = promisify(execFile);
  const git = async (...args: string[]): Promise<void> => {
    await exec("git", ["-C", repo, ...args]);
  };

  await git("init", "-q", "-b", "main");
  await writeFile(join(repo, "source.ts"), "export const value = 1;\n");
  await git("add", ".");
  await git(
    "-c",
    "user.name=Operation",
    "-c",
    "user.email=operation@example.test",
    "commit",
    "-qm",
    "initial",
  );
  const runId = await seedAgentRun({
    contract,
    kind: "operational",
    workspace: "worktree",
  });

  await git("worktree", "add", "-q", "-b", `operation-${runId}`, cwd);
  const baseline = await captureOperationalGeneration(
    db,
    cwd,
    await captureOperationalBaseline(db, cwd, "worktree"),
    [],
  );

  await pool.query("UPDATE projects SET repo_path = $2 WHERE id = $1", [
    projectId,
    repo,
  ]);
  await pool.query(
    "UPDATE runs SET operational_integrity_baseline = $2::jsonb WHERE id = $1",
    [runId, JSON.stringify(baseline)],
  );
  await pool.query(
    "INSERT INTO workspaces(id,run_id,project_id,branch,worktree_path,parent_repo_path,base_commit) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [
      randomUUID(),
      runId,
      projectId,
      `operation-${runId}`,
      cwd,
      repo,
      baseline.head,
    ],
  );

  return { runId, cwd };
}

async function finishOperational(runId: string, text: string): Promise<void> {
  await consumeAgentSession({
    db,
    execution: await scriptedApi(runId, [chunk(text), exited(0)]),
    runId,
    sessionId: "sup-1",
  });
}

describe("operational result contract", () => {
  it("IT-CBO-08 publishes native observations and refuses unresolved operation or verification identities", async () => {
    const root = await mkdtemp(join(tmpdir(), "operational-evidence-package-"));

    temporaryRoots.push(root);
    await mkdir(join(root, "maister-agents"));
    const path = join(root, "maister-agents", "observe.md");
    const source = `---
name: Observe
description: Observe a configured component
kind: operational
completion: {contract: operational_evidence_v2}
workspace: worktree
mode: session
triggers: [manual]
risk_tier: read_only
---
Report evidence from the configured component.`;

    await writeFile(path, source);
    const manifest = maisterPackageManifestSchema.parse({
      schemaVersion: 1,
      name: "evidence-fixture",
      compat: { engine_min: "3.12.0" },
    });

    await expect(
      assertPackageOperationalContracts(root, {
        ...manifest,
        compat: { engine_min: "3.11.0" },
      }),
    ).rejects.toThrow(
      /operational_evidence_v2 requires package compat.engine_min >= 3\.12\.0/,
    );
    await assertPackageOperationalContracts(root, manifest);
    const contract = buildOperationalContract({
      parsed: parseAgentDefinition("evidence-fixture:observe", source),
      sourcePath: path,
      packageName: manifest.name,
      packageInstallId: "test-evidence-install",
      installedPath: root,
      manifest: {
        spec: manifest,
        inventory: { platformAgents: ["observe"], agents: [], skills: [] },
      },
      versionLabel: "v2-test",
      resolvedRevision: "b".repeat(40),
      execTrust: "trusted",
    });

    expect(
      frozenOperationalDefinition({
        agentKind: "operational",
        resultContract: contract,
      })?.parsed.completion,
    ).toEqual({ contract: "operational_evidence_v2" });
    expect(() =>
      frozenOperationalDefinition({
        agentKind: "operational",
        resultContract: { ...contract, promptAppendix: "Changed instructions" },
      }),
    ).toThrow(
      expect.objectContaining({
        details: { reason: "operational_snapshot_invalid" },
      }),
    );
    const observation = {
      ...operationalSuccessFixture(),
      schemaVersion: 2,
      findings: {
        schemaVersion: 1,
        findings: [
          {
            id: "component-uncertain",
            assertion:
              "The available evidence is insufficient to infer component health.",
            basis: "inferred",
            supporting: [],
            contradicting: [],
            missingEvidence: [
              {
                state: "absent",
                reason: "No health observation was requested.",
              },
            ],
            limitations: ["Health is unknown."],
            openQuestions: [],
            sourceFindings: [],
          },
        ],
        knowledgeProposals: [],
        selection: [],
      },
      operationIds: [],
      verificationIds: [],
    };
    const complete = async (report: unknown): Promise<string> => {
      const { runId } = await seedOperationalRun(contract);

      await pool.query(
        "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
        [
          runId,
          JSON.stringify({
            schemaVersion: 1,
            state: "complete",
            generation: 1,
            restrictions: [],
          }),
        ],
      );
      await finishOperational(
        runId,
        `${OPEN}\n${JSON.stringify(report)}\n${CLOSE}`,
      );

      return runId;
    };
    const observedRun = await complete(observation);
    const [observedResult] = await getResults(observedRun);

    expect(observedResult).toMatchObject({
      schemaVersion: 2,
      validity: "valid",
      revision: 1,
    });
    expect(projectNativeFindings(contract, observedResult.value)).toEqual(
      observation.findings,
    );
    expect(
      (await inspectOperationalOutcomes(db, [observedRun])).get(observedRun),
    ).toMatchObject({
      successful: true,
      resultRevision: 1,
      reportedResult: observation,
    });
    for (const field of ["operationIds", "verificationIds"] as const) {
      const runId = await complete({ ...observation, [field]: [randomUUID()] });

      expect(await getStatus(runId)).toBe("Failed");
      expect(await getResults(runId)).toMatchObject([
        {
          validity: "invalid",
          invalidReason: "reference_invalid",
          schemaVersion: 2,
        },
      ]);
      expect(
        (await inspectOperationalOutcomes(db, [runId])).get(runId),
      ).toMatchObject({
        successful: false,
        reportedResult: null,
        validationDiagnostics: [
          { code: "evidence_reference_unavailable", path: field },
        ],
      });
    }
    const claimedReceipt = await complete({
      ...observation,
      references: [
        { kind: "operation_receipt", id: randomUUID(), state: "confirmed" },
      ],
    });

    expect(
      (await inspectOperationalOutcomes(db, [claimedReceipt])).get(
        claimedReceipt,
      ),
    ).toMatchObject({
      successful: false,
      reportedResult: null,
      validationDiagnostics: [
        {
          code: "operation_receipt_requires_server_reference",
          path: "references[0].kind",
        },
      ],
    });
  });

  it.each([0, 1])(
    "IT-OPR-01 completes a worktree operation with %i created tasks as Done without delivery",
    async (created) => {
      const { runId } = await seedOperationalRun();
      const value = {
        ...operationalSuccessFixture(),
        counts: {
          scanned: created,
          attempted: created,
          completed: created,
          failed: 0,
          skipped: 0,
          created,
        },
        references: created
          ? [{ kind: "task", id: "task-1", state: "confirmed" }]
          : [],
      };

      await finishOperational(
        runId,
        `${OPEN}\n${JSON.stringify(value)}\n${CLOSE}`,
      );
      const row = (
        await pool.query(
          "SELECT status, operational_terminal, operational_cleanup, promoted_head_sha, merge_commit_sha FROM runs WHERE id=$1",
          [runId],
        )
      ).rows[0];

      expect(row).toMatchObject({
        status: "Done",
        promoted_head_sha: null,
        merge_commit_sha: null,
        operational_terminal: {
          effectiveOutcome: "success",
          successful: true,
          validation: "valid",
          integrity: "clean",
          resultRevision: 1,
        },
        // This scripted fixture owns no managed host workspace. Its committed
        // success is independent from the fenced disposal retry.
        operational_cleanup: {
          state: "retry",
          attempts: 1,
          errorCode: "operational_cleanup_failed",
        },
      });
      expect(
        (await getEvents(runId)).filter((event) => event.kind === "run.done"),
      ).toHaveLength(1);
      expect(
        (await getEvents(runId)).some((event) => event.kind === "run.review"),
      ).toBe(false);
    },
  );

  it("IT-OPR-02 IT-EDGE-OPR-01 preserves partial confirmed creation and HTTP 403 as structured failures", async () => {
    const partial = {
      ...operationalBlockedFixture(),
      outcome: "partial",
      coverage: { state: "incomplete", remainingKnown: null },
      counts: {
        scanned: 1,
        attempted: 1,
        completed: 0,
        failed: 1,
        skipped: 0,
        created: 1,
      },
      references: [
        { kind: "task", id: "confirmed-task", state: "confirmed" },
        { kind: "operation_receipt", id: "pending-write", state: "unresolved" },
      ],
    };

    for (const value of [
      partial,
      operationalBlockedFixture(),
      { ...operationalBlockedFixture(), outcome: "failed" },
    ]) {
      const { runId } = await seedOperationalRun();

      await finishOperational(
        runId,
        `${OPEN}\n${JSON.stringify(value)}\n${CLOSE}`,
      );
      expect(await getStatus(runId)).toBe("Failed");
      const receipt = (
        await pool.query("SELECT operational_terminal FROM runs WHERE id=$1", [
          runId,
        ])
      ).rows[0].operational_terminal;

      expect(receipt).toMatchObject({
        effectiveOutcome: value.outcome,
        successful: false,
        validation: "valid",
        resultRevision: 1,
      });
      expect((await getResults(runId))[0].value).toEqual(value);
      expect(
        (await getEvents(runId)).some(
          (event) => event.kind === "run.done" || event.kind === "run.review",
        ),
      ).toBe(false);
    }
  });

  it("IT-EDGE-OPR-02 IT-EDGE-OPR-03 rejects absent, malformed and contradictory results", async () => {
    const base = operationalSuccessFixture();

    for (const value of [
      null,
      "{broken",
      { ...base, counts: { ...base.counts, scanned: -1 } },
      { ...base, coverage: { state: "complete", remainingKnown: null } },
      {
        ...base,
        references: [
          {
            kind: "other",
            id: "x",
            state: "confirmed",
            url: "javascript:alert(1)",
          },
        ],
      },
      { ...base, unknown: true },
    ]) {
      const { runId } = await seedOperationalRun();

      await finishOperational(
        runId,
        value === null
          ? "Finished successfully."
          : `${OPEN}\n${typeof value === "string" ? value : JSON.stringify(value)}\n${CLOSE}`,
      );
      expect(await getStatus(runId)).toBe("Failed");
      expect((await getResults(runId))[0]).toMatchObject({
        validity: "invalid",
        value: null,
      });
      expect(
        (
          await pool.query(
            "SELECT operational_terminal FROM runs WHERE id=$1",
            [runId],
          )
        ).rows[0].operational_terminal,
      ).toMatchObject({
        successful: false,
        effectiveOutcome: "failed",
        validation: "invalid",
      });
    }
  });

  it("IT-OPR-03 IT-EDGE-OPL-03 records cancellation and crash once, atomically with the cleanup intent", async () => {
    const { prepareAgentRunFinalization } =
      await import("@/lib/agents/finalization");

    for (const status of ["Abandoned", "Crashed"] as const) {
      const { runId } = await seedOperationalRun();
      const prepared = await prepareAgentRunFinalization(runId, status, { db });
      const lateSuccess = await prepareAgentRunFinalization(runId, "Done", {
        db,
        finalText: `${OPEN}\n${JSON.stringify(operationalSuccessFixture())}\n${CLOSE}`,
      });

      await expect(
        db.transaction(async (tx) => {
          expect((await prepared.apply(tx)).finalized).toBe(true);
          throw new Error("test rollback");
        }),
      ).rejects.toThrow("test rollback");
      expect(await getStatus(runId)).toBe("Running");
      expect(await getResults(runId)).toEqual([]);
      const results = await Promise.all([
        db.transaction((tx) => prepared.apply(tx)),
        db.transaction((tx) => prepared.apply(tx)),
      ]);

      expect(results.filter((result) => result.finalized)).toHaveLength(1);
      expect(
        (await db.transaction((tx) => lateSuccess.apply(tx))).finalized,
      ).toBe(false);
      const row = (
        await pool.query(
          "SELECT status, operational_terminal, operational_cleanup FROM runs WHERE id=$1",
          [runId],
        )
      ).rows[0];

      expect(row).toMatchObject({
        status,
        operational_terminal: {
          status,
          successful: false,
          resultRevision: null,
        },
        operational_cleanup: {
          state: status === "Crashed" ? "retained" : "armed",
        },
      });
      expect(await getResults(runId)).toHaveLength(0);
      expect(
        (await getEvents(runId)).filter(
          (event) =>
            event.kind ===
            (status === "Crashed" ? "run.crashed" : "run.abandoned"),
        ),
      ).toHaveLength(1);
    }
  });

  it("IT-OPR-04 keeps reported success as evidence while a source violation becomes effective failure", async () => {
    const { runId, cwd } = await seedOperationalRun();

    await writeFile(join(cwd, "unexpected.ts"), "unexpected source");
    await finishOperational(
      runId,
      `${OPEN}\n${JSON.stringify(operationalSuccessFixture())}\n${CLOSE}`,
    );
    expect(await getStatus(runId)).toBe("Failed");
    expect(
      (
        await pool.query("SELECT operational_terminal FROM runs WHERE id=$1", [
          runId,
        ])
      ).rows[0].operational_terminal,
    ).toMatchObject({
      effectiveOutcome: "failed",
      successful: false,
      validation: "valid",
      integrity: "changed",
    });
    expect((await getResults(runId))[0].value).toMatchObject({
      outcome: "success",
    });
  });
});

// ADR-165 AC-23 / spec C-5.7, C-8. Driven through the REAL `consumeAgentSession`
// with a scripted stream, so the per-turn buffering, the finalize transaction,
// the status decision and the emit are all the production ones.

const VALID_VALUE = {
  summary: "auth uses a shared verifier",
  outcome: "completed",
  payload: { entrypoints: ["lib/auth/verify.ts"], depth: { nested: true } },
};

describe("agent public result — the happy path", () => {
  it("a valid sentinel publishes a valid row and settles Done", async () => {
    const runId = await seedAgentRun({ contract: CONTRACT });

    await consumeAgentSession({
      db,
      execution: await scriptedApi(runId, [
        chunk(
          `Working...\n${OPEN}\n${JSON.stringify(VALID_VALUE)}\n${CLOSE}\n`,
        ),
        exited(0),
      ]),
      runId,
      sessionId: "sup-1",
    });

    expect(await getStatus(runId)).toBe("Done");

    const rows = await getResults(runId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      validity: "valid",
      producerKind: "agent_session",
      producerRef: "session:default",
      schemaRef: CONTRACT.schemaRef,
    });
    // Undeclared nesting inside a `json` field survives exactly.
    expect(rows[0].value).toEqual(VALID_VALUE);

    const done = (await getEvents(runId)).find((e) => e.kind === "run.done");

    expect(done?.payload).toMatchObject({ resultStatus: "valid" });
  }, 60_000);

  it("a delegated child's run.review carries the result status alongside its cause", async () => {
    const parentRunId = await seedAgentRun({ contract: null });
    const runId = await seedAgentRun({
      contract: CONTRACT,
      parentRunId,
      workspace: "worktree",
    });

    await pool.query(
      `INSERT INTO "workspaces" ("id", "run_id", "project_id", "branch", "worktree_path", "parent_repo_path")
       VALUES ($1, $2, $3, 'feature/x', $4, '/repos/x')`,
      [randomUUID(), runId, projectId, `/tmp/wt-${runId}`],
    );

    await consumeAgentSession({
      db,
      execution: await scriptedApi(runId, [
        chunk(`${OPEN}\n${JSON.stringify(VALID_VALUE)}\n${CLOSE}\n`),
        exited(0),
      ]),
      runId,
      sessionId: "sup-1",
    });

    expect(await getStatus(runId)).toBe("Review");

    const review = (await getEvents(runId)).find(
      (e) => e.kind === "run.review",
    );

    expect(review?.payload).toMatchObject({
      cause: "agent_exit",
      resultStatus: "valid",
    });
  }, 60_000);
});

describe("agent public result — the D10 failure table", () => {
  it("an ABSENT result on a required contract fails the run with result_missing", async () => {
    const parentRunId = await seedAgentRun({ contract: null });
    const runId = await seedAgentRun({ contract: CONTRACT, parentRunId });

    await consumeAgentSession({
      db,
      execution: await scriptedApi(runId, [
        chunk("I finished, no block."),
        exited(0),
      ]),
      runId,
      sessionId: "sup-1",
    });

    expect(await getStatus(runId)).toBe("Failed");

    const rows = await getResults(runId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      validity: "invalid",
      invalidReason: "result_missing",
      value: null,
    });

    // The parent must be woken by a FAILURE, not by a `run.done` that would
    // read as success.
    const events = await getEvents(runId);

    expect(events.some((e) => e.kind === "run.done")).toBe(false);
    expect(events.find((e) => e.kind === "run.failed")?.payload).toMatchObject({
      reason: "result_missing",
      resultStatus: "unavailable",
      cause: { code: "CONFIG", reason: "result_missing", source: "agent" },
    });
  }, 60_000);

  const INVALID_CASES: Array<{
    name: string;
    block: string;
    reason: string;
  }> = [
    {
      name: "a schema mismatch (wrong enum member)",
      block: JSON.stringify({ summary: "s", outcome: "nope" }),
      reason: "schema_mismatch",
    },
    {
      name: "a missing required field",
      block: JSON.stringify({ outcome: "completed" }),
      reason: "schema_mismatch",
    },
    {
      name: "an unsafe key",
      block: '{"summary":"s","outcome":"completed","__proto__":{"x":1}}',
      reason: "unsafe_key",
    },
    {
      name: "malformed JSON",
      block: "{ not json at all",
      reason: "malformed_json",
    },
    {
      name: "a non-object payload",
      block: '"just a string"',
      reason: "schema_mismatch",
    },
  ];

  it.each(INVALID_CASES)(
    "$name records an invalid row with reason $reason and fails the run",
    async ({ block, reason }) => {
      const runId = await seedAgentRun({ contract: CONTRACT });

      await consumeAgentSession({
        db,
        execution: await scriptedApi(runId, [
          chunk(`${OPEN}\n${block}\n${CLOSE}\n`),
          exited(0),
        ]),
        runId,
        sessionId: "sup-1",
      });

      expect(await getStatus(runId)).toBe("Failed");

      const rows = await getResults(runId);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        validity: "invalid",
        invalidReason: reason,
        value: null,
      });
      expect(
        (await getEvents(runId)).find((e) => e.kind === "run.failed")?.payload,
      ).toMatchObject({
        reason: "result_invalid",
        cause: { code: "CONFIG", reason: "result_invalid", source: "agent" },
      });
    },
    60_000,
  );

  it("a NON-clean exit never publishes, even with a valid block in the buffer", async () => {
    const runId = await seedAgentRun({ contract: CONTRACT });

    await consumeAgentSession({
      db,
      execution: await scriptedApi(runId, [
        chunk(`${OPEN}\n${JSON.stringify(VALID_VALUE)}\n${CLOSE}\n`),
        exited(1),
      ]),
      runId,
      sessionId: "sup-1",
    });

    expect(await getStatus(runId)).toBe("Failed");
    expect(await getResults(runId)).toHaveLength(0);
  }, 60_000);

  it("a NULL contract parses nothing at all", async () => {
    const runId = await seedAgentRun({ contract: null });

    await consumeAgentSession({
      db,
      execution: await scriptedApi(runId, [
        chunk(`${OPEN}\n{"anything":true}\n${CLOSE}\n`),
        exited(0),
      ]),
      runId,
      sessionId: "sup-1",
    });

    expect(await getStatus(runId)).toBe("Done");
    expect(await getResults(runId)).toHaveLength(0);
  }, 60_000);
});

describe("agent public result — per-turn buffering", () => {
  // The contract is "the block that ends the COMPLETING turn". A block from an
  // earlier turn, before a permission round-trip, must not be mistaken for it.
  it("resets the buffer when a new prompt turn begins after a permission answer", async () => {
    const runId = await seedAgentRun({ contract: CONTRACT });
    const stale = JSON.stringify({ summary: "STALE", outcome: "blocked" });
    const fresh = JSON.stringify({ summary: "FRESH", outcome: "completed" });

    await consumeAgentSession({
      db,
      execution: await scriptedApi(runId, [
        chunk(`${OPEN}\n${stale}\n${CLOSE}\n`),
        {
          type: "session.permission_request",
          sessionId: "sup-1",
          monotonicId: 2,
          requestId: "req-1",
          toolCall: { name: "Bash" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        // The next update ends the permission wait AND starts a new turn.
        chunk(`${OPEN}\n${fresh}\n${CLOSE}\n`),
        exited(0),
      ]),
      runId,
      sessionId: "sup-1",
    });

    const rows = await getResults(runId);

    expect(rows).toHaveLength(1);
    expect((rows[0].value as { summary: string }).summary).toBe("FRESH");
  }, 60_000);
});

// ADR-165 AC-24 / crash window W4: a child that dies mid-turn never publishes.
// The collect side of the same window — `unavailable` with a NULL
// `resultFailure` — is owned by collect-v2.integration.test.ts.
describe("W4 — death before the finalize transaction", () => {
  it("a supervisor-reported crash finalizes Crashed and publishes NOTHING", async () => {
    const parentRunId = await seedAgentRun({ contract: null });
    const runId = await seedAgentRun({ contract: CONTRACT, parentRunId });

    await consumeAgentSession({
      db,
      execution: await scriptedApi(runId, [
        // A valid block was already buffered — it still must not be published:
        // the run did not finish, so what it emitted is not an answer.
        chunk(`${OPEN}\n${JSON.stringify(VALID_VALUE)}\n${CLOSE}\n`),
        { type: "session.crashed", sessionId: "sup-1", monotonicId: 5 },
      ]),
      runId,
      sessionId: "sup-1",
    });

    expect(await getStatus(runId)).toBe("Crashed");
    expect(await getResults(runId)).toHaveLength(0);

    // The parent is still woken — by a CRASH, which it must handle as a failure
    // rather than waiting forever.
    const events = await getEvents(runId);

    // B6: the prose reason ("supervisor reported session crash") stays on
    // the payload and never reaches the cause.
    expect(events.find((e) => e.kind === "run.crashed")?.payload.cause).toEqual(
      { code: "CRASH", source: "agent" },
    );
    expect(events.some((e) => e.kind === "run.done")).toBe(false);
  }, 60_000);

  it("a run whose process simply died leaves no rows at all (nothing ran)", async () => {
    const runId = await seedAgentRun({ contract: CONTRACT });

    // No consumer, no events — the shape reconcile later classifies as Crashed.
    expect(await getResults(runId)).toHaveLength(0);
    expect(await getStatus(runId)).toBe("Running");
  }, 60_000);
});

describe("standalone agent_task result contract (T08 / DAD-01)", () => {
  async function seedPrimaryTaskAgentRun(args?: {
    workspace?: "worktree" | "none";
    withArtifact?: { id: string; hash: string };
  }): Promise<{
    runId: string;
    taskId: string;
    linkId: string;
    intentId: string;
    agentId: string;
    userId: string;
    contract: RunResultContract;
  }> {
    const { buildAgentTaskContract } = await import(
      "@/lib/run-results/agent-task-schema"
    );
    const { createHash } = await import("node:crypto");
    const contract = buildAgentTaskContract();
    const agentId = `team-${randomUUID().slice(0, 8)}:developer`;
    const linkId = randomUUID();
    const taskId = randomUUID();
    const intentId = randomUUID();
    const runId = randomUUID();
    const userId = await seedActiveUser(testDatabase.db);
    const baseCommit = "a".repeat(40);
    const defSha = "b".repeat(64);
    const digest = createHash("sha256").update(runId).digest("hex");
    const workspace = args?.workspace ?? "worktree";
    const taskNumber = Math.floor(Math.random() * 1_000_000) + 10;

    await pool.query(
      `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "kind", "mode", "triggers", "risk_tier", "source_path", "enabled")
       VALUES ($1, $2, 'v1.0.0', 'git', 'Developer', 'Task dev', $3, 'code_delivery', 'session', '["manual"]'::jsonb, 'workspace_write', '/tmp/dev.md', true)`,
      [agentId, agentId.split(":")[0], workspace],
    );
    await pool.query(
      `INSERT INTO "agent_project_links" ("id", "project_id", "agent_id", "enabled", "task_participation", "link_revision")
       VALUES ($1, $2, $3, true, 'manual', 1)`,
      [linkId, projectId, agentId],
    );
    await pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, $3, 'Implement feature', 'Build it cleanly', 'InFlight', 1, $4, 1, 'explicit', 1)`,
      [taskId, projectId, taskNumber, linkId],
    );

    const witness = {
      version: 1,
      role: "primary",
      targetKind: "agent",
      flowId: null,
      attachmentId: linkId,
      targetRevision: 1,
      inputRevision: 1,
      attachmentDigest: digest,
      resultContractSha256: contract.sha256,
      predecessorRunId: null,
    };

    const settingsSnapshot = {
      version: 2,
      kind: "agent",
      flowId: null,
      flowRefId: null,
      flowRevisionId: null,
      packageInstallId: "pkg-1",
      agentId,
      definitionSha256: defSha,
      workspace,
      baseBranch: "main",
      baseCommit: workspace === "worktree" ? baseCommit : null,
      targetBranch: "main",
      promotionMode: "local_merge",
      capabilityResolutionDigest: digest,
      resolvedCapabilitySet: null,
      taskSettingsDigest: digest,
      resolutionToken: digest,
      sessions: [
        {
          sessionName: "default",
          runnerId,
          runnerSnapshot: {
            id: runnerId,
            adapter: "claude",
            capabilityAgent: "claude",
            model: "sonnet",
          },
          runnerConfigDigest: digest,
        },
      ],
      autoPromote: false,
      executionPolicy: { preset: "supervised" },
      deliveryPolicy: {
        strategy: "local_merge",
        push: "never",
        trigger: "manual",
      },
    };
    const inputSnapshot = {
      version: 2,
      projectId,
      taskId,
      number: taskNumber,
      title: "Implement feature",
      prompt: "Build it cleanly",
      statementRevision: 1,
      sourceVersion: 1,
      target: "main",
      deliveryTarget: "main",
      clarifications: [],
    };
    const preparationIdentity = {
      version: 2,
      kind: "agent",
      runId,
      taskAttemptNumber: 1,
      workspace,
      branch: workspace === "worktree" ? `maister/${runId}` : null,
      parentRepoPath: workspace === "worktree" ? `/repos/${projectId}` : null,
      worktreePath: `/tmp/wt-${runId}`,
      runtimePath: `/tmp/rt-${runId}`,
      resourceId: digest,
      incarnationId: randomUUID(),
      baseCommit: workspace === "worktree" ? baseCommit : null,
      inputDigest: digest,
      settingsDigest: digest,
    };
    const taskAdmissionSnapshot = {
      version: 2,
      policyVersion: 2,
      mode: "manual",
      basis: "manual",
      intentId,
      inputRevision: 1,
      qualificationId: null,
      qualificationRevision: null,
      evidenceTarget: "main",
      evidenceSha: workspace === "worktree" ? baseCommit : null,
      parent: null,
    };

    await pool.query("BEGIN");
    try {
      await pool.query(
        `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
      );
      await pool.query(
        `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
      );
      await pool.query(
        `INSERT INTO "task_launch_intents" (
           "id", "schema_version", "project_id", "task_id", "task_revision", "input_revision",
           "principal_kind", "principal_id", "actor_user_id", "launch_source", "operation",
           "request_key", "payload_digest", "input_digest", "settings_digest",
           "input_snapshot", "settings_snapshot", "basis", "execution_witness",
           "reservation_lane", "state", "due_at"
         , agent_link_id) VALUES (
           $1, 1, $2, $3, 1, 1,
           'session_user', $4, $4, 'web', 'launch',
           $5, $6, $6, $6,
           $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
           'ordinary', 'queued', clock_timestamp()
         , $10::jsonb->>'attachmentId')`,
        [
          intentId,
          projectId,
          taskId,
          userId,
          `rk-${runId}`,
          digest,
          JSON.stringify(inputSnapshot),
          JSON.stringify(settingsSnapshot),
          JSON.stringify({ kind: "manual", userId }),
          JSON.stringify(witness),
        ],
      );
      await pool.query(
        `UPDATE "task_launch_intents"
           SET "state" = 'preparing',
               "state_version" = 2,
               "lease_token" = 'lease-1',
               "lease_expires_at" = clock_timestamp() + interval '50 seconds',
               "preparation_identity" = $2::jsonb,
               "preparation_phase" = 'reserved'
         WHERE "id" = $1`,
        [intentId, JSON.stringify(preparationIdentity)],
      );
      await pool.query(
        `INSERT INTO "runs" (
           "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
           "status", "flow_version", "flow_revision", "agent_workspace",
           "task_launch_intent_id", "task_admission_snapshot",
           "execution_role", "primary_attempt_number", "execution_witness",
           "execution_policy", "result_contract",
           "launched_at", "activity_sort_at", "activity_timestamp_provenance",
           "agent_activity_snapshot"
         , agent_link_id) VALUES (
           $1, 'agent', 'code_delivery', $2, $3, $4, $4,
           'Pending', 'agent', 'manual', $5,
           $6, $7::jsonb,
           'primary', 1, $8::jsonb,
           '{"preset":"supervised"}'::jsonb, $9::jsonb,
           now(), now(), 'launch',
           $10::jsonb
         , $8::jsonb->>'attachmentId')`,
        [
          runId,
          projectId,
          taskId,
          agentId,
          workspace,
          intentId,
          JSON.stringify(taskAdmissionSnapshot),
          JSON.stringify(witness),
          JSON.stringify(contract),
          JSON.stringify({
            version: 1,
            agentId,
            definitionSha256: defSha,
            packageInstallId: "pkg-1",
            packageName: agentId.split(":")[0],
            versionLabel: "v1.0.0",
          }),
        ],
      );
      await pool.query(
        `UPDATE "task_launch_intents"
           SET "state" = 'run_bound',
               "state_version" = 3,
               "run_id" = $2,
               "original_run_id" = $2,
               "lease_token" = NULL,
               "lease_expires_at" = NULL,
               "preparation_phase" = 'run_bound'
         WHERE "id" = $1`,
        [intentId, runId],
      );
      await pool.query(
        `UPDATE "runs" SET "status" = 'Running' WHERE "id" = $1`,
        [runId],
      );
      await pool.query(
        `INSERT INTO "run_sessions" ("id", "run_id", "session_name", "runner_snapshot", "runner_id")
         VALUES ($1, $2, 'default', '{"capabilityAgent":"claude"}'::jsonb, $3)`,
        [randomUUID(), runId, runnerId],
      );
      if (args?.withArtifact) {
        await pool.query(
          `INSERT INTO "artifact_instances" (
             "id", "run_id", "kind", "producer", "locator", "hash", "validity"
           ) VALUES ($1, $2, 'test_report', 'runner', '{"kind":"file","path":"report.json"}'::jsonb, $3, 'current')`,
          [args.withArtifact.id, runId, args.withArtifact.hash],
        );
      }
      await pool.query("COMMIT");
    } catch (err) {
      await pool.query("ROLLBACK");
      throw err;
    }

    return { runId, taskId, linkId, intentId, contract, agentId, userId };
  }

  it("IT-DAD-01 pins agent_task contract, appends instructions across initial and resumed turns, validates retained artifacts atomically, and enforces complete/partial/blocked/invalid outcomes", async () => {
    const {
      AGENT_TASK_CONTRACT_SHA256,
      buildAgentTaskContract,
      isAgentTaskResultCompletable,
      parseAgentTaskResult,
    } = await import("@/lib/run-results/agent-task-schema");
    const { agentTaskCompletionPrompt } = await import(
      "@/lib/agents/launch-contract"
    );
    const { admitAgentGenerationTurn } = await import(
      "@/lib/agents/generation-turn"
    );
    const { mintAssignment } = await import(
      "@/lib/execution-host/assignments"
    );

    const contract = buildAgentTaskContract();

    expect(contract).toMatchObject({
      kind: "agent_task",
      schemaVersion: 1,
      required: true,
      sha256: AGENT_TASK_CONTRACT_SHA256,
      schemaRef: `maister:agent_task@${AGENT_TASK_CONTRACT_SHA256}`,
    });

    // 1. Prompt appendix is appended idempotently on initial and resumed turns.
    const initialPrompt = agentTaskCompletionPrompt(
      { agentKind: "code_delivery", resultContract: contract },
      "Implement the endpoint",
    );

    expect(initialPrompt).toContain("maister:output");
    expect(initialPrompt).toContain("reportedChecks");
    expect(initialPrompt).toContain("observedChecks");
    expect(
      agentTaskCompletionPrompt(
        { agentKind: "code_delivery", resultContract: contract },
        initialPrompt,
      ),
    ).toBe(initialPrompt);

    // 1b. Resumed generation turn also receives the agent_task completion appendix.
    const resumeRun = await seedPrimaryTaskAgentRun();
    const { host } = await fakeExecutionHosts(db);
    const resumeTurn = await db.transaction(async (tx) => {
      const assignment = await mintAssignment(tx, {
        runId: resumeRun.runId,
        hostId: host.id,
        reason: "resume",
      });

      return admitAgentGenerationTurn(tx, {
        runId: resumeRun.runId,
        assignmentId: assignment.id,
        variant: "resume",
        prompt: "Continue after human reply and finalize.",
      });
    });

    expect(resumeTurn.prompt).toContain("maister:output");
    expect(resumeTurn.prompt).toContain(contract.promptAppendix);

    // 2. Valid complete output with verified retained artifact lands in Review and is completable.
    const artifactId = randomUUID();
    const artifactHash = "c".repeat(64);
    const completeRun = await seedPrimaryTaskAgentRun({
      withArtifact: { id: artifactId, hash: artifactHash },
    });
    const packageName = completeRun.agentId.split(":")[0];

    await db.insert(fullSchema.packageInstalls).values({
      id: "pkg-1",
      name: packageName,
      versionLabel: "v1.0.0",
      sourceUrl: "file:///tmp/dev",
      resolvedRevision: "a".repeat(40),
      manifest: { schemaVersion: 1, name: packageName },
      manifestDigest: "b".repeat(64),
      installedPath: "/tmp/dev",
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(fullSchema.projectPackageAttachments).values({
      id: randomUUID(),
      projectId,
      packageName,
      packageInstallId: "pkg-1",
    });
    const sourceId = randomUUID();
    const value = { summary: "Reviewed design" };
    const restrictions = [{ kind: "project_context" as const, projectId }];

    await db.insert(fullSchema.runs).values({
      id: sourceId,
      projectId,
      runKind: "flow",
      status: "Done",
      flowVersion: "1.0.0",
      knowledgeAccess: { schemaVersion: 1, state: "complete", generation: 1, restrictions },
    });
    await db.insert(fullSchema.runResults).values({
      id: randomUUID(),
      runId: sourceId,
      revision: 1,
      validity: "valid",
      schemaRef: "design@abcdef123456:result",
      schemaSha256: "c".repeat(64),
      schemaVersion: 1,
      producerKind: "flow_node",
      producerRef: "design",
      value,
      valueBytes: Buffer.byteLength(JSON.stringify(value)),
      engineVersion: "3.19.0",
    });

    const completePayload = {
      schemaVersion: 1,
      outcome: "complete",
      summary: "Implemented the endpoint and added tests.",
      work: {
        summary: "Added route handler and integration coverage.",
        changedPaths: ["web/app/api/example/route.ts"],
      },
      verification: {
        reportedChecks: [
          {
            name: "unit tests",
            status: "passed",
            command: "pnpm test:unit",
          },
        ],
        observedChecks: [],
      },
      limitations: [],
      evidenceReferences: [
        { kind: "artifact", artifactId, sha256: artifactHash },
        { kind: "result", id: sourceId, revision: 1, sha256: contentDigest(value) },
      ],
    };

    await consumeAgentSession({
      db,
      execution: await scriptedApi(completeRun.runId, [
        chunk(`Finished work.\n${OPEN}\n${JSON.stringify(completePayload)}\n${CLOSE}\n`),
        exited(0),
      ]),
      runId: completeRun.runId,
      sessionId: "sup-1",
    });

    expect(await getStatus(completeRun.runId)).toBe("Review");
    const completeResults = await getResults(completeRun.runId);

    expect(completeResults).toHaveLength(1);
    expect(completeResults[0]).toMatchObject({
      revision: 1,
      validity: "valid",
      producerKind: "agent_session",
      producerRef: "session:default",
      schemaRef: contract.schemaRef,
      schemaSha256: contract.sha256,
      schemaVersion: 1,
    });
    expect(parseAgentTaskResult(completeResults[0].value)?.outcome).toBe(
      "complete",
    );
    expect(isAgentTaskResultCompletable(completeResults[0].value)).toBe(true);
    const [published] = await db
      .select({ capture: fullSchema.runs.knowledgeAccess })
      .from(fullSchema.runs)
      .where(eq(fullSchema.runs.id, completeRun.runId));

    expect(published.capture?.restrictions).toEqual(restrictions);
    const memberId = randomUUID();
    const verifyViewer = () => db.transaction((tx) =>
      verifyAgentTaskNonArtifactEvidenceForViewer(tx, {
        projectId,
        viewerUserId: completeRun.userId,
        runId: completeRun.runId,
        resultValue: completeResults[0].value,
      }),
    );

    await db.insert(fullSchema.projectMembers).values({
      id: memberId, projectId, userId: completeRun.userId, role: "member",
    });
    await expect(verifyViewer()).resolves.toBeUndefined();
    await db.update(fullSchema.projectMembers)
      .set({ role: "viewer" })
      .where(eq(fullSchema.projectMembers.id, memberId));
    await expect(verifyViewer()).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "evidence_changed" },
    });

    // 3. Valid partial and blocked outcomes stay readable in Review but are non-completable.
    for (const nonComplete of [
      {
        schemaVersion: 1,
        outcome: "partial",
        summary: "Implemented parser; formatter pending.",
        work: { summary: "Updated parser module." },
        verification: { reportedChecks: [] },
        limitations: ["Formatter changes remain uncommitted."],
      },
      {
        schemaVersion: 1,
        outcome: "blocked",
        summary: "Blocked on API naming confirmation.",
        work: { summary: "Prepared draft changes in worktree." },
        verification: { reportedChecks: [] },
        limitations: ["Needs human confirmation before merge."],
        outstandingIssues: [
          {
            severity: "blocker",
            summary: "Confirm public query parameter name.",
            nextAction: "Reply with preferred parameter name and rerun.",
          },
        ],
      },
    ]) {
      const seeded = await seedPrimaryTaskAgentRun();

      await consumeAgentSession({
        db,
        execution: await scriptedApi(seeded.runId, [
          chunk(`${OPEN}\n${JSON.stringify(nonComplete)}\n${CLOSE}\n`),
          exited(0),
        ]),
        runId: seeded.runId,
        sessionId: "sup-1",
      });

      expect(await getStatus(seeded.runId)).toBe("Review");
      const rows = await getResults(seeded.runId);

      expect(rows).toHaveLength(1);
      expect(rows[0].validity).toBe("valid");
      expect(isAgentTaskResultCompletable(rows[0].value)).toBe(false);
    }

    // 4. Negative controls: missing, malformed, ambiguous (2 blocks), schema mismatch (blocked without next action/limitations), and invalid/mismatched artifact reference all fail explicitly.
    const ambiguousArtifactId = randomUUID();
    const negativeCases: Array<{
      name: string;
      text: string;
      expectedReason: string;
      withArtifact?: { id: string; hash: string };
    }> = [
      {
        name: "missing output block",
        text: "All done! Tests passed.",
        expectedReason: "result_missing",
      },
      {
        name: "malformed JSON",
        text: `${OPEN}\n{"schemaVersion":1, broken\n${CLOSE}\n`,
        expectedReason: "malformed_json",
      },
      {
        name: "ambiguous multiple output blocks",
        text: `${OPEN}\n${JSON.stringify({
          ...completePayload,
          evidenceReferences: [
            { kind: "artifact", artifactId: ambiguousArtifactId, sha256: artifactHash },
          ],
        })}\n${CLOSE}\nWait, actually:\n${OPEN}\n${JSON.stringify({
          ...completePayload,
          summary: "Second block",
          evidenceReferences: [
            { kind: "artifact", artifactId: ambiguousArtifactId, sha256: artifactHash },
          ],
        })}\n${CLOSE}\n`,
        expectedReason: "malformed_json",
        withArtifact: { id: ambiguousArtifactId, hash: artifactHash },
      },
      {
        name: "blocked outcome without explanation or next action",
        text: `${OPEN}\n${JSON.stringify({
          schemaVersion: 1,
          outcome: "blocked",
          summary: "Blocked.",
          work: { summary: "No details." },
          verification: { reportedChecks: [] },
          limitations: [],
        })}\n${CLOSE}\n`,
        expectedReason: "schema_mismatch",
      },
      {
        name: "forged artifact reference",
        text: `${OPEN}\n${JSON.stringify({
          ...completePayload,
          evidenceReferences: [
            { kind: "artifact", artifactId: randomUUID(), sha256: "d".repeat(64) },
          ],
        })}\n${CLOSE}\n`,
        expectedReason: "reference_invalid",
      },
      {
        name: "mismatched retained artifact hash",
        text: `${OPEN}\n${JSON.stringify({
          ...completePayload,
          evidenceReferences: [
            { kind: "artifact", artifactId: "art-mismatch", sha256: "e".repeat(64) },
          ],
        })}\n${CLOSE}\n`,
        expectedReason: "reference_invalid",
        withArtifact: { id: "art-mismatch", hash: "1".repeat(64) },
      },
    ];

    for (const neg of negativeCases) {
      const seeded = await seedPrimaryTaskAgentRun({
        withArtifact: neg.withArtifact,
      });

      await consumeAgentSession({
        db,
        execution: await scriptedApi(seeded.runId, [
          chunk(neg.text),
          exited(0),
        ]),
        runId: seeded.runId,
        sessionId: "sup-1",
      });

      expect(await getStatus(seeded.runId), neg.name).toBe("Failed");
      const rows = await getResults(seeded.runId);

      expect(rows, neg.name).toHaveLength(1);
      expect(rows[0], neg.name).toMatchObject({
        validity: "invalid",
        invalidReason: neg.expectedReason,
        value: null,
        producerKind: "agent_session",
      });
    }

    // 5. Oversize and streaming ambiguous output checks (MAISTER_NODE_OUTPUT_MAX_BYTES + SentinelOutput).
    const { decideAgentResult, decideAgentResultFromOutput } = await import(
      "@/lib/run-results/agent-result"
    );
    const {
      appendSentinelOutput,
      emptySentinelOutput,
      finishSentinelOutputWithCount,
    } = await import("@/lib/flows/graph/node-output-stream");

    const oversizeDecision = decideAgentResult({
      contract,
      finalText: `${OPEN}\n${JSON.stringify({
        ...completePayload,
        summary: "x".repeat(500),
      })}\n${CLOSE}\n`,
      maxBytes: 256,
    });

    expect(oversizeDecision).toMatchObject({
      kind: "invalid",
      reason: "oversize",
    });

    let streamState = emptySentinelOutput();

    streamState = appendSentinelOutput(
      streamState,
      `${OPEN}\n${JSON.stringify(completePayload)}\n${CLOSE}\n`,
      65_536,
    );
    streamState = appendSentinelOutput(
      streamState,
      `${OPEN}\n${JSON.stringify({ ...completePayload, summary: "Second" })}\n${CLOSE}\n`,
      65_536,
    );
    const finishedStream = finishSentinelOutputWithCount(streamState, 65_536);
    const streamAmbiguous = decideAgentResultFromOutput({
      contract,
      output: finishedStream.payload,
      blockCount: finishedStream.blockCount,
      maxBytes: 65_536,
    });

    expect(streamAmbiguous).toMatchObject({
      kind: "invalid",
      reason: "malformed_json",
    });
  }, 120_000);
});
