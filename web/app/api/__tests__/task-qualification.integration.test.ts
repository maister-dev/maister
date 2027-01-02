import type { AnySchema } from "ajv";

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv from "ajv";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { GET as GET_LAUNCH_OPTIONS } from "@/app/api/runs/launch-options/route";
import { PATCH as PATCH_SETTINGS } from "@/app/api/projects/[slug]/settings/route";
import { POST as CREATE_TASK } from "@/app/api/projects/[slug]/tasks/route";
import { POST } from "@/app/api/projects/[slug]/tasks/[number]/qualification/route";
import { GET } from "@/app/api/projects/[slug]/tasks/[number]/qualifications/route";
import { GET as GET_TASK_TARGETS } from "@/app/api/v1/ext/projects/[slug]/task-targets/route";
import { POST as EXTERNAL_CREATE_TASK } from "@/app/api/v1/ext/projects/[slug]/tasks/route";
import { POST as EXTERNAL_PREVIEW_TASK } from "@/app/api/v1/ext/projects/[slug]/tasks/creation-preview/route";
import { PATCH as EXTERNAL_UPDATE_TASK } from "@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/route";
import { POST as POST_TRIAGE } from "@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/triage/route";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { attachAgent } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { issueLibrarianTurnToken } from "@/lib/librarian/authority";
import { seedLibrarianTurn } from "@/test-support/librarian-seed";
import { abandonUnlaunchedTasks, getTaskDTO } from "@/lib/services/tasks";
import { generateToken } from "@/lib/tokens/secret";
import { ORCHESTRATOR_TOKEN_SCOPES } from "@/lib/agents/tokens";
import { AGENT_TOKEN_SCOPES } from "@/types/token-scopes";
import { platformAcpRunners } from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { qualificationFixture } from "@/test-support/task-qualification";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { initRepo } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdir, writeFile } from "node:fs/promises";
import { NextRequest } from "next/server";

