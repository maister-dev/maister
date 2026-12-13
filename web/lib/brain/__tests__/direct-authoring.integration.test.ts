import type { SessionUser } from "@/lib/authz";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { Ajv } from "ajv";
import { NextRequest } from "next/server";
import { parse } from "yaml";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { seedPlatformSettings } from "./helpers";

import { MaisterError } from "@/lib/errors";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { normalizeTokenScopes } from "@/lib/tokens/scopes";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { seedRun } from "@/test-support/execution-host-seed";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { searchKnowledge } from "@/lib/brain/knowledge-search";
import {
  confirmKnowledgeRecord,
  createBrainProposal,
  reviewKnowledgeProposal,
} from "@/lib/brain/proposals";
import { captureKnowledgeSource } from "@/lib/brain/knowledge-source-capture";
import {
  createDirectKnowledgeRecord,
  updateDirectKnowledgeRecord,
  updateKnowledgeFreshness,
} from "@/lib/brain/knowledge-direct";
import { POST as createDirectRoute } from "@/app/api/knowledge/records/route";
import {
  GET as getRecordRoute,
  PATCH as updateDirectRoute,
} from "@/app/api/knowledge/[recordId]/route";
import { POST as updateFreshnessRoute } from "@/app/api/knowledge/[recordId]/freshness/route";
import { GET as getKnowledgeStatusRoute } from "@/app/api/knowledge/status/route";

let database: StartedPostgresTestDb;
let session: SessionUser | null = null;
let companyId: string;
let readerId: string;
const contracts = new Ajv({
  strict: false,
  allErrors: true,
  validateFormats: false,
});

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

function assertContract(name: string, body: unknown): void {
  const validate = contracts.getSchema(`web#/components/schemas/${name}`);

  if (!validate) throw new Error(`Contract ${name} is missing`);
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
}

function jsonRequest(
  path: string,
  body: unknown,
  method: "POST" | "PATCH" = "POST",
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "direct_authoring_http",
  });
  contracts.addSchema(
    parse(await readFile("../docs/api/web.openapi.yaml", "utf8")),
    "web",
  );
  companyId = (
    await database.pool.query<{ id: string }>("SELECT id FROM companies")
  ).rows[0]!.id;
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

