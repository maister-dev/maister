import type { OperationalResultV1 } from "@/lib/run-results/operational-types";
import type { Db } from "@/lib/execution-host/db";

import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { promisify } from "node:util";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  runs,
  tasks,
  flows,
  flowRevisions,
  projectTokens,
  workspaces,
  runResults,
  runSessionIncarnations,
} from "@/lib/db/schema";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import {
  captureOperationalBaseline,
  captureOperationalGeneration,
} from "@/lib/agents/operational-integrity";
import { operationalWorkspace } from "@/lib/agents/operational-context";
import { finalizeAgentRun } from "@/lib/agents/finalization";
import { registerPackageAgents } from "@/lib/agents/registry";
import { loadRunPublicResult } from "@/lib/runs/run-result-dto";
import { agentWorkdirPath } from "@/lib/agents/workspace-paths";
import { listProjectTaskTargets } from "@/lib/queries/project-catalog";
import { createTask } from "@/lib/services/tasks";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { generateToken } from "@/lib/tokens/secret";
import { addDetachedWorktree, addWorktree } from "@/lib/worktree";
import { initRepo } from "@/test-support/git-fixture";
import {
  operationalSuccessFixture,
  operationalBlockedFixture,
} from "@/test-support/operational-agent";
import { qualificationFixture } from "@/test-support/task-qualification";
import {
  installPackageRevision,
  attachPackage,
  trustPackageRevision,
} from "@/lib/packages/attach";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { attachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { operationalResultV1Schema } from "@/lib/run-results/operational-schema";
import {
  agents,
  projects,
  agentProjectLinks,
  packageInstalls,
  platformAcpRunners,
} from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const capturedQualificationLogs: Array<Record<string, unknown>> = [];

vi.mock("pino", async (original) => {
  const actual = await original<typeof import("pino")>();

  return {
    ...actual,
    default: (...args: Parameters<typeof actual.default>) => {
      const options = args[0];

      if (
        options &&
        typeof options === "object" &&
        "name" in options &&
        options.name === "task-qualification"
      ) {
        return actual.default(options, {
          write: (line: string): void => {
            capturedQualificationLogs.push(
              JSON.parse(line) as Record<string, unknown>,
            );
          },
        });
      }

      return actual.default(...args);
    },
  };
});

async function resolveCoreCandidateInput(): Promise<{
  source: string;
  version: string;
  explicit: boolean;
}> {
  const envSource = process.env.OPERATIONAL_CORE_CANDIDATE?.trim();
  const envVersion = process.env.OPERATIONAL_CORE_VERSION?.trim();

  if (envSource || envVersion) {
    if (!envSource || !envVersion) {
      throw new Error(
        "Explicit candidate runs require both OPERATIONAL_CORE_CANDIDATE and OPERATIONAL_CORE_VERSION",
      );
    }
    const normalizedVersion = envVersion.startsWith("core/")
      ? envVersion
      : `core/${envVersion}`;
    if (!/^core\/v\d+\.\d+\.\d+/.test(normalizedVersion)) {
      throw new Error(
        `OPERATIONAL_CORE_VERSION must start with v (or core/v): got ${envVersion}`,
      );
    }
    const manifestStat = await stat(path.join(envSource, "maister-package.yaml"));
    if (!manifestStat.isFile()) {
      throw new Error(`Missing maister-package.yaml in ${envSource}`);
    }
    return {
      source: path.resolve(envSource),
      version: normalizedVersion,
      explicit: true,
    };
  }

  return {
    source: path.resolve("test-support/fixtures/operational-core"),
    version: "core/v1.7.0",
    explicit: false,
  };
}

let database: StartedPostgresTestDb;
let db: Db;
let root: string;
let repo: string;
let seam: Awaited<ReturnType<typeof fakeExecutionHosts>>;
let provider: Server;
let endpoint: string;
const priorWorktrees = process.env.MAISTER_WORKTREES_ROOT;
const execute = promisify(execFile);
const providerCalls: Array<{ method: string; path: string }> = [];
const projectId = randomUUID();
const originalHome = process.env.HOME;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "operational_core",
  });
  db = database.db;
  root = await mkdtemp(path.join(os.tmpdir(), "operational-core-"));
  process.env.HOME = root;
  seam = await fakeExecutionHosts(db);
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  repo = await initRepo(path.join(root, "repository"));
  provider = createServer((request, response) => {
    const resource = request.url ?? "/";

    providerCalls.push({ method: request.method ?? "", path: resource });
    const url = new URL(resource, "http://fixture.invalid");
    const scenario = url.searchParams.get("case");
    const page = url.searchParams.get("page");
    const status =
      scenario === "blocked"
        ? 403
        : scenario === "partial" && page === "2"
          ? 503
          : 200;

    response.writeHead(status, { "content-type": "application/json" });
    const data =
      status === 200
        ? {
            issues:
              scenario === "empty"
                ? []
                : [{ id: "fixture-issue-1", number: 1 }],
            hasNextPage: scenario === "partial",
          }
        : {
            message:
              status === 403
                ? "repository issues access denied"
                : "provider page unavailable",
          };

    response.end(
      JSON.stringify(
        url.pathname === "/mcp"
          ? { jsonrpc: "2.0", id: 1, result: data }
          : data,
      ),
    );
  });
  await new Promise<void>((resolve) =>
    provider.listen(0, "127.0.0.1", resolve),
  );
  const address = provider.address();

  if (!address || typeof address === "string")
    throw new Error("provider fixture address missing");
  endpoint = `http://127.0.0.1:${address.port}`;
  await db.insert(projects).values({
    id: projectId,
    slug: "operational-core",
    name: "Core adopters",
    repoPath: repo,
    maisterYamlPath: path.join(root, "maister.yaml"),
    taskKey: "OPCORE",
    taskQualificationBaseline: "required",
  });
}, 180_000);
afterAll(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (priorWorktrees === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = priorWorktrees;
  await new Promise<void>((resolve, reject) =>
    provider?.close((error) => (error ? reject(error) : resolve())),
  );
  await database?.stop();
  await rm(root, { recursive: true, force: true });
});

