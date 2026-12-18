import type { NodeAttempt, Run } from "@/lib/db/schema";
import type { SupervisorEvent } from "@/lib/execution-host";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { asc, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { closeDb } from "@/lib/db/client";
import { runFlow } from "@/lib/flows/runner";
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
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const execFileAsync = promisify(execFile);
const FIXTURE_PATH = resolve(__dirname, "_fixtures/m26-output-flow");
const OPEN = "```json maister:output";
const CLOSE = "```";

const ORCHESTRATOR_BUDGET = {
  max_tokens: 100_000,
  wall_clock_minutes: 30,
  max_child_runs: 2,
  consecutive_failures: 2,
};

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
const tempDirs: string[] = [];

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "session_continuity_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await closeDb();
  await testDatabase?.stop();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function seedRun(
  manifest: unknown,
  options: SeedGraphRunOptions = {},
): Promise<SeededGraphRun> {
  return seedGraphRunShared(db, manifest, {
    flowRefId: "sc",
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

function attachFakeReplies(
  runId: string,
  replies: string[] | ((prompt: string, turn: number) => string),
) {
  const prompts: string[] = [];
  const fake = createFakeExecutionHost();

  fake.setPromptBehavior(async (ctx) => {
    const prompt = ctx.envelope.payload.prompt;
    const turn = prompts.length;

    prompts.push(prompt);
    const text =
      typeof replies === "function" ? replies(prompt, turn) : (replies[turn] ?? "ok");

    fake.pushEvent(ctx.sessionId, {
      type: "session.update",
      sessionId: ctx.sessionId,
      monotonicId: 1,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    } as SupervisorEvent);
    fake.pushEvent(ctx.sessionId, {
      type: "session.exited",
      sessionId: ctx.sessionId,
      monotonicId: 2,
      exitCode: 0,
    } as SupervisorEvent);

    return { stopReason: "end_turn", meta: null };
  });

  return fakeExecutionHosts(db, { fake, runId }).then(({ hosts }) => ({
    fake,
    hosts,
    prompts,
  }));
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", cwd, ...args], {
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function makeGitWorktree(): Promise<{
  repoPath: string;
  worktreePath: string;
  branch: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "maister-sc-git-"));

  tempDirs.push(root);
  const repoPath = join(root, "repo");
  const worktreePath = join(root, "wt");
  const branch = `maister/sc-${randomUUID().slice(0, 8)}`;

  await mkdir(repoPath, { recursive: true });
  await git(repoPath, "init", "-q", "-b", "main");
  await git(repoPath, "config", "user.email", "t@t.local");
  await git(repoPath, "config", "user.name", "T");
  await git(repoPath, "config", "commit.gpgsign", "false");
  await writeFile(join(repoPath, "base.txt"), "base\n");
  await git(repoPath, "add", "-A");
  await git(repoPath, "commit", "-q", "-m", "base");
  await git(repoPath, "worktree", "add", "-q", "-b", branch, worktreePath, "HEAD");

  return { repoPath, worktreePath, branch };
}

describe("IT-AOR-03 post-action session continuity and degraded workspace policy", () => {
  it("IT-AOR-03 retains acp_session_id when a post-action blocking gate or unknown decide outcome fails", async () => {
    const gateManifest = {
      schemaVersion: 1,
      name: "gate-fail-session",
      compat: { engine_min: "1.7.0" },
      nodes: [
        {
          id: "impl",
          type: "ai_coding",
          action: { prompt: "do work" },
          pre_finish: {
            gates: [
              {
                id: "lint",
                kind: "command_check",
                command: "exit 1",
                mode: "blocking",
              },
            ],
          },
          transitions: { success: "done" },
        },
      ],
    };
    const gateSeeded = await seedRun(gateManifest);
    const gateHost = await attachFakeReplies(gateSeeded.runId, ["done"]);

    await runFlow(gateSeeded.runId, {
      db,
      runtimeRoot: gateSeeded.runtimeRoot,
      executionHosts: gateHost.hosts,
    });

    const gateAttempts = await getAttempts(gateSeeded.runId);

    expect((await getRun(gateSeeded.runId)).status).toBe("Failed");
    expect(gateAttempts).toHaveLength(1);
    expect(gateAttempts[0].status).toBe("Failed");
    expect(gateAttempts[0].acpSessionId).toBeTruthy();

    const decideManifest = {
      schemaVersion: 1,
      name: "decide-fail-session",
      compat: { engine_min: "1.7.0" },
      nodes: [
        {
          id: "route",
          type: "ai_coding",
          action: { prompt: "emit verdict" },
          output: { result: { schema: "./schemas/result.json", required: true } },
          decide: { from: "output.verdict" },
          transitions: { approve: "done" },
        },
      ],
    };
    const decideSeeded = await seedRun(decideManifest);
    const decideHost = await attachFakeReplies(decideSeeded.runId, [
      `${OPEN}\n{"verdict":"mystery"}\n${CLOSE}\n`,
    ]);

    await runFlow(decideSeeded.runId, {
      db,
      runtimeRoot: decideSeeded.runtimeRoot,
      executionHosts: decideHost.hosts,
    });

    const decideAttempts = await getAttempts(decideSeeded.runId);

    expect((await getRun(decideSeeded.runId)).status).toBe("Failed");
    expect(decideAttempts).toHaveLength(1);
    expect(decideAttempts[0].status).toBe("Failed");
    expect(decideAttempts[0].acpSessionId).toBeTruthy();
  }, 60_000);

  it("IT-AOR-03 persists keep on degraded legacy rewind and rewind-to-node-checkpoint when a git checkpoint exists", async () => {
    const markerDir = await mkdtemp(join(tmpdir(), "maister-sc-marker-"));

    tempDirs.push(markerDir);
    const makeManifest = (markerFile: string) => ({
      schemaVersion: 1,
      name: "rewind-policy-truth",
      compat: { engine_min: "1.7.0" },
      nodes: [
        {
          id: "extract",
          type: "cli",
          action: {
            command:
              `if [ -f "${markerFile}" ]; then echo '{"verdict":"ok"}' > "$MAISTER_OUTPUT_FILE"; ` +
              `else echo '{"score":1}' > "$MAISTER_OUTPUT_FILE"; touch "${markerFile}"; fi`,
          },
          output: {
            result: { schema: "./schemas/result.json", on_mismatch: "retry" },
          },
          rework: {
            allowedTargets: ["extract"],
            workspacePolicies: ["rewind-to-node-checkpoint"],
            maxLoops: 2,
            commentsVar: "fix_notes",
          },
          transitions: { success: "done" },
        },
      ],
    });

    const nonGit = await seedRun(makeManifest(join(markerDir, "nongit")));
    const nonGitHost = await attachFakeReplies(nonGit.runId, []);

    await runFlow(nonGit.runId, {
      db,
      runtimeRoot: nonGit.runtimeRoot,
      executionHosts: nonGitHost.hosts,
    });
    const nonGitAttempts = await getAttempts(nonGit.runId);

    expect(nonGitAttempts[0].status).toBe("Reworked");
    expect(nonGitAttempts[0].workspacePolicy).toBe("keep");

    const wt = await makeGitWorktree();
    const withGit = await seedRun(makeManifest(join(markerDir, "git")), {
      repoPath: wt.repoPath,
      workspace: {
        worktreePath: wt.worktreePath,
        parentRepoPath: wt.repoPath,
        branch: wt.branch,
        baseBranch: "main",
      },
    });
    const withGitHost = await attachFakeReplies(withGit.runId, []);

    await runFlow(withGit.runId, {
      db,
      runtimeRoot: withGit.runtimeRoot,
      executionHosts: withGitHost.hosts,
    });
    const withGitAttempts = await getAttempts(withGit.runId);

    expect(withGitAttempts[0].status).toBe("Reworked");
    expect(withGitAttempts[0].checkpointRef).toBeTruthy();
    expect(withGitAttempts[0].workspacePolicy).toBe("rewind-to-node-checkpoint");
  }, 60_000);

  it.each([
    ["judge", "reviewer", "resume"],
    ["judge", "reviewer", "new_session"],
    ["orchestrator", "coord", "resume"],
  ] as const)(
    "IT-AOR-03 preserves %s named-session (%s) continuity under %s on on_mismatch retry",
    async (nodeType, sessionName, policy) => {
      const manifest = {
        schemaVersion: 1,
        name: `sc-${nodeType}-${policy}`,
        compat: { engine_min: "3.7.0" },
        sessions: { [sessionName]: { runner: "claude" } },
        nodes: [
          {
            id: "work",
            type: nodeType,
            session: sessionName,
            action: { prompt: "produce {{ fix_notes }}" },
            ...(nodeType === "orchestrator"
              ? {
                  settings: {
                    delegation: {
                      max_active_children: 1,
                      budget: ORCHESTRATOR_BUDGET,
                    },
                  },
                }
              : {}),
            output: {
              result: {
                schema: "./schemas/result.json",
                required: true,
                on_mismatch: "retry",
              },
            },
            rework: {
              allowedTargets: ["work"],
              workspacePolicies: ["keep"],
              maxLoops: 2,
              commentsVar: "fix_notes",
              ...(policy === "new_session" ? { session_policy: policy } : {}),
            },
            transitions: { success: "done" },
          },
        ],
      };

      const seeded = await seedRun(manifest);

      await db.insert(schema.runSessions).values({
        id: randomUUID(),
        runId: seeded.runId,
        sessionName,
        runnerId: seeded.executorId,
        capabilityAgent: "claude",
        runnerSnapshot: testRunnerSnapshot(seeded.executorId),
      });

      const { fake, hosts } = await attachFakeReplies(seeded.runId, [
        `${OPEN}\n{"score":1}\n${CLOSE}\n`,
        `${OPEN}\n{"verdict":"pass"}\n${CLOSE}\n`,
      ]);

      await runFlow(seeded.runId, {
        db,
        runtimeRoot: seeded.runtimeRoot,
        executionHosts: hosts,
      });

      const attempts = await getAttempts(seeded.runId);
      const creates = fake.callsOf("createSession");

      expect((await getRun(seeded.runId)).status).toBe("Review");
      expect(attempts.map((a) => a.status)).toEqual(["Reworked", "Succeeded"]);
      expect(attempts[0].acpSessionId).toBeTruthy();
      expect(attempts[1].sessionPolicy).toBe(policy);
      expect(creates).toHaveLength(2);
      if (policy === "resume") {
        expect(creates[1].envelope?.payload).toHaveProperty(
          "resumeSessionId",
          attempts[0].acpSessionId,
        );
      } else {
        expect(creates[1].envelope?.payload).not.toHaveProperty(
          "resumeSessionId",
        );
      }
    },
    60_000,
  );

  it("IT-AOR-03 preserves producer acp_session_id on named on_mismatch outcome redirect", async () => {
    const manifest = {
      schemaVersion: 1,
      name: "sc-outcome-redirect",
      compat: { engine_min: "2.0.0" },
      nodes: [
        {
          id: "judge_node",
          type: "judge",
          action: { prompt: "emit verdict" },
          output: {
            result: {
              schema: "./schemas/result.json",
              required: true,
              on_mismatch: "fix_it",
            },
          },
          rework: {
            allowedTargets: ["fixer"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            commentsVar: "notes",
          },
          transitions: { success: "done", fix_it: "fixer" },
        },
        {
          id: "fixer",
          type: "cli",
          action: { command: "echo fixed {{ notes }}" },
          transitions: { success: "done" },
        },
      ],
    };
    const seeded = await seedRun(manifest);
    const { hosts } = await attachFakeReplies(seeded.runId, [
      `${OPEN}\n{"score":1}\n${CLOSE}\n`,
    ]);

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });

    const attempts = await getAttempts(seeded.runId);
    const judge = attempts.find((a) => a.nodeId === "judge_node");
    const fixer = attempts.find((a) => a.nodeId === "fixer");

    expect(judge?.status).toBe("Reworked");
    expect(judge?.acpSessionId).toBeTruthy();
    expect(fixer?.status).toBe("Succeeded");
  }, 60_000);
});

describe("IT-EDGE-AOR-01 non-correctable on_mismatch bypass and exhaustion routing", () => {
  it("IT-EDGE-AOR-01 bypasses on_mismatch on unresolvable schema with zero retries", async () => {
    const manifest = {
      schemaVersion: 1,
      name: "missing-schema",
      compat: { engine_min: "1.7.0" },
      nodes: [
        {
          id: "extract",
          type: "ai_coding",
          action: { prompt: "extract {{ fix_notes }}" },
          output: {
            result: {
              schema: "./schemas/does-not-exist.json",
              required: true,
              on_mismatch: "retry",
            },
          },
          rework: {
            allowedTargets: ["extract"],
            workspacePolicies: ["keep"],
            maxLoops: 3,
            commentsVar: "fix_notes",
          },
          transitions: { success: "done" },
        },
      ],
    };
    const seeded = await seedRun(manifest);
    const { hosts, prompts } = await attachFakeReplies(seeded.runId, [
      `${OPEN}\n{"verdict":"ok"}\n${CLOSE}\n`,
    ]);

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });

    const attempts = await getAttempts(seeded.runId);

    expect((await getRun(seeded.runId)).status).toBe("Failed");
    expect(prompts).toHaveLength(1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].status).toBe("Failed");
    expect(attempts[0].errorCode).toBe("CONFIG");
    expect(attempts[0].acpSessionId).toBeTruthy();
  }, 60_000);

  it("IT-EDGE-AOR-01 routes exhausted on_mismatch retry to rework.onExhaustion", async () => {
    const manifest = {
      schemaVersion: 1,
      name: "exhaustion-route",
      compat: { engine_min: "2.1.0" },
      nodes: [
        {
          id: "extract",
          type: "cli",
          action: {
            command: `echo '{"score":1}' > "$MAISTER_OUTPUT_FILE"`,
          },
          output: {
            result: { schema: "./schemas/result.json", on_mismatch: "retry" },
          },
          rework: {
            allowedTargets: ["extract"],
            workspacePolicies: ["keep"],
            maxLoops: 1,
            commentsVar: "fix_notes",
            onExhaustion: "escalate",
          },
          transitions: { success: "done", escalate: "triage" },
        },
        {
          id: "triage",
          type: "cli",
          action: { command: `echo "escalated: {{ fix_notes }}"` },
          transitions: { success: "done" },
        },
      ],
    };
    const seeded = await seedRun(manifest);
    const { hosts } = await attachFakeReplies(seeded.runId, []);

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });

    const attempts = await getAttempts(seeded.runId);
    const extracts = attempts.filter((a) => a.nodeId === "extract");
    const triage = attempts.find((a) => a.nodeId === "triage");

    expect((await getRun(seeded.runId)).status).toBe("Review");
    expect(extracts).toHaveLength(2);
    expect(extracts[1].decision).toBe("escalate");
    expect(triage?.status).toBe("Succeeded");
    expect(triage?.stdout ?? "").toContain("escalated:");
  }, 60_000);
});