beforeEach(async () => {
  readerId = randomUUID();
  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [readerId, `${readerId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) SELECT $1,'user',$2,action,$2 FROM unnest(ARRAY['knowledge:read','knowledge:propose','knowledge:review']) action",
    [companyId, readerId],
  );
  await database.pool.query(
    "UPDATE platform_runtime_settings SET embedding_base_url=NULL, embedding_model=NULL, embedding_dimensions=NULL, embedding_api_key_ref=NULL WHERE id='singleton'",
  );
  session = {
    id: readerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
});

it("creates and edits project knowledge directly with human_direct provenance, tags, searchability, and confirmation reset", async () => {
  const project = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), project.id, readerId],
  );

  const uniqueToken = `directtag_${randomUUID().slice(0, 8)}`;
  const createBody = {
    owner: { kind: "project", projectId: project.id },
    kind: "observation",
    title: "Direct project observation",
    content: "Always check connection pool limits before raising worker count.",
    basis: "observed",
    tags: [uniqueToken, "postgres"],
    idempotencyKey: `${readerId}_proj_create_1`,
  };
  const createdRes = await createDirectRoute(
    jsonRequest("/api/knowledge/records", createBody),
  );

  expect(createdRes.status).toBe(201);
  const created = await createdRes.json();

  assertContract("CBKnowledgeRecord", created);
  expect(created).toMatchObject({
    owner: { kind: "project", projectId: project.id },
    revision: 1,
    kind: "observation",
    title: createBody.title,
    assertion: createBody.content,
    basis: "observed",
    confirmation: { state: "unconfirmed" },
    freshness: { state: "current", applicability: "known" },
    attribution: { kind: "user", id: readerId, runId: null, attemptId: null },
  });

  const dbRow = (
    await database.pool.query(
      "SELECT i.source_restrictions, i.tags, r.provenance FROM brain_items i JOIN brain_record_revisions r ON r.record_id=i.id AND r.revision=i.current_revision WHERE i.id=$1",
      [created.id],
    )
  ).rows[0];

  expect(dbRow).toEqual({
    source_restrictions: [],
    tags: [uniqueToken, "postgres"],
    provenance: "human_direct",
  });

  const readRes = await getRecordRoute(
    new NextRequest(`http://localhost/api/knowledge/${created.id}`),
    { params: Promise.resolve({ recordId: created.id }) },
  );

  expect(readRes.status).toBe(200);
  assertContract("CBKnowledgeRecord", await readRes.json());

  const searchByTag = await searchKnowledge(
    database.db,
    { kind: "user", userId: readerId },
    {
      owner: { kind: "project", projectId: project.id },
      q: uniqueToken,
      limit: 10,
    },
  );

  expect(searchByTag.items.map((item) => item.id)).toContain(created.id);

  // Confirm revision 1 directly via solo owner confirmation, then edit to verify reset
  const captured = await captureKnowledgeSource(
    database.db,
    { kind: "user", userId: readerId },
    {
      owner: { kind: "project", projectId: project.id },
      title: "Pool limit doc",
      content: "Pool limit is 20 per worker.",
      idempotencyKey: `${readerId}_proj_witness`,
    },
  );
  const proposal = await createBrainProposal(database.db, {
    kind: "knowledge_correct",
    owner: { kind: "project", projectId: project.id },
    principal: { kind: "user", userId: readerId },
    targetRecordId: created.id,
    expectedRecordRevision: 1,
    idempotencyKey: `${readerId}_attach_witness`,
    draft: {
      title: "Direct project observation",
      kind: "observation",
      assertion:
        "---\ntags: [verified]\n---\nInitial supported assertion for confirmation reset check.",
      basis: "observed",
      evidence: [
        {
          relation: "supports",
          reference: {
            kind: "witness",
            id: captured.witness.id,
            version: captured.witness.sourceVersion!,
            sha256: captured.witness.sha256!,
          },
        },
      ],
      missingEvidence: [],
      limitations: [],
    },
  });

  await database.pool.query(
    "UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",
    [project.id, readerId],
  );
  await reviewKnowledgeProposal(database.db, {
    proposalId: proposal.id,
    principal: { kind: "user", userId: readerId },
    expectedRevision: 1,
    decision: "accept",
    reason: "Attach witness before confirm",
    idempotencyKey: `${readerId}_accept_witness`,
  });
  await expect(
    getKnowledgeRecord(
      database.db,
      { kind: "user", userId: readerId },
      { recordId: created.id, revision: 2 },
    ),
  ).resolves.toMatchObject({ tags: ["verified"] });
  await confirmKnowledgeRecord(database.db, {
    recordId: created.id,
    principal: { kind: "user", userId: readerId },
    expectedRevision: 2,
    decision: "confirm",
    witnessIds: [captured.witness.id],
    reason: "Verified against pool doc",
    idempotencyKey: `${readerId}_confirm_rev2`,
  });

  await database.pool.query(
    "UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2",
    [project.id, readerId],
  );

  const updateBody = {
    expectedRevision: 2,
    title: "Updated direct project observation",
    content: "Check pool limits and idle timeouts before scaling workers.",
    tags: [uniqueToken, "updated"],
    reason: "Clarify idle timeout behavior",
    idempotencyKey: `${readerId}_proj_update_1`,
  };
  const updatedRes = await updateDirectRoute(
    jsonRequest(`/api/knowledge/${created.id}`, updateBody, "PATCH"),
    { params: Promise.resolve({ recordId: created.id }) },
  );

  expect(updatedRes.status).toBe(200);
  const updated = await updatedRes.json();

  assertContract("CBKnowledgeRecord", updated);
  expect(updated).toMatchObject({
    id: created.id,
    revision: 3,
    title: updateBody.title,
    assertion: updateBody.content,
    editReason: updateBody.reason,
    tags: updateBody.tags,
    confirmation: { state: "unconfirmed", decisionId: null },
  });

  const rev3Row = (
    await database.pool.query(
      "SELECT provenance FROM brain_record_revisions WHERE record_id=$1 AND revision=3",
      [created.id],
    )
  ).rows[0];

  expect(rev3Row.provenance).toBe("human_direct");

  const clearTags = await updateDirectRoute(
    jsonRequest(
      `/api/knowledge/${created.id}`,
      {
        ...updateBody,
        expectedRevision: 3,
        tags: [],
        reason: "Clear obsolete tags",
        idempotencyKey: randomUUID(),
      },
      "PATCH",
    ),
    { params: Promise.resolve({ recordId: created.id }) },
  );

  expect(clearTags.status).toBe(200);
  expect(await clearTags.json()).toMatchObject({
    revision: 4,
    tags: [],
    editReason: "Clear obsolete tags",
  });
  const historicalResponse = await getRecordRoute(
    new NextRequest(`http://localhost/api/knowledge/${created.id}?revision=3`),
    { params: Promise.resolve({ recordId: created.id }) },
  );

  expect(historicalResponse.status).toBe(200);
  const historical = await historicalResponse.json();

  expect(historical.editReason).toBe(updateBody.reason);
  expect(historical.tags).toEqual(updateBody.tags);

  const jobs = (
    await database.pool.query(
      "SELECT id FROM brain_index_jobs WHERE project_id=$1 AND source_id IS NULL AND status='queued'",
      [project.id],
    )
  ).rows;

  expect(jobs.length).toBeGreaterThanOrEqual(1);
});

