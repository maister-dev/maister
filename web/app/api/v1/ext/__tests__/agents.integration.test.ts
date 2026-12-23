import type { TokenScope } from "@/types/token-scopes";

import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { and, eq, isNull, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { renderAgentDefinition } from "@/lib/agents/definition";
import { readBindingImpact } from "@/lib/agents/binding-review";
import {
  attachAgent,
  detachAgent,
  updateAgentLink,
} from "@/lib/agents/project-links";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  agentSchedules,
  agentTriggerAttempts,
  agents,
  executionAssignments,
  externalOperations,
  packageInstalls,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  tasks,
} from "@/lib/db/schema";
import { resolveTokenAgentActivityAccess } from "@/lib/agents/activity-access";
import { verifyToken } from "@/lib/tokens/verify";
import { issueToken } from "@/lib/tokens/issue";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  seedActiveUser,
  addProjectMember,
} from "@/test-support/librarian-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);

let pg: StartedPostgresTestDb;
const agentId = "sample:helper";
const slug = "catalog";
let projectId: string;
let owner: string;
let viewer: string;
let install: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => pg.db }));

async function token(
  kind: "P" | "U" | "S",
  scopes: TokenScope[],
  user = owner,
) {
  return issueToken(
    {
      name: "integration",
      tokenKind: kind === "S" ? "project" : "user",
      ownerUserId: kind === "S" ? null : user,
      projectId: kind === "P" ? null : projectId,
      scopes,
    },
    pg.db,
  );
}

