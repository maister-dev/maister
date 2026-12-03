import type { SessionUser } from "@/lib/authz";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { createHash, randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { GET as getWitnessesRoute } from "@/app/api/knowledge/witnesses/route";
import { knowledgeWitnessSummarySchema } from "@/lib/brain/knowledge-read-types";
import { listKnowledgeWitnesses } from "@/lib/brain/knowledge-witnesses";
import { MaisterError } from "@/lib/errors";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let session: SessionUser | null = null;
let companyId: string;
let readerId: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async (): Promise<SessionUser> => {
      if (!session) throw new MaisterError("UNAUTHENTICATED", "Login required");

      return session;
    },
  };
});

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function seedWitness(input: {
  owner:
    | { kind: "project"; projectId: string }
    | { kind: "company"; companyId: string };
  selector: string;
  sourceVersion: string;
  content: string;
  restrictions?: readonly Record<string, unknown>[];
  capturedAt?: string;
}): Promise<{ id: string; sourceId: string }> {
  const sourceId = randomUUID();
  const observationId = randomUUID();
  const witnessId = randomUUID();
  const contentHash = sha256Hex(input.content);
  const projectId =
    input.owner.kind === "project" ? input.owner.projectId : null;
  const ownerCompanyId =
    input.owner.kind === "company" ? input.owner.companyId : null;
  const restrictions = input.restrictions ?? [input.owner];
  const actor = {
    kind: "user",
    id: readerId,
    runId: null,
    attemptId: null,
  };
  const locator = {
    kind: "inline",
    content: input.content,
    reportedSourceVersion: input.sourceVersion,
  };

  await database.pool.query(
    `INSERT INTO brain_sources(id,project_id,company_id,kind,path,title,submitted_content,source_hash,chunker_id,chunker_version,enabled,source_restrictions)
     VALUES($1,$2,$3,'text',$4,$5,$6,$7,'native_submission','1',false,'[]'::jsonb)`,
    [
      sourceId,
      projectId,
      ownerCompanyId,
      `/witness-test/${sourceId}`,
      `Source ${sourceId}`,
      input.content,
      contentHash,
    ],
  );
  await database.pool.query(
    `INSERT INTO brain_evidence_observations(id,project_id,company_id,source_id,source_version,content_sha256,attribution)
     VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [
      observationId,
      projectId,
      ownerCompanyId,
      sourceId,
      input.sourceVersion,
      contentHash,
      JSON.stringify(actor),
    ],
  );
  await database.pool.query(
    `INSERT INTO brain_evidence_witnesses(id,observation_id,source_version,content_sha256,selector,restrictions,capture_locator,captured_at)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,coalesce($8::timestamptz,now()))`,
    [
      witnessId,
      observationId,
      input.sourceVersion,
      contentHash,
      input.selector,
      JSON.stringify(restrictions),
      JSON.stringify(locator),
      input.capturedAt ?? null,
    ],
  );

  return { id: witnessId, sourceId };
}

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "knowledge_witnesses_test",
  });
  companyId = (
    await database.pool.query<{ id: string }>("SELECT id FROM companies")
  ).rows[0]!.id;
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

beforeEach(async () => {
  await database.pool.query(
    "TRUNCATE brain_evidence_witnesses, brain_evidence_observations, brain_sources, brain_record_grants, brain_items, runs, agent_project_links, project_package_attachments, package_installs, agents, project_members, projects, company_grants, users CASCADE",
  );
  readerId = randomUUID();
  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [readerId, `${readerId}@example.test`],
  );
  session = {
    id: readerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
});

it("escapes _, %, !, and \\ in ILIKE witness search, matches w.id, and rejects SQL injection", async () => {
  const projectA = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectA.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectA.id, readerId],
  );

  const owner = { kind: "project" as const, projectId: projectA.id };
  const exactUnderscore = await seedWitness({
    owner,
    selector: "docs/underscore.md#1",
    sourceVersion: "v1_0_exact",
    content: "underscore exact",
  });

  await seedWitness({
    owner,
    selector: "docs/underscore-bait.md#1",
    sourceVersion: "v1X0Xexact",
    content: "underscore bait",
  });

  const exactPercent = await seedWitness({
    owner,
    selector: "docs/percent.md#1",
    sourceVersion: "100% pass",
    content: "percent exact",
  });

  await seedWitness({
    owner,
    selector: "docs/percent-bait.md#1",
    sourceVersion: "1000 pass",
    content: "percent bait",
  });

  const exactBackslash = await seedWitness({
    owner,
    selector: "rel\\v1",
    sourceVersion: "rel-1",
    content: "backslash exact",
  });

  await seedWitness({
    owner,
    selector: "relv1",
    sourceVersion: "rel-2",
    content: "backslash bait",
  });

  const exactBang = await seedWitness({
    owner,
    selector: "bang!check",
    sourceVersion: "bang-1",
    content: "bang exact",
  });

  await seedWitness({
    owner,
    selector: "bangcheck",
    sourceVersion: "bang-2",
    content: "bang bait",
  });

  const principal = { kind: "user" as const, userId: readerId };

  const underscoreDirect = await listKnowledgeWitnesses(
    database.db,
    principal,
    { owner, q: "v1_0_exact" },
  );

  expect(underscoreDirect.map((item) => item.id)).toEqual([exactUnderscore.id]);

  const percentDirect = await listKnowledgeWitnesses(database.db, principal, {
    owner,
    q: "100% pass",
  });

  expect(percentDirect.map((item) => item.id)).toEqual([exactPercent.id]);

  const backslashDirect = await listKnowledgeWitnesses(database.db, principal, {
    owner,
    q: "rel\\v1",
  });

  expect(backslashDirect.map((item) => item.id)).toEqual([exactBackslash.id]);

  const bangDirect = await listKnowledgeWitnesses(database.db, principal, {
    owner,
    q: "bang!check",
  });

  expect(bangDirect.map((item) => item.id)).toEqual([exactBang.id]);

  const byId = await listKnowledgeWitnesses(database.db, principal, {
    owner,
    q: exactPercent.id.slice(0, 12),
  });

  expect(byId.map((item) => item.id)).toEqual([exactPercent.id]);

  const routePercent = await getWitnessesRoute(
    new NextRequest(
      `http://localhost/api/knowledge/witnesses?owner=p:${projectA.id}&q=100%25%20pass`,
    ),
  );

  expect(routePercent.status).toBe(200);
  expect(
    ((await routePercent.json()) as { items: { id: string }[] }).items.map(
      (item) => item.id,
    ),
  ).toEqual([exactPercent.id]);

  const routeBackslash = await getWitnessesRoute(
    new NextRequest(
      `http://localhost/api/knowledge/witnesses?owner=p:${projectA.id}&q=rel%5Cv1`,
    ),
  );

  expect(routeBackslash.status).toBe(200);
  expect(
    ((await routeBackslash.json()) as { items: { id: string }[] }).items.map(
      (item) => item.id,
    ),
  ).toEqual([exactBackslash.id]);

  const sqli = await getWitnessesRoute(
    new NextRequest(
      `http://localhost/api/knowledge/witnesses?owner=p:${projectA.id}&q=${encodeURIComponent("' OR 1=1 --")}`,
    ),
  );

  expect(sqli.status).toBe(200);
  expect(await sqli.json()).toEqual({ items: [] });
});