it("enforces explicit company_grants on company direct authoring and rejects global admins without grants or forged companyId", async () => {
  const createCompanyRes = await createDirectRoute(
    jsonRequest("/api/knowledge/records", {
      owner: { kind: "company", companyId },
      kind: "procedure",
      title: "Company incident triage",
      content: "Check stand health before restarting systemd services.",
      idempotencyKey: `${readerId}_comp_create_1`,
    }),
  );

  expect(createCompanyRes.status).toBe(201);
  const created = await createCompanyRes.json();

  assertContract("CBKnowledgeRecord", created);
  expect(created.owner).toEqual({ kind: "company", companyId });

  const editCompanyRes = await updateDirectRoute(
    jsonRequest(
      `/api/knowledge/${created.id}`,
      {
        expectedRevision: 1,
        title: "Company incident triage v2",
        content:
          "Verify stand health and journal logs before restarting services.",
        reason: "Add journal log check",
        idempotencyKey: `${readerId}_comp_edit_1`,
      },
      "PATCH",
    ),
    { params: Promise.resolve({ recordId: created.id }) },
  );

  expect(editCompanyRes.status).toBe(200);
  expect((await editCompanyRes.json()).revision).toBe(2);

  // Global admin WITHOUT explicit company_grants is refused 403 company_grant_required
  const adminId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'admin','active')",
    [adminId, `${adminId}@example.test`],
  );
  session = {
    id: adminId,
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  };

  const adminDenied = await createDirectRoute(
    jsonRequest("/api/knowledge/records", {
      owner: { kind: "company", companyId },
      kind: "assertion",
      title: "Admin without grant",
      content: "Should be denied without explicit company grant.",
      idempotencyKey: `${adminId}_no_grant`,
    }),
  );

  expect(adminDenied.status).toBe(403);
  const adminBody = await adminDenied.json();

  assertContract("CBError", adminBody);
  expect(adminBody).toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "company_grant_required" },
  });

  // Wrong / forged companyId refused 403
  session = {
    id: readerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
  const forgedCompany = await createDirectRoute(
    jsonRequest("/api/knowledge/records", {
      owner: { kind: "company", companyId: randomUUID() },
      kind: "assertion",
      title: "Forged company",
      content: "Cannot create under unknown companyId.",
      idempotencyKey: `${readerId}_forged_comp`,
    }),
  );

  expect(forgedCompany.status).toBe(403);
  assertContract("CBError", await forgedCompany.json());
});