function request(
  secret: string,
  path = "",
  method = "GET",
  body?: unknown,
  key: string = randomUUID(),
  projectSlug = slug,
) {
  return new NextRequest(
    `http://localhost/api/v1/ext/projects/${projectSlug}/agents${path}`,
    {
      method,
      headers: {
        authorization: "Bearer " + secret,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
}

beforeAll(async () => {
  pg = await startMainPostgresTestDb({ databaseName: "external_agents" });
  await declareCurrentTestDatabaseWriter(pg);
  const db = pg.db;

  owner = await seedActiveUser(db);
  viewer = await seedActiveUser(db);
  projectId = (await seedProjectRow(db, { slug })).id;
  await addProjectMember(db, { userId: owner, projectId, role: "admin" });
  await addProjectMember(db, { userId: viewer, projectId, role: "viewer" });
  install = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "maister-ext-agents-"));

  await mkdir(join(root, "maister-agents"));
  await db.insert(packageInstalls).values({
    id: install,
    name: "sample",
    sourceUrl: "https://example.org/sample",
    versionLabel: "v1",
    resolvedRevision: "rev-1",
    manifest: {},
    manifestDigest: "digest",
    installedPath: root,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.execute(sql`INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name)
    VALUES (${randomUUID()},${projectId},${install},'sample')`);
  for (const stem of ["helper", "other", "hidden"]) {
    const id = "sample:" + stem;
    const sourcePath = join(root, "maister-agents", stem + ".md");

    await writeFile(
      sourcePath,
      renderAgentDefinition({
        id,
        name: stem,
        description: "Catalog helper",
        mode: "session",
        triggers:
          stem === "other" ? ["manual"] : ["manual", "cron", "domain_event"],
        workspace: "none",
        riskTier: "read_only",
        prompt: "private-body",
        config: [
          { key: "mode", type: "enum", values: ["a", "b"], default: "a" },
          { key: "apiToken", type: "string" },
        ],
      }),
    );
    await db.insert(agents).values({
      id,
      name: stem,
      description: "hidden-detail",
      versionLabel: "global",
      packageName: "sample",
      origin: "git",
      sourcePath,
      mode: "session",
      workspace: "none",
      triggers: ["manual"],
      riskTier: "read_only",
      enabled: stem !== "hidden",
    });
  }
  await attachAgent(
    { agentId, projectId, enabled: false, config: { apiToken: "preserve-me" } },
    db,
  );
}, 120000);

afterAll(async () => {
  await pg?.stop();
});

it("IT-EXAS-01 discovers only project-pinned, visible definitions with the real token principal", async () => {
  const { GET } = await import("@/app/api/v1/ext/projects/[slug]/agents/route");
  const { GET: detail } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/route");
  const list = (secret: string, query = "") =>
    GET(request(secret, query), { params: Promise.resolve({ slug }) });
  const read = (secret: string, id = agentId) =>
    detail(request(secret, "/" + encodeURIComponent(id)), {
      params: Promise.resolve({ slug, agentId: id }),
    });
  const scope: TokenScope[] = ["agents:read"];

  for (const kind of ["P", "U", "S"] as const) {
    const { secret, tokenId } = await token(kind, scope);
    const access = await resolveTokenAgentActivityAccess(
      pg.db,
      projectId,
      agentId,
      await verifyToken(secret, pg.db),
    );

    expect(access.recipient).toEqual({ kind: "token", tokenId });
    const result = await list(secret, "?limit=1");

    expect(result.status).toBe(200);
    const first = await result.json();

    expect(first.items).toMatchObject([
      {
        agentId,
        installed: true,
        attached: true,
        enabled: false,
        installRevision: install,
        triggers: ["manual", "cron", "domain_event"],
        blockers: expect.arrayContaining(["disabled"]),
      },
    ]);
    expect(first.nextCursor).toBeTruthy();
    const next = await list(
      secret,
      "?limit=1&cursor=" + encodeURIComponent(first.nextCursor),
    );
    const page = await next.json();

    expect(page.items).toMatchObject([
      { agentId: "sample:other", installed: true, attached: false },
    ]);
    expect(page.nextCursor).toBeUndefined();
    const found = await read(secret);

    expect(found.status).toBe(200);
    expect(JSON.stringify(await found.json())).not.toMatch(
      /private-body|hidden-detail|sourcePath|promptOverride|additionalMcpRefs/,
    );
    expect((await read(secret, "sample:hidden")).status).toBe(404);
    expect((await read(secret, "missing:other")).status).toBe(404);
  }
  expect((await list((await token("P", ["*"])).secret)).status).toBe(403);
  expect((await list((await token("P", scope, viewer)).secret)).status).toBe(
    404,
  );
  const issued = await token("P", scope);

  await pg.db.execute(
    sql`UPDATE projects SET archived_at=now() WHERE id=${projectId}`,
  );
  try {
    expect((await list(issued.secret)).status).toBe(404);
  } finally {
    await pg.db.execute(
      sql`UPDATE projects SET archived_at=NULL WHERE id=${projectId}`,
    );
  }
});

it("IT-EXAS-02 and IT-EDGE-EXAS-02 serialize binding changes, reject stale identity and replay the winner", async () => {
  const { POST: preview } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/binding/preview/route");
  const { PATCH, POST: attach } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/binding/route");
  const { POST: detach } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/binding/detach/route");
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/route");
  const { secret } = await token("P", ["agents:configure", "agents:read"]);
  const base = "/" + encodeURIComponent(agentId);
  const route = { params: Promise.resolve({ slug, agentId }) };
  const load = async () => (await GET(request(secret, base), route)).json();
  const review = async (body: unknown) =>
    preview(request(secret, base + "/binding/preview", "POST", body), route);
  const guard = async () => {
    const { linkId, linkRevision, installRevision, schedulesRevision } =
      await load();

    return {
      linkId,
      expectedRevision: linkRevision,
      installRevision,
      schedulesRevision,
    };
  };
  const change = async (body: unknown, key = randomUUID()) =>
    PATCH(request(secret, base + "/binding", "PATCH", body, key), route);
  const hidden = async () =>
    (
      await pg.db.execute(
        sql`SELECT config->>'apiToken' AS token FROM agent_project_links WHERE project_id=${projectId}`,
      )
    ).rows[0].token;
  const initial = await guard();
  const target = { projectId, agentId };
  const { guard: original } = await readBindingImpact(pg.db, target);

  for (const patch of [
    { promptOverride: "private" },
    { additionalMcpRefs: ["private"] },
    { promptOverride: null },
    { additionalMcpRefs: [] },
  ]) {
    await expect(
      updateAgentLink(
        {
          ...target,
          actorUserId: viewer,
          review: original,
          patch: {
            ...patch,
            expectedInstallId: install,
            schedulesRevision: initial.schedulesRevision,
          },
        },
        pg.db,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
  expect(initial.expectedRevision).toBe(1);
  const edits = {
    ...initial,
    enabled: true,
    configuration: [{ name: "mode", value: "b" }],
  };
  const impact = await review({ action: "update", ...edits });

  expect(impact.status).toBe(200);
  const body = { ...edits, impactDigest: (await impact.json()).digest };
  const key = randomUUID();
  const other = await token("U", ["agents:configure"]);

  expect(
    (
      await PATCH(
        request(other.secret, base + "/binding", "PATCH", body),
        route,
      )
    ).status,
  ).toBe(409);
  const results = await Promise.all([change(body, key), change(body, key)]);

  expect(results.map((r) => r.status)).toEqual([200, 200]);
  const receipt = await results[0].json();

  expect(receipt).toMatchObject({
    operationId: expect.any(String),
    status: "stored",
    revision: 2,
    nativeId: initial.linkId,
  });
  expect(await results[1].json()).toEqual(receipt);
  expect((await change(body)).status).toBe(409);
  expect((await change({ ...body, enabled: false }, key)).status).toBe(409);
  const changed = await guard();

  expect(changed.expectedRevision).toBe(2);
  expect(await hidden()).toBe("preserve-me");
  const clear = { ...changed, configuration: [] };
  const clearKey = randomUUID();
  const cleared = {
    ...clear,
    impactDigest: (await (await review({ action: "update", ...clear })).json())
      .digest,
  };

  for (let i = 0; i < 2; i++) {
    const result = await change(cleared, clearKey);

    expect(result.status).toBe(200);
    expect(JSON.stringify([await result.json(), await load()])).not.toMatch(
      /apiToken|preserve-me/,
    );
    expect(await hidden()).toBe("preserve-me");
  }
  const current = await guard();

  expect(
    (await review({ action: "update", ...current, promptOverride: "secret" }))
      .status,
  ).toBe(422);
  expect(
    (
      await review({
        action: "update",
        ...current,
        configuration: [{ name: "password", value: "value" }],
      })
    ).status,
  ).toBe(422);
  const remove = {
    ...current,
    impactDigest: (
      await (await review({ action: "detach", ...current })).json()
    ).digest,
  };
  const drop = (input: unknown) =>
    detach(request(secret, base + "/binding/detach", "POST", input), route);

  expect((await drop(remove)).status).toBe(200);
  const add = { installRevision: install, enabled: false };
  const previewed = await review({ action: "attach", ...add });

  expect(previewed.status).toBe(200);
  const create = {
    ...add,
    expectedAbsent: true,
    impactDigest: (await previewed.json()).digest,
  };
  const bind = () =>
    attach(request(secret, base + "/binding", "POST", create), route);
  const [source] = await pg.db.select().from(packageInstalls);
  const second = randomUUID();

  await pg.db.insert(packageInstalls).values({
    ...source,
    id: second,
    versionLabel: "v2",
    resolvedRevision: "rev-2",
  });
  const pin = (id: string) =>
    pg.db.execute(
      sql`UPDATE project_package_attachments SET package_install_id=${id} WHERE project_id=${projectId}`,
    );

  await pin(second);
  try {
    expect((await bind()).status).toBe(409);
  } finally {
    await pin(install);
  }
  expect((await bind()).status).toBe(201);
  expect((await bind()).status).toBe(409);
  expect((await guard()).linkId).not.toEqual(initial.linkId);
  expect((await change(body)).status).toBe(409);
  expect((await drop(remove)).status).toBe(409);
  const schedules = {
    schedules: [],
    schedulesRevision: initial.schedulesRevision,
  };

  await expect(
    updateAgentLink({ ...target, review: original, patch: schedules }, pg.db),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const live = await guard();
  const changes = { ...live, runnerOverrideId: null };
  const reviewed = {
    ...changes,
    impactDigest: (
      await (await review({ action: "update", ...changes })).json()
    ).digest,
  };
  const removal = {
    ...live,
    impactDigest: (await (await review({ action: "detach", ...live })).json())
      .digest,
  };

  await pin(second);
  try {
    expect((await change(reviewed)).status).toBe(409);
    expect((await drop(removal)).status).toBe(409);
  } finally {
    await pin(install);
  }
  const { guard: fresh } = await readBindingImpact(pg.db, target);

  await updateAgentLink({ ...target, review: fresh, patch: schedules }, pg.db);
  expect((await change(reviewed)).status).toBe(409);
  expect((await drop(removal)).status).toBe(409);
});

it("IT-EXAS-03 admits one standalone Run under pressure, fences runtime changes and preserves automatic authority", async () => {
  const { POST: preview } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/preflight/route");
  const { POST: launch } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/launches/route");
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/route");
  const db = pg.db;

  await fakeExecutionHosts(db);
  const runner = randomUUID(),
    replacement = randomUUID();

  await db
    .insert(platformAcpRunners)
    .values([
      testPlatformRunnerRow(runner, "claude"),
      testPlatformRunnerRow(replacement, "codex"),
    ]);
  await db.execute(
    sql`INSERT INTO platform_runtime_settings(id,default_runner_id) VALUES ('singleton',${runner}) ON CONFLICT (id) DO UPDATE SET default_runner_id=excluded.default_runner_id`,
  );
  const grants: TokenScope[] = ["agents:launch", "agents:read", "runs:read"];
  const { secret } = await token("P", grants);
  const base = "/" + encodeURIComponent(agentId);
  const route = { params: Promise.resolve({ slug, agentId }) };
  const read = async () => (await GET(request(secret, base), route)).json();
  const start = (body: unknown, key: string = randomUUID(), auth = secret) =>
    launch(request(auth, base + "/launches", "POST", body, key), route);
  const check = (body: unknown) =>
    preview(request(secret, base + "/preflight", "POST", body), route);

  expect(
    (await start({ effectiveRevision: (await read()).effectiveRevision }))
      .status,
  ).toBe(409);
  const target = { projectId, agentId };

  await updateAgentLink({ ...target, patch: { enabled: true } }, db);
  const original = { effectiveRevision: (await read()).effectiveRevision };

  expect((await check(original)).status).toBe(200);
  await db.execute(
    sql`UPDATE platform_acp_runners SET model='replacement-with-same-id' WHERE id=${runner}`,
  );
  expect((await start(original)).status).toBe(409);
  await updateAgentLink(
    { ...target, patch: { runnerOverrideId: replacement } },
    db,
  );
  expect((await start(original)).status).toBe(409);
  const input = {
    effectiveRevision: (await read()).effectiveRevision,
    input: [{ name: "mode", value: "b" }],
  };

  expect(
    (
      await start(
        input,
        randomUUID(),
        (await token("P", grants, viewer)).secret,
      )
    ).status,
  ).toBe(404);
  const taskId = randomUUID();

  await db.insert(tasks).values({
    id: taskId,
    projectId,
    number: 7,
    title: "Protected",
    prompt: "manual",
  });
  const task = {
    effectiveRevision: input.effectiveRevision,
    taskId,
    schemaVersion: 1,
    intent: "automatic",
    expectedTaskRevision: 0,
  };

  expect((await start(task)).status).toBe(403);
  const protectedLaunch = await start(
    task,
    randomUUID(),
    (await token("P", [...grants, "runs:launch"])).secret,
  );

  expect(protectedLaunch.status).toBe(409);
  expect(await protectedLaunch.json()).toMatchObject({
    details: { nextAction: "open_web" },
  });
  const count = async () =>
    (
      await db.execute(
        sql`SELECT id,agent_config FROM runs WHERE project_id=${projectId}`,
      )
    ).rows;

  expect(await count()).toHaveLength(0);
  const key = randomUUID();
  const pair = await Promise.all([start(input, key), start(input, key)]);

  expect(pair.map((r) => r.status)).toEqual([202, 202]);
  const first = await pair[0].json();

  expect(first).toMatchObject({
    operationId: expect.any(String),
    nativeKind: "run",
    nativeId: expect.any(String),
    status: "queued",
  });
  expect(await pair[1].json()).toEqual(first);
  expect(await count()).toEqual([
    { id: first.nativeId, agent_config: { mode: "b" } },
  ]);
  const [legacyCapture] = await db
    .select({
      version: runs.isolationCaptureVersion,
      decisions: runs.isolationDecisions,
    })
    .from(runs)
    .where(eq(runs.id, first.nativeId));

  expect(legacyCapture).toEqual({ version: null, decisions: null });
  expect((await start({ ...input, input: [] }, key)).status).toBe(409);
  const { GET: attempts } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/attempts/route");
  const history = await attempts(request(secret, base + "/attempts"), route);

  expect(await history.json()).toMatchObject({
    items: [
      {
        runId: first.nativeId,
        outcome: "queued",
        queuePosition: 1,
        resultValidity: "missing",
      },
    ],
  });
  const { assertExternalAgentDispatch } =
    await import("@/lib/agents/external-launch");

  await assertExternalAgentDispatch(db, first.nativeId);
  const membership = (role: "viewer" | "admin") =>
    db.execute(
      sql`UPDATE project_members SET role=${role} WHERE user_id=${owner} AND project_id=${projectId}`,
    );

  await membership("viewer");
  try {
    expect((await start(input, key)).status).toBe(404);
    await expect(
      assertExternalAgentDispatch(db, first.nativeId),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  } finally {
    await membership("admin");
  }
  await updateAgentLink({ ...target, patch: { enabled: false } }, db);
  await expect(
    assertExternalAgentDispatch(db, first.nativeId),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const { POST: stop } =
    await import("@/app/api/v1/ext/runs/[runId]/stop/route");
  const { POST: send } =
    await import("@/app/api/v1/ext/runs/[runId]/operator-message/route");
  const control = await token("P", ["runs:cancel", "runs:message"]);
  const address = { params: Promise.resolve({ runId: first.nativeId }) };

  expect(
    (await stop(request(control.secret, "/stop", "POST", {}), address)).status,
  ).toBe(409);
  await updateAgentLink({ ...target, patch: { enabled: true } }, db);
  const active = await (
    await start({ effectiveRevision: (await read()).effectiveRevision })
  ).json();
  const { tryStartRun } = await import("@/lib/scheduler");

  expect(await tryStartRun(active.nativeId, { db })).toMatchObject({
    started: true,
  });
  const live = { params: Promise.resolve({ runId: active.nativeId }) };
  const stopped = await stop(
    request(control.secret, "/stop", "POST", {}),
    live,
  );

  expect(await stopped.json()).toMatchObject({
    runId: active.nativeId,
    status: "Abandoned",
  });
  expect(
    (await stop(request(control.secret, "/stop", "POST", {}), live)).status,
  ).toBe(409);
  const response = await send(
    request(control.secret, "/operator-message", "POST", {
      message: "continue",
    }),
    live,
  );

  expect(response.status).toBe(409);
}, 60000);

it("IT-EXAS-07 guards project cron, event and mention rules and preserves private requests", async () => {
  const { POST, GET } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/route");
  const { POST: preview } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/preview/route");
  const { GET: detail, PATCH } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/[scheduleId]/route");
  const { POST: fire } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/[scheduleId]/run-now/route");
  const { GET: attempts } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/[scheduleId]/attempts/route");
  const { POST: remove } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/[scheduleId]/delete/route");
  const db = pg.db;
  const path = "/" + encodeURIComponent(agentId) + "/schedules";
  const route = { params: Promise.resolve({ slug, agentId }) };
  const other = { projectId, agentId: "sample:other" };
  const grants: TokenScope[] = [
    "schedules:read",
    "schedules:manage",
    "schedules:trigger",
  ];
  const { secret } = await token("P", grants);
  const { secret: limited } = await token("P", grants, viewer);
  const at = (scheduleId: string) => ({
    params: Promise.resolve({ slug, agentId, scheduleId }),
  });
  const draft = async (rules: unknown[], scheduleId?: string) => {
    const { binding } = await (await GET(request(secret, path), route)).json();

    return { agentId, ...binding, rules, scheduleId };
  };
  const check = (body: unknown, auth = secret) =>
    preview(request(auth, path + "/preview", "POST", body), route);
  const review = async (rules: unknown[], scheduleId?: string) => {
    const input = await draft(rules, scheduleId);
    const response = await check(input);
    const result = await response.json();

    expect(response.status, JSON.stringify(result)).toBe(200);
    const { agentId: _, rules: items, scheduleId: __, ...guard } = input;

    return { guard: { ...guard, impactDigest: result.digest }, rules: items };
  };
  const save = (body: unknown, key = randomUUID()) =>
    POST(request(secret, path, "POST", body, key), route);
  const cron = {
    kind: "cron",
    cron: "0 8 * * *",
    timezone: "UTC",
    enabled: true,
    requestAtLaunch: "private instruction",
  };

  await attachAgent({ ...other, enabled: true }, db);
  const { guard: second } = await readBindingImpact(db, other);
  const refused = await preview(
    request(secret, "/sample%3Aother/schedules/preview", "POST", {
      agentId: other.agentId,
      linkId: second.linkId,
      linkRevision: second.expectedRevision,
      expectedSchedulesRevision: second.schedulesRevision,
      installRevision: second.installRevision,
      rules: [{ kind: "mention", enabled: true }],
    }),
    { params: Promise.resolve({ slug, agentId: other.agentId }) },
  );

  expect(refused.status).toBe(422);
  const boundary = "😀".repeat(8000);

  expect(
    (await check(await draft([{ ...cron, requestAtLaunch: boundary }]))).status,
  ).toBe(200);
  expect(
    (await check(await draft([{ ...cron, requestAtLaunch: boundary + "a" }])))
      .status,
  ).toBe(422);
  const original = await review([cron]);

  await updateAgentLink({ ...other, patch: { enabled: false } }, db);
  expect((await save(original)).status).toBe(409);
  const input = await review([cron]);
  const key = randomUUID();
  const created = await save(input, key);

  expect(created.status).toBe(201);
  const first = await created.json();

  expect(await (await save(input, key)).json()).toEqual(first);
  const id = first.nativeId;
  const read = async () =>
    (await detail(request(secret, path + "/" + id), at(id))).json();
  const unauthorized = await GET(request(limited, path), route);

  expect(unauthorized.status).toBe(200);
  expect(JSON.stringify(await unauthorized.json())).not.toContain(
    "private instruction",
  );
  expect(
    (await check({ ...(await draft([cron])), contextRepos: [] })).status,
  ).toBe(422);
  const event = {
    kind: "event",
    event: "task.created",
    enabled: true,
    context: [],
    filters: [{ field: "actorTypes", operator: "in", values: ["user"] }],
  };

  expect(
    (
      await check(
        await draft([{ ...event, context: ["producing_run"] }]),
        limited,
      )
    ).status,
  ).toBe(404);
  expect(
    (await check(await draft([{ ...event, requestAtLaunch: "secret" }])))
      .status,
  ).toBe(422);
  const evt = await save(await review([event]));

  expect(evt.status).toBe(201);
  const mention = { kind: "mention", enabled: true };

  expect((await save(await review([mention]))).status).toBe(201);
  const overlap = await check(await draft([event]));

  expect(overlap.status).toBe(422);
  const rows = await db.execute(
    sql`SELECT creation_key FROM agent_schedules WHERE project_id=${projectId}`,
  );

  expect(rows.rows).toEqual(Array(3).fill({ creation_key: null }));
  const data = await read();

  expect(data.rule.requestAtLaunch).toBe("private instruction");
  const update = await review(
    [
      {
        ruleId: id,
        kind: "cron",
        enabled: true,
        cron: "0 7 * * *",
        timezone: "UTC",
      },
    ],
    id,
  );
  const changed = await PATCH(
    request(secret, path + "/" + id, "PATCH", {
      expectedRevision: data.revision,
      schedule: update,
    }),
    at(id),
  );

  expect(changed.status).toBe(200);
  const live = await read();

  expect(live.rule.requestAtLaunch).toBe("private instruction");
  const runKey = randomUUID();
  const start = () =>
    fire(
      request(
        secret,
        path + "/" + id + "/run-now",
        "POST",
        live.runNowGuard,
        runKey,
      ),
      at(id),
    );
  const fired = await start();

  expect(fired.status).toBe(202);
  const receipt = await fired.json();

  expect(await (await start()).json()).toEqual(receipt);
  expect((await read()).lastAttempt.attemptId).toBe(receipt.nativeId);
  expect((await read()).nextFireAt).toBe(live.nextFireAt);
  expect(
    (
      await (
        await attempts(request(secret, path + "/" + id + "/attempts"), at(id))
      ).json()
    ).items,
  ).toHaveLength(1);
  // Unknown scheduleId returns 404 instead of an empty 200 list.
  const unknownScheduleId = randomUUID();

  expect(
    (
      await attempts(
        request(secret, path + "/" + unknownScheduleId + "/attempts"),
        at(unknownScheduleId),
      )
    ).status,
  ).toBe(404);
  const page = await (await GET(request(secret, path), route)).json();

  expect(page.items.map((r: { kind: string }) => r.kind).sort()).toEqual([
    "agent_cron",
    "agent_event",
    "agent_mention",
  ]);
  const { GET: aggregate } =
    await import("@/app/api/v1/ext/projects/[slug]/automations/route");
  const { POST: previewAny } =
    await import("@/app/api/v1/ext/projects/[slug]/automations/preview/route");
  const project = { params: Promise.resolve({ slug }) };
  const result = await aggregate(request(secret, "/automations"), project);

  expect(result.status).toBe(200);
  const collection = await result.json();

  expect(
    collection.items.map((row: { kind: string }) => row.kind).sort(),
  ).toEqual(["agent_cron", "agent_event", "agent_mention"]);
  expect(
    collection.items.find((row: { kind: string }) => row.kind === "agent_cron")
      .lastAttempt.attemptId,
  ).toBe(receipt.nativeId);
  expect(JSON.stringify(collection)).not.toContain("private instruction");
  const proposed = await draft(
    [{ ...cron, ruleId: id, timezone: "America/New_York", cron: "30 1 * * *" }],
    id,
  );
  const upcoming = await previewAny(
    request(secret, "/automations/preview?from=2026-11-01T04:00:00Z", "POST", {
      schedule: proposed,
    }),
    project,
  );

  expect(await upcoming.json()).toMatchObject({
    nextFireAt: "2026-11-01T05:30:00.000Z",
    dstPolicy: "croner",
  });
  const drop = await review([], id);

  expect(
    (
      await remove(
        request(secret, path + "/" + id + "/delete", "POST", drop.guard),
        at(id),
      )
    ).status,
  ).toBe(200);
  const [pkg] = await db.select().from(packageInstalls);

  await writeFile(
    join(pkg.installedPath, "maister-agents", "other.md"),
    renderAgentDefinition({
      id: other.agentId,
      name: "other",
      description: "Specialist",
      mode: "session",
      workspace: "none",
      riskTier: "read_only",
      triggers: ["manual", "cron", "domain_event"],
      prompt: "private",
      specialist: {
        responsibilities: ["Inspect authorized state"],
        targetClasses: ["stand"],
      },
    }),
  );
  await updateAgentLink({ ...other, patch: { enabled: true } }, db);
  const otherRoute = {
    params: Promise.resolve({ slug, agentId: other.agentId }),
  };
  const otherPath = "/sample%3Aother/schedules";

  for (const source of [cron, event]) {
    const { binding } = await (
      await GET(request(secret, otherPath), otherRoute)
    ).json();
    const inspect = (rules: unknown[]) =>
      preview(
        request(secret, otherPath + "/preview", "POST", {
          ...binding,
          agentId: other.agentId,
          rules,
        }),
        otherRoute,
      );

    expect((await inspect([source])).status).toBe(422);
    const rules = [{ ...source, reviewForAssignments: true }];
    const approved = await inspect(rules);

    expect(approved.status).toBe(200);
    const guard = { ...binding, impactDigest: (await approved.json()).digest };
    const saved = await POST(
      request(secret, otherPath, "POST", { guard, rules }),
      otherRoute,
    );

    expect(saved.status).toBe(201);
    const { nativeId } = await saved.json();
    const {
      rows: [reviewed],
    } = await db.execute(
      sql`SELECT project_source_review FROM agent_schedules WHERE id=${nativeId}`,
    );

    expect(reviewed.project_source_review).toMatchObject({
      reviewerUserId: owner,
      ...(source.kind === "event" && { sourceSharing: "none" }),
    });
  }
  await detachAgent(other, db);
}, 60000);

it("IT-EXAS-03 hands off unmanaged worktrees and reads readiness on the addressed host", async () => {
  const db = pg.db;
  const id = "sample:other";
  const runnerId = randomUUID();
  const [pkg] = await db.select().from(packageInstalls);

  await writeFile(
    join(pkg.installedPath, "maister-agents", "other.md"),
    renderAgentDefinition({
      id,
      name: "other",
      description: "Standalone",
      mode: "session",
      triggers: ["manual"],
      workspace: "worktree",
      riskTier: "read_only",
      prompt: "private",
    }),
  );
  await db.execute(sql`UPDATE agents SET workspace='worktree' WHERE id=${id}`);
  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  const target = { projectId, agentId: id };

  await attachAgent({ ...target, runnerOverrideId: runnerId }, db);
  const route = { params: Promise.resolve({ slug, agentId: id }) };
  const { secret } = await token("P", ["agents:read", "agents:launch"]);
  const { POST } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/launches/route");
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/route");
  const path = "/" + encodeURIComponent(id);
  const read = async () => (await GET(request(secret, path), route)).json();
  const local = await read();
  const result = await POST(
    request(secret, path + "/launches", "POST", {
      effectiveRevision: local.effectiveRevision,
    }),
    route,
  );

  expect(await result.json()).toMatchObject({
    details: { nextAction: "open_web" },
  });
  expect(
    (await db.execute(sql`SELECT id FROM runs WHERE source_agent_id=${id}`))
      .rows,
  ).toEqual([]);
  await db.execute(
    sql`UPDATE projects SET repo_url='https://git.example.test/taskless.git' WHERE id=${projectId}`,
  );
  await db.execute(
    sql`UPDATE platform_acp_runners SET readiness_status='NotReady' WHERE id=${runnerId}`,
  );
  const { hostId } = await seedReadyProjectSupervisor(db, {
    projectId,
    adminId: owner,
    runnerId,
    slots: 2,
  });

  await db.execute(
    sql`UPDATE projects SET default_execution_host_id=${hostId} WHERE id=${projectId}`,
  );
  expect(await read()).toMatchObject({ runnerId, placement: "ready" });
  await detachAgent(target, db);
});

it("IT-EDGE-EXAS-02 invalidates runner FK clears and preserves native detach after removing a package", async () => {
  const db = pg.db;
  const target = { projectId, agentId: "sample:other" };
  const override = randomUUID();

  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(override, "claude"));
  await attachAgent({ ...target, runnerOverrideId: override }, db);
  const { guard } = await readBindingImpact(db, target);

  await db.execute(sql`DELETE FROM platform_acp_runners WHERE id=${override}`);
  const changed = await readBindingImpact(db, target);

  expect(changed.guard.expectedRevision).toBe(guard.expectedRevision! + 1);
  await expect(
    updateAgentLink(
      { ...target, review: guard, patch: { enabled: false } },
      db,
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await db.execute(
    sql`DELETE FROM project_package_attachments WHERE project_id=${projectId}`,
  );
  const { guard: review } = await readBindingImpact(db, target);

  expect(review.installRevision).toBeNull();
  await expect(
    updateAgentLink({ ...target, review, patch: { enabled: true } }, db),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await detachAgent({ ...target, review }, db);
  expect((await readBindingImpact(db, target)).guard.linkId).toBeNull();
});

it("redacts hidden governed run-only attempts in GET /agents/[agentId]/attempts without leaking runId, status, or open_web", async () => {
  const db = pg.db;
  const { GET: listAttempts } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/attempts/route");
  const governedRunId = randomUUID();

  // Mark the run as knowledge-governed so a token lacking knowledge:read
  // (or lacking access to the restricted source) cannot disclose it.
  await db.execute(sql`SET maister.task_launch_writer='v3'`);
  await db.execute(sql`
    INSERT INTO runs(id, project_id, agent_id, source_agent_id, run_kind, flow_version, status, knowledge_access, activity_sort_at, activity_timestamp_provenance)
    VALUES (
      ${governedRunId},
      ${projectId},
      ${agentId},
      ${agentId},
      'agent',
      'agent',
      'Running',
      ${JSON.stringify({
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [],
      })}::jsonb,
      now(),
      'migration_estimate'
    )
  `);

  const { secret } = await token("P", ["agents:read", "runs:read"]);
  const res = await listAttempts(
    request(secret, "/" + encodeURIComponent(agentId) + "/attempts"),
    { params: Promise.resolve({ slug, agentId }) },
  );

  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as {
    items: Array<{ attemptId: string; runId: string | null }>;
  };

  expect(JSON.stringify(body)).not.toContain(governedRunId);
});

it("IT-EDGE-ISO-21 refuses unmanaged external worktree launch with external_workspace_review_required", async () => {
  const db = pg.db;
  const wtRoot = await mkdtemp(join(tmpdir(), "agents-wt-refusal-"));
  const pkgDir = join(wtRoot, "pkg");
  const wtId = "wt-refusal:work";
  const src = join(pkgDir, "maister-agents", "work.md");
  const runnerId = randomUUID();

  try {
    await mkdir(join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      src,
      renderAgentDefinition({
        id: wtId,
        name: "Worktree Refusal",
        description: "Unmanaged external worktree",
        workspace: "worktree",
        mode: "session",
        triggers: ["manual"],
        riskTier: "read_only",
        prompt: "Refuse unmanaged worktree.",
      }),
    );
    const localSlug = `wt-refusal-${randomUUID().slice(0, 8)}`;
    const { id: localProjectId } = await seedProjectRow(db, {
      slug: localSlug,
      repoPath: wtRoot,
    });
    const pkgId = randomUUID();

    await addProjectMember(db, {
      userId: owner,
      projectId: localProjectId,
      role: "admin",
    });
    await db.insert(platformAcpRunners).values(testPlatformRunnerRow(runnerId, "codex"));
    await db.insert(packageInstalls).values({
      id: pkgId,
      sourceUrl: "local",
      name: "wt-refusal",
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-1",
      manifest: {},
      manifestDigest: "d".repeat(64),
      installedPath: pkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.execute(
      sql`INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES(${randomUUID()},${localProjectId},${pkgId},'wt-refusal')`,
    );
    await db.insert(agents).values({
      id: wtId,
      packageName: "wt-refusal",
      versionLabel: "v1.0.0",
      origin: "authored",
      name: "Worktree Refusal",
      description: "Unmanaged external worktree",
      workspace: "worktree",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      sourcePath: src,
      enabled: true,
    });
    await attachAgent({ projectId: localProjectId, agentId: wtId, runnerOverrideId: runnerId }, db);

    const { launchAgentRun } = await import("@/lib/agents/launch");
    const { POST: launchExt } = await import(
      "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/launches/route"
    );
    const { GET: catalogExt } = await import(
      "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/route"
    );

    await expect(
      launchAgentRun({
        projectId: localProjectId,
        agentId: wtId,
        trigger: { source: "manual" },
        runId: randomUUID(),
        externalAdmission: {
          dispatchDb: db,
          configuration: {},
          bind: async () => undefined,
        },
        db,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "external_workspace_review_required" },
    });

    const userLaunch = await token("P", ["agents:read", "agents:launch"]);
    const cat = await catalogExt(
      request(userLaunch.secret, `/${encodeURIComponent(wtId)}`, "GET", undefined, undefined, localSlug),
      { params: Promise.resolve({ slug: localSlug, agentId: wtId }) },
    );

    expect(cat.status).toBe(200);
    const res = await launchExt(
      request(
        userLaunch.secret,
        `/${encodeURIComponent(wtId)}/launches`,
        "POST",
        { effectiveRevision: (await cat.json()).effectiveRevision },
        randomUUID(),
        localSlug,
      ),
      { params: Promise.resolve({ slug: localSlug, agentId: wtId }) },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      details: { reason: "launch_review_required", nextAction: "open_web" },
    });
    expect(
      await db.select().from(runs).where(eq(runs.projectId, localProjectId)),
    ).toEqual([]);
  } finally {
    await import("node:fs/promises").then(({ rm }) =>
      rm(wtRoot, { recursive: true, force: true }).catch(() => {}),
    );
  }
});

async function seedStandaloneIsolationProject(localSlug: string) {
  const db = pg.db;
  const { id: localProjectId } = await seedProjectRow(db, { slug: localSlug });
  const runnerId = randomUUID();
  const target = { projectId: localProjectId, agentId };

  await addProjectMember(db, {
    userId: owner,
    projectId: localProjectId,
    role: "admin",
  });
  await db.execute(sql`INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name)
     VALUES (${randomUUID()},${localProjectId},${install},'sample')`);
  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "codex"));
  await attachAgent(
    { ...target, enabled: true, runnerOverrideId: runnerId },
    db,
  );
  const { fake } = await fakeExecutionHosts(db);

  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton" })
    .onConflictDoNothing();
  await db
    .update(platformRuntimeSettings)
    .set({ isolationAdmissionState: "active" })
    .where(eq(platformRuntimeSettings.id, "singleton"));

  return { db, localProjectId, runnerId, target, fake };
}

it("IT-ISO-04 captures an active standalone admission with its original external Run receipt", async () => {
  const { POST: launch } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/launches/route");
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/route");
  const localSlug = "standalone-isolation";
  const { db, localProjectId, runnerId, target, fake } =
    await seedStandaloneIsolationProject(localSlug);
  const { secret } = await token("P", ["agents:launch", "agents:read"]);
  const base = "/" + encodeURIComponent(agentId);
  const route = { params: Promise.resolve({ slug: localSlug, agentId }) };
  const catalog = await GET(
    request(secret, base, "GET", undefined, undefined, localSlug),
    route,
  );

  expect(catalog.status, await catalog.clone().text()).toBe(200);
  const input = {
    effectiveRevision: (await catalog.json()).effectiveRevision,
    input: [{ name: "mode", value: "b" }],
  };
  const key = randomUUID();
  const start = (requestKey: string, body = input) =>
    launch(
      request(secret, base + "/launches", "POST", body, requestKey, localSlug),
      route,
    );
  const pair = await Promise.all([start(key), start(key)]);

  expect(
    pair.map(({ status }) => status),
    await pair[0].clone().text(),
  ).toEqual([202, 202]);
  const receipt = await pair[0].json();

  expect(await pair[1].json()).toEqual(receipt);
  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, receipt.nativeId));

  expect(run).toMatchObject({
    projectId: localProjectId,
    taskId: null,
    taskLaunchIntentId: null,
    isolationCaptureVersion: 1,
    isolationDecisions: {
      slots: [
        {
          slot: "default",
          runnerId,
          required: false,
          policy: { workspace: "none" },
          sourceRevisions: {
            project: { id: localProjectId, revision: 0 },
            runner: { id: runnerId, revision: 0 },
          },
        },
      ],
      workspace: null,
    },
  });
  expect((await start(key, { ...input, input: [] })).status).toBe(409);

  const { launchAgentRun } = await import("@/lib/agents/launch");
  const { bindExternalOperation, claimExternalOperation } =
    await import("@/lib/tokens/external-operation");
  const actor = await verifyToken(secret, db);
  const staleRunId = randomUUID();
  let boundDuringLaunch = false;

  await expect(
    launchAgentRun({
      ...target,
      trigger: { source: "manual" },
      db,
      runId: staleRunId,
      externalAdmission: {
        dispatchDb: db,
        configuration: {},
        async bind(tx, nativeId) {
          // Commit an independent edit after preflight and before capture.
          await db
            .update(platformAcpRunners)
            .set({
              isolationRevision: 1n,
              isolationPolicy: { network: "none" },
            })
            .where(eq(platformAcpRunners.id, runnerId));
          const claim = await claimExternalOperation(tx, actor, {
            kind: "externalAgentLaunch",
            version: 1,
            destination: `/api/v1/ext/projects/${localSlug}/agents/${encodeURIComponent(agentId)}/launches`,
            key: randomUUID(),
            projectId: localProjectId,
            body: input,
          });

          await bindExternalOperation(tx, claim, {
            nativeKind: "run",
            nativeId,
            status: "queued",
            httpStatus: 202,
            agentId,
            agentRevision: input.effectiveRevision,
          });
          boundDuringLaunch = true;
        },
      },
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "launch_settings_changed" },
  });
  expect(boundDuringLaunch).toBe(true);
  const [edited] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));

  expect(edited.isolationRevision).toBe(1n);

  await db
    .update(projects)
    .set({ isolationRevision: 1n, isolationPolicy: { required: true } })
    .where(eq(projects.id, localProjectId));
  const replay = await start(key);

  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual(receipt);
  const refused = await start(randomUUID());

  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    details: { reason: "launch_isolation_unavailable" },
  });
  expect(
    await db.select().from(runs).where(eq(runs.projectId, localProjectId)),
  ).toEqual([run]);
  const ops = await db
    .select()
    .from(externalOperations)
    .where(eq(externalOperations.projectId, localProjectId));

  expect(ops).toHaveLength(1);
  expect(ops[0]).toMatchObject({
    id: receipt.operationId,
    nativeReceiptId: run.id,
  });

  await db
    .update(platformRuntimeSettings)
    .set({ isolationAdmissionState: "drain" })
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const refusedInDrain = await start(randomUUID());

  expect(refusedInDrain.status).toBe(409);
  expect(await refusedInDrain.json()).toMatchObject({
    details: { reason: "launch_isolation_unavailable" },
  });
  expect(await (await start(key)).json()).toEqual(receipt);

  await db
    .update(projects)
    .set({ isolationRevision: 2n, isolationPolicy: null })
    .where(eq(projects.id, localProjectId));
  const optionalInDrain = await start(randomUUID());

  expect(optionalInDrain.status, await optionalInDrain.clone().text()).toBe(
    202,
  );
  const { nativeId } = await optionalInDrain.json();
  const [drainedRun] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, nativeId));

  expect(drainedRun).toMatchObject({
    isolationCaptureVersion: 1,
    isolationDecisions: {
      slots: [
        {
          required: false,
          sourceRevisions: {
            project: { id: localProjectId, revision: 2 },
            runner: { id: runnerId, revision: 1 },
          },
        },
      ],
      workspace: null,
    },
  });
  const admitted = await db
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.projectId, localProjectId));

  expect(admitted.map(({ id }) => id).sort()).toEqual(
    [run.id, nativeId].sort(),
  );
  expect(
    await db
      .select()
      .from(externalOperations)
      .where(eq(externalOperations.projectId, localProjectId)),
  ).toHaveLength(2);
  expect(fake.calls.filter(({ envelope }) => envelope)).toEqual([]);
});