describe("operational core package through real install/attach boundaries", () => {
  it("IT-OPA-05 IT-EDGE-OPA-04 IT-UX-16 IT-UX-20 installs zero flows and freezes both intake variants with the shared skill", async () => {
    const candidate = await resolveCoreCandidateInput();
    const installed = await installPackageRevision({
      source: candidate.source,
      version: candidate.version,
      trustStatus: "trusted",
      db,
    });

    expect(installed.manifest.spec.flows).toEqual([]);
    await attachPackage({
      db,
      projectId,
      projectSlug: "operational-core",
      packageInstallId: installed.id,
      workspaceRoot: root,
    });
    for (const agentId of [
      "core:github-intake-gh",
      "core:github-intake-mcp",
      "core:triager",
    ]) {
      await attachAgent({ projectId, agentId }, db);
      const effective = await resolveEffectiveAgentDefinition(
        { projectId, agentId },
        db,
      );

      expect(effective.parsed).toMatchObject({
        kind: "operational",
        completion: { contract: "operational_v1" },
        workspace: agentId === "core:triager" ? "repo_read" : "worktree",
        mode: "session",
      });
      const frozen = buildOperationalContract(effective);

      expect(frozen.provenance.resolvedRevision).toBe(
        installed.resolvedRevision,
      );
      expect(frozen.required).toBe(true);
      expect(frozen.promptAppendix).toContain("HTTP 403");
    }
    const [install] = await db
      .select()
      .from(packageInstalls)
      .where(eq(packageInstalls.id, installed.id));
    const skill = await readFile(
      path.join(
        install.installedPath,
        "capability/skills/github-issue-intake/SKILL.md",
      ),
      "utf8",
    );

    expect(skill).toContain("```json maister:output");
    expect(skill).toContain("created=1");
    expect(skill).toContain("HTTP 401/403");
    expect(skill).toContain("reconcile before any retry");
    expect(skill).toContain('task_list({"slug":"<project slug>"})');
    // S6 (ADR-206): the installed instructions look up and bind structured
    // source identity, reuse on source_already_bound, and keep the marker
    // fallback for platforms without the source API.
    for (const fragment of [
      "task_find_by_source",
      "task_source_bind",
      '"source": {"kind": "github"',
      "source_already_bound",
      "create once more\nwithout `source`",
    ]) {
      expect(skill).toContain(fragment);
    }
    const examples: unknown[] = [
      ...skill.matchAll(/```json maister:output\n([\s\S]*?)\n```/g),
    ].map((match) => JSON.parse(match[1]) as unknown);
    const blockedExample = examples
      .map((example) => operationalResultV1Schema.safeParse(example))
      .find((example) => example.success && example.data.outcome === "blocked");

    expect(blockedExample?.success).toBe(true);
    if (!blockedExample?.success)
      throw new Error("Missing valid packaged held-source example");
    expect(blockedExample.data.counts).toEqual({
      scanned: 18,
      attempted: 4,
      completed: 0,
      failed: 4,
      skipped: 14,
      created: 0,
    });
    expect(
      operationalResultV1Schema.safeParse({
        ...blockedExample.data,
        outcome: "partial",
      }).success,
    ).toBe(false);
    expect(
      (
        await db
          .select()
          .from(agents)
          .where(
            inArray(agents.id, [
              "core:github-intake-gh",
              "core:github-intake-mcp",
            ]),
          )
      ).map((row) => row.kind),
    ).toEqual(["operational", "operational"]);
    expect(
      await db
        .select()
        .from(agentProjectLinks)
        .where(eq(agentProjectLinks.projectId, projectId)),
    ).toHaveLength(3);
  });
});