it("refuses non-user principals, project members authoring procedures, stale CAS revisions, duplicate content_hash, and idempotency mismatches while replaying before CAS", async () => {
  const project = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), project.id, readerId],
  );

  // Unauthenticated HTTP returns 401
  session = null;
  const unauthRes = await createDirectRoute(
    jsonRequest("/api/knowledge/records", {
      owner: { kind: "project", projectId: project.id },
      kind: "assertion",
      title: "Unauth",
      content: "No session",
      idempotencyKey: `${readerId}_unauth`,
    }),
  );

  expect(unauthRes.status).toBe(401);

  // Non-user principal (user token & agent token) refused 403 human_only_direct_authoring
  session = {
    id: readerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
  const userToken = await issueUserAccessToken(
    {
      ownerUserId: readerId,
      name: "Direct refusal token",
      scopes: normalizeTokenScopes([
        "knowledge:read",
        "knowledge:propose",
        "knowledge:review",
      ]),
    },
    database.db,
  );
  const runId = await seedRun(database.db, {
    projectId: project.id,
    status: "Running",
  });
  const packageName = `pkg-${randomUUID().slice(0, 8)}`;
  const agentId = `${packageName}:direct-refusal`;

  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path) VALUES($1,$2,'v1.0.0','git','Direct refusal agent','Fixture','none','session','[\"manual\"]','read_only','/tmp/direct-refusal.md')",
    [agentId, packageName],
  );
  await database.pool.query(
    'UPDATE runs SET run_kind=\'agent\',agent_id=$2,source_agent_id=$2,launched_at=now(),activity_sort_at=now(),activity_timestamp_provenance=\'launch\',agent_activity_snapshot=$3::jsonb,knowledge_access=\'{"schemaVersion":1,"state":"complete","generation":1,"restrictions":[]}\'::jsonb WHERE id=$1',
    [
      runId,
      agentId,
      JSON.stringify({
        version: 1,
        agentId,
        displayName: "Direct refusal agent",
        definitionSha256: "a".repeat(64),
        packageInstallId: randomUUID(),
        packageName,
        packageVersion: "v1.0.0",
        packageRevision: "pinned-revision",
      }),
    ],
  );
  const agentToken = await issueAgentRunToken({
    agentId,
    projectId: project.id,
    runId,
    db: database.db,
  });

  const signedIn = session;

  session = null;
  for (const { secret } of [userToken, agentToken]) {
    const recordId = randomUUID();
    const createRequest = jsonRequest("/api/knowledge/records", {
      owner: { kind: "project", projectId: project.id },
      kind: "assertion",
      title: "Session required",
      content: "Bearer-only write",
      idempotencyKey: `${readerId}_bearer_create`,
    });
    const editRequest = jsonRequest(
      `/api/knowledge/${recordId}`,
      {
        expectedRevision: 1,
        title: "Session required",
        content: "Bearer-only write",
        reason: "Check direct editing authority",
        idempotencyKey: `${readerId}_bearer_edit`,
      },
      "PATCH",
    );

    createRequest.headers.set("Authorization", `Bearer ${secret}`);
    editRequest.headers.set("Authorization", `Bearer ${secret}`);
    for (const response of [
      await createDirectRoute(createRequest),
      await updateDirectRoute(editRequest, {
        params: Promise.resolve({ recordId }),
      }),
    ]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ code: "UNAUTHENTICATED" });
    }
  }
  session = signedIn;

  for (const tokenId of [userToken.tokenId, agentToken.tokenId]) {
    await expect(
      createDirectKnowledgeRecord(
        database.db,
        { kind: "token", tokenId },
        {
          owner: { kind: "project", projectId: project.id },
          kind: "assertion",
          title: "Token direct",
          content: "Must fail",
          idempotencyKey: `${readerId}_tok_create`,
        },
      ),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "human_only_direct_authoring" },
    });

    await expect(
      updateDirectKnowledgeRecord(
        database.db,
        { kind: "token", tokenId },
        randomUUID(),
        {
          expectedRevision: 1,
          title: "Token edit",
          content: "Must fail",
          reason: "Forbidden",
          idempotencyKey: `${readerId}_tok_edit`,
        },
      ),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "human_only_direct_authoring" },
    });

    await expect(
      updateKnowledgeFreshness(
        database.db,
        { kind: "token", tokenId },
        randomUUID(),
        {
          state: "stale",
          expectedRevision: 1,
          reason: "Forbidden",
          idempotencyKey: `${readerId}_tok_fresh`,
        },
      ),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "human_only_direct_authoring" },
    });
  }

  // Project member refused 403 on procedure, while project admin succeeds
  const memberProcRes = await createDirectRoute(
    jsonRequest("/api/knowledge/records", {
      owner: { kind: "project", projectId: project.id },
      kind: "procedure",
      title: "Member procedure",
      content: "Members cannot directly author procedures.",
      idempotencyKey: `${readerId}_member_proc`,
    }),
  );

  expect(memberProcRes.status).toBe(403);
  assertContract("CBError", await memberProcRes.json());

  await database.pool.query(
    "UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",
    [project.id, readerId],
  );

  const adminProcCreate = {
    owner: { kind: "project", projectId: project.id },
    kind: "procedure",
    title: "Admin procedure",
    content: "Admin-authored deployment checklist.",
    idempotencyKey: `${readerId}_admin_proc`,
  };
  const adminProcRes = await createDirectRoute(
    jsonRequest("/api/knowledge/records", adminProcCreate),
  );

  expect(adminProcRes.status).toBe(201);
  const proc = await adminProcRes.json();

  // Create idempotency replay -> 200 same id, revision 1
  const replayCreateRes = await createDirectRoute(
    jsonRequest("/api/knowledge/records", adminProcCreate),
  );

  expect(replayCreateRes.status).toBe(200);
  expect(await replayCreateRes.json()).toMatchObject({
    id: proc.id,
    revision: 1,
  });

  // Create idempotency payload mismatch -> 409 idempotency_payload_mismatch
  const mismatchCreateRes = await createDirectRoute(
    jsonRequest("/api/knowledge/records", {
      ...adminProcCreate,
      content: "Different content on same key",
    }),
  );

  expect(mismatchCreateRes.status).toBe(409);
  const mismatchCreateBody = await mismatchCreateRes.json();

  assertContract("CBError", mismatchCreateBody);
  expect(mismatchCreateBody).toMatchObject({
    code: "CONFLICT",
    details: { reason: "idempotency_payload_mismatch" },
  });

  // Duplicate active content_hash -> 409 CONFLICT (never 500)
  const dupHashRes = await createDirectRoute(
    jsonRequest("/api/knowledge/records", {
      ...adminProcCreate,
      title: "Different title same content",
      idempotencyKey: `${readerId}_dup_hash`,
    }),
  );

  expect(dupHashRes.status).toBe(409);
  assertContract("CBError", await dupHashRes.json());

  // Edit record -> rev 2, then test idempotent replay AFTER rev bumped to 3!
  const patch1 = {
    expectedRevision: 1,
    title: "Admin procedure v2",
    content: "Updated deployment checklist v2.",
    reason: "Refine checklist",
    idempotencyKey: `${readerId}_patch_1`,
  };
  const patch1Res = await updateDirectRoute(
    jsonRequest(`/api/knowledge/${proc.id}`, patch1, "PATCH"),
    { params: Promise.resolve({ recordId: proc.id }) },
  );

  expect(patch1Res.status).toBe(200);
  expect((await patch1Res.json()).revision).toBe(2);

  // Stale expectedRevision -> 409 stale_record_revision + currentRevision: 2
  const staleRes = await updateDirectRoute(
    jsonRequest(
      `/api/knowledge/${proc.id}`,
      {
        expectedRevision: 1,
        title: "Stale write",
        content: "Should conflict",
        reason: "Stale base",
        idempotencyKey: `${readerId}_patch_stale`,
      },
      "PATCH",
    ),
    { params: Promise.resolve({ recordId: proc.id }) },
  );

  expect(staleRes.status).toBe(409);
  const staleBody = await staleRes.json();

  assertContract("CBError", staleBody);
  expect(staleBody).toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_record_revision", currentRevision: 2 },
  });

  // Bump revision to 3
  const patch2Res = await updateDirectRoute(
    jsonRequest(
      `/api/knowledge/${proc.id}`,
      {
        expectedRevision: 2,
        title: "Admin procedure v3",
        content: "Updated deployment checklist v3.",
        reason: "Second edit",
        idempotencyKey: `${readerId}_patch_2`,
      },
      "PATCH",
    ),
    { params: Promise.resolve({ recordId: proc.id }) },
  );

  expect(patch2Res.status).toBe(200);
  expect((await patch2Res.json()).revision).toBe(3);

  // Replay patch1 AFTER current_revision bumped to 3 -> 200 (idempotency checked BEFORE CAS)
  const replayPatch1Res = await updateDirectRoute(
    jsonRequest(`/api/knowledge/${proc.id}`, patch1, "PATCH"),
    { params: Promise.resolve({ recordId: proc.id }) },
  );

  expect(replayPatch1Res.status).toBe(200);
  expect((await replayPatch1Res.json()).revision).toBe(2);

  // Mismatched payload on patch1 idempotencyKey -> 409 idempotency_payload_mismatch
  const mismatchPatch1Res = await updateDirectRoute(
    jsonRequest(
      `/api/knowledge/${proc.id}`,
      { ...patch1, content: "Tampered payload" },
      "PATCH",
    ),
    { params: Promise.resolve({ recordId: proc.id }) },
  );

  expect(mismatchPatch1Res.status).toBe(409);
  expect(await mismatchPatch1Res.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "idempotency_payload_mismatch" },
  });
});