it("IT-ISO-04 captures a standalone cron Run under its reserved trigger owner", async () => {
  const { db, localProjectId, runnerId, target, fake } =
    await seedStandaloneIsolationProject("standalone-cron-isolation");
  const { claimCronAgentAttempt } =
    await import("@/lib/agents/trigger-attempts");
  const { dispatchManualCronClaim } = await import("@/lib/agents/triggers");
  const { launchAgentRun } = await import("@/lib/agents/launch");
  const scheduleId = randomUUID();
  const due = new Date();
  const next = new Date(due.getTime() + 60_000);

  await db.insert(agentSchedules).values({
    id: scheduleId,
    ...target,
    triggerType: "cron",
    enabled: true,
    cronExpr: "* * * * *",
    timezone: "UTC",
    nextFireAt: due,
    requestAtLaunch: "Run the captured fixture request",
  });
  const claim = await claimCronAgentAttempt(db, scheduleId, due, next);

  if (!claim) throw new Error("Expected the original cron reservation");
  await dispatchManualCronClaim(db, claim);
  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, claim.reservedRunId));
  const [bound] = await db
    .select()
    .from(agentTriggerAttempts)
    .where(eq(agentTriggerAttempts.id, claim.id));

  expect(run).toMatchObject({
    isolationCaptureVersion: 1,
    isolationDecisions: {
      slots: [{ slot: "default", runnerId, required: false }],
      workspace: null,
    },
    taskId: null,
    agentScheduleId: scheduleId,
    scheduledRequestSnapshot: claim.scheduledRequestSnapshot,
  });
  expect(bound).toMatchObject({ runId: run.id, outcome: "queued" });
  await db
    .update(projects)
    .set({ isolationRevision: 1n, isolationPolicy: { required: true } })
    .where(eq(projects.id, localProjectId));
  await expect(
    launchAgentRun({
      ...target,
      trigger: { source: "cron" },
      agentTriggerReservation: {
        attemptId: claim.id,
        runId: claim.reservedRunId,
      },
      db,
    }),
  ).resolves.toEqual({ runId: run.id, status: "Pending" });

  const refused = await claimCronAgentAttempt(
    db,
    scheduleId,
    next,
    new Date(next.getTime() + 60_000),
  );

  if (!refused) throw new Error("Expected a second cron reservation");
  await dispatchManualCronClaim(db, refused);
  const [settled] = await db
    .select()
    .from(agentTriggerAttempts)
    .where(eq(agentTriggerAttempts.id, refused.id));

  expect(settled).toMatchObject({ runId: null, outcome: "refused" });
  expect(
    await db.select().from(runs).where(eq(runs.projectId, localProjectId)),
  ).toEqual([run]);
  expect(fake.calls.filter(({ envelope }) => envelope)).toEqual([]);
});