let database: StartedPostgresTestDb;
let root: string;
let actingUserId: string | null = null;
let schemas: Record<string, AnySchema>;
let extSchemas: Record<string, AnySchema>;
type TaskContracts = {
  components: { schemas: Record<string, AnySchema> };
  paths: Record<string, { post: { responses: { "201": { content: { "application/json": { schema: AnySchema } } } } } }>;
};
let createdSchema: AnySchema;
let externalCreatedSchema: AnySchema;
const previousSecret = process.env.AUTH_SECRET;
const ajv = new Ajv({ strict: false, validateFormats: false });

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/auth", () => ({
  auth: async () => (actingUserId ? { user: { id: actingUserId } } : null),
}));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "qualification_http",
  });
  root = await mkdtempReal("qualification-http-");
  process.env.AUTH_SECRET = "qualification-history-cursor-secret";
  await fakeExecutionHosts(database.db as never);
  const api = await SwaggerParser.dereference(
    path.resolve("../docs/api/web.openapi.yaml"),
  ) as unknown as TaskContracts;
  const extApi = await SwaggerParser.dereference(
    path.resolve("../docs/api/external/operations.openapi.yaml"),
  ) as unknown as TaskContracts;

  schemas = api.components.schemas;
  extSchemas = extApi.components.schemas;
  createdSchema = api.paths["/api/projects/{slug}/tasks"].post.responses["201"].content["application/json"].schema;
  externalCreatedSchema = extApi.paths["/api/v1/ext/projects/{slug}/tasks"].post.responses["201"].content["application/json"].schema;
}, 180_000);
afterAll(async () => {
  if (previousSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = previousSecret;
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

function contract(name: string, value: unknown): void {
  const validate = ajv.compile(schemas[name]);

  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

function extContract(name: string, value: unknown): void {
  const validate = ajv.compile(extSchemas[name]);

  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

it("IT-UX-19 uses current grants and exact receipt/history contracts, preserves old replay under newer human holds, and never exposes assessment bodies after grant loss", async () => {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const userId = randomUUID();
  const repo = await initRepo(path.join(root, projectId));

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES ($1,$2,'member','active',false)",
    [userId, `${userId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO projects(id,slug,name,repo_path,task_key,task_qualification_baseline) VALUES ($1,$1,'HTTP qualification',$2,'HTTPQUAL','required')",
    [projectId, repo],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [randomUUID(), projectId, userId],
  );
  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES ($1,$2,1,'Request','Acceptance')",
    [taskId, projectId],
  );
  actingUserId = userId;
  const params = {
    params: Promise.resolve({ slug: projectId, number: taskId }),
  };
  const request = {
    requestKey: randomUUID(),
    expectedInputRevision: 1,
    expectedQualificationRevision: null,
    qualification: qualificationFixture(),
  };
  const send = (body: unknown) =>
    POST(
      new Request("http://test/qualification", { headers: { origin: "http://test", "Content-Type": "application/json" },
        method: "POST",
        body: JSON.stringify(body),
      }),
      params,
    );
  const response = await send(request);
  const first = await response.json();

  expect(response.status).toBe(200);
  contract("TaskQualificationWrite", request);
  contract("TaskQualificationReceipt", first);
  const held = {
    ...qualificationFixture(),
    decision: "needs_review",
    reasonCodes: ["runtime_evidence_missing"],
    nextActions: ["Provide an observed reproduction result"],
  };
  const holdRequest = {
    ...request,
    requestKey: randomUUID(),
    expectedQualificationRevision: first.qualificationRevision,
    qualification: held,
    routing: { targetKind: "none" },
  };
  const invalidRoute = { ...holdRequest, routing: { targetKind: "flow", flowId: randomUUID() } };
  expect((await send(invalidRoute)).status).toBe(400);
  expect(ajv.compile(schemas.TaskQualificationWrite)(invalidRoute)).toBe(false);
  contract("TaskQualificationWrite", holdRequest);
  const second = await (await send(holdRequest)).json();

  expect(second).toMatchObject({
    decision: "needs_review",
    publicationState: "accepted",
  });
  expect(await (await send(request)).json()).toEqual(first);
  const task = await getTaskDTO(taskId, projectId, database.db);

  expect(task?.qualification).toMatchObject({
    decision: "needs_review",
    qualificationRevision: second.qualificationRevision,
  });
  contract("TaskQualificationSummary", task!.qualification);
  const historyResponse = await GET(
    new Request("http://test/qualifications?limit=1"),
    params,
  );
  const history = await historyResponse.json();

  expect(historyResponse.status).toBe(200);
  expect(history.items).toHaveLength(1);
  contract("TaskQualificationHistoryItem", history.items[0]);
  const next = await (
    await GET(
      new Request(
        `http://test/qualifications?limit=1&cursor=${encodeURIComponent(history.nextCursor)}`,
      ),
      params,
    )
  ).json();

  expect(next.items).toHaveLength(1);
  expect(next.items[0].qualificationId).not.toBe(
    history.items[0].qualificationId,
  );
  expect(next.asOf).toBe(history.asOf);
  expect(
    (await send({ ...request, requestKey: randomUUID(), extra: "forged" }))
      .status,
  ).toBe(400);
  expect(
    (
      await POST(
        new Request("http://test/qualification", { headers: { origin: "http://test", "Content-Type": "application/json" }, method: "POST", body: "{" }),
        params,
      )
    ).status,
  ).toBe(400);
  await database.pool.query(
    "UPDATE tasks SET prompt='Changed statement' WHERE id=$1",
    [taskId],
  );
  const stale = await getTaskDTO(taskId, projectId, database.db);

  contract("TaskQualificationSummary", stale!.qualification);
  expect(stale!.qualification).toMatchObject({
    decision: null,
    freshness: "stale",
    blockedReason: "qualification_required",
  });
  await database.pool.query("DELETE FROM project_members WHERE user_id=$1", [
    userId,
  ]);
  expect(
    (await GET(new Request("http://test/qualifications"), params)).status,
  ).toBe(403);
  expect((await send(request)).status).toBe(403);
});

async function seedTaskTargetsFixture(label: string) {
  const projectId = randomUUID();
  const slug = `targets-${label}-${projectId.slice(0, 8)}`;
  const taskId = randomUUID();
  const memberId = randomUUID();
  const viewerId = randomUUID();
  const runnerId = `runner-${label}-${projectId.slice(0, 6)}`;
  const repo = await initRepo(path.join(root, `repo-${projectId}`));
  const pkgDir = path.join(root, `pkg-${projectId}`);

  await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(pkgDir, "maister-package.yaml"),
    [
      "schemaVersion: 1",
      `name: team-${label}`,
      "compat:",
      '  engine_min: "3.19.0"',
      "flows: []",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(pkgDir, "maister-agents", "dev-manual.md"),
    [
      "---",
      "name: Dev Manual",
      "description: Implements small scoped fixes",
      "workspace: worktree",
      "mode: session",
      "triggers:",
      "  - manual",
      "risk_tier: standard",
      'route_when: "Default definition guidance for small fixes."',
      "---",
      "PRIVATE PROMPT SECRET SHOULD NEVER LEAK",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(pkgDir, "maister-agents", "dev-auto.md"),
    [
      "---",
      "name: Dev Auto",
      "description: Implements complex refactors",
      "workspace: worktree",
      "mode: session",
      "triggers:",
      "  - manual",
      "risk_tier: standard",
      'route_when: "Use for complex backend refactors requiring thorough tests."',
      "---",
      "PRIVATE AUTO PROMPT SECRET",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(pkgDir, "maister-agents", "dev-off.md"),
    [
      "---",
      "name: Dev Off",
      "description: Not opted into task assignment",
      "workspace: worktree",
      "mode: session",
      "triggers:",
      "  - manual",
      "risk_tier: standard",
      'route_when: "Should never appear when task_participation is off."',
      "---",
      "Hidden prompt",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(pkgDir, "maister-agents", "qualifier.md"),
    [
      "---",
      "name: Qualifier",
      "description: Project qualifier",
      "kind: operational",
      "completion:",
      "  contract: operational_v1",
      "task_qualification:",
      "  contract: v1",
      "  role: qualifier",
      "workspace: repo_read",
      "workspace_ref: task_target",
      "mode: session",
      "triggers:",
      "  - manual",
      "risk_tier: read_only",
      "---",
      "Qualify tasks",
      "",
    ].join("\n"),
    "utf8",
  );

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES ($1,$2,'member','active',false),($3,$4,'member','active',false)",
    [memberId, `${memberId}@example.test`, viewerId, `${viewerId}@example.test`],
  );
  await database.db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  await database.pool.query(
    "INSERT INTO platform_runtime_settings(id,default_runner_id) VALUES ('singleton',$1) ON CONFLICT (id) DO UPDATE SET default_runner_id = $1",
    [runnerId],
  );
  await database.pool.query(
    "INSERT INTO projects(id,slug,name,repo_path,main_branch,branch_prefix,maister_yaml_path,task_key,next_task_number,default_runner_id,task_qualification_baseline) VALUES ($1,$2,'Targets Project',$3,'main','maister/','/tmp/maister.yaml',$4,2,$5,'required')",
    [projectId, slug, repo, `TGT${projectId.slice(0, 5).toUpperCase()}`, runnerId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member'),($4,$2,$5,'viewer')",
    [randomUUID(), projectId, memberId, randomUUID(), viewerId],
  );
  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES ($1,$2,1,'Fix bug','Implement scoped fix')",
    [taskId, projectId],
  );

  const installed = await installPackageRevision({
    source: pkgDir,
    version: `team-${label}/v1.0.0`,
    trustStatus: "trusted",
    db: database.db as never,
  });

  await attachPackage({
    db: database.db as never,
    projectId,
    projectSlug: slug,
    packageInstallId: installed.id,
    workspaceRoot: root,
  });
  await registerPackageAgents(installed.id, database.db as never);

  const manualAgentId = `team-${label}:dev-manual`;
  const autoAgentId = `team-${label}:dev-auto`;
  const offAgentId = `team-${label}:dev-off`;
  const qualifierAgentId = `team-${label}:qualifier`;

  const manualLink = await attachAgent(
    {
      projectId,
      agentId: manualAgentId,
      enabled: true,
      runnerOverrideId: runnerId,
      taskParticipation: "manual",
      routeWhenOverride: "Project override: prefer for billing bugs only.",
    },
    database.db as never,
  );
  await database.pool.query(
    `UPDATE agent_project_links SET prompt_override = $1 WHERE id = $2`,
    ["PRIVATE OVERRIDE PROMPT SECRET", manualLink.linkId],
  );
  const autoLink = await attachAgent(
    {
      projectId,
      agentId: autoAgentId,
      enabled: true,
      taskParticipation: "manual",
    },
    database.db as never,
  );

  await attachAgent(
    {
      projectId,
      agentId: offAgentId,
      enabled: true,
      taskParticipation: "off",
    },
    database.db as never,
  );
  await attachAgent(
    {
      projectId,
      agentId: qualifierAgentId,
      enabled: true,
    },
    database.db as never,
  );

  const launchableFlowId = randomUUID();
  const disabledFlowId = randomUUID();
  const revId = randomUUID();
  const flowManifest = {
    schemaVersion: 1,
    name: "delivery-flow",
    compat: { engine_min: "3.10.0" },
    metadata: {
      title: "Delivery Flow",
      summary: "Standard multi-step feature delivery",
      route_when: "Use for multi-file features with human review gates",
      labels: ["feature", "reviewed"],
    },
    nodes: [
      {
        id: "work",
        type: "ai_coding",
        action: { prompt: "Do work" },
        transitions: { success: "done" },
      },
    ],
  };

  const flowRef = `team-${label}:delivery`;
  const disabledFlowRef = `team-${label}:disabled`;

  await database.pool.query(
    `INSERT INTO flow_revisions(id,flow_ref_id,source,version_label,resolved_revision,manifest_digest,manifest,schema_version,installed_path,package_status,setup_status)
     VALUES ($1,$2,'local','v1',$3,$4,$5::jsonb,1,$6,'Installed','ready')`,
    [revId, flowRef, `rev-${label}`, `digest-${label}`, JSON.stringify(flowManifest), pkgDir],
  );
  await database.pool.query(
    `INSERT INTO flows(id,project_id,flow_ref_id,source,version,installed_path,manifest,schema_version,enabled_revision_id,enablement_state,trust_status,version_binding)
     VALUES ($1,$2,$3,'local','v1',$4,$5::jsonb,1,$6,'Enabled','trusted','pinned'),
            ($7,$2,$8,'local','v1',$4,$5::jsonb,1,$6,'Disabled','trusted','pinned')`,
    [launchableFlowId, projectId, flowRef, pkgDir, JSON.stringify(flowManifest), revId, disabledFlowId, disabledFlowRef],
  );

  const insertToken = async (opts: {
    projectId: string | null;
    tokenKind: "user" | "project" | "agent" | "librarian";
    ownerUserId?: string | null;
    agentId?: string | null;
    boundRunId?: string | null;
    originKind?: string | null;
    librarianTurnId?: string | null;
    name?: string;
    scopes: readonly string[];
  }) => {
    const { secret, prefix, hash } = generateToken();
    const id = randomUUID();

    await database.pool.query(
      `INSERT INTO project_tokens(id,project_id,name,token_kind,owner_user_id,agent_id,bound_run_id,origin_kind,librarian_turn_id,prefix,token_hash,scopes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
      [
        id,
        opts.projectId,
        opts.name ?? `tok-${id.slice(0, 8)}`,
        opts.tokenKind,
        opts.ownerUserId ?? null,
        opts.agentId ?? null,
        opts.boundRunId ?? null,
        opts.originKind ?? null,
        opts.librarianTurnId ?? null,
        prefix,
        hash,
        JSON.stringify(opts.scopes),
      ],
    );

    return { id, secret };
  };

  const qualifierEffective = await resolveEffectiveAgentDefinition(
    { projectId, agentId: qualifierAgentId },
    database.db as never,
  );
  const qualifierContract = buildOperationalContract(qualifierEffective);

  const insertAgentRun = async (opts: {
    agentId: string;
    agentKind: "operational" | "code_delivery";
    status: "Running" | "Pending";
    qualifier: boolean;
  }) => {
    const runId = randomUUID();
    const resultContract = opts.qualifier ? qualifierContract : null;
    const taskQualificationSnapshot = opts.qualifier
      ? {
          version: 1,
          role: "qualifier",
          taskId,
          target: "main",
          sha: "0".repeat(40),
        }
      : null;

    await database.pool.query(
      `INSERT INTO runs(id,project_id,task_id,run_kind,flow_version,agent_id,source_agent_id,agent_kind,agent_workspace,status,started_at,launched_at,activity_sort_at,activity_timestamp_provenance,agent_activity_snapshot,result_contract,task_qualification_snapshot)
       VALUES ($1,$2,$3,'agent','agent',$4,$4,$5,$6,$7,now(),now(),now(),'launch',$8::jsonb,$9::jsonb,$10::jsonb)`,
      [
        runId,
        projectId,
        opts.qualifier ? taskId : null,
        opts.agentId,
        opts.agentKind,
        opts.qualifier ? "repo_read" : "worktree",
        opts.status,
        JSON.stringify({ version: 1, agentId: opts.agentId, definitionSha256: "a".repeat(64) }),
        resultContract ? JSON.stringify(resultContract) : null,
        taskQualificationSnapshot ? JSON.stringify(taskQualificationSnapshot) : null,
      ],
    );

    return runId;
  };

  return {
    projectId,
    slug,
    taskId,
    memberId,
    viewerId,
    launchableFlowId,
    disabledFlowId,
    manualAgentId,
    autoAgentId,
    qualifierAgentId,
    manualLink,
    autoLink,
    insertToken,
    insertAgentRun,
  };
}

it("IT-DAR-02 scopes GET /api/v1/ext/projects/{slug}/task-targets and session launch options to launchable Flows and safe eligible agent guidance", async () => {
  const fx = await seedTaskTargetsFixture("dar02");
  const callTargets = (secret: string, slug = fx.slug) =>
    GET_TASK_TARGETS(
      new NextRequest(`http://test/api/v1/ext/projects/${slug}/task-targets`, {
        headers: { authorization: `Bearer ${secret}` },
      }),
      { params: Promise.resolve({ slug }) },
    );

  // 1. User-backed personal token with exact tasks:triage succeeds with safe DTO.
  const exactMemberToken = await fx.insertToken({
    projectId: null,
    tokenKind: "user",
    ownerUserId: fx.memberId,
    scopes: ["tasks:triage"],
  });
  const okRes = await callTargets(exactMemberToken.secret);

  expect(okRes.status).toBe(200);
  const body = await okRes.json();

  extContract("ExtProjectTaskTargetsResponse", body);
  expect(body.flows).toEqual([
    {
      id: fx.launchableFlowId,
      ref: "team-dar02:delivery",
      label: "Delivery Flow",
      summary: "Standard multi-step feature delivery",
      routeWhen: "Use for multi-file features with human review gates",
      labels: ["feature", "reviewed"],
    },
  ]);
  expect(body.agents).toEqual([
    {
      attachmentId: fx.autoLink.linkId,
      agentId: fx.autoAgentId,
      label: "Dev Auto",
      description: "Implements complex refactors",
      routeWhen: "Use for complex backend refactors requiring thorough tests.",
      routeWhenSource: "definition",
      taskParticipation: "manual",
      linkRevision: 1,
    },
    {
      attachmentId: fx.manualLink.linkId,
      agentId: fx.manualAgentId,
      label: "Dev Manual",
      description: "Implements small scoped fixes",
      routeWhen: "Project override: prefer for billing bugs only.",
      routeWhenSource: "project_override",
      taskParticipation: "manual",
      linkRevision: 2,
    },
  ]);
  const serialized = JSON.stringify(body);

  expect(serialized).not.toContain("PRIVATE PROMPT");
  expect(serialized).not.toContain("PRIVATE OVERRIDE");
  expect(serialized).not.toContain("runnerOverrideId");
  expect(serialized).not.toContain("runnerId");
  expect(serialized).not.toContain("team:disabled");

  // 2. Wildcard-only token without exact tasks:triage is refused 403.
  const wildcardMemberToken = await fx.insertToken({
    projectId: null,
    tokenKind: "user",
    ownerUserId: fx.memberId,
    scopes: ["*"],
  });
  const wildcardRes = await callTargets(wildcardMemberToken.secret);

  expect(wildcardRes.status).toBe(403);
  expect(await wildcardRes.json()).toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "exact_triage_scope_required" },
  });

  // 3. Viewer lacking editTask is refused even with exact tasks:triage.
  const viewerToken = await fx.insertToken({
    projectId: null,
    tokenKind: "user",
    ownerUserId: fx.viewerId,
    scopes: ["tasks:triage"],
  });
  const viewerRes = await callTargets(viewerToken.secret);

  expect([403, 404]).toContain(viewerRes.status);

  // 4. Active project-bound operational qualifier run token succeeds.
  const qualifierRunId = await fx.insertAgentRun({
    agentId: fx.qualifierAgentId,
    agentKind: "operational",
    status: "Running",
    qualifier: true,
  });
  const qualifierToken = await fx.insertToken({
    projectId: fx.projectId,
    tokenKind: "agent",
    agentId: fx.qualifierAgentId,
    boundRunId: qualifierRunId,
    originKind: "agent_run",
    name: `agent-run:${qualifierRunId}`,
    scopes: AGENT_TOKEN_SCOPES,
  });
  const qualifierRes = await callTargets(qualifierToken.secret);

  expect(qualifierRes.status).toBe(200);
  expect(await qualifierRes.json()).toEqual(body);

  // 5. Session launch options also project route_when guidance and source.
  actingUserId = fx.memberId;
  const launchOptsRes = await GET_LAUNCH_OPTIONS(
    new NextRequest(`http://test/api/runs/launch-options?taskId=${fx.taskId}`),
  );

  expect(launchOptsRes.status).toBe(200);
  const launchOpts = await launchOptsRes.json();
  const manualOpt = launchOpts.taskAgents.find(
    (entry: { linkId: string }) => entry.linkId === fx.manualLink.linkId,
  );

  expect(manualOpt).toMatchObject({
    linkId: fx.manualLink.linkId,
    routeWhen: "Project override: prefer for billing bugs only.",
    routeWhenSource: "project_override",
    taskParticipation: "manual",
    linkRevision: 2,
  });
});