it("marks records stale and current non-destructively via brain_freshness_overrides without clearing confirmation, evidence, or conflicts", async () => {
  const project = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'admin')",
    [randomUUID(), project.id, readerId],
  );

  const principal = { kind: "user" as const, userId: readerId };
  const owner = { kind: "project" as const, projectId: project.id };

  // Seed conflicting target + witness
  const captured = await captureKnowledgeSource(database.db, principal, {
    owner,
    title: "Freshness witness",
    content: "Service A listens on port 8080.",
    idempotencyKey: `${readerId}_fresh_witness`,
  });
  const conflictTarget = await createDirectKnowledgeRecord(
    database.db,
    principal,
    {
      owner,
      kind: "assertion",
      title: "Conflicting assertion",
      content: "Service A listens on port 9090.",
      idempotencyKey: `${readerId}_conflict_target`,
    },
  );
  const proposal = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${readerId}_verified_prop`,
    draft: {
      title: "Verified port fact",
      kind: "state_fact",
      assertion: "Service A listens on port 8080 in staging.",
      basis: "observed",
      evidence: [
        {
          relation: "supports",
          reference: {
            kind: "witness",
            id: captured.witness.id,
            version: captured.witness.sourceVersion!,
            sha256: captured.witness.sha256!,
          },
        },
        {
          relation: "contradicts",
          reference: {
            kind: "knowledge",
            id: conflictTarget.record.id,
            revision: 1,
          },
        },
      ],
      missingEvidence: [],
      limitations: [],
    },
  });
  const accepted = await reviewKnowledgeProposal(database.db, {
    proposalId: proposal.id,
    principal,
    expectedRevision: 1,
    decision: "accept",
    reason: "Accept verified port fact",
    idempotencyKey: `${readerId}_verified_accept`,
  });
  const recordId = accepted.acceptedRecordId!;

  await confirmKnowledgeRecord(database.db, {
    recordId,
    principal,
    expectedRevision: 1,
    decision: "confirm",
    witnessIds: [captured.witness.id],
    reason: "Confirmed against witness",
    idempotencyKey: `${readerId}_verified_confirm`,
  });

  // Project viewer (no readBrain) gets 404 concealed; read-only company viewer (knowledge:read only) gets 403
  const viewerId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [viewerId, `${viewerId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'viewer')",
    [randomUUID(), project.id, viewerId],
  );
  session = {
    id: viewerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
  const projectViewerDenied = await updateFreshnessRoute(
    jsonRequest(`/api/knowledge/${recordId}/freshness`, {
      state: "stale",
      expectedRevision: 1,
      reason: "Viewer should be denied",
      idempotencyKey: `${viewerId}_viewer_stale`,
    }),
    { params: Promise.resolve({ recordId }) },
  );

  expect(projectViewerDenied.status).toBe(404);

  // Read-only company viewer (knowledge:read only, no propose/review) -> 403
  session = {
    id: readerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
  const companyRec = await createDirectKnowledgeRecord(database.db, principal, {
    owner: { kind: "company", companyId },
    kind: "assertion",
    title: "Company freshness read-only test",
    content: `Company freshness target ${randomUUID()}`,
    idempotencyKey: `${readerId}_comp_fresh_target`,
  });

  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,'knowledge:read',$3)",
    [companyId, viewerId, readerId],
  );
  session = {
    id: viewerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
  const companyViewerDenied = await updateFreshnessRoute(
    jsonRequest(`/api/knowledge/${companyRec.record.id}/freshness`, {
      state: "stale",
      expectedRevision: 1,
      reason: "Read-only viewer cannot mark stale",
      idempotencyKey: `${viewerId}_comp_viewer_stale`,
    }),
    { params: Promise.resolve({ recordId: companyRec.record.id }) },
  );

  expect(companyViewerDenied.status).toBe(403);

  const restrictedId = companyRec.record.id;

  await database.pool.query(
    "UPDATE brain_items SET visibility='restricted' WHERE id=$1",
    [restrictedId],
  );
  await database.pool.query(
    "INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by) VALUES ($1,'user',$2,'knowledge:read',jsonb_build_object('kind','user','id',$3::text))",
    [restrictedId, viewerId, readerId],
  );
  for (const [ownerAction, recordAction, expected] of [
    ["knowledge:propose", "knowledge:review", 403],
    ["knowledge:review", "knowledge:propose", 403],
    ["knowledge:propose", "knowledge:propose", 200],
    ["knowledge:review", "knowledge:review", 200],
  ] as const) {
    await database.pool.query(
      "UPDATE company_grants SET revoked_at=now() WHERE principal_id=$1 AND action IN ('knowledge:propose','knowledge:review') AND revoked_at IS NULL",
      [viewerId],
    );
    await database.pool.query(
      "UPDATE brain_record_grants SET revoked_at=now() WHERE record_id=$1 AND principal_id=$2 AND action IN ('knowledge:propose','knowledge:review') AND revoked_at IS NULL",
      [restrictedId, viewerId],
    );
    await database.pool.query(
      "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,$3,$4)",
      [companyId, viewerId, ownerAction, readerId],
    );
    await database.pool.query(
      "INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,$3,jsonb_build_object('kind','user','id',$4::text))",
      [restrictedId, viewerId, recordAction, readerId],
    );
    const response = await updateFreshnessRoute(
      jsonRequest(`/api/knowledge/${restrictedId}/freshness`, {
        state: "stale",
        expectedRevision: 1,
        reason: "Review freshness",
        idempotencyKey: randomUUID(),
      }),
      { params: Promise.resolve({ recordId: restrictedId }) },
    );

    expect(response.status, `${ownerAction} / ${recordAction}`).toBe(expected);
  }

  // Admin marks stale
  session = {
    id: readerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
  const staleInput = {
    state: "stale",
    expectedRevision: 1,
    reason: "Staging port changed after migration",
    idempotencyKey: `${readerId}_mark_stale_1`,
  };
  const staleRes = await updateFreshnessRoute(
    jsonRequest(`/api/knowledge/${recordId}/freshness`, staleInput),
    { params: Promise.resolve({ recordId }) },
  );

  expect(staleRes.status).toBe(200);
  const staleRecord = await staleRes.json();

  assertContract("CBKnowledgeRecord", staleRecord);
  expect(staleRecord).toMatchObject({
    id: recordId,
    revision: 1,
    freshness: { state: "stale" },
    confirmation: { state: "confirmed", witnessIds: [captured.witness.id] },
    conflict: { state: "unresolved" },
  });
  expect(staleRecord.evidence.length).toBeGreaterThanOrEqual(2);

  // Verify getKnowledgeRecord & searchKnowledge({ freshness: "stale" }) reflect override
  const reread = await getKnowledgeRecord(database.db, principal, { recordId });

  expect(reread.freshness.state).toBe("stale");
  expect(reread.confirmation.state).toBe("confirmed");

  const staleSearch = await searchKnowledge(database.db, principal, {
    owner,
    q: "",
    freshness: "stale",
    limit: 20,
  });

  expect(staleSearch.items.map((item) => item.id)).toEqual([recordId]);
  expect(staleSearch.items[0]).toMatchObject({
    freshnessState: "stale",
    confirmationState: "confirmed",
  });

  // Replay & payload mismatch
  const replayStale = await updateFreshnessRoute(
    jsonRequest(`/api/knowledge/${recordId}/freshness`, staleInput),
    { params: Promise.resolve({ recordId }) },
  );

  expect(replayStale.status).toBe(200);
  expect((await replayStale.json()).freshness.state).toBe("stale");

  const mismatchStale = await updateFreshnessRoute(
    jsonRequest(`/api/knowledge/${recordId}/freshness`, {
      ...staleInput,
      state: "current",
    }),
    { params: Promise.resolve({ recordId }) },
  );

  expect(mismatchStale.status).toBe(409);
  expect(await mismatchStale.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "idempotency_payload_mismatch" },
  });

  // Stale expectedRevision
  const badRevRes = await updateFreshnessRoute(
    jsonRequest(`/api/knowledge/${recordId}/freshness`, {
      state: "current",
      expectedRevision: 2,
      reason: "Wrong revision",
      idempotencyKey: `${readerId}_bad_rev`,
    }),
    { params: Promise.resolve({ recordId }) },
  );

  expect(badRevRes.status).toBe(409);
  expect(await badRevRes.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_record_revision", currentRevision: 1 },
  });

  // Mark back to current -> override_sequence ordering restores freshness.state === "current"
  const currentRes = await updateFreshnessRoute(
    jsonRequest(`/api/knowledge/${recordId}/freshness`, {
      state: "current",
      expectedRevision: 1,
      reason: "Confirmed staging still uses 8080",
      idempotencyKey: `${readerId}_mark_current_1`,
    }),
    { params: Promise.resolve({ recordId }) },
  );

  expect(currentRes.status).toBe(200);
  expect((await currentRes.json()).freshness.state).toBe("current");
});