it("takes the scheduler lock before binding a placed external admission", async () => {
  const { POST: launch } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/launches/route");
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/route");
  const { takeSchedulerLock } = await import("@/lib/scheduler/lock");
  const { registerApplicationLifecycle, resetApplicationLifecycleForTests } =
    await import("@/lib/server-lifecycle");
  const localSlug = "standalone-placement-lock";
  const { db, localProjectId, runnerId, fake } =
    await seedStandaloneIsolationProject(localSlug);

  await db.execute(
    sql`UPDATE projects SET repo_url='https://git.example.test/placed.git' WHERE id=${localProjectId}`,
  );
  const { hostId } = await seedReadyProjectSupervisor(db, {
    projectId: localProjectId,
    adminId: owner,
    runnerId,
    slots: 2,
  });

  await db
    .update(projects)
    .set({ defaultExecutionHostId: hostId })
    .where(eq(projects.id, localProjectId));
  const { secret } = await token("P", ["agents:launch", "agents:read"]);
  const base = "/" + encodeURIComponent(agentId);
  const route = { params: Promise.resolve({ slug: localSlug, agentId }) };
  const catalog = await GET(
    request(secret, base, "GET", undefined, undefined, localSlug),
    route,
  );

  expect(catalog.status, await catalog.clone().text()).toBe(200);
  const offered = await catalog.json();

  expect(offered).toMatchObject({ runnerId, placement: "ready" });
  let pending = Promise.resolve<Awaited<ReturnType<typeof launch>> | undefined>(
    undefined,
  );
  let earlyResponse: string | undefined;

  registerApplicationLifecycle({
    quiesce: () => undefined,
    drain: async () => undefined,
    outboundExecutionHostTransport: (selected) => {
      expect(selected).toBe(hostId);

      return fake.transport;
    },
  });
  try {
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      const {
        rows: [owner],
      } = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );

      pending = launch(
        request(
          secret,
          base + "/launches",
          "POST",
          {
            effectiveRevision: offered.effectiveRevision,
          },
          undefined,
          localSlug,
        ),
        route,
      ).then(async (response) => {
        earlyResponse = `${response.status} ${await response.clone().text()}`;

        return response;
      });
      await expect
        .poll(
          async () => {
            if (earlyResponse) throw new Error(earlyResponse);
            const {
              rows: [wait],
            } = await db.execute<{ blocked: boolean }>(sql`
          SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE datname=current_database() AND wait_event='advisory'
            AND ${owner.pid} = ANY(pg_blocking_pids(pid))) AS blocked`);

            return wait.blocked;
          },
          { timeout: 4_000 },
        )
        .toBe(true);
      await tx.execute(
        sql`SELECT id FROM projects WHERE id=${localProjectId} FOR SHARE NOWAIT`,
      );
    });
  } finally {
    try {
      await pending;
    } finally {
      resetApplicationLifecycleForTests();
    }
  }
  const result = await pending;

  expect(result?.status, await result?.clone().text()).toBe(202);
});