it("requires an exact triage grant for structured submissions and receipt replay", async () => {
  const fx = await seedTaskTargetsFixture("dar04");
  const key = randomUUID();
  const body = JSON.stringify({
    requestKey: randomUUID(),
    expectedInputRevision: 1,
    expectedQualificationRevision: null,
    qualification: qualificationFixture(),
    routing: {
      targetKind: "agent",
      attachmentId: fx.autoLink.linkId,
      expectedLinkRevision: 1,
      enqueue: false,
    },
  });
  const submit = (secret: string) =>
    POST_TRIAGE(
      new NextRequest(
        `http://test/api/v1/ext/projects/${fx.slug}/tasks/${fx.taskId}/triage`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "Idempotency-Key": key,
            "Content-Type": "application/json",
          },
          body,
        },
      ),
      { params: Promise.resolve({ slug: fx.slug, taskId: fx.taskId }) },
    );
  const wildcard = await fx.insertToken({
    projectId: fx.projectId,
    tokenKind: "project",
    scopes: ["*"],
  });

  expect((await submit(wildcard.secret)).status).toBe(403);
  const personal = await fx.insertToken({
    projectId: null,
    tokenKind: "user",
    ownerUserId: fx.memberId,
    scopes: ["tasks:triage"],
  });
  const first = await submit(personal.secret);

  expect(first.status).toBe(200);
  const receipt = await first.json();

  expect(receipt).toMatchObject({ publicationState: "accepted" });
  const replay = await submit(personal.secret);

  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(receipt);
  await database.pool.query(
    `UPDATE project_tokens SET scopes='["*"]'::jsonb WHERE id=$1`,
    [personal.id],
  );
  expect((await submit(personal.secret)).status).toBe(403);
});