it("enforces owner filtering and rejects unauthorized cross-owner queries with 403", async () => {
  const projectA = await seedProjectRow(database.db);
  const projectB = await seedProjectRow(database.db);
  const projectC = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=ANY($1::text[])",
    [[projectA.id, projectB.id, projectC.id]],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member'),($4,$5,$3,'member')",
    [randomUUID(), projectA.id, readerId, randomUUID(), projectB.id],
  );
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,'knowledge:read',$2)",
    [companyId, readerId],
  );

  const witA = await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "a.md#1",
    sourceVersion: "vA",
    content: "project A",
  });
  const witB = await seedWitness({
    owner: { kind: "project", projectId: projectB.id },
    selector: "b.md#1",
    sourceVersion: "vB",
    content: "project B",
  });
  const witCompany = await seedWitness({
    owner: { kind: "company", companyId },
    selector: "company.md#1",
    sourceVersion: "vC",
    content: "company",
  });
  const witC = await seedWitness({
    owner: { kind: "project", projectId: projectC.id },
    selector: "c.md#1",
    sourceVersion: "vHidden",
    content: "project C",
  });

  const principal = { kind: "user" as const, userId: readerId };
  const allAccessible = await listKnowledgeWitnesses(database.db, principal);

  expect(allAccessible.map((item) => item.id).sort()).toEqual(
    [witA.id, witB.id, witCompany.id].sort(),
  );
  expect(allAccessible.map((item) => item.id)).not.toContain(witC.id);

  const onlyA = await listKnowledgeWitnesses(database.db, principal, {
    owner: { kind: "project", projectId: projectA.id },
  });

  expect(onlyA.map((item) => item.id)).toEqual([witA.id]);

  const onlyCompany = await listKnowledgeWitnesses(database.db, principal, {
    owner: { kind: "company", companyId },
  });

  expect(onlyCompany.map((item) => item.id)).toEqual([witCompany.id]);

  await expect(
    listKnowledgeWitnesses(database.db, principal, {
      owner: { kind: "project", projectId: projectC.id },
    }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  const forbiddenRoute = await getWitnessesRoute(
    new NextRequest(
      `http://localhost/api/knowledge/witnesses?owner=p:${projectC.id}`,
    ),
  );

  expect(forbiddenRoute.status).toBe(403);
});