it.each(["revalidation", "selection"] as const)(
  "returns the winning cron Run to both callers competing during placement %s",
  async (stage) => {
    const { db, localProjectId, runnerId, target, fake } =
      await seedStandaloneIsolationProject(`standalone-cron-${stage}`);
    const { claimCronAgentAttempt } =
      await import("@/lib/agents/trigger-attempts");
    const { launchAgentRun } = await import("@/lib/agents/launch");
    const { takeSchedulerLock } = await import("@/lib/scheduler/lock");
    const { registerApplicationLifecycle, resetApplicationLifecycleForTests } =
      await import("@/lib/server-lifecycle");
    const scheduleId = randomUUID();
    const due = new Date();
    const next = new Date(due.getTime() + 60_000);

    await db.execute(
      sql`UPDATE projects SET repo_url='https://git.example.test/cron-race.git' WHERE id=${localProjectId}`,
    );
    const { hostId } = await seedReadyProjectSupervisor(db, {
      projectId: localProjectId,
      adminId: owner,
      runnerId,
      slots: 1,
    });

    await db
      .update(projects)
      .set({ defaultExecutionHostId: hostId })
      .where(eq(projects.id, localProjectId));
    await db.insert(agentSchedules).values({
      id: scheduleId,
      ...target,
      triggerType: "cron",
      enabled: true,
      cronExpr: "* * * * *",
      timezone: "UTC",
      nextFireAt: due,
    });
    const claim = await claimCronAgentAttempt(db, scheduleId, due, next);

    if (!claim) throw new Error("Expected the original cron reservation");
    const invoke = ({ id, reservedRunId }: typeof claim) =>
      launchAgentRun({
        ...target,
        trigger: { source: "cron" },
        agentTriggerReservation: { attemptId: id, runId: reservedRunId },
        db,
      });

    registerApplicationLifecycle({
      quiesce: () => undefined,
      drain: async () => undefined,
      outboundExecutionHostTransport: (selected) => {
        expect(selected).toBe(hostId);

        return fake.transport;
      },
    });

    const pending: Promise<
      PromiseSettledResult<Awaited<ReturnType<typeof invoke>>>[]
    >[] = [];
    const start = () => {
      const result = Promise.allSettled([invoke(claim)]);

      pending.push(result);

      return result;
    };
    const waitForScheduler = (count: number) =>
      expect
        .poll(
          async () => {
            const {
              rows: [wait],
            } = await db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event='advisory'
        AND query LIKE 'SELECT pg_advisory_xact_lock(%'`);

            return wait.count;
          },
          { timeout: 4_000 },
        )
        .toBe(count);
    const receipt = { runId: claim.reservedRunId, status: "Pending" };

    try {
      if (stage === "revalidation") {
        await db.transaction(async (tx) => {
          await takeSchedulerLock(tx);
          start();
          start();
          await waitForScheduler(2);
        });
      } else {
        await db.transaction(async (demandTx) => {
          const {
            rows: [demandLockOwner],
          } = await demandTx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid`,
          );

          await db.transaction(async (schedulerTx) => {
            await takeSchedulerLock(schedulerTx);
            start();
            await waitForScheduler(1);
            // Stall only the second caller before its initial capacity selection.
            await demandTx.execute(sql`
            SELECT project_id FROM execution_host_interactive_runner_demand
            WHERE project_id=${localProjectId} AND runner_id=${runnerId} FOR UPDATE`);
            start();
            await expect
              .poll(
                async () => {
                  const {
                    rows: [wait],
                  } = await db.execute<{ blocked: boolean }>(sql`
              SELECT EXISTS(SELECT 1 FROM pg_stat_activity
                WHERE datname=current_database() AND wait_event_type='Lock'
                AND query LIKE '%INSERT INTO execution_host_interactive_runner_demand%'
                AND ${demandLockOwner.pid} = ANY(pg_blocking_pids(pid))) AS blocked`);

                  return wait.blocked;
                },
                { timeout: 4_000 },
              )
              .toBe(true);
          });
          expect(await pending[0]).toEqual([
            { status: "fulfilled", value: receipt },
          ]);
        });
      }
      const results = (await Promise.all(pending)).flat();

      expect(results).toEqual(
        [0, 1].map(() => ({
          status: "fulfilled",
          value: receipt,
        })),
      );
      expect(
        await db
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.projectId, localProjectId)),
      ).toEqual([{ id: claim.reservedRunId }]);
      expect(
        await db
          .select({ hostId: executionAssignments.executionHostId })
          .from(executionAssignments)
          .where(eq(executionAssignments.runId, claim.reservedRunId)),
      ).toEqual([{ hostId }]);

      const competingClaim = await claimCronAgentAttempt(
        db,
        scheduleId,
        next,
        new Date(next.getTime() + 60_000),
      );

      if (!competingClaim)
        throw new Error("Expected a distinct cron reservation");
      await expect(invoke(competingClaim)).rejects.toMatchObject({
        details: { reason: "launch_execution_host_capacity" },
      });
      expect(fake.calls.filter(({ envelope }) => envelope)).toEqual([]);
    } finally {
      await Promise.all(pending);
      resetApplicationLifecycleForTests();
    }
  },
);