it("binds queue edits to a structured triage request key without requiring an HTTP idempotency key", async () => {
  const fx = await seedTaskTargetsFixture("queue-replay");
  const personal = await fx.insertToken({
    projectId: null, tokenKind: "user", ownerUserId: fx.memberId, scopes: ["tasks:triage"],
  });
  const submit = (value: unknown) => POST_TRIAGE(
    new NextRequest(`http://test/api/v1/ext/projects/${fx.slug}/tasks/${fx.taskId}/triage`, {
      method: "POST",
      headers: { authorization: `Bearer ${personal.secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(value),
    }),
    { params: Promise.resolve({ slug: fx.slug, taskId: fx.taskId }) },
  );
  const queueState = async () => (await database.pool.query<{
    priority: string; confidence: number | null; activities: number;
  }>(
    `SELECT priority, triage_confidence::float AS confidence,
            (SELECT count(*)::int FROM task_activity WHERE task_id=$1 AND event_kind='triage_set') AS activities
     FROM tasks WHERE id=$1`, [fx.taskId],
  )).rows[0];
  const request = {
    requestKey: randomUUID(), expectedInputRevision: 1, expectedQualificationRevision: null,
    qualification: qualificationFixture(),
    routing: { targetKind: "agent", attachmentId: fx.autoLink.linkId, expectedLinkRevision: 1, enqueue: false },
    priority: "high", confidence: 0.8,
  };
  const validate = ajv.compile(extSchemas.ExtTriageBody);

  for (const invalid of [
    { routing: request.routing },
    { expectedTargetRevision: 0, priority: "high" },
    { ...request, flowId: fx.launchableFlowId },
    { ...request, qualification: {
      ...request.qualification, decision: "needs_review", reasonCodes: ["runtime_evidence_missing"],
      nextActions: ["Provide a reproduction result"],
    } },
    { ...request, flag: false },
    { flag: true, enqueue: true },
    { flag: true, flowId: fx.launchableFlowId },
  ]) {
    expect((await submit(invalid)).status).toBe(422);
    expect.soft(validate(invalid), JSON.stringify(invalid)).toBe(false);
  }
  extContract("ExtTriageBody", request);
  await database.pool.query("UPDATE agent_project_links SET enabled=false WHERE id=$1", [fx.manualLink.linkId]);
  const disabled = await submit({
    ...request, requestKey: randomUUID(),
    routing: { ...request.routing, attachmentId: fx.manualLink.linkId },
  });

  expect(disabled.status).toBe(422);
  expect(await disabled.json()).toMatchObject({ code: "PRECONDITION", details: { reason: "target_ineligible" } });
  const stale = await submit({ ...request, requestKey: randomUUID(), expectedTargetRevision: 100 });

  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "CONFLICT", details: { reason: "qualification_routing_changed" } });
  expect((await queueState()).activities).toBe(0);
  const first = await submit(request);

  expect(first.status).toBe(200);
  const receipt = await first.json();

  expect(await queueState()).toMatchObject({ priority: "high", confidence: 0.8 });
  const manual = { priority: "low", confidence: 0.2 };

  extContract("ExtTriageBody", manual);
  expect((await submit(manual)).status).toBe(200);
  const edited = await queueState();

  expect(edited).toMatchObject(manual);
  const replay = await submit(request);

  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(receipt);
  expect.soft(await queueState()).toEqual(edited);
  for (const change of [{ priority: null }, { confidence: null }, { confidence: 0.9 }, { priority: undefined }]) {
    const result = await submit({ ...request, ...change });

    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ details: { reason: "qualification_request_conflict" } });
  }
  expect(await queueState()).toEqual(edited);

  expect(await abandonUnlaunchedTasks(database.db, [fx.taskId], new Date())).toEqual([fx.taskId]);
  const terminalReplay = await submit(request);
  expect(terminalReplay.status).toBe(200);
  expect(await terminalReplay.json()).toEqual(receipt);
  const conflict = await submit({ ...request, priority: "low" });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ details: { reason: "qualification_request_conflict" } });
  const newRequest = await submit({ ...request, requestKey: randomUUID() });
  expect(newRequest.status).toBe(409);
  expect(await newRequest.json()).toMatchObject({ details: { reason: "task_terminal" } });
  expect(await queueState()).toEqual(edited);
});

it("keeps the session and external task create contracts distinct from revision-guarded edits", async () => {
  const fx = await seedTaskTargetsFixture("create");
  actingUserId = fx.memberId;
  const token = await fx.insertToken({
    projectId: null, tokenKind: "user", ownerUserId: fx.memberId, scopes: ["tasks:create", "tasks:update"],
  });
  const body = {
    title: "Direct assignment",
    prompt: "Accept one assignment",
    executionTarget: { kind: "agent", attachmentId: fx.manualLink.linkId },
  };
  const params = { params: Promise.resolve({ slug: fx.slug }) };
  const endpoint = `http://test/api/v1/ext/projects/${fx.slug}/tasks`;
  const headers = { authorization: `Bearer ${token.secret}`, "Content-Type": "application/json" };
  for (const [input, status] of [[body, 200], [{ ...body, flowId: fx.launchableFlowId }, 422]] as const) {
    const preview = await EXTERNAL_PREVIEW_TASK(new NextRequest(`${endpoint}/creation-preview`, {
      method: "POST", headers, body: JSON.stringify(input),
    }), params);
    expect(preview.status).toBe(status);
    expect(ajv.validate(extSchemas.ExtCreateTaskBody, input)).toBe(status === 200);
  }
  for (const [input, status] of [
    [{ expectedTargetRevision: 0 }, 422],
    [{ expectedTargetRevision: 0, title: "Edited" }, 200],
  ] as const) {
    const update = await EXTERNAL_UPDATE_TASK(new NextRequest(`${endpoint}/${fx.taskId}`, {
      method: "PATCH", headers, body: JSON.stringify(input),
    }), { params: Promise.resolve({ slug: fx.slug, taskId: fx.taskId }) });
    expect(update.status).toBe(status);
    expect(ajv.validate(extSchemas.ExtUpdateTaskBody, input)).toBe(status === 200);
  }
  for (const [create, prefix, headers, input, output] of [
    [CREATE_TASK, "", { origin: "http://test" }, schemas.PostTaskBody, createdSchema],
    [EXTERNAL_CREATE_TASK, "/v1/ext", { authorization: `Bearer ${token.secret}` }, extSchemas.ExtCreateTaskBody, externalCreatedSchema],
  ] as const) {
    const post = (value: unknown) => create(new NextRequest(`http://test/api${prefix}/projects/${fx.slug}/tasks`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(value),
    }), params);
    const response = await post(body);
    const receipt = await response.json();
    expect(response.status, JSON.stringify(receipt)).toBe(201);
    expect(receipt).toEqual(prefix
      ? { taskId: expect.any(String) }
      : { taskId: expect.any(String), number: 2, taskKey: expect.any(String) });
    const validateResponse = ajv.compile(output);
    expect(validateResponse(receipt), JSON.stringify(validateResponse.errors)).toBe(true);
    expect(validateResponse({ ...receipt, targetRevision: 0 })).toBe(false);
    const validateInput = ajv.compile(input);
    expect(validateInput(body), JSON.stringify(validateInput.errors)).toBe(true);
    for (const rejected of [
      { ...body, expectedRevision: 1 }, { ...body, expectedTargetRevision: 0 }, { ...body, flowId: fx.launchableFlowId },
    ]) {
      expect((await post(rejected)).status).toBe(422);
      expect(validateInput(rejected)).toBe(false);
    }
  }
});

it("disarms lingering agent work even when the settings pre-read already saw opt-out", async () => {
  const fx = await seedTaskTargetsFixture("optout");

  actingUserId = fx.memberId;
  await database.pool.query(
    "UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2",
    [fx.projectId, fx.memberId],
  );
  const body = {
    requestKey: randomUUID(), expectedInputRevision: 1,
    expectedQualificationRevision: null, expectedTargetRevision: 0,
    qualification: qualificationFixture(),
    routing: {
      targetKind: "agent", attachmentId: fx.autoLink.linkId,
      expectedLinkRevision: 1, enqueue: true,
    },
  };
  const submit = (value: unknown) => POST(
    new Request("http://test/qualification", { headers: { origin: "http://test", "Content-Type": "application/json" },
      method: "POST",
      body: JSON.stringify(value),
    }),
    { params: Promise.resolve({ slug: fx.slug, number: fx.taskId }) },
  );

  const validate = ajv.compile(schemas.TaskQualificationWrite);
  const { routing, ...withoutRouting } = body;
  contract("TaskQualificationWrite", { ...withoutRouting, flowId: fx.launchableFlowId, enqueue: false });
  contract("TaskQualificationWrite", {
    ...withoutRouting, routing: { targetKind: "flow", flowId: fx.launchableFlowId }, baseBranch: "main",
  });
  for (const rejected of [
    { ...body, flowId: fx.launchableFlowId },
    { ...body, runnerId: "injected" },
    { ...body, enqueue: false },
    { ...body, routing: { ...routing, runnerId: "injected" } },
    { ...body, routing: { targetKind: "none", enqueue: true } },
    { ...body, expectedTargetRevision: -1 },
  ]) {
    expect((await submit(rejected)).status).toBe(400);
    expect(validate(rejected)).toBe(false);
  }
  const qualification = await submit(body);
  expect(qualification.status).toBe(200);
  contract("TaskQualificationWrite", body);
  contract("TaskQualificationReceipt", await qualification.json());
  // Reproduce the state left by a previously racing publication.
  await database.pool.query(
    `UPDATE tasks SET status='InFlight', launch_mode='auto',
       launch_armed_at=now(), queue_claimed_at=now() WHERE id=$1`,
    [fx.taskId],
  );
  for (const allowAgentAutoLaunch of [false, true]) {
    const response = await PATCH_SETTINGS(
      new NextRequest(`http://test/api/projects/${fx.slug}/settings`, {
        method: "PATCH",
        headers: { origin: "http://test", "Content-Type": "application/json" },
        body: JSON.stringify({ taskQueueSettings: { allowAgentAutoLaunch } }),
      }),
      { params: Promise.resolve({ slug: fx.slug }) },
    );

    expect(response.status).toBe(200);
    const { rows } = await database.pool.query(
      "SELECT launch_mode, launch_armed_at, queue_claimed_at FROM tasks WHERE id=$1",
      [fx.taskId],
    );

    expect(rows).toEqual([
      { launch_mode: null, launch_armed_at: null, queue_claimed_at: null },
    ]);
  }
});

it("IT-EDGE-DAR-01 refuses ordinary project agents, inactive qualifiers, cross-project qualifiers, orchestrators, and librarians on task-targets", async () => {
  const fx = await seedTaskTargetsFixture("edge01");
  const callTargets = (secret: string, slug = fx.slug) =>
    GET_TASK_TARGETS(
      new NextRequest(`http://test/api/v1/ext/projects/${slug}/task-targets`, {
        headers: { authorization: `Bearer ${secret}` },
      }),
      { params: Promise.resolve({ slug }) },
    );

  // 1. Ordinary code_delivery agent holding default tasks:triage -> 403 qualifier_token_required.
  const devRunId = await fx.insertAgentRun({
    agentId: fx.manualAgentId,
    agentKind: "code_delivery",
    status: "Running",
    qualifier: false,
  });
  const devToken = await fx.insertToken({
    projectId: fx.projectId,
    tokenKind: "agent",
    agentId: fx.manualAgentId,
    boundRunId: devRunId,
    originKind: "agent_run",
    name: `agent-run:${devRunId}`,
    scopes: AGENT_TOKEN_SCOPES,
  });
  const devRes = await callTargets(devToken.secret);

  expect(devRes.status).toBe(403);
  expect(await devRes.json()).toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "qualifier_token_required" },
  });

  // 2. Inactive (Pending, not yet Running) qualifier run token -> 403 qualifier_token_required.
  const inactiveQualifierRunId = await fx.insertAgentRun({
    agentId: fx.qualifierAgentId,
    agentKind: "operational",
    status: "Pending",
    qualifier: true,
  });
  const inactiveQualifierToken = await fx.insertToken({
    projectId: fx.projectId,
    tokenKind: "agent",
    agentId: fx.qualifierAgentId,
    boundRunId: inactiveQualifierRunId,
    originKind: "agent_run",
    name: `agent-run:${inactiveQualifierRunId}`,
    scopes: AGENT_TOKEN_SCOPES,
  });
  const inactiveRes = await callTargets(inactiveQualifierToken.secret);

  expect(inactiveRes.status).toBe(403);
  expect(await inactiveRes.json()).toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "qualifier_token_required" },
  });

  // 3. Unbound agent token holding tasks:triage -> 403 qualifier_token_required.
  const unboundAgentToken = await fx.insertToken({
    projectId: fx.projectId,
    tokenKind: "agent",
    agentId: fx.qualifierAgentId,
    boundRunId: null,
    originKind: null,
    name: "forged-agent-token",
    scopes: ["tasks:triage"],
  });
  const unboundRes = await callTargets(unboundAgentToken.secret);

  expect(unboundRes.status).toBe(403);
  expect(await unboundRes.json()).toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "qualifier_token_required" },
  });

  // 4. Flow orchestrator token holding ORCHESTRATOR_TOKEN_SCOPES (includes tasks:triage) -> 403.
  const flowRunId = randomUUID();

  await database.pool.query(
    `INSERT INTO runs(id,project_id,task_id,flow_id,flow_version,run_kind,status,started_at,launched_at)
     VALUES ($1,$2,NULL,$3,'v1','flow','Running',now(),now())`,
    [flowRunId, fx.projectId, fx.launchableFlowId],
  );
  const orchToken = await fx.insertToken({
    projectId: fx.projectId,
    tokenKind: "project",
    boundRunId: flowRunId,
    originKind: "orchestrator_run",
    name: `orchestrator-run:${flowRunId}`,
    scopes: ORCHESTRATOR_TOKEN_SCOPES,
  });
  const orchRes = await callTargets(orchToken.secret);

  expect(orchRes.status).toBe(403);
  expect(await orchRes.json()).toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "qualifier_token_required" },
  });

  // 5. Cross-project active qualifier token cannot read another project's targets -> 404.
  const otherFx = await seedTaskTargetsFixture("edge01b");
  const otherQualifierRunId = await otherFx.insertAgentRun({
    agentId: otherFx.qualifierAgentId,
    agentKind: "operational",
    status: "Running",
    qualifier: true,
  });
  const otherQualifierToken = await otherFx.insertToken({
    projectId: otherFx.projectId,
    tokenKind: "agent",
    agentId: otherFx.qualifierAgentId,
    boundRunId: otherQualifierRunId,
    originKind: "agent_run",
    name: `agent-run:${otherQualifierRunId}`,
    scopes: AGENT_TOKEN_SCOPES,
  });
  const crossRes = await callTargets(otherQualifierToken.secret, fx.slug);

  expect(crossRes.status).toBe(404);

  const turnId = await seedLibrarianTurn(database.db, fx.memberId);
  const librarian = await issueLibrarianTurnToken({
    ownerUserId: fx.memberId, turnId, scopes: ["tasks:triage"], expiresAt: new Date(Date.now() + 60_000),
  }, database.db);
  const librarianResponse = await callTargets(librarian.secret);
  expect(librarianResponse.status).toBe(403);
  expect(await librarianResponse.json()).toMatchObject({
    code: "UNAUTHORIZED", details: { reason: "librarian_not_admitted" },
  });

  // Same-origin CSRF check on POST /qualification precedes project/task DB lookup.
  actingUserId = fx.memberId;
  for (const badOrigin of [null, "https://evil.example"]) {
    const res = await POST(
      new Request("http://test/qualification", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(badOrigin === null ? {} : { origin: badOrigin }),
        },
        body: "{}",
      }),
      { params: Promise.resolve({ slug: "missing-slug", number: randomUUID() }) },
    );

    expect(res.status).toBe(403);
  }
});