it("GET /api/knowledge/status returns authorized counts, retrievalMode, and rejects unauthorized projectId", async () => {
  const authorizedProject = await seedProjectRow(database.db);
  const unauthorizedProject = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id IN ($1, $2)",
    [authorizedProject.id, unauthorizedProject.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), authorizedProject.id, readerId],
  );

  const principal = { kind: "user" as const, userId: readerId };

  const initialStatus = await getKnowledgeStatusRoute(
    new NextRequest("http://localhost/api/knowledge/status"),
  );

  expect(initialStatus.status).toBe(200);
  const baseline = await initialStatus.json();

  await createDirectKnowledgeRecord(database.db, principal, {
    owner: { kind: "project", projectId: authorizedProject.id },
    kind: "assertion",
    title: "Authorized project item",
    content: `Visible to reader ${randomUUID()}.`,
    idempotencyKey: `${readerId}_status_auth`,
  });
  await createDirectKnowledgeRecord(database.db, principal, {
    owner: { kind: "company", companyId },
    kind: "assertion",
    title: "Authorized company item",
    content: `Visible company item ${randomUUID()}.`,
    idempotencyKey: `${readerId}_status_comp`,
  });

  // Seed an item in unauthorizedProject directly
  await database.pool.query(
    "INSERT INTO brain_items(id,project_id,kind,title,content,content_hash,confidence) VALUES($1,$2,'assertion','Hidden','Hidden content',$3,0.5)",
    [randomUUID(), unauthorizedProject.id, randomUUID()],
  );

  const hiddenSourceId = randomUUID();

  await database.pool.query(
    "INSERT INTO brain_sources(id,project_id,kind,path,chunker_id,chunker_version,last_indexed_at,source_restrictions) VALUES($1,$2,'markdown','private.md','md','1','2099-01-01T00:00:00Z',$3::jsonb)",
    [
      hiddenSourceId,
      authorizedProject.id,
      JSON.stringify([{ kind: "project", projectId: unauthorizedProject.id }]),
    ],
  );
  await database.pool.query(
    "INSERT INTO brain_chunks(id,source_id,project_id,stable_id,kind,title,path,content,metadata,content_hash) VALUES($1,$2,$3,'private','markdown_section','hidden','private.md','hidden','{}'::jsonb,'private')",
    [randomUUID(), hiddenSourceId, authorizedProject.id],
  );
  // Seed source + chunk in authorizedProject
  const sourceId = randomUUID();

  await database.pool.query(
    "INSERT INTO brain_sources(id,project_id,kind,path,chunker_id,chunker_version,last_indexed_at) VALUES($1,$2,'markdown','docs/a.md','md','1','2026-12-01T10:00:00Z')",
    [sourceId, authorizedProject.id],
  );
  await database.pool.query(
    "INSERT INTO brain_chunks(id,source_id,project_id,stable_id,kind,title,path,content,metadata,content_hash) VALUES($1,$2,$3,'c1','markdown','Docs','docs/a.md','Chunk text','{}'::jsonb,$4)",
    [randomUUID(), sourceId, authorizedProject.id, randomUUID()],
  );

  // Global status (lexical-only)
  const globalStatusRes = await getKnowledgeStatusRoute(
    new NextRequest("http://localhost/api/knowledge/status"),
  );

  expect(globalStatusRes.status).toBe(200);
  const globalStatus = await globalStatusRes.json();

  assertContract("KnowledgeStatusResponse", globalStatus);
  expect(globalStatus).toMatchObject({
    retrievalMode: "lexical-only",
    indexedCount: baseline.indexedCount + 2,
    chunkCount: 1,
    lastIndexedAt: "2026-12-01T10:00:00.000Z",
    embeddingModel: null,
    embeddingDimensions: null,
  });

  // Project-scoped status + hybrid mode
  await seedPlatformSettings(database.db);
  await database.pool.query(
    "UPDATE platform_runtime_settings SET embedding_base_url='http://127.0.0.1:9999/v1', embedding_model='text-embedding-3-small', embedding_dimensions=1536 WHERE id='singleton'",
  );
  const projectStatusRes = await getKnowledgeStatusRoute(
    new NextRequest(
      `http://localhost/api/knowledge/status?projectId=${authorizedProject.id}`,
    ),
  );

  expect(projectStatusRes.status).toBe(200);
  const projectStatus = await projectStatusRes.json();

  assertContract("KnowledgeStatusResponse", projectStatus);
  expect(projectStatus).toMatchObject({
    retrievalMode: "hybrid",
    indexedCount: 1,
    chunkCount: 1,
    embeddingModel: "text-embedding-3-small",
    embeddingDimensions: 1536,
  });

  // Unauthorized projectId -> 403
  const forbiddenStatusRes = await getKnowledgeStatusRoute(
    new NextRequest(
      `http://localhost/api/knowledge/status?projectId=${unauthorizedProject.id}`,
    ),
  );

  expect(forbiddenStatusRes.status).toBe(403);
  assertContract("CBError", await forbiddenStatusRes.json());
});