it("enforces source_restrictions including cross-project and restricted record grants", async () => {
  const projectA = await seedProjectRow(database.db);
  const projectC = await seedProjectRow(database.db);
  const authorizedUserId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [authorizedUserId, `${authorizedUserId}@example.test`],
  );
  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=ANY($1::text[])",
    [[projectA.id, projectC.id]],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member'),($4,$2,$5,'member'),($6,$7,$5,'member')",
    [
      randomUUID(),
      projectA.id,
      readerId,
      randomUUID(),
      authorizedUserId,
      randomUUID(),
      projectC.id,
    ],
  );

  const recordId = randomUUID();

  await database.pool.query(
    "INSERT INTO brain_items(id,project_id,kind,title,content,confidence,content_hash) VALUES($1,$2,'assertion','Restricted note','Restricted content',0.8,'restricted-sha')",
    [recordId, projectA.id],
  );
  await database.pool.query(
    "INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,'knowledge:read',$3::jsonb)",
    [
      recordId,
      authorizedUserId,
      JSON.stringify({
        kind: "user",
        id: authorizedUserId,
        runId: null,
        attemptId: null,
      }),
    ],
  );

  const unrestricted = await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "open.md#1",
    sourceVersion: "vOpen",
    content: "open witness",
    capturedAt: "2026-12-01T01:00:00Z",
  });
  const restrictedByProject = await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "proj-c.md#1",
    sourceVersion: "vProjC",
    content: "restricted by project C",
    capturedAt: "2026-12-01T02:00:00Z",
    restrictions: [
      { kind: "project", projectId: projectA.id },
      { kind: "project", projectId: projectC.id },
    ],
  });
  const restrictedByRecord = await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "record.md#1",
    sourceVersion: "vRecord",
    content: "restricted by record grant",
    capturedAt: "2026-12-01T02:00:00Z",
    restrictions: [
      { kind: "project", projectId: projectA.id },
      { kind: "record", recordId },
    ],
  });
  const secondRestrictedProject = await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "other.md#1",
    sourceVersion: "vOther",
    content: "Second observation in project C",
    capturedAt: "2026-12-01T02:00:00Z",
    restrictions: [{ kind: "project", projectId: projectC.id }],
  });

  const readerVisible = await listKnowledgeWitnesses(
    database.db,
    { kind: "user", userId: readerId },
    { owner: { kind: "project", projectId: projectA.id } },
  );

  expect(readerVisible.map((item) => item.id)).toEqual([unrestricted.id]);

  const routeReader = await getWitnessesRoute(
    new NextRequest(
      `http://localhost/api/knowledge/witnesses?owner=p:${projectA.id}&q=.md%231&limit=1`,
    ),
  );

  expect(routeReader.status).toBe(200);
  expect(
    ((await routeReader.json()) as { items: { id: string }[] }).items.map(
      (item) => item.id,
    ),
  ).toEqual([unrestricted.id]);

  const authorizedVisible = await listKnowledgeWitnesses(
    database.db,
    { kind: "user", userId: authorizedUserId },
    { owner: { kind: "project", projectId: projectA.id } },
  );

  expect(authorizedVisible.map((item) => item.id).sort()).toEqual(
    [
      unrestricted.id,
      restrictedByProject.id,
      restrictedByRecord.id,
      secondRestrictedProject.id,
    ].sort(),
  );
});