// The package contains instructions rather than executable intake logic. These
// controlled provider/actor fixtures qualify its frozen contract and platform
// settlement; they do not claim live model or real GitHub qualification.
for (const transport of ["gh", "mcp"] as const) {
  it.each(["empty", "created", "partial", "blocked"] as const)(
    `IT-OPA-05 ${transport} controlled provider outcome %s reaches the pinned contract`,
    async (scenario) => {
      const agentId = `core:github-intake-${transport}`;
      const effective = await resolveEffectiveAgentDefinition(
        { projectId, agentId },
        db,
      );
      const frozen = buildOperationalContract(effective);
      const runId = randomUUID();
      const cwd = agentWorkdirPath("operational-core", runId);

      await addWorktree({
        projectRepoPath: repo,
        worktreePath: cwd,
        branch: `maister/operation-${runId}`,
        startPoint: "main",
      });
      const baseline = await captureOperationalGeneration(
        db,
        cwd,
        await captureOperationalBaseline(db, cwd, "worktree"),
        [],
      );

      await db.insert(runs).values({
        id: runId,
        projectId,
        agentId,
        runKind: "agent",
        agentKind: "operational",
        agentWorkspace: "worktree",
        status: "Running",
        flowVersion: "agent",
        resultContract: frozen,
        taskQualificationSnapshot: {
          version: 1,
          role: "intake",
          taskId: null,
          target: null,
          sha: null,
        },
        operationalIntegrityBaseline: baseline,
      });
      await db.insert(workspaces).values({
        id: randomUUID(),
        runId,
        projectId,
        branch: `maister/operation-${runId}`,
        worktreePath: cwd,
        parentRepoPath: repo,
        baseBranch: "main",
        targetBranch: "main",
      });
      const client = await seam.hosts.forRun(runId, { reason: "launch" });
      const request = async (
        page: number,
      ): Promise<{
        status: number;
        body: {
          issues?: Array<{ id: string; number: number }>;
          hasNextPage?: boolean;
          message?: string;
        };
      }> => {
        const url = `${endpoint}/${transport}?case=${scenario}&page=${page}`;

        if (transport === "mcp") {
          const response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "list_issues",
                arguments: { owner: "fixture", repo: "repo", page },
              },
            }),
          });
          const body = (await response.json()) as {
            result: {
              issues?: Array<{ id: string; number: number }>;
              hasNextPage?: boolean;
              message?: string;
            };
          };

          return { status: response.status, body: body.result };
        }
        try {
          return JSON.parse(
            (
              await execute(process.execPath, [
                path.resolve(
                  "test-support/fixtures/operational-provider-gh.mjs",
                ),
                url,
              ])
            ).stdout,
          );
        } catch (error) {
          if (!(
            error &&
            typeof error === "object" &&
            "stdout" in error &&
            typeof error.stdout === "string"
          ))
            throw error;

          return JSON.parse(error.stdout);
        }
      };
      const first = await request(1);
      let report: OperationalResultV1 =
        scenario === "blocked"
          ? operationalBlockedFixture()
          : operationalSuccessFixture();

      if (scenario === "blocked") expect(first.status).toBe(403);
      if (first.body.issues?.length) {
        const created = await createTask(
          {
            title: `Imported ${transport} issue`,
            prompt: `Source-GitHub-ID: ${first.body.issues[0].id}`,
          },
          { projectId, producedByRunId: runId },
          db,
        );

        report = {
          ...report,
          summary: "Imported source issue.",
          counts: {
            scanned: 1,
            attempted: 1,
            completed: 1,
            failed: 0,
            skipped: 0,
            created: 1,
          },
          references: [
            { kind: "task", id: created.taskId, state: "confirmed" },
            {
              kind: "external_issue",
              id: first.body.issues[0].id,
              state: "confirmed",
              url: "https://example.invalid/fixture/repo/issues/1",
            },
          ],
        };
        if (scenario === "partial") {
          const second = await request(2);

          expect(second.status).toBe(503);
          report = {
            ...report,
            outcome: "partial",
            coverage: { state: "incomplete", remainingKnown: null },
            counts: { ...report.counts, completed: 0, failed: 1 },
            diagnostics: [
              {
                code: "github_page_503",
                severity: "error",
                operation: "list_remaining_and_confirm_receipt",
                message: "A provider page and receipt remain unresolved.",
                retryable: true,
                remediation:
                  "Reconcile the existing task and pending receipt before retrying remaining pages.",
                service: "github",
                httpStatus: 503,
              },
            ],
          };
        }
      }
      // The controlled actor must settle execution before publishing its result.
      const session = await client.createSession({
        stepId: "default",
        executor: { agent: "claude", model: "mock" },
      });

      await client.deleteSession(session.sessionId);
      await seam.fake.waitForCanonicalEvents();
      expect(
        await db
          .select({ state: runSessionIncarnations.state })
          .from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.runId, runId)),
      ).toEqual([{ state: "exited" }]);
      await finalizeAgentRun(runId, "Done", {
        db,
        finalText: `\`\`\`json maister:output\n${JSON.stringify(report)}\n\`\`\``,
      });
      const dto = await loadRunPublicResult(db, runId);

      expect(dto?.operationalOutcome).toMatchObject({
        reportedOutcome: report.outcome,
        effectiveOutcome: report.outcome,
        successful: report.outcome === "success",
      });
      expect(
        (await db.select().from(runs).where(eq(runs.id, runId)))[0],
      ).toMatchObject({
        status: report.outcome === "success" ? "Done" : "Failed",
        promotedHeadSha: null,
        mergeCommitSha: null,
      });
      expect(
        (
          await db.select().from(runResults).where(eq(runResults.runId, runId))
        )[0].value,
      ).toEqual(report);
      if (report.counts.created)
        expect(dto?.operationalOutcome?.referenceLinks).toContainEqual({
          kind: "task",
          id: report.references[0].id,
          href: expect.stringMatching(
            /^\/projects\/operational-core\/tasks\/[0-9]+$/,
          ),
        });
      expect(
        providerCalls.some(
          (call) =>
            call.method === (transport === "gh" ? "GET" : "POST") &&
            call.path.startsWith(`/${transport}?case=${scenario}`),
        ),
      ).toBe(true);
    },
  );
}