it("organizes a legacy note without changing its body or provenance and rejects a normalized path collision", async () => {
  const project = await seedProjectRow(database.db);
  const legacyId = randomUUID();
  const body = "Keep the original wording.  \n\n";

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), project.id, readerId],
  );
  await database.pool.query(
    `INSERT INTO brain_items(id,project_id,kind,title,content,confidence,content_hash,tags)
     VALUES($1,$2,'lesson','Task status',$3,1,encode(sha256(convert_to($3,'UTF8')),'hex'),'["legacy"]')`,
    [legacyId, project.id, body],
  );
  const path = "/api/knowledge/" + legacyId;
  const update = {
    expectedRevision: 1,
    path: "Delivery/Cafe\u0301",
    tags: ["Legacy", "workflow"],
    reason: "Organize with delivery guidance",
    idempotencyKey: "organize-legacy-note",
  };
  const params = { params: Promise.resolve({ recordId: legacyId }) };
  const updated = await updateDirectRoute(
    jsonRequest(path, update, "PATCH"),
    params,
  );

  expect(updated.status).toBe(200);
  expect(await updated.json()).toMatchObject({
    id: legacyId,
    revision: 2,
    path: "Delivery/Café",
    assertion: body,
    tags: ["legacy", "workflow"],
    attribution: { kind: "legacy_unknown" },
  });

  const original = await getRecordRoute(
    new NextRequest("http://localhost" + path + "?revision=1"),
    params,
  );

  expect(await original.json()).toMatchObject({
    id: legacyId,
    revision: 1,
    assertion: body,
    tags: ["legacy"],
    attribution: { kind: "legacy_unknown" },
  });

  const duplicate = await updateDirectRoute(
    jsonRequest(path, update, "PATCH"),
    params,
  );

  expect(await duplicate.json()).toMatchObject({ id: legacyId, revision: 2 });

  const collision = await createDirectRoute(
    jsonRequest("/api/knowledge/records", {
      owner: { kind: "project", projectId: project.id },
      kind: "lesson",
      title: "Different note",
      content: "Different lesson content.",
      path: "delivery/café",
      idempotencyKey: "attempt-duplicate-path",
    }),
  );

  expect(collision.status).toBe(409);
  expect(await collision.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "knowledge_path_conflict" },
  });
});