it("records authorized witness restrictions into runs.knowledge_access and excludes skipped witnesses", async () => {
  const projectA = await seedProjectRow(database.db);
  const projectC = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=ANY($1::text[])",
    [[projectA.id, projectC.id]],
  );

  const packageInstallId = randomUUID();
  const packageName = `wit-pkg-${randomUUID().slice(0, 8)}`;
  const agentId = `${packageName}:witness-reader`;

  await database.pool.query(
    `INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status)
     VALUES($1,'https://example.invalid/wit',$2,'v1.0.0',$1,'{}','digest','/tmp/wit','Installed','trusted')`,
    [packageInstallId, packageName],
  );
  await database.pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$1,$3)",
    [packageInstallId, projectA.id, packageName],
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path) VALUES($1,$2,'v1.0.0','git','Witness Reader','Fixture','none','session','[\"manual\"]','read_only','/tmp/wit-agent.md')",
    [agentId, packageName],
  );
  await database.pool.query(
    "INSERT INTO agent_project_links(id,project_id,agent_id,enabled,can_read_brain,can_write_brain) VALUES($1,$2,$3,true,true,false)",
    [randomUUID(), projectA.id, agentId],
  );
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'agent',$2,'knowledge:read',$3)",
    [companyId, agentId, readerId],
  );

  const runId = await seedRun(database.db, {
    projectId: projectA.id,
    status: "Running",
    workspaceMode: "own",
  });

  await database.pool.query(
    `UPDATE runs
     SET run_kind='agent',
         agent_id=$2,
         source_agent_id=$2,
         launched_at=now(),
         activity_sort_at=now(),
         activity_timestamp_provenance='launch',
         agent_activity_snapshot=$3::jsonb,
         knowledge_access=$4::jsonb
     WHERE id=$1`,
    [
      runId,
      agentId,
      JSON.stringify({
        version: 1,
        agentId,
        displayName: "Witness Reader",
        definitionSha256: "b".repeat(64),
        packageInstallId,
        packageName,
        packageVersion: "v1.0.0",
        packageRevision: packageInstallId,
      }),
      JSON.stringify({
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [{ kind: "project", projectId: projectA.id }],
      }),
    ],
  );

  const authorizedWitness = await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "authorized.md#1",
    sourceVersion: "vAuth",
    content: "authorized witness",
    restrictions: [{ kind: "company", companyId }],
  });

  await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "unauthorized.md#1",
    sourceVersion: "vUnauth",
    content: "unauthorized witness",
    restrictions: [{ kind: "project", projectId: projectC.id }],
  });

  const returned = await listKnowledgeWitnesses(
    database.db,
    { kind: "execution", runId, nodeAttemptId: null },
    { owner: { kind: "project", projectId: projectA.id } },
  );

  expect(returned.map((item) => item.id)).toEqual([authorizedWitness.id]);

  const updatedAccess = (
    await database.pool.query<{
      knowledge_access: {
        generation: number;
        restrictions: readonly Record<string, unknown>[];
      };
    }>("SELECT knowledge_access FROM runs WHERE id=$1", [runId])
  ).rows[0]!.knowledge_access;

  expect(updatedAccess.generation).toBe(2);
  expect(updatedAccess.restrictions).toEqual(
    expect.arrayContaining([
      { kind: "project", projectId: projectA.id },
      { kind: "company", companyId },
    ]),
  );
  expect(updatedAccess.restrictions).not.toContainEqual({
    kind: "project",
    projectId: projectC.id,
  });
});

it("enforces authentication, query parameter allowlist, and limit bounds on GET /api/knowledge/witnesses", async () => {
  const projectA = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectA.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectA.id, readerId],
  );

  await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "bound-1.md#1",
    sourceVersion: "v1",
    content: "one",
    capturedAt: "2026-12-01T10:00:00.000Z",
  });
  await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "bound-2.md#1",
    sourceVersion: "v2",
    content: "two",
    capturedAt: "2026-12-01T11:00:00.000Z",
  });
  await seedWitness({
    owner: { kind: "project", projectId: projectA.id },
    selector: "bound-3.md#1",
    sourceVersion: "v3",
    content: "three",
    capturedAt: "2026-12-01T12:00:00.000Z",
  });

  const valid = await getWitnessesRoute(
    new NextRequest(
      `http://localhost/api/knowledge/witnesses?owner=p:${projectA.id}&limit=2`,
    ),
  );

  expect(valid.status).toBe(200);
  const body = (await valid.json()) as { items: unknown[] };

  expect(body.items).toHaveLength(2);
  for (const item of body.items) {
    expect(knowledgeWitnessSummarySchema.safeParse(item).success).toBe(true);
  }

  for (const badQuery of ["extra=1", "limit=0", "limit=51", "limit=abc"]) {
    const res = await getWitnessesRoute(
      new NextRequest(`http://localhost/api/knowledge/witnesses?${badQuery}`),
    );

    expect(res.status, `expected 400 for ${badQuery}`).toBe(400);
  }

  session = null;
  const unauth = await getWitnessesRoute(
    new NextRequest("http://localhost/api/knowledge/witnesses"),
  );

  expect(unauth.status).toBe(401);
});