describe("IT-DAR-05: core package qualification routing and previous operational pin parity", () => {
  it("IT-DAR-05 qualifies candidate core through untrusted refusal -> trust -> activation, verifies candidate vs applied INFO logs, handles blocked missing-tool results, and preserves previous operational core pin parity", async () => {
    capturedQualificationLogs.length = 0;

    const candidate = await resolveCoreCandidateInput();
    const prevSource = path.resolve("test-support/fixtures/operational-core-prev");
    const prevRepo = await initRepo(path.join(root, "repository-prev"));
    const candRepo = await initRepo(path.join(root, "repository-cand"));
    const prevRepoSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: prevRepo,
      encoding: "utf8",
    }).trim();
    const candRepoSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: candRepo,
      encoding: "utf8",
    }).trim();

    // 1. Previous operational core pin (engine_min 3.10.0) stays compatible and publishes Flow routing.
    const prevProjectId = randomUUID();
    await db.insert(projects).values({
      id: prevProjectId,
      slug: `opcore-prev-${prevProjectId.slice(0, 8)}`,
      name: "Core Prev Pin",
      repoPath: prevRepo,
      maisterYamlPath: path.join(root, "maister-prev.yaml"),
      taskKey: `P${prevProjectId.replace(/[^0-9A-Za-z]/g, "").slice(0, 6).toUpperCase()}`,
      taskQualificationBaseline: "required",
    });
    const prevInstall = await installPackageRevision({
      source: prevSource,
      version: "core/v1.6.1",
      trustStatus: "trusted",
      db,
    });
    expect(prevInstall.manifest.spec.compat?.engine_min).toBe("3.10.0");
    await attachPackage({
      db,
      projectId: prevProjectId,
      projectSlug: `opcore-prev-${prevProjectId.slice(0, 8)}`,
      packageInstallId: prevInstall.id,
      workspaceRoot: root,
    });
    await attachAgent({ projectId: prevProjectId, agentId: "core:triager" }, db);
    const prevEffective = await resolveEffectiveAgentDefinition(
      { projectId: prevProjectId, agentId: "core:triager" },
      db,
    );
    expect(prevEffective.parsed).toMatchObject({
      kind: "operational",
      workspace: "repo_read",
      workspaceRef: "task_target",
      taskQualification: { contract: "v1", role: "qualifier" },
    });

    const prevFlowRevId = randomUUID();
    const prevFlowId = randomUUID();
    await db.insert(flowRevisions).values({
      id: prevFlowRevId,
      flowRefId: "bugfix",
      source: "github.com/acme/bugfix",
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-prev-flow",
      manifestDigest: "d".repeat(64),
      manifest: {},
      schemaVersion: 1,
      installedPath: root,
      packageStatus: "Installed",
    });
    await db.insert(flows).values({
      id: prevFlowId,
      projectId: prevProjectId,
      flowRefId: "bugfix",
      source: "github.com/acme/bugfix",
      version: "v1.0.0",
      installedPath: root,
      manifest: {},
      schemaVersion: 1,
      enabledRevisionId: prevFlowRevId,
      enablementState: "Enabled",
      trustStatus: "trusted",
      versionBinding: "pinned",
    });
    const prevTask = await createTask(
      { title: "Legacy pin flow task", prompt: "Route via flow on previous core pin" },
      { projectId: prevProjectId },
      db,
    );
    const prevRunId = randomUUID();
    const prevContract = buildOperationalContract(prevEffective);
    const prevCtx = await operationalWorkspace(db, {
      id: prevRunId,
      projectId: prevProjectId,
      agentWorkspace: "repo_read",
      resultContract: prevContract,
    });
    if (prevCtx.ownerKind !== "project") throw new Error("expected project workspace");
    await addDetachedWorktree({
      projectRepoPath: prevCtx.repoPath,
      worktreePath: prevCtx.cwd,
      committish: "main",
    });
    const prevBaseline = await captureOperationalGeneration(
      db,
      prevCtx.cwd,
      await captureOperationalBaseline(db, prevCtx.cwd, "ephemeral_checkout"),
      [],
    );
    await db.insert(runs).values({
      id: prevRunId,
      projectId: prevProjectId,
      taskId: prevTask.taskId,
      runKind: "agent",
      status: "Running",
      flowVersion: "agent",
      agentId: "core:triager",
      sourceAgentId: "core:triager",
      agentKind: "operational",
      agentWorkspace: "repo_read",
      launchedAt: new Date(),
      activitySortAt: new Date(),
      activityTimestampProvenance: "launch",
      agentActivitySnapshot: buildAgentActivitySnapshot("core:triager", prevEffective),
      resultContract: prevContract,
      taskQualificationSnapshot: {
        version: 1,
        role: "qualifier",
        taskId: prevTask.taskId,
        target: "main",
        sha: prevRepoSha,
      },
      operationalIntegrityBaseline: prevBaseline,
    });
    const prevTokId = randomUUID();
    const prevTok = generateToken();
    await db.insert(projectTokens).values({
      id: prevTokId,
      project_id: prevProjectId,
      name: `agent-run:${prevRunId}`,
      prefix: prevTok.prefix,
      token_hash: prevTok.hash,
      token_kind: "agent",
      agent_id: "core:triager",
      bound_run_id: prevRunId,
      origin_kind: "agent_run",
      scopes: ["tasks:triage", "tasks:read"],
    });
    const prevPrep = await prepareTaskQualification(db, {
      projectId: prevProjectId,
      taskId: prevTask.taskId,
      author: { kind: "agent_run", runId: prevRunId, tokenId: prevTokId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        flowId: prevFlowId,
        enqueue: false,
      },
    });
    const prevCand = await db.transaction(prevPrep.apply);
    const prevDone = await finalizeAgentRun(prevRunId, "Done", {
      db,
      finalText: `\`\`\`json maister:output\n${JSON.stringify({
        ...operationalSuccessFixture(),
        references: [
          { kind: "other", id: prevCand.qualificationId, state: "confirmed" },
        ],
      })}\n\`\`\``,
    });
    expect(prevDone.status).toBe("Done");
    const [prevTaskRow] = await db
      .select({ flowId: tasks.flowId, targetSource: tasks.targetSource })
      .from(tasks)
      .where(eq(tasks.id, prevTask.taskId));
    expect(prevTaskRow).toEqual({ flowId: prevFlowId, targetSource: "triage" });

    // 2. Candidate core (engine_min 3.19.0): untrusted refusal -> reviewed trust -> activation.
    const candProjectId = randomUUID();
    const candSlug = `opcore-cand-${candProjectId.slice(0, 8)}`;
    await db.insert(projects).values({
      id: candProjectId,
      slug: candSlug,
      name: "Core Candidate Pin",
      repoPath: candRepo,
      maisterYamlPath: path.join(root, "maister-cand.yaml"),
      taskKey: `C${candProjectId.replace(/[^0-9A-Za-z]/g, "").slice(0, 6).toUpperCase()}`,
      taskQualificationBaseline: "required",
    });
    // Copy exact candidate bytes to a distinct local source path so installPackageRevision
    // creates a fresh untrusted install row (independent of Test 1's trusted fixture install).
    const untrustedSource = path.join(root, `core-untrusted-${candProjectId.slice(0, 8)}`);
    await cp(candidate.source, untrustedSource, { recursive: true });
    const candInstall = await installPackageRevision({
      source: untrustedSource,
      version: candidate.version,
      trustStatus: "untrusted",
      db,
    });
    const [untrustedInstallRow] = await db
      .select({ trustStatus: packageInstalls.trustStatus })
      .from(packageInstalls)
      .where(eq(packageInstalls.id, candInstall.id));
    expect(untrustedInstallRow?.trustStatus).toBe("untrusted");
    expect(candInstall.manifest.spec.compat?.engine_min).toBe("3.19.0");
    await attachPackage({
      db,
      projectId: candProjectId,
      projectSlug: candSlug,
      packageInstallId: candInstall.id,
      workspaceRoot: root,
    });
    // Untrusted package MUST refuse activation and resolution before trust review.
    await expect(
      attachAgent({ projectId: candProjectId, agentId: "core:triager" }, db),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    await expect(
      resolveEffectiveAgentDefinition(
        { projectId: candProjectId, agentId: "core:triager" },
        db,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // Reviewed trust unlocks activation and frozen contract resolution.
    await trustPackageRevision({ packageInstallId: candInstall.id, db });
    await attachAgent({ projectId: candProjectId, agentId: "core:triager" }, db);
    const candEffective = await resolveEffectiveAgentDefinition(
      { projectId: candProjectId, agentId: "core:triager" },
      db,
    );
    expect(candEffective.parsed).toMatchObject({
      kind: "operational",
      completion: { contract: "operational_v1" },
      taskQualification: { contract: "v1", role: "qualifier" },
      workspace: "repo_read",
      workspaceRef: "task_target",
      mode: "session",
      riskTier: "read_only",
      triggers: ["domain_event", "manual"],
    });
    expect(candEffective.parsed.recommended?.events).toEqual([
      "task.created",
      "task.triage_requeued",
    ]);

    // Verify both installed instructions specify the same automatic routing gate.
    const [candInstallRow] = await db
      .select()
      .from(packageInstalls)
      .where(eq(packageInstalls.id, candInstall.id));
    const triagerMd = await readFile(
      path.join(candInstallRow.installedPath, "maister-agents/triager.md"),
      "utf8",
    );
    const qualSkillMd = await readFile(
      path.join(
        candInstallRow.installedPath,
        "capability/skills/task-qualification/SKILL.md",
      ),
      "utf8",
    );
    for (const requiredFragment of [
      "task_target_list",
      "expectedTargetRevision",
      "expectedLinkRevision",
      "targetKind",
      "runner_list",
      "enqueue: false",
      "enqueue: true",
      'taskParticipation: "automatic"',
      "blocked",
    ]) {
      expect(triagerMd, `triager.md missing ${requiredFragment}`).toContain(
        requiredFragment,
      );
    }
    for (const skillFragment of [
      "task_target_list",
      "expectedLinkRevision",
      "targetKind",
      "enqueue: false",
      "enqueue: true",
      'taskParticipation: "automatic"',
      "blocked",
    ]) {
      expect(
        qualSkillMd,
        `task-qualification/SKILL.md missing ${skillFragment}`,
      ).toContain(skillFragment);
    }

    // 3. Attach an eligible project agent in candProjectId and exercise candidate receipt vs applied INFO logs.
    const runnerId = randomUUID();
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await database.pool.query(
      `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
       VALUES ('singleton', $1)
       ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
      [runnerId],
    );
    const devPkgDir = path.join(root, `team-${randomUUID().slice(0, 8)}`);
    await mkdir(path.join(devPkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(devPkgDir, "maister-agents", "developer.md"),
      [
        "---",
        "name: Scoped Developer",
        "description: Handles targeted project fixes",
        "route_when: Small well-scoped bug fixes and clean refactors",
        "workspace: worktree",
        "mode: session",
        "risk_tier: standard",
        "triggers: [manual]",
        "---",
        "Implement the assigned task.",
        "",
      ].join("\n"),
      "utf8",
    );
    const devPkgId = randomUUID();
    await database.pool.query(
      `INSERT INTO "package_installs"
         ("id", "source_url", "name", "version_label", "resolved_revision",
          "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
       VALUES ($1, 'github.com/maisterhq/team', 'project-team', 'v1.0.0', 'rev-dev-1',
               '{"spec":{"name":"project-team","compat":{"engine_min":"3.19.0"},"flows":[]},"inventory":{"platformAgents":["developer"]}}'::jsonb,
               'digest-dev', $2, 'Installed', 'trusted')`,
      [devPkgId, devPkgDir],
    );
    await database.pool.query(
      `INSERT INTO "project_package_attachments"
         ("id", "project_id", "package_install_id", "package_name")
       VALUES ($1, $2, $3, 'project-team')`,
      [randomUUID(), candProjectId, devPkgId],
    );
    await registerPackageAgents(devPkgId, db);
    const devLink = await attachAgent(
      {
        projectId: candProjectId,
        agentId: "project-team:developer",
        enabled: true,
        taskParticipation: "manual",
      },
      db,
    );

    const candContract = buildOperationalContract(candEffective);

    for (const participation of ["manual", "automatic"] as const) {
      if (participation === "automatic") {
        await db
          .update(projects)
          .set({ taskQueueSettings: { allowAgentAutoLaunch: true } })
          .where(eq(projects.id, candProjectId));
        const link = { projectId: candProjectId, agentId: "project-team:developer" };
        const { guard } = await readBindingImpact(db, link);

        await updateAgentLink(
          { ...link, review: guard, patch: { taskParticipation: participation } },
          db,
        );
      }
      const catalog = await listProjectTaskTargets(candProjectId, db);
      const target = catalog.agents.find((agent) => agent.attachmentId === devLink.linkId);

      if (!target) throw new Error("Expected an eligible developer attachment");
      expect(target.taskParticipation).toBe(participation);
      const agentTask = await createTask(
        { title: "Small scoped bug fix", prompt: "Fix edge condition in parser" },
        { projectId: candProjectId },
        db,
      );
      const candRunId = randomUUID();
      const candCtx = await operationalWorkspace(db, {
        id: candRunId,
        projectId: candProjectId,
        agentWorkspace: "repo_read",
        resultContract: candContract,
      });
      if (candCtx.ownerKind !== "project") throw new Error("expected project workspace");
      await addDetachedWorktree({
        projectRepoPath: candCtx.repoPath,
        worktreePath: candCtx.cwd,
        committish: "main",
      });
      const candBaseline = await captureOperationalGeneration(
        db,
        candCtx.cwd,
        await captureOperationalBaseline(db, candCtx.cwd, "ephemeral_checkout"),
        [],
      );
      await db.insert(runs).values({
        id: candRunId,
        projectId: candProjectId,
        taskId: agentTask.taskId,
        runKind: "agent",
        status: "Running",
        flowVersion: "agent",
        agentId: "core:triager",
        sourceAgentId: "core:triager",
        agentKind: "operational",
        agentWorkspace: "repo_read",
        launchedAt: new Date(),
        activitySortAt: new Date(),
        activityTimestampProvenance: "launch",
        agentActivitySnapshot: buildAgentActivitySnapshot("core:triager", candEffective),
        resultContract: candContract,
        taskQualificationSnapshot: {
          version: 1,
          role: "qualifier",
          taskId: agentTask.taskId,
          target: "main",
          sha: candRepoSha,
        },
        operationalIntegrityBaseline: candBaseline,
      });
      const candTokId = randomUUID();
      const candTok = generateToken();
      await db.insert(projectTokens).values({
        id: candTokId,
        project_id: candProjectId,
        name: `agent-run:${candRunId}`,
        prefix: candTok.prefix,
        token_hash: candTok.hash,
        token_kind: "agent",
        agent_id: "core:triager",
        bound_run_id: candRunId,
        origin_kind: "agent_run",
        scopes: ["tasks:triage", "tasks:read"],
      });

      capturedQualificationLogs.length = 0;
      const candPrep = await prepareTaskQualification(db, {
        projectId: candProjectId,
        taskId: agentTask.taskId,
        author: { kind: "agent_run", runId: candRunId, tokenId: candTokId },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: 1,
          expectedQualificationRevision: null,
          expectedTargetRevision: 0,
          qualification: qualificationFixture(),
          routing: {
            targetKind: "agent",
            attachmentId: devLink.linkId,
            expectedLinkRevision: target.linkRevision,
            enqueue: target.taskParticipation === "automatic",
          },
        },
      });
      const candReceipt = await db.transaction(candPrep.apply);
      expect(candReceipt.publicationState).toBe("candidate");

      // Candidate receipt emits INFO without applying the target yet.
      expect(
        capturedQualificationLogs.some(
          (entry) =>
            entry.level === 30 &&
            entry.msg === "task-qualification-submitted" &&
            entry.state === "candidate" &&
            entry.qualificationId === candReceipt.qualificationId,
        ),
      ).toBe(true);
      expect(
        capturedQualificationLogs.some(
          (entry) => entry.msg === "qualification-routing-applied",
        ),
      ).toBe(false);

      const candDone = await finalizeAgentRun(candRunId, "Done", {
        db,
        finalText: `\`\`\`json maister:output\n${JSON.stringify({
          ...operationalSuccessFixture(),
          references: [
            { kind: "other", id: candReceipt.qualificationId, state: "confirmed" },
          ],
        })}\n\`\`\``,
      });
      expect(candDone.status).toBe("Done");

      // Publication applies both routes, but only an automatic route may arm.
      expect(
        capturedQualificationLogs.some(
          (entry) =>
            entry.level === 30 &&
            entry.msg === "qualification-routing-applied" &&
            entry.qualificationId === candReceipt.qualificationId &&
            entry.targetKind === "agent",
        ),
      ).toBe(true);
      const [appliedTask] = await db
        .select({
          assignedAgentLinkId: tasks.assignedAgentLinkId,
          flowId: tasks.flowId,
          targetSource: tasks.targetSource,
          launchMode: tasks.launchMode,
        })
        .from(tasks)
        .where(eq(tasks.id, agentTask.taskId));
      expect(appliedTask).toEqual({
        assignedAgentLinkId: devLink.linkId,
        flowId: null,
        targetSource: "triage",
        launchMode: participation === "automatic" ? "auto" : null,
      });
    }

    // 4. Missing required tool (e.g., task_target_list unavailable) yields a blocked operational result without applying any target.
    const blockedTask = await createTask(
      { title: "Blocked missing-tool task", prompt: "Cannot discover targets" },
      { projectId: candProjectId },
      db,
    );
    const blockedRunId = randomUUID();
    const blockedCtx = await operationalWorkspace(db, {
      id: blockedRunId,
      projectId: candProjectId,
      agentWorkspace: "repo_read",
      resultContract: candContract,
    });
    if (blockedCtx.ownerKind !== "project") throw new Error("expected project workspace");
    await addDetachedWorktree({
      projectRepoPath: blockedCtx.repoPath,
      worktreePath: blockedCtx.cwd,
      committish: "main",
    });
    const blockedBaseline = await captureOperationalGeneration(
      db,
      blockedCtx.cwd,
      await captureOperationalBaseline(db, blockedCtx.cwd, "ephemeral_checkout"),
      [],
    );
    await db.insert(runs).values({
      id: blockedRunId,
      projectId: candProjectId,
      taskId: blockedTask.taskId,
      runKind: "agent",
      status: "Running",
      flowVersion: "agent",
      agentId: "core:triager",
      sourceAgentId: "core:triager",
      agentKind: "operational",
      agentWorkspace: "repo_read",
      launchedAt: new Date(),
      activitySortAt: new Date(),
      activityTimestampProvenance: "launch",
      agentActivitySnapshot: buildAgentActivitySnapshot("core:triager", candEffective),
      resultContract: candContract,
      taskQualificationSnapshot: {
        version: 1,
        role: "qualifier",
        taskId: blockedTask.taskId,
        target: "main",
        sha: candRepoSha,
      },
      operationalIntegrityBaseline: blockedBaseline,
    });
    const blockedReport: OperationalResultV1 = {
      ...operationalBlockedFixture(),
      summary: "Required task_target_list MCP tool is unavailable in this session.",
      diagnostics: [
        {
          code: "required_tool_missing",
          severity: "error",
          operation: "task_target_list",
          message: "task_target_list is not registered in the active MCP toolset.",
          retryable: false,
          remediation:
            "Upgrade the MAIster MCP facade to engine >= 3.19.0 with tasks:triage target discovery enabled.",
        },
      ],
    };
    const blockedOutcome = await finalizeAgentRun(blockedRunId, "Done", {
      db,
      finalText: `\`\`\`json maister:output\n${JSON.stringify(blockedReport)}\n\`\`\``,
    });
    expect(blockedOutcome.status).toBe("Failed");
    const blockedDto = await loadRunPublicResult(db, blockedRunId);
    expect(blockedDto?.operationalOutcome).toMatchObject({
      reportedOutcome: "blocked",
      effectiveOutcome: "blocked",
      successful: false,
    });
    const [blockedTaskRow] = await db
      .select({
        assignedAgentLinkId: tasks.assignedAgentLinkId,
        flowId: tasks.flowId,
        currentQualificationId: tasks.currentQualificationId,
      })
      .from(tasks)
      .where(eq(tasks.id, blockedTask.taskId));
    expect(blockedTaskRow).toEqual({
      assignedAgentLinkId: null,
      flowId: null,
      currentQualificationId: null,
    });
  });
});