it("retains authored YAML and receipts for unchanged saves while adding each exact source once", async () => {
  const project = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), project.id, readerId],
  );
  const owner = { kind: "project", projectId: project.id } as const;
  const principal = { kind: "user", userId: readerId } as const;
  const afterWrite = vi.fn();
  const input = {
    owner,
    kind: "lesson" as const,
    title: "Task presentation",
    content:
      "---\ntags: [workflow, task-status]\naliases: [State labels]\ncustom: keep\n---\nUse the project glossary.",
    idempotencyKey: randomUUID(),
  };
  const { record } = await createDirectKnowledgeRecord(
    database.db,
    principal,
    input,
    afterWrite,
  );

  expect(record).toMatchObject({
    tags: ["workflow", "task-status"],
    aliases: ["State labels"],
  });
  const update = {
    expectedRevision: 1,
    title: input.title,
    content: input.content,
    reason: "Save the page",
    idempotencyKey: randomUUID(),
  };
  const save = (patch: Parameters<typeof updateDirectKnowledgeRecord>[3]) =>
    updateDirectKnowledgeRecord(
      database.db,
      principal,
      record.id,
      patch,
      afterWrite,
    );

  expect((await save(update)).record.revision).toBe(1);
  const source = await createDirectKnowledgeRecord(
    database.db,
    principal,
    {
      ...input,
      title: "Status evidence",
      content: "Source material.",
      idempotencyKey: randomUUID(),
    },
    afterWrite,
  );
  const attach = {
    ...update,
    idempotencyKey: randomUUID(),
    sourceSelections: [
      { kind: "knowledge" as const, id: source.record.id, revision: 1 },
    ],
  };

  expect((await save(attach)).record.revision).toBe(2);
  expect(
    (
      await save({
        ...attach,
        expectedRevision: 2,
        idempotencyKey: randomUUID(),
      })
    ).record.revision,
  ).toBe(2);
  expect((await save(update)).record.revision).toBe(1);
  expect(afterWrite).toHaveBeenCalledTimes(3);
});