it(
  "IT-EDGE-ISO-21 enforces protected standalone external launch ownership, lost-202 replay, reauthorization, cancellation, and external_workspace_review_required on a real host",
  async () => {
    const { mkdtemp: mkdtempFs, realpath: realpathFs, rm: rmFs } = await import(
      "node:fs/promises"
    );
    const bootHostForPlatform = async (
      hostRoot: string,
      hostRunnerId: string,
      hostRepo: string,
    ): Promise<{
      url: string;
      capability: { hostKey: string; bootId: string; storeId: string };
      launches: () => number;
      stop: () => Promise<void>;
    }> => {
      if (process.platform === "darwin") {
        const nativeHostModule = fileURLToPath(
          new URL(
            "../../../../../test-support/darwin-isolation/host.mts",
            import.meta.url,
          ),
        );
        const { bootNativeHost } = (await import(
          /* @vite-ignore */ nativeHostModule
        )) as {
          bootNativeHost: (
            root: string,
            runnerId: string,
          ) => Promise<{
            url: string;
            capability: { hostKey: string; bootId: string; storeId: string };
            launches: () => number;
            stop: () => Promise<void>;
          }>;
        };

        return bootNativeHost(hostRoot, hostRunnerId);
      }
      const { startRealSupervisor } = await import(
        "@/test-support/real-supervisor"
      );
      const sup = await startRealSupervisor({
        runtimeRoot: join(hostRoot, "runtime"),
        stateDir: join(hostRoot, "db"),
        workspaceRoots: [join(hostRoot, "worktrees"), hostRepo],
        fixtureAdapters: ["codex"],
      });
      const health = (await (
        await fetch(new URL("/health?includeStream=false", sup.url))
      ).json()) as {
        identity: { hostKey: string; bootId: string; storeId: string };
      };

      return {
        url: sup.url,
        capability: health.identity,
        launches: () => 0,
        stop: () => sup.stop(),
      };
    };
    const { POST: launchExt } = await import(
      "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/launches/route"
    );
    const { GET: catalogAgentGet } = await import(
      "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/route"
    );
    const { POST: stopRunExt } = await import(
      "@/app/api/v1/ext/runs/[runId]/stop/route"
    );
    const { POST: opLookup } = await import(
      "@/app/api/v1/ext/operations/lookup/route"
    );
    const { GET: opGet } = await import(
      "@/app/api/v1/ext/operations/[operationId]/route"
    );
    const { launchAgentRun } = await import("@/lib/agents/launch");
    const { ensurePrimaryExecutionDataPlane } = await import(
      "@/lib/execution-host/event-plane"
    );
    const { stopRuntimeEventConsumers } = await import(
      "@/lib/execution-host/events/consumer"
    );
    const { canonicalProjectors } = await import(
      "@/lib/execution-host/events/projection-runtime"
    );
    const { startProjectionWorker } = await import(
      "@/lib/execution-host/events/projection-worker"
    );
    const { setDefaultTransportForTests } = await import(
      "@/lib/execution-host/default-transport"
    );
    const { resetRegistrarStateForTests } = await import(
      "@/lib/execution-host/registrar"
    );
    const { resetResolverForTests } = await import(
      "@/lib/execution-host/resolver"
    );
    const { declareExecutionHostRegistryWriter } = await import(
      "@/lib/db/stage-d-writer-capability"
    );
    const { projectRunnerRevision } = await import(
      "@/lib/acp-runners/readiness"
    );
    const { initRepo } = await import("@/test-support/git-fixture");
    const { executionHosts, projectPackageAttachments } = await import(
      "@/lib/db/schema"
    );

    const db = pg.db;
    const nativeRoot = await realpathFs(await mkdtempFs("/tmp/ms-agents-t33."));
    const localSlug = `native-standalone-${randomUUID().slice(0, 8)}`;
    const runnerId = randomUUID();
    const repo = await initRepo(join(nativeRoot, "repo"));

    await mkdir(join(nativeRoot, "worktrees"), { recursive: true });
    await mkdir(join(nativeRoot, "runtime"), { recursive: true });

    const { id: localProjectId } = await seedProjectRow(db, {
      slug: localSlug,
      name: "Native Standalone",
      repoPath: repo,
      taskKey: `NT${randomUUID().slice(0, 4).toUpperCase()}`,
    });

    await addProjectMember(db, {
      projectId: localProjectId,
      userId: owner,
      role: "admin",
    });
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await db
      .update(projects)
      .set({ defaultRunnerId: runnerId })
      .where(eq(projects.id, localProjectId));

    const pkgId = randomUUID();
    const pkgDir = join(nativeRoot, "pkg");
    const noneSource = join(pkgDir, "maister-agents", "none.md");
    const wtSource = join(pkgDir, "maister-agents", "wt.md");
    const noneAgentId = "native-pkg:none";
    const wtAgentId = "native-pkg:wt";

    await mkdir(join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      noneSource,
      renderAgentDefinition({
        id: noneAgentId,
        name: "Native None",
        description: "Protected standalone no-workspace agent",
        workspace: "none",
        mode: "session",
        triggers: ["manual", "cron"],
        riskTier: "read_only",
        prompt: "Execute cleanly.",
      }),
    );
    await writeFile(
      wtSource,
      renderAgentDefinition({
        id: wtAgentId,
        name: "Native Worktree",
        description: "Unmanaged external worktree agent",
        workspace: "worktree",
        mode: "session",
        triggers: ["manual"],
        riskTier: "read_only",
        prompt: "Review required externally.",
      }),
    );
    await db.insert(packageInstalls).values({
      id: pkgId,
      sourceUrl: "github.com/test/native-pkg",
      name: "native-pkg",
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-1",
      manifest: {},
      manifestDigest: "b".repeat(64),
      installedPath: pkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId: localProjectId,
      packageInstallId: pkgId,
      packageName: "native-pkg",
    });
    await db.insert(agents).values([
      {
        id: noneAgentId,
        packageName: "native-pkg",
        versionLabel: "v1.0.0",
        origin: "git",
        name: "Native None",
        description: "Protected standalone no-workspace agent",
        workspace: "none",
        mode: "session",
        triggers: ["manual", "cron"],
        riskTier: "read_only",
        sourcePath: noneSource,
        enabled: true,
      },
      {
        id: wtAgentId,
        packageName: "native-pkg",
        versionLabel: "v1.0.0",
        origin: "git",
        name: "Native Worktree",
        description: "Unmanaged external worktree agent",
        workspace: "worktree",
        mode: "session",
        triggers: ["manual"],
        riskTier: "read_only",
        sourcePath: wtSource,
        enabled: true,
      },
    ]);
    await attachAgent(
      { projectId: localProjectId, agentId: noneAgentId, enabled: true },
    );
    await attachAgent(
      { projectId: localProjectId, agentId: wtAgentId, enabled: true },
    );

    vi.stubEnv("DB_URL", pg.databaseUrl);
    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ [localProjectId]: repo }),
    );
    vi.stubEnv("MAISTER_WORKTREES_ROOT", join(nativeRoot, "worktrees"));
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(nativeRoot, "runtime"));

    const host = await bootHostForPlatform(nativeRoot, runnerId, repo);
    const projection = startProjectionWorker({
      db,
      projectors: canonicalProjectors,
    });
    const [baselineSettings] = await db
      .select()
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"));

    try {
      setDefaultTransportForTests(null);
      resetRegistrarStateForTests();
      resetResolverForTests();
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.capability.hostKey);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
      vi.stubEnv("MAISTER_SUPERVISOR_URL", host.url);

      await db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({ retiredAt: new Date() })
          .where(
            and(
              eq(executionHosts.kind, "local_direct"),
              isNull(executionHosts.retiredAt),
            ),
          );
      });

      const registered = await ensurePrimaryExecutionDataPlane({
        db,
        refreshDirectRunners: false,
      });

      expect(registered.status).toBe("registered");
      if (registered.status !== "registered")
        throw new Error("Expected native host registration");
      const [runner] = await db
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, runnerId));

      await db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({
            capabilities: {
              ...registered.host.capabilities,
              directProjectRunners: {
                checkedAt: new Date().toISOString(),
                revisions: { [runner.id]: projectRunnerRevision(runner) },
              },
            },
          })
          .where(eq(executionHosts.id, registered.host.id));
      });
      await db
        .update(projects)
        .set({ defaultExecutionHostId: registered.host.id })
        .where(eq(projects.id, localProjectId));

      if (baselineSettings.isolationAdmissionState !== "active") {
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
          await tx
            .update(platformRuntimeSettings)
            .set({ isolationAdmissionState: "active" })
            .where(eq(platformRuntimeSettings.id, "singleton"));
        });
      }

      const outsideUser = await seedActiveUser(db);
      const userLaunch = await token("P", [
        "agents:launch",
        "agents:read",
        "runs:launch",
        "runs:read",
        "runs:cancel",
      ]);
      const readOnly = await token("P", ["agents:read", "runs:read"]);
      const outside = await token(
        "P",
        ["agents:read", "runs:read"],
        outsideUser,
      );

      // (a) Unmanaged external worktree launch refuses under active protection with zero runs.
      const wtCatalogRes = await catalogAgentGet(
        request(
          userLaunch.secret,
          `/${encodeURIComponent(wtAgentId)}`,
          "GET",
          undefined,
          undefined,
          localSlug,
        ),
        { params: Promise.resolve({ slug: localSlug, agentId: wtAgentId }) },
      );

      expect(wtCatalogRes.status).toBe(200);
      const wtCatalog = await wtCatalogRes.json();
      const wtLaunchRes = await launchExt(
        request(
          userLaunch.secret,
          `/${encodeURIComponent(wtAgentId)}/launches`,
          "POST",
          {
            effectiveRevision: wtCatalog.effectiveRevision,
          },
          randomUUID(),
          localSlug,
        ),
        { params: Promise.resolve({ slug: localSlug, agentId: wtAgentId }) },
      );

      expect(wtLaunchRes.status).toBe(409);
      expect(
        await db.select().from(runs).where(eq(runs.projectId, localProjectId)),
      ).toEqual([]);

      // (b) Protected standalone launch ownership, lost-202 replay, reauthorization, and stop.
      const noneCatalogRes = await catalogAgentGet(
        request(
          userLaunch.secret,
          `/${encodeURIComponent(noneAgentId)}`,
          "GET",
          undefined,
          undefined,
          localSlug,
        ),
        { params: Promise.resolve({ slug: localSlug, agentId: noneAgentId }) },
      );

      expect(noneCatalogRes.status).toBe(200);
      const noneCatalog = await noneCatalogRes.json();
      const opKey = randomUUID();
      const launchBody = {
        effectiveRevision: noneCatalog.effectiveRevision,
      };
      const sendLaunch = (
        secret = userLaunch.secret,
        key = opKey,
        body: unknown = launchBody,
      ) =>
        launchExt(
          request(
            secret,
            `/${encodeURIComponent(noneAgentId)}/launches`,
            "POST",
            body,
            key,
            localSlug,
          ),
          { params: Promise.resolve({ slug: localSlug, agentId: noneAgentId }) },
        );

      const first = await sendLaunch();

      expect(first.status, await first.clone().text()).toBe(202);
      const receipt = await first.json();

      expect(receipt).toMatchObject({
        operationId: expect.any(String),
        nativeKind: "run",
        nativeId: expect.any(String),
        status: "queued",
      });
      const [opRow] = await db
        .select()
        .from(externalOperations)
        .where(eq(externalOperations.id, receipt.operationId));

      expect(opRow).toMatchObject({
        operationKind: "externalAgentLaunch",
        operationVersion: 1,
        integrationScopeKey: `token:${userLaunch.tokenId}`,
        actorUserId: owner,
        nativeReceiptId: receipt.nativeId,
      });
      expect(opRow.destinationKey).toContain(encodeURIComponent(noneAgentId));

      // Lost-202 replay + changed-content 409 conflict.
      expect(await (await sendLaunch()).json()).toEqual(receipt);
      expect(
        (
          await sendLaunch(userLaunch.secret, opKey, {
            ...launchBody,
            input: [{ name: "mode", value: "changed" }],
          })
        ).status,
      ).toBe(409);

      const lookupTuple = {
        kind: opRow.operationKind,
        version: opRow.operationVersion,
        destination: opRow.destinationKey,
        key: opKey,
      };
      const lookupOp = (secret: string) =>
        opLookup(
          new NextRequest("http://localhost/api/v1/ext/operations/lookup", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${secret}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(lookupTuple),
          }),
        );
      const getOp = (secret: string) =>
        opGet(
          new NextRequest(
            `http://localhost/api/v1/ext/operations/${receipt.operationId}`,
            { headers: { Authorization: `Bearer ${secret}` } },
          ),
          { params: Promise.resolve({ operationId: receipt.operationId }) },
        );

      expect((await lookupOp(userLaunch.secret)).status).toBe(200);
      expect((await getOp(userLaunch.secret)).status).toBe(200);
      expect((await getOp(outside.secret)).status).toBe(404);
      expect((await lookupOp(readOnly.secret)).status).toBe(404);

      const [{ role: origRole }] = (
        await pg.pool.query("SELECT role FROM users WHERE id=$1", [owner])
      ).rows;

      await pg.pool.query("UPDATE users SET role='member' WHERE id=$1", [
        owner,
      ]);
      await pg.pool.query(
        "UPDATE project_members SET role='viewer' WHERE user_id=$1 AND project_id=$2",
        [owner, localProjectId],
      );
      try {
        expect((await lookupOp(userLaunch.secret)).status).toBe(404);
        expect((await getOp(userLaunch.secret)).status).toBe(404);
      } finally {
        await pg.pool.query(
          "UPDATE project_members SET role='admin' WHERE user_id=$1 AND project_id=$2",
          [owner, localProjectId],
        );
        await pg.pool.query("UPDATE users SET role=$1 WHERE id=$2", [
          origRole,
          owner,
        ]);
      }

      // Scoped stop/cancel boundary on admitted Run: outside -> 404, readOnly -> 403, Pending -> 409.
      const sendStop = (secret: string, key = randomUUID()) =>
        stopRunExt(
          new NextRequest(
            `http://localhost/api/v1/ext/runs/${receipt.nativeId}/stop`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${secret}`,
                "Content-Type": "application/json",
                "Idempotency-Key": key,
              },
              body: JSON.stringify({}),
            },
          ),
          { params: Promise.resolve({ runId: receipt.nativeId }) },
        );

      expect((await sendStop(readOnly.secret)).status).toBe(403);
      expect((await sendStop(userLaunch.secret)).status).toBe(409);

      // Revoke token -> 401 on subsequent lookup, replay & stop.
      await pg.pool.query(
        "UPDATE project_tokens SET revoked_at=clock_timestamp() WHERE id=$1",
        [userLaunch.tokenId],
      );
      expect((await lookupOp(userLaunch.secret)).status).toBe(401);
      expect((await getOp(userLaunch.secret)).status).toBe(401);
      expect((await sendLaunch(userLaunch.secret)).status).toBe(401);
      expect((await sendStop(userLaunch.secret)).status).toBe(401);

      // Required isolation refuses external standalone agent launch pre-checkout on Darwin native host.
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
        await tx
          .update(projects)
          .set({
            isolationRevision: 1n,
            isolationPolicy: { required: true, network: "none" },
          })
          .where(eq(projects.id, localProjectId));
      });
      const postProtectToken = await token("P", [
        "agents:launch",
        "agents:read",
        "runs:launch",
        "runs:read",
      ]);
      const blockedRes = await launchExt(
        request(
          postProtectToken.secret,
          `/${encodeURIComponent(noneAgentId)}/launches`,
          "POST",
          {
            effectiveRevision: noneCatalog.effectiveRevision,
          },
          randomUUID(),
          localSlug,
        ),
        { params: Promise.resolve({ slug: localSlug, agentId: noneAgentId }) },
      );

      expect(blockedRes.status).toBe(409);
      expect(host.launches()).toBe(0);
    } finally {
      await stopRuntimeEventConsumers().catch(() => {});
      await projection.stop().catch(() => {});
      await host.stop().catch(() => {});
      resetRegistrarStateForTests();
      resetResolverForTests();
      try {
        await db.transaction(async (tx) => {
          const [cur] = await tx
            .select({
              isolationRevision: projects.isolationRevision,
              isolationPolicy: projects.isolationPolicy,
            })
            .from(projects)
            .where(eq(projects.id, localProjectId));

          if (cur && cur.isolationPolicy !== null) {
            await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
            await tx
              .update(projects)
              .set({
                isolationRevision: cur.isolationRevision + 1n,
                isolationPolicy: null,
              })
              .where(eq(projects.id, localProjectId));
          }
          if (baselineSettings.isolationAdmissionState !== "active") {
            await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
            await tx.execute(sql`TRUNCATE platform_runtime_settings`);
            await tx.insert(platformRuntimeSettings).values(baselineSettings);
          }
        });
      } finally {
        vi.unstubAllEnvs();
        await rmFs(nativeRoot, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    }
  },
);

it(
  "IT-EDGE-ISO-21 enforces protected cron and run-now schedule replay with native host pre-checkout gating",
  async () => {
    const { mkdtemp: mkdtempFs, realpath: realpathFs, rm: rmFs } = await import(
      "node:fs/promises"
    );
    const bootHostForPlatform = async (
      hostRoot: string,
      hostRunnerId: string,
      hostRepo: string,
    ): Promise<{
      url: string;
      capability: { hostKey: string; bootId: string; storeId: string };
      launches: () => number;
      stop: () => Promise<void>;
    }> => {
      if (process.platform === "darwin") {
        const nativeHostModule = fileURLToPath(
          new URL(
            "../../../../../test-support/darwin-isolation/host.mts",
            import.meta.url,
          ),
        );
        const { bootNativeHost } = (await import(
          /* @vite-ignore */ nativeHostModule
        )) as {
          bootNativeHost: (
            root: string,
            runnerId: string,
          ) => Promise<{
            url: string;
            capability: { hostKey: string; bootId: string; storeId: string };
            launches: () => number;
            stop: () => Promise<void>;
          }>;
        };

        return bootNativeHost(hostRoot, hostRunnerId);
      }
      const { startRealSupervisor } = await import(
        "@/test-support/real-supervisor"
      );
      const sup = await startRealSupervisor({
        runtimeRoot: join(hostRoot, "runtime"),
        stateDir: join(hostRoot, "db"),
        workspaceRoots: [join(hostRoot, "worktrees"), hostRepo],
        fixtureAdapters: ["codex"],
      });
      const health = (await (
        await fetch(new URL("/health?includeStream=false", sup.url))
      ).json()) as {
        identity: { hostKey: string; bootId: string; storeId: string };
      };

      return {
        url: sup.url,
        capability: health.identity,
        launches: () => 0,
        stop: () => sup.stop(),
      };
    };
    const { claimCronAgentAttempt } = await import(
      "@/lib/agents/trigger-attempts"
    );
    const { dispatchManualCronClaim } = await import("@/lib/agents/triggers");
    const { launchAgentRun } = await import("@/lib/agents/launch");
    const { ensurePrimaryExecutionDataPlane } = await import(
      "@/lib/execution-host/event-plane"
    );
    const { stopRuntimeEventConsumers } = await import(
      "@/lib/execution-host/events/consumer"
    );
    const { canonicalProjectors } = await import(
      "@/lib/execution-host/events/projection-runtime"
    );
    const { startProjectionWorker } = await import(
      "@/lib/execution-host/events/projection-worker"
    );
    const { setDefaultTransportForTests } = await import(
      "@/lib/execution-host/default-transport"
    );
    const { resetRegistrarStateForTests } = await import(
      "@/lib/execution-host/registrar"
    );
    const { resetResolverForTests } = await import(
      "@/lib/execution-host/resolver"
    );
    const { declareExecutionHostRegistryWriter } = await import(
      "@/lib/db/stage-d-writer-capability"
    );
    const { projectRunnerRevision } = await import(
      "@/lib/acp-runners/readiness"
    );
    const { initRepo } = await import("@/test-support/git-fixture");
    const { executionHosts, projectPackageAttachments } = await import(
      "@/lib/db/schema"
    );
    const { POST: preview } = await import(
      "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/preview/route"
    );
    const { POST: saveSchedule } = await import(
      "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/route"
    );
    const { POST: runNowSchedule } = await import(
      "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/[scheduleId]/run-now/route"
    );

    const db = pg.db;
    const nativeRoot = await realpathFs(
      await mkdtempFs("/tmp/ms-agents-cron."),
    );
    const localSlug = `native-cron-${randomUUID().slice(0, 8)}`;
    const runnerId = randomUUID();
    const repo = await initRepo(join(nativeRoot, "repo"));

    await mkdir(join(nativeRoot, "worktrees"), { recursive: true });
    await mkdir(join(nativeRoot, "runtime"), { recursive: true });

    const { id: localProjectId } = await seedProjectRow(db, {
      slug: localSlug,
      name: "Native Cron",
      repoPath: repo,
      taskKey: `NC${randomUUID().slice(0, 4).toUpperCase()}`,
    });

    await addProjectMember(db, {
      projectId: localProjectId,
      userId: owner,
      role: "admin",
    });
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await db
      .update(projects)
      .set({ defaultRunnerId: runnerId })
      .where(eq(projects.id, localProjectId));

    const pkgId = randomUUID();
    const pkgDir = join(nativeRoot, "pkg");
    const cronSource = join(pkgDir, "maister-agents", "helper.md");
    const cronAgentId = "native-cron-pkg:helper";

    await mkdir(join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      cronSource,
      renderAgentDefinition({
        id: cronAgentId,
        name: "Cron Helper",
        description: "Protected cron helper",
        workspace: "none",
        mode: "session",
        triggers: ["manual", "cron"],
        riskTier: "read_only",
        prompt: "Cron work.",
      }),
    );
    await db.insert(packageInstalls).values({
      id: pkgId,
      sourceUrl: "github.com/test/native-cron-pkg",
      name: "native-cron-pkg",
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-1",
      manifest: {},
      manifestDigest: "c".repeat(64),
      installedPath: pkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId: localProjectId,
      packageInstallId: pkgId,
      packageName: "native-cron-pkg",
    });
    await db.insert(agents).values({
      id: cronAgentId,
      packageName: "native-cron-pkg",
      versionLabel: "v1.0.0",
      origin: "git",
      name: "Cron Helper",
      description: "Protected cron helper",
      workspace: "none",
      mode: "session",
      triggers: ["manual", "cron"],
      riskTier: "read_only",
      sourcePath: cronSource,
      enabled: true,
    });
    await attachAgent(
      { projectId: localProjectId, agentId: cronAgentId, enabled: true },
    );

    vi.stubEnv("DB_URL", pg.databaseUrl);
    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ [localProjectId]: repo }),
    );
    vi.stubEnv("MAISTER_WORKTREES_ROOT", join(nativeRoot, "worktrees"));
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(nativeRoot, "runtime"));

    const host = await bootHostForPlatform(nativeRoot, runnerId, repo);
    const projection = startProjectionWorker({
      db,
      projectors: canonicalProjectors,
    });
    const [baselineSettings] = await db
      .select()
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"));

    try {
      setDefaultTransportForTests(null);
      resetRegistrarStateForTests();
      resetResolverForTests();
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.capability.hostKey);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
      vi.stubEnv("MAISTER_SUPERVISOR_URL", host.url);

      await db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({ retiredAt: new Date() })
          .where(
            and(
              eq(executionHosts.kind, "local_direct"),
              isNull(executionHosts.retiredAt),
            ),
          );
      });

      const registered = await ensurePrimaryExecutionDataPlane({
        db,
        refreshDirectRunners: false,
      });

      expect(registered.status).toBe("registered");
      if (registered.status !== "registered")
        throw new Error("Expected native host registration");
      const [runner] = await db
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, runnerId));

      await db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({
            capabilities: {
              ...registered.host.capabilities,
              directProjectRunners: {
                checkedAt: new Date().toISOString(),
                revisions: { [runner.id]: projectRunnerRevision(runner) },
              },
            },
          })
          .where(eq(executionHosts.id, registered.host.id));
      });
      await db
        .update(projects)
        .set({ defaultExecutionHostId: registered.host.id })
        .where(eq(projects.id, localProjectId));

      if (baselineSettings.isolationAdmissionState !== "active") {
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
          await tx
            .update(platformRuntimeSettings)
            .set({ isolationAdmissionState: "active" })
            .where(eq(platformRuntimeSettings.id, "singleton"));
        });
      }

      const schedToken = await token("P", [
        "schedules:read",
        "schedules:manage",
        "schedules:trigger",
        "agents:read",
        "runs:read",
      ]);
      const basePath = `/${encodeURIComponent(cronAgentId)}/schedules`;
      const route = { params: Promise.resolve({ slug: localSlug, agentId: cronAgentId }) };
      const target = { projectId: localProjectId, agentId: cronAgentId };
      const { guard: b } = await readBindingImpact(db, target);
      const cronRule = {
        kind: "cron",
        cron: "* * * * *",
        timezone: "UTC",
        enabled: true,
        requestAtLaunch: "Scheduled native task",
      };
      const previewDraft = {
        agentId: cronAgentId,
        linkId: b.linkId,
        linkRevision: b.expectedRevision,
        expectedSchedulesRevision: b.schedulesRevision,
        installRevision: b.installRevision,
        rules: [cronRule],
      };
      const previewRes = await preview(
        request(
          schedToken.secret,
          basePath + "/preview",
          "POST",
          previewDraft,
          randomUUID(),
          localSlug,
        ),
        route,
      );

      expect(previewRes.status, await previewRes.clone().text()).toBe(200);
      const previewBody = await previewRes.json();
      const { agentId: _a, rules: _r, ...guardFields } = previewDraft;
      const createRes = await saveSchedule(
        request(
          schedToken.secret,
          basePath,
          "POST",
          {
            guard: { ...guardFields, impactDigest: previewBody.digest },
            rules: [cronRule],
          },
          randomUUID(),
          localSlug,
        ),
        route,
      );

      expect(createRes.status, await createRes.clone().text()).toBe(201);
      const createdSched = await createRes.json();
      const scheduleId = createdSched.nativeId as string;

      // Optional isolation under active mode admits cron attempt cleanly & replays same reservation.
      const due = new Date(Date.now() + 120_000);
      const next = new Date(due.getTime() + 60_000);
      const claim = await claimCronAgentAttempt(db, scheduleId, due, next);

      if (!claim) throw new Error("Expected cron reservation");
      await dispatchManualCronClaim(db, claim);
      const [run] = await db
        .select()
        .from(runs)
        .where(eq(runs.id, claim.reservedRunId));

      expect(run).toMatchObject({
        isolationCaptureVersion: 1,
        isolationDecisions: {
          slots: [{ slot: "default", runnerId, required: false }],
          workspace: null,
        },
        agentScheduleId: scheduleId,
      });
      await expect(
        launchAgentRun({
          ...target,
          trigger: { source: "cron" },
          agentTriggerReservation: {
            attemptId: claim.id,
            runId: claim.reservedRunId,
          },
          db,
        }),
      ).resolves.toEqual({ runId: run.id, status: "Pending" });

      // Run-now HTTP trigger + lost-202 replay before required=true.
      const { GET: detailSchedule } = await import(
        "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/schedules/[scheduleId]/route"
      );
      const schedDetailRes = await detailSchedule(
        request(
          schedToken.secret,
          `${basePath}/${scheduleId}`,
          "GET",
          undefined,
          undefined,
          localSlug,
        ),
        {
          params: Promise.resolve({
            slug: localSlug,
            agentId: cronAgentId,
            scheduleId,
          }),
        },
      );

      expect(schedDetailRes.status).toBe(200);
      const { runNowGuard } = await schedDetailRes.json();
      const runNowKey = randomUUID();
      const sendRunNow = (key = runNowKey) =>
        runNowSchedule(
          request(
            schedToken.secret,
            `${basePath}/${scheduleId}/run-now`,
            "POST",
            runNowGuard,
            key,
            localSlug,
          ),
          {
            params: Promise.resolve({
              slug: localSlug,
              agentId: cronAgentId,
              scheduleId,
            }),
          },
        );
      const rn1 = await sendRunNow();

      expect(rn1.status, await rn1.clone().text()).toBe(202);
      const rn1Receipt = await rn1.json();

      expect(await (await sendRunNow()).json()).toEqual(rn1Receipt);

      // Required isolation refuses both cron claim dispatch and subsequent trigger without host launches.
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
        await tx
          .update(projects)
          .set({
            isolationRevision: 1n,
            isolationPolicy: { required: true, network: "none" },
          })
          .where(eq(projects.id, localProjectId));
      });
      const refusedClaim = await claimCronAgentAttempt(
        db,
        scheduleId,
        next,
        new Date(next.getTime() + 60_000),
      );

      if (!refusedClaim) throw new Error("Expected second cron reservation");
      await dispatchManualCronClaim(db, refusedClaim);
      const [settled] = await db
        .select()
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.id, refusedClaim.id));

      expect(settled).toMatchObject({ runId: null, outcome: "refused" });
      expect(host.launches()).toBe(0);
    } finally {
      await stopRuntimeEventConsumers().catch(() => {});
      await projection.stop().catch(() => {});
      await host.stop().catch(() => {});
      resetRegistrarStateForTests();
      resetResolverForTests();
      try {
        await db.transaction(async (tx) => {
          const [cur] = await tx
            .select({
              isolationRevision: projects.isolationRevision,
              isolationPolicy: projects.isolationPolicy,
            })
            .from(projects)
            .where(eq(projects.id, localProjectId));

          if (cur && cur.isolationPolicy !== null) {
            await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
            await tx
              .update(projects)
              .set({
                isolationRevision: cur.isolationRevision + 1n,
                isolationPolicy: null,
              })
              .where(eq(projects.id, localProjectId));
          }
          if (baselineSettings.isolationAdmissionState !== "active") {
            await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
            await tx.execute(sql`TRUNCATE platform_runtime_settings`);
            await tx.insert(platformRuntimeSettings).values(baselineSettings);
          }
        });
      } finally {
        vi.unstubAllEnvs();
        await rmFs(nativeRoot, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    }
  },
);
