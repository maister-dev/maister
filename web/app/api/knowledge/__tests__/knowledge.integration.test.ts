import type { KnowledgeDatabase } from "@/lib/brain/knowledge-access";
import type { SessionUser } from "@/lib/authz";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { KnowledgeWitnessDto } from "@/lib/brain/knowledge-read-types";
import type { CreateKnowledgeProposalInput } from "@/lib/brain/knowledge-types";
import type { KnowledgeProposalReceipt } from "@/lib/brain/knowledge-proposals";

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";

import AdmZip from "adm-zip";
import { Ajv } from "ajv";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { NextRequest } from "next/server";
import { parse } from "yaml";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";

import knowledgeToolSchemas from "../../../../../runtime/knowledge-tool-input.schema.json";
import {
  PERSONAL_KNOWLEDGE_TOOLS,
  PERSONAL_MEMORY_TOOLS,
} from "../../../../../runtime/knowledge-tool-effects";

import { resolveKnowledgePrincipal } from "@/lib/brain/knowledge-access";
import { lockKnowledgeReadConsumer } from "@/lib/brain/knowledge-disclosure";
import { knowledgeReadPolicyCte } from "@/lib/brain/knowledge-query-policy";
import { MaisterError } from "@/lib/errors";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import {
  createBrainProposal,
  reviewKnowledgeProposal,
  confirmKnowledgeRecord,
} from "@/lib/brain/proposals";
import { POST as snapshotExport } from "@/app/api/knowledge/snapshots/export/route";
import { POST as snapshotPreview } from "@/app/api/knowledge/snapshots/import/preview/route";
import { POST as snapshotApply } from "@/app/api/knowledge/snapshots/import/apply/route";
import { GET as readEvidence } from "@/app/api/knowledge/[recordId]/evidence/route";
import { GET as searchRecords } from "@/app/api/knowledge/route";
import { GET as browseFolders } from "@/app/api/knowledge/folders/route";
import { GET as readConnections } from "@/app/api/knowledge/[recordId]/connections/route";
import {
  createDirectKnowledgeRecord,
  updateDirectKnowledgeRecord,
} from "@/lib/brain/knowledge-direct";
import {
  GET as getRecord,
  PATCH as patchRecord,
} from "@/app/api/knowledge/[recordId]/route";
import { GET as unorganizedKnowledge } from "@/app/api/knowledge/unorganized/route";
import { GET as browserRevisions } from "@/app/api/knowledge/[recordId]/revisions/route";
import {
  createInvocation,
  invocationFromEnvironment,
  fixtureProcessEnvironment,
  registerSpawnedProcess,
  signalInvocationGroup,
  assertInvocationGroupEmpty,
} from "@/test-support/process-invocation";
import { GET as extEvidence } from "@/app/api/v1/ext/knowledge/[recordId]/evidence/route";
import { GET as extConflicts } from "@/app/api/v1/ext/knowledge/[recordId]/conflicts/route";
import { GET as extSearch } from "@/app/api/v1/ext/knowledge/route";
import { GET as extRecord } from "@/app/api/v1/ext/knowledge/[recordId]/route";
import { GET as extWorkspaceResult } from "@/app/api/v1/ext/knowledge/results/[runId]/[revision]/route";
import { GET as personalRevisions } from "@/app/api/v1/ext/knowledge/[recordId]/revisions/route";
import { GET as extWitness } from "@/app/api/v1/ext/knowledge/witnesses/[witnessId]/route";
import { GET as extProposal } from "@/app/api/v1/ext/knowledge/proposals/[proposalId]/route";
import {
  GET as extProposals,
  POST as extPropose,
} from "@/app/api/v1/ext/knowledge/proposals/route";
import { POST as extDecide } from "@/app/api/v1/ext/knowledge/proposals/[proposalId]/decision/route";
import { POST as extConfirm } from "@/app/api/v1/ext/knowledge/[recordId]/confirmations/route";
import { POST as extCapture } from "@/app/api/v1/ext/knowledge/sources/route";
import { issueToken, issueUserAccessToken } from "@/lib/tokens/issue";
import { normalizeTokenScopes } from "@/lib/tokens/scopes";
import { GET as readConflicts } from "@/app/api/knowledge/[recordId]/conflicts/route";
import { getKnowledgeConflictsPage } from "@/lib/brain/knowledge-conflicts";
import { getKnowledgeEvidencePage } from "@/lib/brain/knowledge-evidence-page";
import { sha256 } from "@/lib/brain/codec";
import { captureKnowledgeSource } from "@/lib/brain/knowledge-source-capture";
import { searchKnowledge } from "@/lib/brain/knowledge-search";
import { authorizeWorkspaceRun } from "@/lib/brain/knowledge-workspace-sources";
import { readRunKnowledgeNavigation } from "@/lib/brain/knowledge-navigation-inspector";
import { listKnowledgeProposals } from "@/lib/brain/knowledge-proposal-read";
import { knowledgeSearchSchema } from "@/lib/brain/knowledge-read-types";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import {
  seedProjectRow,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import { GET as listProposals } from "@/app/api/knowledge/proposals/route";
import { POST as decideInbox } from "@/app/api/inbox/reviews/[kind]/[proposalId]/decision/route";
import { GET as getProposal } from "@/app/api/knowledge/proposals/[proposalId]/route";
import { POST as proposeKnowledge } from "@/app/api/knowledge/proposals/route";
import { POST as decideKnowledge } from "@/app/api/knowledge/proposals/[proposalId]/decision/route";
import { POST as confirmKnowledge } from "@/app/api/knowledge/[recordId]/confirmations/route";
import { POST as captureSource } from "@/app/api/knowledge/sources/route";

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

  if (!validate) throw new Error(`Native contract ${name} is missing`);
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
}

function jsonRequest(path: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function readRecord(id: string, query = ""): Promise<Response> {
  return getRecord(
    new NextRequest(`http://localhost/api/knowledge/${id}${query}`),
    { params: Promise.resolve({ recordId: id }) },
  );
}

it("K04 K05 confines structured decision replay to the original reviewer and current record grants", async () => {
  const principal = { kind: "user", userId: readerId } as const;
  const owner = { kind: "company", companyId } as const;
  const draft: CreateKnowledgeProposalInput["draft"] = {
    title: "Reviewed operating assumption",
    kind: "assertion",
    assertion: `Initial assumption ${readerId}`,
    basis: "inferred",
    evidence: [],
    missingEvidence: [{ state: "unknown", reason: "Source not retained" }],
    limitations: [],
  };
  const initial = await createBrainProposal(database.db, {
    principal,
    owner,
    draft,
    kind: "knowledge_add",
    idempotencyKey: `${readerId}_replay_base`,
  });
  const published = await reviewKnowledgeProposal(database.db, {
    principal,
    proposalId: initial.id,
    expectedRevision: initial.revision,
    decision: "accept",
    reason: "Retain the original assertion",
    idempotencyKey: `${readerId}_replay_publish`,
  });
  const nativeSettled = await decideInbox(
    jsonRequest(`/api/inbox/reviews/knowledge/${initial.id}/decision`, {
      expectedVersion: String(initial.revision),
      decision: "accept",
      reason: "Retain the original assertion",
      requestKey: `${readerId}_replay_publish`,
    }),
    { params: Promise.resolve({ kind: "knowledge", proposalId: initial.id }) },
  );

  expect.soft(nativeSettled.status).toBe(409);
  const recordId = published.acceptedRecordId!;
  const correction = await createBrainProposal(database.db, {
    principal,
    owner,
    kind: "knowledge_correct",
    targetRecordId: recordId,
    expectedRecordRevision: published.acceptedRecordRevision!,
    draft: { ...draft, assertion: "Corrected operating assumption" },
    idempotencyKey: `${readerId}_replay_correct`,
  });
  const otherId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [otherId, `${otherId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) SELECT $1,'user',$2,action,$3 FROM unnest(ARRAY['knowledge:read','knowledge:review']) action",
    [companyId, otherId, readerId],
  );
  await database.pool.query(
    `INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by)
     SELECT $1,'user',reviewer,action,jsonb_build_object('kind','user','id',$2::text,'runId',null,'attemptId',null)
     FROM unnest(ARRAY[$2::text,$3::text]) reviewer
     CROSS JOIN unnest(ARRAY['knowledge:read','knowledge:review']) action`,
    [recordId, readerId, otherId],
  );
  const [originalToken, alternateToken] = await Promise.all(
    [readerId, otherId].map((ownerUserId) =>
      issueUserAccessToken(
        {
          ownerUserId,
          name: "Structured decision replay",
          scopes: ["knowledge:read", "knowledge:review"],
        },
        database.db,
      ),
    ),
  );
  const proposalId = correction.id;
  const requestKey = `${readerId}_review_receipt`;
  const reason = "Publish the corrected guidance";
  const inboxDecision = () =>
    decideInbox(
      jsonRequest(`/api/inbox/reviews/knowledge/${proposalId}/decision`, {
        expectedVersion: String(correction.revision),
        decision: "accept",
        reason,
        requestKey,
      }),
      { params: Promise.resolve({ kind: "knowledge", proposalId }) },
    );
  const nativeDecision = (token: string) =>
    extDecide(
      new NextRequest(
        `http://localhost/api/v1/ext/knowledge/proposals/${proposalId}/decision`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            expectedRevision: correction.revision,
            decision: "accept",
            reason,
            idempotencyKey: requestKey,
          }),
        },
      ),
      { params: Promise.resolve({ proposalId }) },
    );
  const settled = await inboxDecision();
  const receipt = await settled.json();

  expect(settled.status, JSON.stringify(receipt)).toBe(200);
  expect(receipt).toMatchObject({
    domainState: "accepted",
    outcome: { recordId, revision: 2 },
  });
  expect(await (await inboxDecision()).json()).toMatchObject({
    receiptId: receipt.receiptId,
    replayed: true,
  });
  const sameUser = await nativeDecision(originalToken!.secret);

  expect(sameUser.status).toBe(200);
  expect(await sameUser.json()).toMatchObject({
    id: proposalId,
    status: "accepted",
    duplicate: true,
  });
  expect.soft((await nativeDecision(alternateToken!.secret)).status).toBe(409);
  const originalSession = session!;

  session = { ...originalSession, id: otherId };
  expect.soft((await inboxDecision()).status).toBe(409);
  session = originalSession;

  await database.pool.query(
    "UPDATE brain_record_grants SET revoked_at=now() WHERE record_id=$1 AND principal_id=$2 AND action='knowledge:review'",
    [recordId, readerId],
  );
  expect((await readRecord(recordId)).status).toBe(200);
  expect.soft((await nativeDecision(originalToken!.secret)).status).toBe(404);
  expect.soft((await inboxDecision()).status).toBe(404);
  expect(
    (
      await database.pool.query(
        "SELECT user_id FROM inbox_review_receipts WHERE request_key=$1",
        [requestKey],
      )
    ).rows,
  ).toEqual([{ user_id: readerId }]);
});

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "native_knowledge_http",
  });
  contracts.addSchema(
    parse(await readFile("../docs/api/web.openapi.yaml", "utf8")),
    "web",
  );
  companyId = (
    await database.pool.query<{ id: string }>("SELECT id FROM companies")
  ).rows[0]!.id;
}, 180000);

afterAll(async () => {
  await database?.stop();
});

afterEach(() => vi.unstubAllEnvs());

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
  session = {
    id: readerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
});

it("IT-CBK-06 session HTTP capture/get preserve native evidence, honest confirmation and current owner visibility", async () => {
  const sourceBody = {
    owner: { kind: "company", companyId },
    title: "Configured runbook",
    content:
      "Restart only the configured component and verify health separately.",
    idempotencyKey: `http_source_${readerId}`,
  };
  const captured = await captureSource(
    jsonRequest("/api/knowledge/sources", sourceBody),
  );
  const witness = (await captured.json()) as KnowledgeWitnessDto;

  expect(captured.status).toBe(201);
  expect(captured.headers.get("cache-control")).toBe("private, no-store");
  assertContract("CBEvidenceWitness", witness);
  expect(witness.attribution).toEqual({
    kind: "user",
    id: readerId,
    runId: null,
    attemptId: null,
  });
  expect(witness.excerpt).toBe(sourceBody.content);
  const replay = await captureSource(
    jsonRequest("/api/knowledge/sources", sourceBody),
  );

  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(witness);
  const principal = { kind: "user" as const, userId: readerId };
  const proposal = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner: { kind: "company", companyId },
    principal,
    idempotencyKey: `http_proposal_${readerId}`,
    draft: {
      title: "Configured maintenance procedure",
      kind: "procedure",
      assertion: sourceBody.content,
      basis: "inferred",
      evidence: [
        {
          relation: "supports",
          reference: {
            kind: "witness",
            id: witness.id,
            version: witness.sourceVersion!,
            sha256: witness.sha256!,
          },
        },
      ],
      missingEvidence: [],
      limitations: ["This procedure is not a health observation."],
    },
  });
  const accepted = await reviewKnowledgeProposal(database.db, {
    proposalId: proposal.id,
    principal,
    expectedRevision: 1,
    decision: "accept",
    reason: "Publish the reviewed runbook",
    idempotencyKey: `http_review_${readerId}`,
  });
  const recordId = accepted.acceptedRecordId!;

  await database.pool.query(
    "UPDATE brain_items SET confidence=0.99 WHERE id=$1",
    [recordId],
  );
  const response = await readRecord(recordId, "?revision=1");
  const body = await response.json();

  expect(response.status).toBe(200);
  assertContract("CBKnowledgeRecord", body);
  expect(body).toMatchObject({
    id: recordId,
    owner: sourceBody.owner,
    revision: 1,
    assertion: sourceBody.content,
    assertionTruncated: false,
    basis: "inferred",
    confirmation: { state: "unconfirmed" },
    freshness: { state: "unknown", observedAt: null, sourceAt: null },
    attribution: { kind: "user", id: readerId },
  });
  expect(body.evidence[0]).toMatchObject({
    relation: "supports",
    witness: {
      id: witness.id,
      sha256: witness.sha256,
      availability: "available",
    },
  });
  expect(body.evidence[0].witness).not.toHaveProperty("excerpt");
  expect((await readRecord(recordId, "?revision=2147483648")).status).toBe(400);
  expect((await readRecord(recordId, "?revision=1&revision=2")).status).toBe(
    400,
  );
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
  const denied = await readRecord(recordId);
  const absent = await readRecord(randomUUID());

  expect(denied.status).toBe(404);
  expect(absent.status).toBe(404);
  expect(await denied.json()).toEqual(await absent.json());
  session = {
    id: readerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
  await database.pool.query(
    "UPDATE company_grants SET revoked_at=now() WHERE company_id=$1 AND principal_id=$2 AND action='knowledge:read'",
    [companyId, readerId],
  );
  expect((await readRecord(recordId)).status).toBe(404);
});

it("IT-CBK-06 native writes reject model attribution and bound streamed JSON independently of content-length", async () => {
  const input = {
    owner: { kind: "company", companyId },
    title: "Untrusted source",
    content: "Source bytes",
    idempotencyKey: `invalid_source_${readerId}`,
  };
  const forged = await captureSource(
    jsonRequest("/api/knowledge/sources", {
      ...input,
      attribution: { kind: "user", id: "forged-author" },
    }),
  );

  expect(forged.status).toBe(400);
  assertContract("CBError", await forged.json());
  expect(
    (
      await database.pool.query(
        "SELECT id FROM brain_source_submissions WHERE principal_key=$1",
        [`user:${readerId}`],
      )
    ).rows,
  ).toEqual([]);
  for (const content of ["invalid\0text", "invalid\ud800text"]) {
    const rejected = await captureSource(
      jsonRequest("/api/knowledge/sources", { ...input, content }),
    );

    expect(rejected.status).toBe(400);
  }
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(262145).fill(32));
    },
    cancel() {
      cancelled = true;
    },
  });
  const requestInit = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: stream,
    duplex: "half" as const,
  };
  const request = new NextRequest(
    "http://localhost/api/knowledge/sources",
    requestInit,
  );
  const oversized = await captureSource(request);

  expect(oversized.status).toBe(413);
  expect(cancelled).toBe(true);
  expect(await oversized.json()).toMatchObject({
    code: "CONFIG",
    details: { reason: "knowledge_body_too_large" },
  });
  const invalidEncoding = new NextRequest(
    "http://localhost/api/knowledge/sources",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: new Uint8Array([255, 254]),
    },
  );

  expect((await captureSource(invalidEncoding)).status).toBe(400);
  session = null;
  expect((await readRecord(randomUUID())).status).toBe(401);
});

it("IT-CBK-06 search applies current source access before keyset limits and binds visible cursors to credential and filters", async () => {
  vi.stubEnv("AUTH_SECRET", "native-knowledge-pagination-test-secret");
  const project = await seedProjectRow(database.db);
  const tag = randomUUID();
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const principal = { kind: "user" as const, userId: readerId };

  for (let index = 0; index < ids.length; index++) {
    await database.pool.query(
      "INSERT INTO brain_items(id,company_id,kind,title,content,content_hash,confidence,source_restrictions,created_at) VALUES($1,$2,'assertion',$3,$4,$5,0.99,$6::jsonb,$7)",
      [
        ids[index],
        companyId,
        `${tag} ${index}`,
        `assertion ${index}`,
        randomUUID(),
        JSON.stringify(
          index === 0 ? [{ kind: "project", projectId: project.id }] : [],
        ),
        `2026-01-0${index + 1}T00:00:00.000000Z`,
      ],
    );
  }
  const input = knowledgeSearchSchema.parse({ q: tag, limit: 1 });
  const firstResponse = await searchRecords(
    new NextRequest(`http://localhost/api/knowledge?q=${tag}&limit=1`),
  );

  expect(firstResponse.status).toBe(200);
  const first = (await firstResponse.json()) as Awaited<
    ReturnType<typeof searchKnowledge>
  >;

  assertContract("CBKnowledgePage", first);
  expect(first.items.map((item) => item.id)).toEqual([ids[3]]);
  expect(first.items[0]).toMatchObject({
    confirmationState: "unconfirmed",
    freshnessState: "unknown",
    assertionPreview: "assertion 3",
  });
  expect(first.nextCursor).not.toBeNull();
  const filtered = await searchKnowledge(database.db, principal, {
    ...input,
    kind: "assertion",
    confirmation: "unconfirmed",
    freshness: "unknown",
    limit: 50,
  });

  expect(filtered.items.map((item) => item.id)).toEqual([
    ids[3],
    ids[2],
    ids[1],
  ]);
  expect(
    (
      await searchKnowledge(database.db, principal, {
        ...input,
        conflict: "unresolved",
      })
    ).items,
  ).toEqual([]);
  for (const query of [
    "limit=1&limit=2",
    "ownerKind=company",
    "limit=1.0",
    "unknown=value",
    "q=%00",
  ]) {
    expect(
      (
        await searchRecords(
          new NextRequest(`http://localhost/api/knowledge?${query}`),
        )
      ).status,
    ).toBe(400);
  }
  expect(
    Buffer.from(first.nextCursor!.split(".")[0], "base64url").toString(),
  ).not.toContain(ids[0]);
  await database.pool.query(
    "UPDATE brain_items SET updated_at=now() WHERE id=$1",
    [ids[1]],
  );
  const second = await searchKnowledge(database.db, principal, {
    ...input,
    cursor: first.nextCursor!,
  });

  expect(second.items.map((item) => item.id)).toEqual([ids[2]]);
  const third = await searchKnowledge(database.db, principal, {
    ...input,
    cursor: second.nextCursor!,
  });

  expect(third.items.map((item) => item.id)).toEqual([ids[1]]);
  expect(third.nextCursor).toBeNull();
  for (const cursor of [
    first.nextCursor!.slice(0, -1) + "!",
    first.nextCursor!,
  ]) {
    await expect(
      searchKnowledge(database.db, principal, {
        ...input,
        q: "different-filter",
        cursor,
      }),
    ).rejects.toMatchObject({ code: "CONFIG" });
  }
  await database.pool.query(
    "UPDATE company_grants SET revoked_at=now(),revision=revision+1 WHERE company_id=$1 AND principal_id=$2 AND action='knowledge:read'",
    [companyId, readerId],
  );
  await expect(
    searchKnowledge(database.db, principal, {
      ...input,
      cursor: first.nextCursor!,
    }),
  ).rejects.toMatchObject({ code: "CONFIG" });
  expect((await searchKnowledge(database.db, principal, input)).items).toEqual(
    [],
  );
  vi.unstubAllEnvs();
});

it("IT-CBE-01 evidence pagination retains captured Unicode bytes, enforces response bounds and pins the exact accepted revision", async () => {
  vi.stubEnv("AUTH_SECRET", "native-knowledge-evidence-test-secret");
  const principal = { kind: "user" as const, userId: readerId };
  const owner = { kind: "company" as const, companyId };
  const captures: KnowledgeWitnessDto[] = [];

  for (let index = 0; index < 18; index++) {
    const captured = await captureKnowledgeSource(database.db, principal, {
      owner,
      title: `Capture ${index}`,
      content: `source-${index} ` + "🧠Ж".repeat(2000),
      idempotencyKey: `${readerId}_evidence_${index}`,
    });

    expect(
      Buffer.byteLength(captured.witness.excerpt!, "utf8"),
    ).toBeLessThanOrEqual(8192);
    expect(captured.witness.excerptTruncated).toBe(true);
    expect(captured.witness.excerpt!.isWellFormed()).toBe(true);
    captures.push(captured.witness);
  }
  const proposal = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${readerId}_many_proofs`,
    draft: {
      title: "Many bounded sources",
      kind: "assertion",
      assertion: "Retain all original supporting captures",
      basis: "inferred",
      evidence: captures.map((witness) => ({
        relation: "supports" as const,
        reference: {
          kind: "witness" as const,
          id: witness.id,
          sha256: witness.sha256!,
          version: witness.sourceVersion!,
        },
      })),
      missingEvidence: [],
      limitations: [],
    },
  });
  const accepted = await reviewKnowledgeProposal(database.db, {
    proposalId: proposal.id,
    principal,
    expectedRevision: 1,
    decision: "accept",
    reason: "Inspect bounded proof",
    idempotencyKey: `${readerId}_accept_proofs`,
  });
  const selector = { recordId: accepted.acceptedRecordId! };
  const firstResponse = await readEvidence(
    new NextRequest(
      `http://localhost/api/knowledge/${selector.recordId}/evidence?limit=50`,
    ),
    { params: Promise.resolve(selector) },
  );

  expect(firstResponse.status).toBe(200);
  const first = (await firstResponse.json()) as Awaited<
    ReturnType<typeof getKnowledgeEvidencePage>
  >;

  assertContract("CBRecordEvidencePage", first);
  expect(first.items.length).toBeGreaterThan(0);
  expect(first.items.length).toBeLessThan(18);
  expect(Buffer.byteLength(JSON.stringify(first), "utf8")).toBeLessThanOrEqual(
    131072,
  );
  expect(first.nextCursor).not.toBeNull();
  const second = await getKnowledgeEvidencePage(
    database.db,
    principal,
    selector,
    { limit: 50, cursor: first.nextCursor! },
  );

  assertContract("CBRecordEvidencePage", second);
  const retained = [...first.items, ...second.items].flatMap((item) =>
    "witness" in item ? [item.witness.id] : [],
  );

  expect(retained.sort()).toEqual(captures.map((witness) => witness.id).sort());
  expect(second.nextCursor).toBeNull();
  await expect(
    getKnowledgeEvidencePage(
      database.db,
      principal,
      { ...selector, revision: 2 },
      { limit: 50, cursor: first.nextCursor! },
    ),
  ).rejects.toMatchObject({ code: "CONFIG" });
  await expect(
    getKnowledgeEvidencePage(database.db, principal, selector, {
      limit: 1,
      cursor: first.nextCursor!,
    }),
  ).rejects.toMatchObject({ code: "CONFIG" });
  vi.unstubAllEnvs();
});

it("IT-CBE-03 accessible conflicts remain discoverable beyond inaccessible edges and the detail display bound", async () => {
  vi.stubEnv("AUTH_SECRET", "native-knowledge-conflict-test-secret");
  const project = await seedProjectRow(database.db);
  const root = randomUUID();
  const tag = randomUUID();
  const principal = { kind: "user" as const, userId: readerId };

  await database.pool.query(
    "INSERT INTO brain_items(id,company_id,kind,title,content,content_hash,confidence) VALUES($1,$2,'assertion','Root claim',$3,$4,0.9)",
    [root, companyId, tag, randomUUID()],
  );
  const records = Array.from({ length: 145 }, (_, index) => ({
    id: `${tag}_${index.toString().padStart(3, "0")}`,
    restrictions:
      index < 65 ? [{ kind: "project", projectId: project.id }] : [],
  }));

  await database.pool.query(
    "INSERT INTO brain_items(id,company_id,kind,title,content,content_hash,confidence,source_restrictions) SELECT x.id,$1,'assertion','Separate conflicting claim',x.id,x.id,0.3,x.restrictions FROM jsonb_to_recordset($2::jsonb) x(id text,restrictions jsonb)",
    [companyId, JSON.stringify(records)],
  );
  await database.pool.query(
    "INSERT INTO brain_edges(id,company_id,from_ref,to_ref,relation,confidence,claim_state,from_revision,to_revision,claim_actor) SELECT x.id,$1,jsonb_build_object('type','item','id',$2::text),jsonb_build_object('type','item','id',x.id),'contradicts',0.3,'declared_conflict',1,1,jsonb_build_object('kind','user','id',$3::text) FROM jsonb_to_recordset($4::jsonb) x(id text)",
    [companyId, root, readerId, JSON.stringify(records)],
  );
  const response = await readRecord(root);
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.conflict).toMatchObject({ state: "limited", incomplete: true });
  expect(body.conflict.accessibleRecordIds).toHaveLength(64);
  expect(
    body.conflict.accessibleRecordIds.every((id: string) =>
      records.slice(65).some((record) => record.id === id),
    ),
  ).toBe(true);
  const firstResponse = await readConflicts(
    new NextRequest(
      `http://localhost/api/knowledge/${root}/conflicts?limit=50`,
    ),
    { params: Promise.resolve({ recordId: root }) },
  );

  expect(firstResponse.status).toBe(200);
  const first = (await firstResponse.json()) as Awaited<
    ReturnType<typeof getKnowledgeConflictsPage>
  >;

  assertContract("CBKnowledgeConflictPage", first);
  const second = await getKnowledgeConflictsPage(
    database.db,
    principal,
    { recordId: root },
    { limit: 50, cursor: first.nextCursor! },
  );

  expect(first.items).toHaveLength(50);
  expect(second.items).toHaveLength(30);
  expect(second.nextCursor).toBeNull();
  expect(
    [...first.items, ...second.items].map((item) => item.reference.id).sort(),
  ).toEqual(
    records
      .slice(65)
      .map((record) => record.id)
      .sort(),
  );
  expect(first.items[0]).toMatchObject({
    classification: "declared_conflict",
    reference: { kind: "knowledge", revision: 1 },
  });
  vi.unstubAllEnvs();
});

it("IT-CBK-06 owner-aware bearer requests use real token verification and audit company operations without a fabricated project", async () => {
  const issued = await issueUserAccessToken(
    {
      ownerUserId: readerId,
      name: "Knowledge facade",
      scopes: normalizeTokenScopes(["knowledge:read", "knowledge:propose"]),
    },
    database.db,
  );
  const headers = {
    Authorization: `Bearer ${issued.secret}`,
    "Content-Type": "application/json",
  };
  const content = "Проверить настроенный компонент 🧠";
  const captured = await extCapture(
    new NextRequest("http://localhost/api/v1/ext/knowledge/sources", {
      method: "POST",
      headers,
      body: JSON.stringify({
        owner: { kind: "company", companyId },
        title: "Authorized company capture",
        content,
        idempotencyKey: `${readerId}_bearer_source`,
      }),
    }),
  );

  expect(captured.status).toBe(201);
  const witness = await captured.json();

  assertContract("CBEvidenceWitness", witness);
  expect(witness).toMatchObject({
    excerpt: content,
    attribution: { kind: "user", id: readerId, runId: null, attemptId: null },
  });
  const tag = randomUUID();
  const recordId = randomUUID();

  await database.pool.query(
    "INSERT INTO brain_items(id,company_id,kind,title,content,content_hash,confidence) VALUES($1,$2,'assertion','Company assertion',$3,$4,0.3)",
    [recordId, companyId, tag, randomUUID()],
  );
  const found = await extSearch(
    new NextRequest(`http://localhost/api/v1/ext/knowledge?q=${tag}`, {
      headers,
    }),
  );

  expect(found.status).toBe(200);
  expect(
    (await found.json()).items.map((item: { id: string }) => item.id),
  ).toEqual([recordId]);
  const detail = await extRecord(
    new NextRequest(`http://localhost/api/v1/ext/knowledge/${recordId}`, {
      headers,
    }),
    { params: Promise.resolve({ recordId }) },
  );

  expect(detail.status).toBe(200);
  assertContract("CBKnowledgeRecord", await detail.json());
  const audits = (
    await database.pool.query(
      "SELECT project_id,result,status_code FROM token_audit_log WHERE token_id=$1 ORDER BY created_at",
      [issued.tokenId],
    )
  ).rows;

  expect(audits).toHaveLength(3);
  expect(
    audits.every((row) => row.project_id === null && row.result === "ok"),
  ).toBe(true);
  const tokenProject = await seedProjectRow(database.db);
  const projectCredential = await issueToken(
    {
      tokenKind: "user",
      ownerUserId: readerId,
      projectId: tokenProject.id,
      name: "Project-limited knowledge",
      scopes: normalizeTokenScopes(["knowledge:read"]),
    },
    database.db,
  );
  const outsideTokenOwner = await extRecord(
    new NextRequest(`http://localhost/api/v1/ext/knowledge/${recordId}`, {
      headers: { Authorization: `Bearer ${projectCredential.secret}` },
    }),
    { params: Promise.resolve({ recordId }) },
  );

  expect(outsideTokenOwner.status).toBe(404);
  const secondCredential = await issueUserAccessToken(
    {
      ownerUserId: readerId,
      name: "Read only",
      scopes: normalizeTokenScopes(["knowledge:read"]),
    },
    database.db,
  );
  const refused = await extCapture(
    new NextRequest("http://localhost/api/v1/ext/knowledge/sources", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secondCredential.secret}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
  );

  expect(refused.status).toBe(403);
  await database.pool.query(
    "UPDATE project_tokens SET revoked_at=now() WHERE id=$1",
    [issued.tokenId],
  );
  expect(
    (
      await extSearch(
        new NextRequest("http://localhost/api/v1/ext/knowledge", { headers }),
      )
    ).status,
  ).toBe(401);
  expect(
    (await extSearch(new NextRequest("http://localhost/api/v1/ext/knowledge")))
      .status,
  ).toBe(401);
});

it("IT-CBX-02 the built MCP publishes nested native schemas and calls the real HTTP and PostgreSQL services", async () => {
  const issued = await issueUserAccessToken(
    {
      ownerUserId: readerId,
      name: "Built MCP qualification",
      scopes: normalizeTokenScopes([
        "knowledge:read",
        "knowledge:propose",
        "knowledge:review",
        "knowledge:confirm",
      ]),
    },
    database.db,
  );

  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,'knowledge:confirm',$2)",
    [companyId, readerId],
  );
  const recordId = randomUUID();
  const query = randomUUID();

  await database.pool.query(
    "INSERT INTO brain_items(id,company_id,kind,title,content,content_hash,confidence) VALUES($1,$2,'assertion','MCP retained record',$3,$4,0.3)",
    [recordId, companyId, query, randomUUID()],
  );
  // Measure this exact reference with the same transaction setup as the HTTP route.
  const queryTiming = await database.db.transaction(async (tx) => {
    const principal = { kind: "token", tokenId: issued.tokenId } as const;

    await lockKnowledgeReadConsumer(tx, principal);
    const identity = await resolveKnowledgePrincipal(
      tx,
      principal,
      "knowledge:read",
    );
    const result = await tx.execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${knowledgeReadPolicyCte(identity, sql`i.id=${recordId}`)} SELECT id FROM knowledge_readable_records LIMIT 10`,
    );

    return z
      .array(
        z.object({ "Execution Time": z.number(), "Planning Time": z.number() }),
      )
      .min(1)
      .parse(result.rows[0]["QUERY PLAN"])[0];
  });

  expect(
    queryTiming["Execution Time"] + queryTiming["Planning Time"],
  ).toBeLessThan(500);
  const received: string[] = [];
  const failures: unknown[] = [];
  const http = createServer((incoming, outgoing) => {
    void (async () => {
      const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];

      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const request = new NextRequest(url, {
        method: incoming.method,
        headers: {
          Authorization: incoming.headers.authorization ?? "",
          "Content-Type":
            incoming.headers["content-type"] ?? "application/json",
        },
        ...(incoming.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
      });

      received.push(`${incoming.method} ${url.pathname}`);
      const segments = url.pathname.split("/");
      const selectedId = segments[5];
      let response: Response;

      if (url.pathname === "/api/v1/ext/knowledge/sources")
        response = await extCapture(request);
      else if (url.pathname === "/api/v1/ext/knowledge")
        response = await extSearch(request);
      else if (url.pathname === "/api/v1/ext/knowledge/proposals")
        response =
          incoming.method === "POST"
            ? await extPropose(request)
            : await extProposals(request);
      else if (selectedId === "proposals") {
        const params = { params: Promise.resolve({ proposalId: segments[6] }) };

        response =
          segments[7] === "decision"
            ? await extDecide(request, params)
            : await extProposal(request, params);
      } else if (selectedId === "witnesses")
        response = await extWitness(request, {
          params: Promise.resolve({ witnessId: segments[6] }),
        });
      else {
        const params = { params: Promise.resolve({ recordId: selectedId }) };

        if (segments[6] === "evidence")
          response = await extEvidence(request, params);
        else if (segments[6] === "conflicts")
          response = await extConflicts(request, params);
        else if (segments[6] === "confirmations") {
          response = await extConfirm(request, params);
          if (response.ok)
            await database.pool.query(
              "UPDATE company_grants SET revoked_at=now(),revision=revision+1 WHERE company_id=$1 AND principal_id=$2 AND action='knowledge:confirm' AND revoked_at IS NULL",
              [companyId, readerId],
            );
          else
            await database.pool.query(
              "UPDATE company_grants SET revoked_at=now(),revision=revision+1 WHERE company_id=$1 AND principal_id=$2 AND action='knowledge:read' AND revoked_at IS NULL",
              [companyId, readerId],
            );
        } else response = await extRecord(request, params);
      }

      outgoing.writeHead(
        response.status,
        Object.fromEntries(response.headers.entries()),
      );
      outgoing.end(await response.text());
    })().catch((error: unknown) => {
      failures.push(error);
      outgoing.writeHead(500);
      outgoing.end("Qualification route failed");
    });
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();

  if (address === null || typeof address === "string")
    throw new Error("Native MCP qualification requires an owned TCP listener");
  const directory = await mkdtemp(path.join(tmpdir(), "maister-native-mcp-"));
  const invocation =
    invocationFromEnvironment() ?? (await createInvocation(directory));
  const child = spawn(
    process.execPath,
    ["test/fixtures/knowledge-client.mjs"],
    {
      cwd: path.resolve("../mcp"),
      detached: true,
      env: {
        ...process.env,
        ...(await fixtureProcessEnvironment(invocation)),
        NODE_ENV: "production",
        LOG_LEVEL: "silent",
        MAISTER_API_BASE_URL: `http://127.0.0.1:${address.port}`,
        MAISTER_ACCESS_TOKEN: issued.secret,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const closed = once(child, "close");
  let output = "";
  let diagnostics = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    diagnostics = (diagnostics + chunk).slice(-8192);
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(
      () =>
        reject(
          new Error(
            "Built native MCP qualification exceeded its process deadline",
          ),
        ),
      20000,
    );
  });

  try {
    await registerSpawnedProcess(
      invocation,
      {
        role: "fixture",
        caseName: "IT-CBX-02 built native MCP",
        rootRole: "test-support",
        root: null,
        bootId: invocation.id,
        logFile: null,
      },
      child,
    );
    const content = "Проверить здоровье компонента 🧠";

    child.stdin.end(
      JSON.stringify({
        companyId,
        recordId,
        query,
        content,
        key: `${readerId}_built_wire`,
      }),
    );
    const [code] = await Promise.race([closed, timedOut]);

    expect(code, diagnostics).toBe(0);
    const result = JSON.parse(output) as {
      workflow: Record<
        string,
        { isError?: boolean; content: { text: string }[] }
      >;
      tools: { name: string; inputSchema: unknown }[];
      capture: { isError?: boolean; content: { text: string }[] };
      record: { isError?: boolean; content: { text: string }[] };
      search: { isError?: boolean; content: { text: string }[] };
      evidence: { isError?: boolean; content: { text: string }[] };
      conflicts: { isError?: boolean; content: { text: string }[] };
      malformed: { isError?: boolean; content: { text: string }[] }[];
    };

    expect(result.tools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(knowledgeToolSchemas)
        .filter(
          (name) =>
            !new Set<string>([
              ...PERSONAL_KNOWLEDGE_TOOLS,
              ...PERSONAL_MEMORY_TOOLS,
            ]).has(name),
        )
        .sort(),
    );
    for (const tool of result.tools)
      expect(tool.inputSchema).toEqual(
        knowledgeToolSchemas[tool.name as keyof typeof knowledgeToolSchemas],
      );
    expect(result.capture.isError).not.toBe(true);
    expect(JSON.parse(result.capture.content[0].text)).toMatchObject({
      excerpt: content,
      attribution: { kind: "user", id: readerId },
    });
    expect(JSON.parse(result.record.content[0].text)).toMatchObject({
      id: recordId,
      basis: "unknown",
      confirmation: { state: "unconfirmed" },
    });
    expect(
      JSON.parse(result.search.content[0].text).items.map(
        (item: { id: string }) => item.id,
      ),
    ).toEqual([recordId]);
    expect(JSON.parse(result.evidence.content[0].text)).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(JSON.parse(result.conflicts.content[0].text)).toEqual({
      items: [],
      nextCursor: null,
    });
    const workflow = Object.fromEntries(
      Object.entries(result.workflow).map(([name, response]) => [
        name,
        JSON.parse(response.content[0].text),
      ]),
    );

    for (const [name, response] of Object.entries(result.workflow)) {
      if (!["revokedReplay", "revokedRecord", "revokedWitness"].includes(name))
        expect(response.isError, JSON.stringify({ name, response })).not.toBe(
          true,
        );
    }
    assertContract("CBEvidenceWitness", workflow.witness);
    assertContract("CBKnowledgeProposal", workflow.pending);
    assertContract("CBKnowledgeProposalPage", workflow.queue);
    assertContract("CBKnowledgeProposal", workflow.published);
    expect(workflow.pending).toMatchObject({
      status: "pending",
      attribution: { kind: "user", id: readerId },
    });
    expect(
      workflow.queue.items.map((item: { id: string }) => item.id),
    ).toContain(workflow.pending.id);
    expect(workflow.accepted).toMatchObject({
      status: "accepted",
      revision: 2,
      duplicate: false,
    });
    expect(workflow.replayed).toMatchObject({
      id: workflow.pending.id,
      duplicate: true,
    });
    expect(workflow.unconfirmed).toMatchObject({
      confirmation: { state: "unconfirmed" },
    });
    expect(workflow.confirmation).toMatchObject({ status: "confirmed" });
    expect(workflow.confirmed).toMatchObject({
      confirmation: { state: "confirmed", witnessIds: [workflow.witness.id] },
    });
    expect(result.workflow.revokedReplay.isError).toBe(true);
    expect(workflow.revokedReplay).toMatchObject({ code: "UNAUTHORIZED" });
    for (const name of ["revokedRecord", "revokedWitness"]) {
      expect(result.workflow[name].isError).toBe(true);
      expect(workflow[name]).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "knowledge_reference_unavailable" },
      });
    }
    assertContract("CBKnowledgePage", workflow.revokedSearch);
    expect(workflow.revokedSearch).toEqual({
      items: [],
      nextCursor: null,
      retrievalMode: "lexical-only",
    });
    expect(result.malformed).toHaveLength(8);
    for (const [index, invalid] of result.malformed.entries()) {
      expect(invalid.isError).toBe(true);
      expect(
        JSON.parse(invalid.content[0].text),
        `Malformed MCP case ${index}`,
      ).toMatchObject({
        code: "CONFIG",
        details: { reason: "knowledge_tool_input_invalid" },
      });
    }
    expect(received).toHaveLength(19);
    expect(failures).toEqual([]);
  } finally {
    clearTimeout(deadline);
    if (child.pid !== undefined)
      await signalInvocationGroup(invocation, child.pid, "SIGKILL");
    await closed;
    if (child.pid !== undefined)
      await assertInvocationGroupEmpty(invocation, child.pid);
    await new Promise<void>((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);

it("IT-CBE-06 run-bound native reads bind current grants to the immutable role/package identity and retain disclosure restrictions (IT-KW-04)", async () => {
  const project = await seedProjectRow(database.db);
  const installationId = randomUUID();
  const packageName = `native-${installationId}`;
  const agentId = `${packageName}:researcher`;
  const otherAgentId = `${packageName}:other`;

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'github.com/fixture/native',$2,'v1.0.0','pinned-revision','{}','digest','/tmp/native-role-policy','Installed','trusted')",
    [installationId, packageName],
  );
  await database.pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
    [randomUUID(), project.id, installationId, packageName],
  );
  for (const role of [agentId, otherAgentId]) {
    await database.pool.query(
      "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path) VALUES($1,$2,'v1.0.0','git','Researcher','Native policy fixture','none','session','[\"manual\"]','read_only','/tmp/native-role-policy/maister-agents/researcher.md')",
      [role, packageName],
    );
    await database.pool.query(
      "INSERT INTO agent_project_links(id,project_id,agent_id,enabled,can_read_brain) VALUES($1,$2,$3,true,true)",
      [randomUUID(), project.id, role],
    );
    await database.pool.query(
      "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'agent',$2,'knowledge:read',$3)",
      [companyId, role, readerId],
    );
  }
  const runId = await seedRun(database.db, {
    projectId: project.id,
    status: "Running",
  });
  const snapshot = {
    version: 1,
    agentId,
    displayName: "Researcher",
    definitionSha256: "a".repeat(64),
    packageInstallId: installationId,
    packageName,
    packageVersion: "v1.0.0",
    packageRevision: "pinned-revision",
  };

  await database.pool.query(
    "UPDATE runs SET run_kind='agent',agent_id=$2,source_agent_id=$2,launched_at=now(),activity_sort_at=now(),activity_timestamp_provenance='launch',agent_activity_snapshot=$3::jsonb,knowledge_access=$4::jsonb WHERE id=$1",
    [
      runId,
      agentId,
      JSON.stringify(snapshot),
      JSON.stringify({
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [],
      }),
    ],
  );
  const token = await issueAgentRunToken({
    agentId,
    projectId: project.id,
    runId,
    db: database.db,
  });
  const recordId = randomUUID();

  await database.pool.query(
    "INSERT INTO brain_items(id,company_id,kind,title,content,content_hash,confidence) VALUES($1,$2,'assertion','Granted company claim','Company-owned source content',$3,0.3)",
    [recordId, companyId, randomUUID()],
  );
  const read = (): Promise<Response> =>
    extRecord(
      new NextRequest(`http://localhost/api/v1/ext/knowledge/${recordId}`, {
        headers: { Authorization: `Bearer ${token.secret}` },
      }),
      { params: Promise.resolve({ recordId }) },
    );

  const search = await extSearch(
    new NextRequest(
      "http://localhost/api/v1/ext/knowledge?q=Granted%20company%20claim",
      { headers: { Authorization: `Bearer ${token.secret}` } },
    ),
  );

  expect(search.status, await search.clone().text()).toBe(200);
  expect(await search.json()).toMatchObject({
    items: [
      expect.objectContaining({ id: recordId, revision: 1, position: 1 }),
    ],
  });
  expect((await read()).status).toBe(200);
  const visited = (
    await database.pool.query(
      `SELECT operation,"references" FROM knowledge_navigation_receipts
     WHERE run_id=$1 ORDER BY ordinal`,
      [runId],
    )
  ).rows;

  expect(visited).toEqual([
    {
      operation: "search",
      references: [
        expect.objectContaining({ id: recordId, revision: 1, position: 1 }),
      ],
    },
    {
      operation: "get",
      references: [expect.objectContaining({ id: recordId, revision: 1 })],
    },
  ]);
  const capture = (
    await database.pool.query("SELECT knowledge_access FROM runs WHERE id=$1", [
      runId,
    ])
  ).rows[0].knowledge_access;

  expect(capture).toMatchObject({
    state: "complete",
    generation: 2,
    restrictions: expect.arrayContaining([
      { kind: "record", recordId },
      { kind: "company", companyId },
    ]),
  });
  const projectFindingId = randomUUID();

  await database.pool.query(
    "INSERT INTO brain_items(id,project_id,kind,title,content,content_hash,confidence) VALUES($1,$2,'observation','Project-restricted diagnostic','A private diagnostic detail',$3,0.3)",
    [projectFindingId, project.id, randomUUID()],
  );
  const projectRead = await extRecord(
    new NextRequest(
      `http://localhost/api/v1/ext/knowledge/${projectFindingId}`,
      { headers: { Authorization: `Bearer ${token.secret}` } },
    ),
    { params: Promise.resolve({ recordId: projectFindingId }) },
  );

  expect(projectRead.status).toBe(200);
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'agent',$2,'knowledge:propose',$3)",
    [companyId, agentId, readerId],
  );
  const proposed = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner: { kind: "company", companyId },
    principal: { kind: "token", tokenId: token.tokenId },
    idempotencyKey: `${runId}_without_citations`,
    draft: {
      title: "Derived diagnostic without quoted citations",
      kind: "observation",
      assertion: "A conclusion made after private project reads",
      basis: "inferred",
      evidence: [],
      missingEvidence: [
        {
          state: "absent",
          reason: "The submitted finding supplies no explicit source citation.",
        },
      ],
      limitations: [],
    },
  });
  const inherited = (
    await database.pool.query(
      "SELECT source_restrictions,knowledge_attribution FROM brain_proposals WHERE id=$1",
      [proposed.id],
    )
  ).rows[0];

  expect(inherited.source_restrictions).toEqual(
    expect.arrayContaining([
      { kind: "project", projectId: project.id },
      { kind: "record", recordId: projectFindingId },
    ]),
  );
  expect(inherited.knowledge_attribution).toMatchObject({
    kind: "agent",
    id: agentId,
    runId,
  });
  await expect(
    reviewKnowledgeProposal(database.db, {
      proposalId: proposed.id,
      principal: { kind: "user", userId: readerId },
      expectedRevision: 1,
      decision: "accept",
      reason: "Cannot widen private diagnostic visibility",
      idempotencyKey: `${runId}_withheld_review`,
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'owner')",
    [randomUUID(), project.id, readerId],
  );
  const publication = await reviewKnowledgeProposal(database.db, {
    proposalId: proposed.id,
    principal: { kind: "user", userId: readerId },
    expectedRevision: 1,
    decision: "accept",
    reason: "Publish with the retained private-source restrictions",
    idempotencyKey: `${runId}_authorized_review`,
  });

  expect(
    (
      await database.pool.query(
        "SELECT source_restrictions FROM brain_items WHERE id=$1",
        [publication.acceptedRecordId],
      )
    ).rows[0].source_restrictions,
  ).toEqual(inherited.source_restrictions);
  await database.pool.query(
    "UPDATE agent_project_links SET can_write_brain=true WHERE project_id=$1 AND agent_id=$2",
    [project.id, agentId],
  );
  const corrected = await extPropose(
    new NextRequest("http://localhost/api/v1/ext/knowledge/proposals", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        idempotencyKey: `${runId}_correct_project_note`,
        content: {
          change: "correct",
          recordId: projectFindingId,
          expectedRevision: 1,
          title: "Project-restricted diagnostic",
          kind: "observation",
          assertion:
            "Use the inspection receipt to establish diagnostic status.",
          basis: "inferred",
          evidence: [],
          missingEvidence: [
            {
              state: "unknown",
              reason: "The diagnostic has no retained result witness.",
            },
          ],
          limitations: [],
        },
      }),
    }),
  );

  expect(corrected.status, await corrected.clone().text()).toBe(201);
  const correctionId = ((await corrected.json()) as { id: string }).id;
  const reviewed = await reviewKnowledgeProposal(database.db, {
    proposalId: correctionId,
    principal: { kind: "user", userId: readerId },
    expectedRevision: 1,
    decision: "accept",
    reason: "Review the correction against the diagnostic context",
    idempotencyKey: `${runId}_review_correction`,
  });

  expect(reviewed).toMatchObject({
    acceptedRecordId: projectFindingId,
    acceptedRecordRevision: 2,
  });
  const followupId = await seedRun(database.db, {
    projectId: project.id,
    status: "Running",
  });

  await database.pool.query(
    `UPDATE runs SET run_kind='agent',agent_id=$2,source_agent_id=$2,
      launched_at=now(),activity_sort_at=now(),activity_timestamp_provenance='launch',
      agent_activity_snapshot=$3::jsonb,knowledge_access=$4::jsonb WHERE id=$1`,
    [
      followupId,
      agentId,
      JSON.stringify(snapshot),
      JSON.stringify({
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [],
      }),
    ],
  );
  const nextToken = await issueAgentRunToken({
    agentId,
    projectId: project.id,
    runId: followupId,
    db: database.db,
  });
  const headers = { Authorization: `Bearer ${nextToken.secret}` };
  const rediscovered = await extSearch(
    new NextRequest(
      "http://localhost/api/v1/ext/knowledge?q=diagnostic%20status",
      { headers },
    ),
  );

  expect(rediscovered.status, await rediscovered.clone().text()).toBe(200);
  const hits = (
    (await rediscovered.json()) as { items: { id: string; revision: number }[] }
  ).items;
  const current = hits.find(({ id }) => id === projectFindingId);

  expect(current?.revision).toBe(2);
  const exact = await extRecord(
    new NextRequest(
      `http://localhost/api/v1/ext/knowledge/${current!.id}?revision=${current!.revision}`,
      { headers },
    ),
    { params: Promise.resolve({ recordId: current!.id }) },
  );

  expect(exact.status).toBe(200);
  expect(await exact.json()).toMatchObject({
    id: projectFindingId,
    revision: 2,
    assertion: "Use the inspection receipt to establish diagnostic status.",
  });

  await expect(
    database.pool.query("UPDATE project_tokens SET agent_id=$2 WHERE id=$1", [
      token.tokenId,
      otherAgentId,
    ]),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "project_tokens_run_origin_immutable",
  });
  expect((await read()).status).toBe(200);
  await database.pool.query(
    "UPDATE package_installs SET trust_status='untrusted' WHERE id=$1",
    [installationId],
  );
  expect((await read()).status).toBe(403);
  await database.pool.query("DELETE FROM projects WHERE id=$1", [project.id]);
  expect(
    (
      await database.pool.query("SELECT id FROM brain_items WHERE id=$1", [
        publication.acceptedRecordId,
      ])
    ).rows,
  ).toEqual([{ id: publication.acceptedRecordId }]);
  expect(
    (
      await database.pool.query(
        "SELECT run_id,knowledge_attribution FROM brain_proposals WHERE id=$1",
        [proposed.id],
      )
    ).rows[0],
  ).toMatchObject({
    run_id: null,
    knowledge_attribution: { kind: "agent", id: agentId, runId },
  });
});

it("IT-CBE-01 record references pin exact evidence, reuse one capture and retain declared opposition across corrections", async () => {
  vi.stubEnv("AUTH_SECRET", "native-record-proposal-cursor-test-secret");
  const principal = { kind: "user" as const, userId: readerId };
  const owner = { kind: "company" as const, companyId };
  const draft = {
    title: "Referenced assertion",
    kind: "assertion" as const,
    assertion: `Configured component ${readerId} requires a separate health check`,
    basis: "inferred" as const,
    evidence: [],
    missingEvidence: [
      { state: "absent" as const, reason: "No live stand observation" },
    ],
    limitations: [],
  };

  async function publish(
    input: CreateKnowledgeProposalInput,
  ): Promise<KnowledgeProposalReceipt> {
    const proposal = await createBrainProposal(database.db, input);

    return reviewKnowledgeProposal(database.db, {
      proposalId: proposal.id,
      principal,
      expectedRevision: 1,
      decision: "accept",
      reason: "Publish reviewed evidence relationship",
      idempotencyKey: `${proposal.id}_review`,
    });
  }
  const original = await publish({
    owner,
    principal,
    kind: "knowledge_add",
    draft,
    idempotencyKey: `${readerId}_original`,
  });
  const reference = {
    kind: "knowledge" as const,
    id: original.acceptedRecordId!,
    revision: 1,
    version: "1",
    sha256: sha256(draft.assertion),
  };
  const derivedInput = {
    owner,
    principal,
    kind: "knowledge_add" as const,
    draft: {
      ...draft,
      title: "Derived assertion",
      assertion: `Derived ${readerId}`,
      evidence: [{ relation: "derived_from" as const, reference }],
    },
    idempotencyKey: `${readerId}_derived`,
  };

  for (const invalid of [
    { ...reference, revision: undefined },
    { ...reference, revision: 999 },
    { ...reference, version: "2" },
    { ...reference, sha256: "f".repeat(64) },
  ]) {
    await expect(
      createBrainProposal(database.db, {
        ...derivedInput,
        idempotencyKey: randomUUID(),
        draft: {
          ...derivedInput.draft,
          evidence: [{ relation: "derived_from", reference: invalid }],
        },
      }),
    ).rejects.toMatchObject({
      code:
        invalid.revision === undefined
          ? "CONFIG"
          : invalid.revision === 999
            ? "PRECONDITION"
            : "CONFLICT",
    });
  }
  const proposals = await Promise.all(
    [0, 1].map((index) =>
      createBrainProposal(database.db, {
        ...derivedInput,
        idempotencyKey: `${readerId}_copy_${index}`,
      }),
    ),
  );

  expect(proposals[0]!.id).toBe(proposals[1]!.id);
  const capturesBefore = await database.pool.query(
    "SELECT count(*)::int AS n FROM brain_evidence_witnesses",
  );
  const pending = await getProposal(
    new NextRequest(
      `http://localhost/api/knowledge/proposals/${proposals[0]!.id}`,
    ),
    {
      params: Promise.resolve({ proposalId: proposals[0]!.id }),
    },
  );

  expect(pending.status).toBe(200);
  assertContract("CBKnowledgeProposal", await pending.json());
  const page = await listKnowledgeProposals(database.db, principal, {
    owner,
    status: "pending",
    limit: 50,
  });

  expect(page.items.some((item) => item.id === proposals[0]!.id)).toBe(true);
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS n FROM brain_evidence_witnesses",
      )
    ).rows,
  ).toEqual(capturesBefore.rows);

  const derived = await publish(derivedInput);
  const proof = await getKnowledgeEvidencePage(
    database.db,
    principal,
    { recordId: derived.acceptedRecordId!, revision: 1 },
    { limit: 10 },
  );
  const item = proof.items[0]!;

  expect(proof.items).toHaveLength(1);
  if (!("witness" in item)) throw new Error("Expected exact record witness");
  expect(item.witness).toMatchObject({
    sourceVersion: "1",
    sha256: reference.sha256,
    excerpt: draft.assertion,
    availability: "available",
    independenceGroupId: null,
    observedAt: null,
    sourceAt: null,
    attribution: { kind: "user", id: readerId },
  });
  const otherId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [otherId, `${otherId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) SELECT $1,'user',$2,action,$3 FROM unnest(ARRAY['knowledge:read','knowledge:propose']) action",
    [companyId, otherId, readerId],
  );
  const opposingInput: CreateKnowledgeProposalInput = {
    ...derivedInput,
    principal: { kind: "user", userId: otherId },
    idempotencyKey: `${readerId}_opposite`,
    draft: {
      ...draft,
      title: "Opposing assertion",
      assertion: `Opposing ${readerId}`,
      evidence: [
        { relation: "contradicts", reference },
        {
          relation: "contradicts",
          reference: { kind: "knowledge", id: reference.id, revision: 1 },
        },
      ],
    },
  };
  const opposingWitness = await publish({
    ...opposingInput,
    idempotencyKey: `${readerId}_opposite_witness`,
    draft: {
      ...opposingInput.draft,
      evidence: [
        {
          relation: "contradicts",
          reference: { kind: "witness", id: item.witness.id },
        },
      ],
    },
  });
  const opposite = await publish(opposingInput);

  expect(opposite.acceptedRecordId).toBe(opposingWitness.acceptedRecordId);
  const originalBody = await (await readRecord(reference.id)).json();

  expect(originalBody.conflict).toMatchObject({
    state: "unresolved",
    accessibleRecordIds: [opposite.acceptedRecordId],
  });
  expect(originalBody.confirmation.state).toBe("unconfirmed");
  expect(
    (
      await database.pool.query(
        "SELECT w.id FROM brain_evidence_witnesses w JOIN brain_evidence_observations o ON o.id=w.observation_id WHERE w.capture_locator->>'recordId'=$1",
        [reference.id],
      )
    ).rows,
  ).toEqual([{ id: item.witness.id }]);
  await publish({
    owner,
    principal,
    kind: "knowledge_correct",
    targetRecordId: reference.id,
    expectedRecordRevision: 1,
    idempotencyKey: `${readerId}_correct`,
    draft: { ...draft, assertion: `Corrected ${readerId}` },
  });
  const recordRevisions = {
    params: Promise.resolve({ recordId: reference.id }),
  };
  const revisionUrl = `http://localhost/api/knowledge/${reference.id}/revisions?limit=1`;
  const browserPage = await browserRevisions(
    new Request(revisionUrl),
    recordRevisions,
  );
  const latest = await browserPage.json();

  expect(browserPage.status).toBe(200);
  expect(latest).toMatchObject({
    items: [{ recordId: reference.id, revision: 2 }],
    nextCursor: expect.any(String),
  });
  const continuation = new URL(revisionUrl);

  continuation.searchParams.set("cursor", latest.nextCursor);
  expect(
    await (
      await browserRevisions(new Request(continuation), recordRevisions)
    ).json(),
  ).toMatchObject({
    items: [{ recordId: reference.id, revision: 1 }],
    nextCursor: null,
  });
  const token = await issueUserAccessToken(
    {
      ownerUserId: readerId,
      name: "Personal record revision history",
      scopes: ["knowledge:read"],
    },
    database.db,
  );
  const personalPage = await personalRevisions(
    new Request(revisionUrl, {
      headers: { authorization: `Bearer ${token.secret}` },
    }),
    recordRevisions,
  );

  expect(personalPage.status).toBe(200);
  expect((await personalPage.json()).items).toEqual(latest.items);
  const personalHistory = (recordId: string) =>
    personalRevisions(
      new Request(
        `http://localhost/api/v1/ext/knowledge/${recordId}/revisions`,
        {
          headers: { authorization: `Bearer ${token.secret}` },
        },
      ),
      { params: Promise.resolve({ recordId }) },
    );
  const missingHistory = await personalHistory("missing-review-record");

  expect(missingHistory.status).toBe(404);
  const retained = await getKnowledgeEvidencePage(
    database.db,
    principal,
    { recordId: derived.acceptedRecordId!, revision: 1 },
    { limit: 10 },
  );

  expect(retained.items[0]).toMatchObject({
    witness: {
      id: item.witness.id,
      excerpt: draft.assertion,
      availability: "stale",
      sha256: reference.sha256,
    },
  });
  const historicalConflicts = await getKnowledgeConflictsPage(
    database.db,
    principal,
    { recordId: reference.id, revision: 1 },
    { limit: 10 },
  );

  expect(historicalConflicts.items).toMatchObject([
    {
      classification: "declared_conflict",
      reference: { id: opposite.acceptedRecordId, revision: 1 },
    },
  ]);
  await database.pool.query(
    "UPDATE brain_items SET visibility='restricted' WHERE id=$1",
    [reference.id],
  );
  const concealedHistory = await personalHistory(reference.id);

  expect(concealedHistory.status).toBe(404);
  expect(await concealedHistory.json()).toEqual(await missingHistory.json());
  const hiddenProposal = await getProposal(
    new NextRequest(
      `http://localhost/api/knowledge/proposals/${proposals[0]!.id}`,
    ),
    {
      params: Promise.resolve({ proposalId: proposals[0]!.id }),
    },
  );

  expect(hiddenProposal.status).toBe(404);
  const visible = await listKnowledgeProposals(database.db, principal, {
    owner,
    limit: 50,
  });

  expect(visible.items.map((item) => item.id)).not.toContain(proposals[0]!.id);
  expect((await readRecord(derived.acceptedRecordId!)).status).toBe(404);
  await expect(
    createBrainProposal(database.db, {
      ...derivedInput,
      idempotencyKey: randomUUID(),
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });
  vi.unstubAllEnvs();
});

it("IT-CBE-06 cross-owner record evidence inherits current source access and never obstructs source-project deletion", async () => {
  const project = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query("UPDATE users SET role='admin' WHERE id=$1", [
    readerId,
  ]);
  const principal = { kind: "user" as const, userId: readerId };
  const captured = await captureKnowledgeSource(database.db, principal, {
    owner: { kind: "project", projectId: project.id },
    title: "Project-restricted source",
    content: "Configured source observation remains restricted to its project",
    idempotencyKey: `${readerId}_project_capture`,
  });
  const sourceProposal = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner: { kind: "project", projectId: project.id },
    principal,
    idempotencyKey: `${readerId}_source_record`,
    draft: {
      title: "Source project record",
      kind: "observation",
      assertion: `Source ${readerId}`,
      basis: "observed",
      evidence: [
        {
          relation: "supports",
          reference: { kind: "witness", id: captured.witness.id },
        },
      ],
      missingEvidence: [],
      limitations: [],
    },
  });
  const sourceRecord = await reviewKnowledgeProposal(database.db, {
    proposalId: sourceProposal.id,
    principal,
    expectedRevision: 1,
    decision: "accept",
    reason: "Publish original project evidence",
    idempotencyKey: `${readerId}_source_review`,
  });
  const proposal = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner: { kind: "company", companyId },
    principal,
    idempotencyKey: `${readerId}_derived_company`,
    draft: {
      title: "Company-owned derived observation",
      kind: "observation",
      assertion: "A finding derived from project evidence",
      basis: "inferred",
      evidence: [
        {
          relation: "supports",
          reference: {
            kind: "knowledge",
            id: sourceRecord.acceptedRecordId!,
            revision: 1,
          },
        },
      ],
      missingEvidence: [],
      limitations: [],
    },
  });
  const decision = {
    proposalId: proposal.id,
    principal,
    expectedRevision: 1,
    decision: "accept" as const,
    reason: "Publish with inherited source policy",
    idempotencyKey: `${readerId}_publish_derived`,
  };

  await database.pool.query("UPDATE users SET role='member' WHERE id=$1", [
    readerId,
  ]);
  await expect(
    reviewKnowledgeProposal(database.db, decision),
  ).rejects.toMatchObject({ code: "PRECONDITION" });
  await database.pool.query("UPDATE users SET role='admin' WHERE id=$1", [
    readerId,
  ]);
  const accepted = await reviewKnowledgeProposal(database.db, decision);
  const recordId = accepted.acceptedRecordId!;

  expect((await readRecord(recordId)).status).toBe(200);
  const metadata = (
    await database.pool.query(
      "SELECT i.source_restrictions AS current,r.source_restrictions AS retained FROM brain_items i JOIN brain_record_revisions r ON r.record_id=i.id AND r.revision=i.current_revision WHERE i.id=$1",
      [recordId],
    )
  ).rows[0];

  expect(metadata.current).toEqual(
    expect.arrayContaining([{ kind: "project", projectId: project.id }]),
  );
  expect(metadata.retained).toEqual(metadata.current);
  await database.pool.query("UPDATE users SET role='member' WHERE id=$1", [
    readerId,
  ]);
  expect((await readRecord(recordId)).status).toBe(404);
  expect(
    (
      await searchKnowledge(
        database.db,
        principal,
        knowledgeSearchSchema.parse({ q: "Company-owned derived observation" }),
      )
    ).items,
  ).toEqual([]);
  await database.pool.query("DELETE FROM projects WHERE id=$1", [project.id]);
  expect(
    (
      await database.pool.query("SELECT id FROM brain_items WHERE id=$1", [
        recordId,
      ])
    ).rows,
  ).toEqual([{ id: recordId }]);
  expect(
    (
      await database.pool.query("SELECT id FROM brain_proposals WHERE id=$1", [
        proposal.id,
      ])
    ).rows,
  ).toEqual([{ id: proposal.id }]);
  expect((await readRecord(recordId)).status).toBe(404);
});

it("IT-CBK-03 stale source support cannot establish a new factual confirmation", async () => {
  const principal = { kind: "user" as const, userId: readerId };
  const owner = { kind: "company" as const, companyId };

  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,'knowledge:confirm',$2)",
    [companyId, readerId],
  );
  const sourceId = randomUUID();
  const observationId = randomUUID();
  const witnessId = randomUUID();
  const content =
    "The retained configured runbook version permits a bounded restart.";
  const hash = sha256(content);
  const attribution = {
    kind: "user",
    id: readerId,
    runId: null,
    attemptId: null,
  };

  await database.pool.query(
    "INSERT INTO brain_sources(id,company_id,kind,path,title,submitted_content,source_hash,chunker_id,chunker_version) VALUES($1,$2,'text',$3,'Retained legacy runbook',$4,$5,'legacy_submission','1')",
    [sourceId, companyId, `submitted:${sourceId}`, content, hash],
  );
  await database.pool.query(
    "INSERT INTO brain_evidence_observations(id,company_id,source_id,source_version,content_sha256,attribution) VALUES($1,$2,$3,$4,$5,$6::jsonb)",
    [
      observationId,
      companyId,
      sourceId,
      `sha256:${hash}`,
      hash,
      JSON.stringify(attribution),
    ],
  );
  await database.pool.query(
    "INSERT INTO brain_evidence_witnesses(id,observation_id,source_version,content_sha256,selector,restrictions,capture_locator) VALUES($1,$2,$3,$4,'retained:text',$5::jsonb,$6::jsonb)",
    [
      witnessId,
      observationId,
      `sha256:${hash}`,
      hash,
      JSON.stringify([owner]),
      JSON.stringify({ kind: "inline", content }),
    ],
  );
  const proposed = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${readerId}_source_version`,
    draft: {
      title: "Version-supported runbook claim",
      assertion: content,
      kind: "procedure",
      basis: "inferred",
      evidence: [
        {
          relation: "supports",
          reference: {
            kind: "witness",
            id: witnessId,
            version: `sha256:${hash}`,
            sha256: hash,
          },
        },
      ],
      missingEvidence: [],
      limitations: [],
    },
  });
  const published = await reviewKnowledgeProposal(database.db, {
    proposalId: proposed.id,
    principal,
    expectedRevision: 1,
    decision: "accept",
    reason: "Publish the version-bound assertion",
    idempotencyKey: `${readerId}_source_accept`,
  });
  const confirmation = {
    recordId: published.acceptedRecordId!,
    principal,
    expectedRevision: 1,
    witnessIds: [witnessId],
    reason: "Confirm against the current retained source version",
    idempotencyKey: `${readerId}_confirm_current`,
    decision: "confirm" as const,
  };

  expect(await confirmKnowledgeRecord(database.db, confirmation)).toMatchObject(
    { status: "confirmed", duplicate: false },
  );
  await confirmKnowledgeRecord(database.db, {
    ...confirmation,
    decision: "revoke",
    witnessIds: [],
    reason: "Reassess source currency",
    idempotencyKey: `${readerId}_revoke_current`,
  });
  await database.pool.query(
    "UPDATE brain_sources SET source_hash=$2 WHERE id=$1",
    [sourceId, sha256("A newer source version")],
  );
  await expect(
    confirmKnowledgeRecord(database.db, {
      ...confirmation,
      idempotencyKey: `${readerId}_confirm_stale`,
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_evidence_unavailable" },
  });
  expect((await readRecord(published.acceptedRecordId!)).status).toBe(200);
});

it("IT-CBK-03 native HTTP publication and evidence-bound confirmation are separate current-authority decisions", async () => {
  const owner = { kind: "company", companyId };
  const captured = await captureSource(
    jsonRequest("/api/knowledge/sources", {
      owner,
      title: "HTTP review proof",
      content: "Inspect the configured service and verify independent health.",
      idempotencyKey: `${readerId}_http_review_source`,
    }),
  );
  const witness = (await captured.json()) as KnowledgeWitnessDto;
  const body = {
    idempotencyKey: `${readerId}_http_propose`,
    content: {
      change: "add",
      owner,
      title: "HTTP published procedure",
      kind: "procedure",
      assertion: "Follow the configured health check",
      basis: "inferred",
      evidence: [
        {
          relation: "supports",
          reference: {
            kind: "witness",
            id: witness.id,
            version: witness.sourceVersion,
            sha256: witness.sha256,
          },
        },
      ],
      missingEvidence: [],
      limitations: [],
    },
  };
  const created = await proposeKnowledge(
    jsonRequest("/api/knowledge/proposals", body),
  );

  expect(created.status).toBe(201);
  const proposal = (await created.json()) as { id: string; revision: number };

  assertContract("CBReceipt", proposal);
  const replay = await proposeKnowledge(
    jsonRequest("/api/knowledge/proposals", body),
  );

  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({
    id: proposal.id,
    duplicate: true,
  });
  const proposerToken = await issueUserAccessToken(
    {
      ownerUserId: readerId,
      name: "Own proposal inspection",
      scopes: normalizeTokenScopes(["knowledge:read", "knowledge:propose"]),
    },
    database.db,
  );
  const proposerHeaders = { Authorization: `Bearer ${proposerToken.secret}` };
  const proposerContext = {
    params: Promise.resolve({ proposalId: proposal.id }),
  };

  expect(
    (
      await extProposal(
        new NextRequest(
          `http://localhost/api/v1/ext/knowledge/proposals/${proposal.id}`,
          { headers: proposerHeaders },
        ),
        proposerContext,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await extProposals(
        new NextRequest("http://localhost/api/v1/ext/knowledge/proposals", {
          headers: proposerHeaders,
        }),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await extDecide(
        new NextRequest(
          `http://localhost/api/v1/ext/knowledge/proposals/${proposal.id}/decision`,
          {
            method: "POST",
            headers: proposerHeaders,
            body: JSON.stringify({
              expectedRevision: 1,
              decision: "accept",
              reason: "A proposer cannot grant themselves review",
              idempotencyKey: `${readerId}_forbidden_review`,
            }),
          },
        ),
        proposerContext,
      )
    ).status,
  ).toBe(403);
  const unrelatedId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [unrelatedId, `${unrelatedId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) SELECT $1,'user',$2,action,$2 FROM unnest(ARRAY['knowledge:read','knowledge:propose']) action",
    [companyId, unrelatedId],
  );
  const unrelatedToken = await issueUserAccessToken(
    {
      ownerUserId: unrelatedId,
      name: "Unrelated proposer",
      scopes: normalizeTokenScopes(["knowledge:read", "knowledge:propose"]),
    },
    database.db,
  );

  expect(
    (
      await extProposal(
        new NextRequest(
          `http://localhost/api/v1/ext/knowledge/proposals/${proposal.id}`,
          { headers: { Authorization: `Bearer ${unrelatedToken.secret}` } },
        ),
        proposerContext,
      )
    ).status,
  ).toBe(404);
  const changed = await proposeKnowledge(
    jsonRequest("/api/knowledge/proposals", {
      ...body,
      content: { ...body.content, assertion: "A different assertion" },
    }),
  );

  expect(changed.status).toBe(409);
  const detail = await getProposal(
    new NextRequest(`http://localhost/api/knowledge/proposals/${proposal.id}`),
    { params: Promise.resolve({ proposalId: proposal.id }) },
  );

  expect(detail.status).toBe(200);
  const detailBody = await detail.json();

  assertContract("CBKnowledgeProposal", detailBody);
  expect(detailBody).toMatchObject({
    id: proposal.id,
    owner,
    content: body.content,
    evidence: [
      {
        relation: "supports",
        witness: { id: witness.id, availability: "available" },
      },
    ],
  });
  const list = await listProposals(
    new NextRequest(
      `http://localhost/api/knowledge/proposals?ownerKind=company&ownerId=${companyId}&status=pending`,
    ),
  );

  expect(list.status).toBe(200);
  const proposalsPage = await list.json();

  assertContract("CBKnowledgeProposalPage", proposalsPage);
  expect(proposalsPage.items.map((item: { id: string }) => item.id)).toContain(
    proposal.id,
  );
  const decision = {
    expectedRevision: 1,
    decision: "accept",
    reason: "Publish this version-bound procedure",
    idempotencyKey: `${readerId}_http_accept`,
  };
  const context = { params: Promise.resolve({ proposalId: proposal.id }) };
  const accepted = await decideKnowledge(
    jsonRequest(`/api/knowledge/proposals/${proposal.id}/decision`, decision),
    context,
  );

  expect(accepted.status).toBe(200);
  const acceptedBody = await accepted.json();

  assertContract("CBReceipt", acceptedBody);
  expect(acceptedBody).toMatchObject({
    id: proposal.id,
    revision: 2,
    status: "accepted",
    duplicate: false,
  });
  const recordId = String(
    (
      await database.pool.query(
        "SELECT published_record_id FROM brain_proposals WHERE id=$1",
        [proposal.id],
      )
    ).rows[0].published_record_id,
  );

  expect(await (await readRecord(recordId)).json()).toMatchObject({
    confirmation: { state: "unconfirmed" },
  });
  const repeated = await decideKnowledge(
    jsonRequest(`/api/knowledge/proposals/${proposal.id}/decision`, decision),
    context,
  );

  expect(await repeated.json()).toMatchObject({ duplicate: true });
  expect(
    (
      await decideKnowledge(
        jsonRequest(`/api/knowledge/proposals/${proposal.id}/decision`, {
          ...decision,
          decision: "reject",
        }),
        context,
      )
    ).status,
  ).toBe(409);
  const confirmation = {
    expectedRevision: 1,
    decision: "confirm",
    witnessIds: [witness.id],
    reason: "Confirm using the authorized current source version",
    idempotencyKey: `${readerId}_http_confirm`,
  };
  const recordContext = { params: Promise.resolve({ recordId }) };

  expect(
    (
      await confirmKnowledge(
        jsonRequest(`/api/knowledge/${recordId}/confirmations`, confirmation),
        recordContext,
      )
    ).status,
  ).toBe(403);
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,'knowledge:confirm',$2)",
    [companyId, readerId],
  );
  const confirmed = await confirmKnowledge(
    jsonRequest(`/api/knowledge/${recordId}/confirmations`, confirmation),
    recordContext,
  );

  expect(confirmed.status).toBe(200);
  const confirmationBody = await confirmed.json();

  assertContract("CBReceipt", confirmationBody);
  expect(confirmationBody).toMatchObject({
    status: "confirmed",
    revision: 1,
    duplicate: false,
  });
  expect(await (await readRecord(recordId)).json()).toMatchObject({
    confirmation: { state: "confirmed", witnessIds: [witness.id] },
  });
  expect(
    (
      await confirmKnowledge(
        jsonRequest(`/api/knowledge/${recordId}/confirmations`, {
          ...confirmation,
          confirmer: { id: "forged" },
        }),
        recordContext,
      )
    ).status,
  ).toBe(400);
  await database.pool.query(
    "UPDATE company_grants SET revoked_at=now(),revision=revision+1 WHERE company_id=$1 AND principal_id=$2 AND action='knowledge:confirm'",
    [companyId, readerId],
  );
  expect(
    (
      await confirmKnowledge(
        jsonRequest(`/api/knowledge/${recordId}/confirmations`, confirmation),
        recordContext,
      )
    ).status,
  ).toBe(403);
});

it("IT-CBK-06 review pagination applies source authority before LIMIT, bounds summaries and rechecks authority after continuation", async () => {
  vi.stubEnv("AUTH_SECRET", "native-proposal-cursor-test-secret");
  const principal = { kind: "user" as const, userId: readerId };
  const owner = { kind: "company" as const, companyId };
  const visible: string[] = [];

  for (let index = 0; index < 26; index++) {
    const proposed = await createBrainProposal(database.db, {
      kind: "knowledge_add",
      owner,
      principal,
      idempotencyKey: `${readerId}_queue_${index}`,
      draft: {
        title: `Bounded review ${index}`,
        kind: "assertion",
        assertion: "\u001f".repeat(2000) + `${readerId}_${index}`,
        basis: "inferred",
        evidence: [],
        missingEvidence: [
          {
            state: "absent",
            reason:
              "This is an explicitly unsupported assumption awaiting investigation.",
          },
        ],
        limitations: [],
      },
    });

    visible.push(proposed.id);
  }
  let submissions = 0;
  const counted: KnowledgeDatabase = {
    execute: (query) => database.db.execute(query),
    transaction: (action) =>
      database.db.transaction((tx) =>
        action({
          execute: (query) => {
            submissions++;

            return tx.execute(query);
          },
        }),
      ),
  };

  await listKnowledgeProposals(counted, principal, {
    owner,
    status: "pending",
    limit: 1,
  });
  const singleQueries = submissions;

  submissions = 0;
  const summaries = await listKnowledgeProposals(counted, principal, {
    owner,
    status: "pending",
    limit: 26,
  });

  expect(summaries.items.length).toBeGreaterThan(1);
  // One owner/source policy walk, rather than repeated detail/evidence reads for every summary.
  expect(submissions).toBeLessThanOrEqual(singleQueries + 2);
  const project = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query("UPDATE users SET role='admin' WHERE id=$1", [
    readerId,
  ]);
  const source = await captureKnowledgeSource(database.db, principal, {
    owner: { kind: "project", projectId: project.id },
    title: "Restricted review source",
    content: "Restricted diagnostic observation",
    idempotencyKey: `${readerId}_restricted_queue_source`,
  });
  const hidden: string[] = [];

  for (let index = 0; index < 3; index++) {
    const proposed = await createBrainProposal(database.db, {
      kind: "knowledge_add",
      owner,
      principal,
      idempotencyKey: `${readerId}_hidden_queue_${index}`,
      draft: {
        title: `Private review ${index}`,
        kind: "assertion",
        assertion: `${readerId} private observation ${index}`,
        basis: "observed",
        evidence: [
          {
            relation: "supports",
            reference: {
              kind: "witness",
              id: source.witness.id,
              version: source.witness.sourceVersion!,
              sha256: source.witness.sha256!,
            },
          },
        ],
        missingEvidence: [],
        limitations: [],
      },
    });

    hidden.push(proposed.id);
  }
  await database.pool.query("UPDATE users SET role='member' WHERE id=$1", [
    readerId,
  ]);
  const single = await listProposals(
    new NextRequest(
      `http://localhost/api/knowledge/proposals?ownerKind=company&ownerId=${companyId}&status=pending&limit=1`,
    ),
  );

  expect(single.status).toBe(200);
  const first = await single.json();

  expect(first.items.map((item: { id: string }) => item.id)).toEqual([
    visible.at(-1),
  ]);
  expect(first.nextCursor).not.toBeNull();
  for (const proposalId of hidden)
    expect(
      (
        await getProposal(
          new NextRequest(
            `http://localhost/api/knowledge/proposals/${proposalId}`,
          ),
          { params: Promise.resolve({ proposalId }) },
        )
      ).status,
    ).toBe(404);
  let cursor: string | null = null;
  let pages = 0;
  const found: string[] = [];

  do {
    const response = await listProposals(
      new NextRequest(
        `http://localhost/api/knowledge/proposals?ownerKind=company&ownerId=${companyId}&status=pending&limit=50${cursor === null ? "" : `&cursor=${cursor}`}`,
      ),
    );

    expect(response.status).toBe(200);
    const raw = await response.text();

    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(131072);
    const page = JSON.parse(raw) as {
      items: {
        id: string;
        assertionPreview: string;
        assertionTruncated: boolean;
        content?: unknown;
      }[];
      nextCursor: string | null;
    };

    assertContract("CBKnowledgeProposalPage", page);
    for (const item of page.items) {
      expect(hidden).not.toContain(item.id);
      expect(item.content).toBeUndefined();
      if (visible.includes(item.id)) {
        expect(item.assertionPreview).toHaveLength(1000);
        expect(item.assertionTruncated).toBe(true);
        found.push(item.id);
      }
    }
    cursor = page.nextCursor;
    if (++pages > 20) throw new Error("Bounded review queue failed to advance");
  } while (cursor !== null);
  expect(found.sort()).toEqual([...visible].sort());
  expect(pages).toBeGreaterThan(1);
  await database.pool.query("DELETE FROM projects WHERE id=$1", [project.id]);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM brain_proposals WHERE id=ANY($1::text[])",
        [hidden],
      )
    ).rows,
  ).toHaveLength(3);
  await database.pool.query(
    "UPDATE company_grants SET revoked_at=now(),revision=revision+1 WHERE company_id=$1 AND principal_id=$2 AND action='knowledge:review'",
    [companyId, readerId],
  );
  expect(
    (
      await listProposals(
        new NextRequest(
          `http://localhost/api/knowledge/proposals?ownerKind=company&ownerId=${companyId}&status=pending&limit=1&cursor=${first.nextCursor}`,
        ),
      )
    ).status,
  ).toBe(400);
  const afterRevocation = await listProposals(
    new NextRequest(
      `http://localhost/api/knowledge/proposals?ownerKind=company&ownerId=${companyId}&status=pending&limit=1`,
    ),
  );

  expect(afterRevocation.status).toBe(200);
  expect(await afterRevocation.json()).toEqual({ items: [], nextCursor: null });
  vi.unstubAllEnvs();
});

it("IT-CBX-02 native external validation keeps the established 422 contract and concealed references remain 404", async () => {
  const issued = await issueUserAccessToken(
    {
      ownerUserId: readerId,
      name: "Native external status qualification",
      scopes: normalizeTokenScopes(["knowledge:read", "knowledge:propose"]),
    },
    database.db,
  );
  const headers = {
    Authorization: `Bearer ${issued.secret}`,
    "Content-Type": "application/json",
  };
  const invalid = await extCapture(
    new NextRequest("http://localhost/api/v1/ext/knowledge/sources", {
      method: "POST",
      headers,
      body: JSON.stringify({
        owner: { kind: "company", companyId },
        title: "Rejected fabricated actor",
        content: "Source input",
        idempotencyKey: `${readerId}_external_bad_actor`,
        attribution: { kind: "user", id: "forged" },
      }),
    }),
  );

  expect(invalid.status).toBe(422);
  const invalidBody = await invalid.json();

  assertContract("CBError", invalidBody);
  expect(invalidBody).toMatchObject({ code: "CONFIG" });
  const query = await extSearch(
    new NextRequest("http://localhost/api/v1/ext/knowledge?limit=1&limit=2", {
      headers,
    }),
  );

  expect(query.status).toBe(422);
  assertContract("CBError", await query.json());
  const missing = await extWitness(
    new NextRequest(
      "http://localhost/api/v1/ext/knowledge/witnesses/unavailable",
      { headers },
    ),
    { params: Promise.resolve({ witnessId: "unavailable" }) },
  );

  expect(missing.status).toBe(404);
  const missingBody = await missing.json();

  assertContract("CBError", missingBody);
  expect(missingBody).toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  expect(
    (
      await database.pool.query(
        "SELECT source_id FROM brain_source_submissions WHERE principal_key=$1 AND delivery_key=$2",
        [`user:${readerId}`, `${readerId}_external_bad_actor`],
      )
    ).rows,
  ).toEqual([]);
});

it("IT-CBK-06 a review page continues before its combined source footprint exceeds the resolution budget", async () => {
  vi.stubEnv("AUTH_SECRET", "native-review-footprint-cursor");
  const principal = { kind: "user" as const, userId: readerId };
  const owner = { kind: "company" as const, companyId };
  const proposals: string[] = [];

  for (let group = 0; group < 2; group++) {
    const leaves = Array.from({ length: 128 }, () => randomUUID());

    await database.pool.query(
      "INSERT INTO brain_items(id,company_id,kind,title,content,content_hash,confidence,source_restrictions) SELECT id,$2,'assertion',id,id,id,0.3,'[]'::jsonb FROM unnest($1::text[]) id",
      [leaves, companyId],
    );
    const root = randomUUID();

    await database.pool.query(
      "INSERT INTO brain_items(id,company_id,kind,title,content,content_hash,confidence,source_restrictions) VALUES($1,$2,'assertion',$1,$1,$1,0.3,$3::jsonb)",
      [
        root,
        companyId,
        JSON.stringify(
          leaves.map((recordId) => ({ kind: "record", recordId })),
        ),
      ],
    );
    const proposal = await createBrainProposal(database.db, {
      kind: "knowledge_correct",
      owner,
      principal,
      targetRecordId: root,
      expectedRecordRevision: 1,
      idempotencyKey: `${readerId}_footprint_${group}`,
      draft: {
        title: `Bounded source closure ${group}`,
        kind: "assertion",
        assertion: `Provisional correction ${root}`,
        basis: "inferred",
        evidence: [],
        missingEvidence: [
          {
            state: "unknown",
            reason:
              "These source records do not independently confirm this provisional assertion.",
          },
        ],
        limitations: [],
      },
    });

    proposals.push(proposal.id);
  }
  const first = await listKnowledgeProposals(database.db, principal, {
    owner,
    status: "pending",
    limit: 2,
  });

  expect(first.items.map((item) => item.id)).toEqual([proposals[1]]);
  expect(first.nextCursor).not.toBeNull();
  const second = await listKnowledgeProposals(database.db, principal, {
    owner,
    status: "pending",
    limit: 2,
    cursor: first.nextCursor!,
  });

  expect(second.items[0].id).toBe(proposals[0]);
  expect(second.items.map((item) => item.id)).not.toContain(proposals[1]);
});

it("KW-03 combines repeated tag filters and keeps an authorized cursor across reordered duplicates", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-navigation-test-secret");
  const { id: projectId } = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  const expected = new Set<string>();

  for (const [position, tags] of [
    [1, ["review", "delivery"]],
    [2, ["review", "delivery"]],
    [3, ["review"]],
  ] as const) {
    const id = randomUUID();

    if (position < 3) expected.add(id);
    await database.pool.query(
      `INSERT INTO brain_items(id,project_id,kind,title,content,confidence,content_hash,tags)
       VALUES($1,$2,'lesson',$3,$3,1,$4,$5::jsonb)`,
      [
        id,
        projectId,
        `Note ${position}`,
        sha256(`Note ${position}`),
        JSON.stringify(tags),
      ],
    );
  }
  const url = new URL("http://localhost/api/knowledge");

  url.search = new URLSearchParams({
    ownerKind: "project",
    ownerId: projectId,
    limit: "1",
  }).toString();
  url.searchParams.append("tag", "Review");
  url.searchParams.append("tag", "delivery");

  const first = await searchRecords(new NextRequest(url));
  const body = await first.json();

  expect(first.status, JSON.stringify(body)).toBe(200);

  expect(body.items).toHaveLength(1);
  expect(expected.delete(body.items[0].id)).toBe(true);
  expect(typeof body.nextCursor).toBe("string");
  expect(body.retrievalMode).toBe("lexical-only");

  url.searchParams.delete("tag");
  url.searchParams.append("tag", "delivery");
  url.searchParams.append("tag", "review");
  url.searchParams.append("tag", "Review");
  url.searchParams.set("cursor", body.nextCursor);
  const second = await searchRecords(new NextRequest(url));

  expect(second.status).toBe(200);
  expect(await second.json()).toMatchObject({
    items: [{ id: [...expected][0] }],
    nextCursor: null,
  });

  url.searchParams.delete("cursor");
  url.searchParams.append("tag", "unmatched");
  const empty = await searchRecords(new NextRequest(url));

  expect(await empty.json()).toEqual({
    items: [],
    nextCursor: null,
    retrievalMode: "lexical-only",
  });
});

it("IT-KW-03 traverses contextual links to the same note after a move and path reuse", async () => {
  const { id: projectId } = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  const membershipId = randomUUID();

  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [membershipId, projectId, readerId],
  );
  const principal = { kind: "user" as const, userId: readerId };
  const owner = { kind: "project" as const, projectId };
  const { record: original } = await createDirectKnowledgeRecord(
    database.db,
    principal,
    {
      owner,
      kind: "lesson",
      title: "Review policy",
      path: "Delivery/Review",
      content: "Original project evidence.",
      idempotencyKey: "original-review-note",
    },
  );
  const { record: topic } = await createDirectKnowledgeRecord(
    database.db,
    principal,
    {
      owner,
      kind: "lesson",
      title: "Topic",
      path: "Delivery/Topic",
      content: "Use [[Delivery/Review|the review rules]].",
      tags: ["review"],
      frontmatter: 'depends_on: ["[[Delivery/Review]]"]',
      idempotencyKey: "original-topic-note",
    },
  );

  await updateDirectKnowledgeRecord(database.db, principal, original.id, {
    expectedRevision: 1,
    reason: "Move to rules",
    path: "Rules/Review",
    idempotencyKey: "relocate-review-note",
  });
  await createDirectKnowledgeRecord(database.db, principal, {
    owner,
    kind: "lesson",
    title: "New occupant",
    path: "Delivery/Review",
    content: "A different project note.",
    idempotencyKey: "path-reuse-occupant",
  });
  await updateDirectKnowledgeRecord(database.db, principal, topic.id, {
    expectedRevision: 1,
    reason: "Clarify audience",
    content: "The reviewer must use [[Delivery/Review|the review rules]].",
    idempotencyKey: "clarify-topic-note",
  });
  const legacyTagged = randomUUID();

  await database.pool.query(
    `INSERT INTO brain_items(id,project_id,kind,title,content,confidence,content_hash,tags)
     VALUES($1,$2,'lesson','Earlier review note','Historical guidance.',0.99,$1,'["  # #ReVieW  "]')`,
    [legacyTagged, projectId],
  );

  const root = await browseFolders(
    new NextRequest(
      `http://localhost/api/knowledge/folders?ownerKind=project&ownerId=${projectId}`,
    ),
  );

  expect(root.status).toBe(200);
  const rootBody = await root.json();

  assertContract("CBWorkspaceFolderPage", rootBody);
  expect(rootBody.folders.map((entry: { path: string }) => entry.path)).toEqual(
    ["Delivery", "Rules"],
  );

  const navigate = (id: string, direction: "in" | "out") =>
    readConnections(
      new NextRequest(
        `http://localhost/api/knowledge/${id}/connections?direction=${direction}`,
      ),
      { params: Promise.resolve({ recordId: id }) },
    );
  const outgoing = await navigate(topic.id, "out");

  expect(outgoing.status).toBe(200);
  const result = await outgoing.json();

  assertContract("CBWorkspaceConnectionPage", result);
  expect(result.items).toEqual([
    expect.objectContaining({
      kind: "mention",
      source: expect.objectContaining({ id: topic.id, revision: 2 }),
      target: expect.objectContaining({ id: original.id, revision: 2 }),
      context: "The reviewer must use [[Delivery/Review|the review rules]].",
    }),
    expect.objectContaining({
      kind: "relation",
      target: expect.objectContaining({ id: original.id, revision: 2 }),
      property: "depends_on",
    }),
    expect.objectContaining({
      kind: "shared_tag",
      target: expect.objectContaining({ id: legacyTagged, revision: 1 }),
      tags: ["review"],
    }),
  ]);
  expect((await (await navigate(original.id, "in")).json()).items).toEqual(
    result.items.filter(({ kind }: { kind: string }) => kind !== "shared_tag"),
  );

  await database.pool.query("DELETE FROM project_members WHERE id=$1", [
    membershipId,
  ]);
  expect((await navigate(topic.id, "out")).status).toBe(404);
});

it("KW-03 reads only the bound exact Run result and keeps captured repository bytes after reindex", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-evidence-test-secret");
  vi.stubEnv("AUTH_URL", "http://localhost");
  const { id: projectId } = await seedProjectRow(database.db);
  const sourceId = randomUUID();
  const chunkId = randomUUID();
  const captured = "Original indexed file section.";

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'owner')",
    [randomUUID(), projectId, readerId],
  );
  await database.pool.query(
    `INSERT INTO brain_sources(id, project_id, kind, path, chunker_id, chunker_version, source_hash)
     VALUES($1,$2,'repo_file','AGENTS.md','markdown','1',$3)`,
    [sourceId, projectId, sha256(captured)],
  );
  await database.pool.query(
    `INSERT INTO brain_chunks(id,source_id,project_id,stable_id,kind,title,path,content,metadata,source_range,content_hash)
       VALUES($1,$2,$3,'heading','markdown_section','Find the owner','AGENTS.md',$4,'{}','{"startLine":42,"endLine":54}',$5)`,
    [chunkId, sourceId, projectId, captured, sha256(captured)],
  );
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Done",
    createdByUserId: readerId,
  });

  for (const revision of [1, 2]) {
    await database.pool.query(
      `INSERT INTO run_results(id,run_id,revision,validity,schema_ref,schema_version,schema_sha256,value,value_bytes,producer_kind,producer_ref,engine_version)
       VALUES($1,$2,$3,$6,'result',1,$4,$5::jsonb,22,'flow_node','work','3.15.0')`,
      [
        randomUUID(),
        runId,
        revision,
        "a".repeat(64),
        JSON.stringify({ result: revision }),
        revision === 1 ? "valid" : "stale",
      ],
    );
  }

  const inventoryResponse = await unorganizedKnowledge(
    new NextRequest(
      `http://localhost/api/knowledge/unorganized?projectId=${projectId}&kind=repository_section`,
    ),
  );

  expect(inventoryResponse.status).toBe(200);
  const [{ source: repositorySelection }] = (await inventoryResponse.json())
    .items;

  const { record } = await createDirectKnowledgeRecord(
    database.db,
    {
      kind: "user",
      userId: readerId,
    },
    {
      owner: { kind: "project", projectId },
      kind: "lesson",
      title: "Review notes",
      path: "Delivery/Review notes",
      content: "Read the indexed guide and accepted outcome.",
      sourceSelections: [
        repositorySelection,
        { kind: "run_result", id: runId, revision: 1 },
      ],
      idempotencyKey: "topic-with-native-evidence",
    },
  );
  const witness = record.evidence[0];

  expect(witness).toMatchObject({
    witness: { sourceId, sha256: sha256(captured), availability: "available" },
  });
  if (!witness || !("witness" in witness))
    throw new Error("Missing repository witness");
  await expect(
    updateDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: readerId },
      record.id,
      {
        expectedRevision: 1,
        reason: "Confirm the same reviewed sources",
        idempotencyKey: randomUUID(),
        sourceSelections: [
          repositorySelection,
          { kind: "run_result", id: runId, revision: 1 },
        ],
      },
    ),
  ).resolves.toMatchObject({ record: { revision: 1, evidence: [witness] } });
  const edited = await updateDirectKnowledgeRecord(
    database.db,
    { kind: "user", userId: readerId },
    record.id,
    {
      expectedRevision: 1,
      content: "Read the indexed guide before assessing the outcome.",
      reason: "Clarify the order of review",
      idempotencyKey: "edit-topic-with-native-evidence",
    },
  );

  expect(edited.record).toMatchObject({ revision: 2, evidence: [witness] });

  const principal = { kind: "user", userId: readerId } as const;
  const proposal = await createBrainProposal(database.db, {
    principal,
    owner: { kind: "project", projectId },
    expectedRecordRevision: 2,
    targetRecordId: record.id,
    kind: "knowledge_correct",
    idempotencyKey: randomUUID(),
    draft: {
      title: record.title,
      kind: "lesson",
      basis: "observed",
      assertion: "Use the indexed guide before verifying the retained outcome.",
      evidence: [],
      missingEvidence: [],
      limitations: [],
    },
  });
  const decision = await reviewKnowledgeProposal(database.db, {
    proposalId: proposal.id,
    principal,
    expectedRevision: 1,
    decision: "accept",
    reason: "Clarify the evidence check",
    idempotencyKey: randomUUID(),
  });

  expect(decision).toMatchObject({
    acceptedRecordId: record.id,
    acceptedRecordRevision: 3,
  });
  expect(await (await readRecord(record.id)).json()).toMatchObject({
    revision: 3,
    evidence: [witness],
  });

  const exported = await snapshotExport(
    jsonRequest("/api/knowledge/snapshots/export", {
      projectId,
      recordIds: [record.id],
    }),
  );

  expect(exported.status).toBe(200);
  const archive = new AdmZip(Buffer.from(await exported.arrayBuffer()));
  const notePath = "Delivery/Review notes.md";
  const portable = archive.readAsText(notePath);

  expect(portable).toContain("maister_sources:");
  archive.updateFile(
    notePath,
    Buffer.from(
      portable.replace("Use the indexed guide", "Open the indexed guide"),
    ),
  );
  const bytes = archive.toBuffer();
  const preview = await snapshotPreview(
    uploadSnapshot("/api/knowledge/snapshots/import/preview", projectId, bytes),
  );

  expect(preview.status).toBe(200);
  const { previewToken } = await preview.json();
  const imported = await snapshotApply(
    uploadSnapshot("/api/knowledge/snapshots/import/apply", projectId, bytes, {
      previewToken,
      idempotencyKey: randomUUID(),
      resolutions: "{}",
    }),
  );

  expect(imported.status).toBe(200);
  expect(await (await readRecord(record.id)).json()).toMatchObject({
    revision: 4,
    evidence: [witness],
  });
  await database.pool.query(
    "UPDATE brain_sources SET source_hash=$1 WHERE id=$2",
    [sha256("Reindexed"), sourceId],
  );
  await database.pool.query("DELETE FROM brain_chunks WHERE id=$1", [chunkId]);
  const readBack = await getRecord(
    new NextRequest(`http://localhost/api/knowledge/${record.id}?revision=4`),
    { params: Promise.resolve({ recordId: record.id }) },
  );

  expect(await readBack.json()).toMatchObject({
    evidence: [
      {
        witness: { sourceId, sha256: sha256(captured), availability: "stale" },
      },
    ],
  });
  const historicalExport = await snapshotExport(
    jsonRequest("/api/knowledge/snapshots/export", {
      projectId,
      recordIds: [record.id],
    }),
  );

  expect(historicalExport.status).toBe(200);
  expect(
    new AdmZip(Buffer.from(await historicalExport.arrayBuffer())).readAsText(
      notePath,
    ),
  ).toContain(`/knowledge/witnesses/${witness.witness.id}`);

  const credential = await issueToken(
    {
      tokenKind: "user",
      ownerUserId: readerId,
      projectId,
      name: "Read exact result",
      scopes: normalizeTokenScopes(["knowledge:read"]),
    },
    database.db,
  );
  const open = (revision: string) =>
    extWorkspaceResult(
      new NextRequest(
        `http://localhost/api/v1/ext/knowledge/results/${runId}/${revision}?recordId=${record.id}&recordRevision=1`,
        {
          headers: { Authorization: `Bearer ${credential.secret}` },
        },
      ),
      { params: Promise.resolve({ runId, revision }) },
    );
  const result = await open("1");

  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    runId,
    revision: 1,
    value: { result: 1 },
  });
  expect((await open("2")).status).toBe(404);
});

it("KW-01 and KW-02 attach the inspected repository revision to an existing note and reject an intervening reindex", async () => {
  const { id: projectId } = await seedProjectRow(database.db);
  const sourceId = randomUUID();
  const chunkId = randomUUID();
  const firstBody = "First indexed section.";
  const newBody = "Reviewed guidance for the corrected section.";
  const actor = { kind: "user", userId: readerId } as const;

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'owner')",
    [randomUUID(), projectId, readerId],
  );
  await database.pool.query(
    `INSERT INTO brain_sources(id,project_id,kind,path,chunker_id,chunker_version,source_hash)
     VALUES($1,$2,'repo_file','AGENTS.md','markdown','1',$3)`,
    [sourceId, projectId, sha256(firstBody)],
  );
  await database.pool.query(
    `INSERT INTO brain_chunks(id,source_id,project_id,stable_id,kind,title,path,content,content_hash)
     VALUES($1,$2,$3,'rule','markdown_section','Review rule','AGENTS.md',$4,$5)`,
    [chunkId, sourceId, projectId, firstBody, sha256(firstBody)],
  );
  const { record } = await createDirectKnowledgeRecord(database.db, actor, {
    owner: { kind: "project", projectId },
    kind: "lesson",
    title: "Review rule",
    path: "Delivery/Review rule",
    content: "Check the result before review.",
    idempotencyKey: randomUUID(),
  });
  const inventory = async () => {
    const response = await unorganizedKnowledge(
      new NextRequest(
        `http://localhost/api/knowledge/unorganized?projectId=${projectId}&kind=repository_section`,
      ),
    );

    expect(response.status).toBe(200);

    return (await response.json()).items[0];
  };
  const original = await inventory();
  const update = (source: unknown, idempotencyKey: string) =>
    patchRecord(
      new NextRequest(`http://localhost/api/knowledge/${record.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: 1,
          reason: "Attach the reviewed source",
          idempotencyKey,
          sourceSelections: [source],
        }),
      }),
      { params: Promise.resolve({ recordId: record.id }) },
    );

  expect(original.excerpt).toBe(firstBody);
  await database.pool.query(
    "UPDATE brain_chunks SET content=$1,content_hash=$2 WHERE id=$3",
    [newBody, sha256(newBody), chunkId],
  );
  const stale = await update(original.source, randomUUID());

  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    details: { reason: "knowledge_source_changed" },
  });
  const refreshed = await inventory();
  const key = randomUUID();
  const saved = await update(refreshed.source, key);

  expect(saved.status).toBe(200);
  const body = await saved.json();

  expect(body).toMatchObject({
    id: record.id,
    revision: 2,
    evidence: [{ witness: { sourceId, sha256: sha256(newBody) } }],
  });
  expect(await (await update(refreshed.source, key)).json()).toEqual(body);
});

function uploadSnapshot(
  path: string,
  projectId: string,
  zip: Buffer,
  options: Readonly<Record<string, string>> = {},
): NextRequest {
  const data = new FormData();

  data.set("projectId", projectId);
  data.set(
    "archive",
    new File([new Uint8Array(zip)], "workspace.zip", {
      type: "application/zip",
    }),
  );
  for (const [field, value] of Object.entries(options)) data.set(field, value);

  return new NextRequest("http://localhost" + path, {
    method: "POST",
    headers: {
      Origin: "http://localhost",
      Host: "localhost",
      "Sec-Fetch-Site": "same-origin",
    },
    body: data,
  });
}

it("KW-08 rejects oversized inflated snapshot members and entry counts as HTTP 413", async () => {
  vi.stubEnv("AUTH_URL", "http://localhost");
  const { id: projectId } = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  const sizeVariable = "MAISTER_IMPORT_MAX_FILE_BYTES";
  const entriesVariable = "MAISTER_IMPORT_MAX_ENTRIES";
  const totalVariable = "MAISTER_IMPORT_MAX_BYTES";
  const initial = [sizeVariable, entriesVariable, totalVariable].map(
    (key) => [key, process.env[key]] as const,
  );
  const zip = new AdmZip();

  zip.addFile("A.md", Buffer.from("one ".repeat(500)));
  zip.addFile("B.md", Buffer.from("two ".repeat(500)));
  const bytes = zip.toBuffer();
  const preview = () =>
    snapshotPreview(
      uploadSnapshot(
        "/api/knowledge/snapshots/import/preview",
        projectId,
        bytes,
      ),
    );

  try {
    vi.stubEnv(sizeVariable, "128");
    let response = await preview();

    expect(response.status, await response.clone().text()).toBe(413);
    expect(await response.json()).toMatchObject({
      details: { reason: "payload_too_large" },
    });

    vi.stubEnv(sizeVariable, "4096");
    vi.stubEnv(entriesVariable, "1");
    response = await preview();
    expect(response.status, await response.clone().text()).toBe(413);

    vi.stubEnv(entriesVariable, "4");
    vi.stubEnv(totalVariable, "3000");
    expect(bytes.length).toBeLessThan(3000);
    response = await preview();
    expect(response.status, await response.clone().text()).toBe(413);
  } finally {
    for (const [key, value] of initial) vi.stubEnv(key, value);
  }
});

it("KW-08 queues embeddings once after publishing a snapshot transaction", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-test-secret");
  vi.stubEnv("AUTH_URL", "http://localhost");
  const { id: projectId } = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  const zip = new AdmZip();

  zip.addFile("A.md", Buffer.from("# A\nThis is the first new page."));
  zip.addFile("B.md", Buffer.from("# B\nThis is a second, different page."));
  zip.addFile("Empty.md", Buffer.from("    \n"));
  zip.addFile("Large.md", Buffer.from("word ".repeat(7000)));
  const bytes = zip.toBuffer();
  const previewed = await snapshotPreview(
    uploadSnapshot("/api/knowledge/snapshots/import/preview", projectId, bytes),
  );

  expect(previewed.status, await previewed.clone().text()).toBe(200);
  const plan = z
    .object({
      previewToken: z.string(),
      entries: z.array(z.object({ outcome: z.string() })),
    })
    .parse(await previewed.json());

  expect(plan.entries.map(({ outcome }) => outcome)).toEqual([
    "create",
    "create",
    "unsupported",
    "unsupported",
  ]);
  const apply = () =>
    snapshotApply(
      uploadSnapshot(
        "/api/knowledge/snapshots/import/apply",
        projectId,
        bytes,
        {
          previewToken: plan.previewToken,
          idempotencyKey: "snapshot-post-commit-embed",
          resolutions: "{}",
        },
      ),
    );

  const applied = await apply();

  expect(applied.status, await applied.clone().text()).toBe(200);
  expect(await applied.json()).toMatchObject({ created: 2 });
  const { rows } = await database.pool.query<{
    page_transaction: string;
    job_transaction: string;
  }>(
    `SELECT DISTINCT i.xmin::text AS page_transaction,j.xmin::text AS job_transaction
     FROM brain_items i JOIN brain_index_jobs j ON j.project_id=i.project_id
     WHERE i.project_id=$1 AND j.source_id IS NULL AND j.status='queued'`,
    [projectId],
  );

  expect(rows).toHaveLength(1);
  expect(rows[0]?.page_transaction).not.toBe(rows[0]?.job_transaction);
  expect((await apply()).status).toBe(200);
  const jobs = await database.pool.query(
    "SELECT id FROM brain_index_jobs WHERE project_id=$1 AND source_id IS NULL",
    [projectId],
  );

  expect(jobs.rowCount).toBe(1);
});

it("KW-08 invalidates a snapshot preview when record edit authority changes", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-test-secret");
  vi.stubEnv("AUTH_URL", "http://localhost");
  const { id: projectId } = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'admin')",
    [randomUUID(), projectId, readerId],
  );
  const original = "Review the original policy before release.";
  const { record } = await createDirectKnowledgeRecord(
    database.db,
    { kind: "user", userId: readerId },
    {
      owner: { kind: "project", projectId },
      kind: "procedure",
      title: "Policy",
      path: "Policy",
      content: original,
      idempotencyKey: randomUUID(),
    },
  );
  const zip = new AdmZip();

  zip.addFile("Policy.md", Buffer.from("# Policy\nApply the revised policy."));
  const bytes = zip.toBuffer();
  const previewPath = "/api/knowledge/snapshots/import/preview";
  const preview = () =>
    snapshotPreview(uploadSnapshot(previewPath, projectId, bytes));
  const response = await preview();

  expect(response.status, await response.clone().text()).toBe(200);
  const { previewToken } = z
    .object({ previewToken: z.string() })
    .parse(await response.json());

  await database.pool.query(
    "UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2",
    [projectId, readerId],
  );
  const stale = await snapshotApply(
    uploadSnapshot("/api/knowledge/snapshots/import/apply", projectId, bytes, {
      previewToken,
      idempotencyKey: "snapshot-edits-require-review",
      resolutions: JSON.stringify({ Policy: "replace" }),
    }),
  );

  expect(stale.status, await stale.clone().text()).toBe(409);
  expect(await stale.json()).toMatchObject({
    details: { reason: "stale_snapshot_preview" },
  });
  expect(await (await preview()).json()).toMatchObject({
    entries: [
      {
        path: "Policy",
        outcome: "unsupported",
        problem: "insufficient_edit_access",
      },
    ],
  });
  const retained = await database.pool.query<{
    content: string;
    current_revision: number;
  }>("SELECT content,current_revision FROM brain_items WHERE id=$1", [
    record.id,
  ]);

  expect(retained.rows).toEqual([{ content: original, current_revision: 1 }]);
});

it("IT-KW-08 publishes an Obsidian edit under the same ID, preserves exact links and replays without a revision", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-test-secret");
  vi.stubEnv("AUTH_URL", "http://localhost");
  const { id: projectId } = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  const actor = { kind: "user" as const, userId: readerId };
  const owner = { kind: "project" as const, projectId };
  const { record: source } = await createDirectKnowledgeRecord(
    database.db,
    actor,
    {
      owner,
      kind: "lesson",
      title: "Rule",
      path: "Delivery/Rule",
      content: "Show confirmed task status.",
      tags: ["delivery"],
      idempotencyKey: randomUUID(),
    },
  );
  const { record: note } = await createDirectKnowledgeRecord(
    database.db,
    actor,
    {
      owner,
      kind: "lesson",
      title: "Topic",
      path: "Delivery/Topic",
      content: "Apply [[Delivery/Rule|the rule]].",
      tags: ["delivery"],
      frontmatter: "owner: Team\ndepends_on: ['[[Delivery/Rule]]']\n",
      idempotencyKey: randomUUID(),
    },
  );

  await updateDirectKnowledgeRecord(database.db, actor, source.id, {
    expectedRevision: 1,
    path: "Rules/Current",
    reason: "Organize the delivery rule",
    idempotencyKey: randomUUID(),
  });
  const exportPath = "/api/knowledge/snapshots/export";
  const reviewExport = () => {
    const request = jsonRequest(exportPath, {
      projectId,
      recordIds: [note.id],
    });

    request.headers.set("Accept", "application/json");

    return snapshotExport(request);
  };
  const reviewed = await reviewExport();

  expect(reviewed.headers.get("Content-Type")).toContain("application/json");
  expect(await reviewed.json()).toEqual({
    linkedPages: [{ id: source.id, title: "Rule" }],
  });
  const withoutLinkedPage = await snapshotExport(
    jsonRequest(exportPath, { projectId, recordIds: [note.id] }),
  );
  const selectedZip = new AdmZip(
    Buffer.from(await withoutLinkedPage.arrayBuffer()),
  );

  expect(selectedZip.getEntry("Rules/Current.md")).toBeNull();
  expect(selectedZip.readAsText("Delivery/Topic.md")).toContain(
    `/knowledge/${source.id}`,
  );
  const exported = await snapshotExport(
    jsonRequest(exportPath, { projectId, recordIds: [note.id, source.id] }),
  );

  expect(exported.status).toBe(200);
  const bytes = Buffer.from(await exported.arrayBuffer());
  const zip = new AdmZip(bytes);

  expect(zip.readAsText("Delivery/Topic.md")).toContain(
    "[[Rules/Current|the rule]]",
  );
  expect(zip.readAsText("Delivery/Topic.md")).toContain("[[Rules/Current]]");

  const previewPath = "/api/knowledge/snapshots/import/preview";
  const applyPath = "/api/knowledge/snapshots/import/apply";
  const unchanged = await snapshotPreview(
    uploadSnapshot(previewPath, projectId, bytes),
  );
  const fresh = await unchanged.json();

  expect(unchanged.status, JSON.stringify(fresh)).toBe(200);
  expect(
    fresh.entries.map(({ outcome }: { outcome: string }) => outcome),
  ).toEqual(["unchanged", "unchanged"]);
  const noChanges = await snapshotApply(
    uploadSnapshot(applyPath, projectId, bytes, {
      previewToken: fresh.previewToken,
      idempotencyKey: randomUUID(),
      resolutions: "{}",
    }),
  );

  expect(await noChanges.json()).toMatchObject({
    created: 0,
    revised: 0,
    unchanged: 2,
  });

  zip.updateFile(
    "Delivery/Topic.md",
    Buffer.from(
      zip
        .readAsText("Delivery/Topic.md")
        .replace("Apply", "Review before applying"),
    ),
  );
  const edited = zip.toBuffer();
  const latest = await snapshotPreview(
    uploadSnapshot(previewPath, projectId, edited),
  );
  const draft = await latest.json();

  expect(
    draft.entries.map(({ outcome }: { outcome: string }) => outcome),
  ).toEqual(["edit", "unchanged"]);
  const key = randomUUID();
  const apply = (token: string, idempotencyKey: string, archive = edited) =>
    snapshotApply(
      uploadSnapshot(applyPath, projectId, archive, {
        previewToken: token,
        idempotencyKey,
        resolutions: "{}",
      }),
    );
  const accepted = await apply(draft.previewToken, key);
  const receipt = await accepted.json();

  expect(accepted.status, JSON.stringify(receipt)).toBe(200);
  expect(receipt).toMatchObject({
    created: 0,
    revised: 1,
    unchanged: 1,
    items: [
      { id: note.id, revision: 2 },
      { id: source.id, revision: 2 },
    ],
  });
  assertContract("WorkspaceSnapshotReceipt", receipt);
  expect(await (await apply(draft.previewToken, key)).json()).toEqual(receipt);
  expect((await apply(draft.previewToken, key, bytes)).status).toBe(409);

  const repeated = await snapshotPreview(
    uploadSnapshot(previewPath, projectId, edited),
  );
  const repeatedBody = await repeated.json();

  expect(
    await (await apply(repeatedBody.previewToken, randomUUID())).json(),
  ).toMatchObject({ created: 0, revised: 0, unchanged: 2 });
  expect(await (await readRecord(note.id)).json()).toMatchObject({
    assertion: "Review before applying [[Delivery/Rule|the rule]].",
    revision: 2,
    tags: ["delivery"],
  });
  expect(
    (
      await database.pool.query(
        "SELECT DISTINCT target_id FROM brain_workspace_link_occurrences WHERE record_id=$1 AND revision=2",
        [note.id],
      )
    ).rows,
  ).toEqual([{ target_id: source.id }]);

  const outsideExport = await snapshotExport(
    jsonRequest(exportPath, { projectId, recordIds: [note.id] }),
  );
  const outsideZip = new AdmZip(Buffer.from(await outsideExport.arrayBuffer()));
  const member = "Delivery/Topic.md";

  outsideZip.updateFile(
    member,
    Buffer.from(
      outsideZip
        .readAsText(member)
        .replace("Review before applying", "Read closely before applying"),
    ),
  );
  const outsideEdited = outsideZip.toBuffer();
  const outsideDraft = await (
    await snapshotPreview(uploadSnapshot(previewPath, projectId, outsideEdited))
  ).json();

  expect(
    outsideDraft.entries.map(({ outcome }: { outcome: string }) => outcome),
  ).toEqual(["edit"]);
  expect(
    await (
      await apply(outsideDraft.previewToken, randomUUID(), outsideEdited)
    ).json(),
  ).toMatchObject({ created: 0, revised: 1 });
  expect(
    (
      await database.pool.query(
        "SELECT kind,target_id FROM brain_workspace_link_occurrences WHERE record_id=$1 AND revision=3 ORDER BY kind",
        [note.id],
      )
    ).rows,
  ).toEqual([
    { kind: "mention", target_id: source.id },
    { kind: "relation", target_id: source.id },
  ]);
  const outsideRepeat = await (
    await snapshotPreview(uploadSnapshot(previewPath, projectId, outsideEdited))
  ).json();

  expect(
    await (
      await apply(outsideRepeat.previewToken, randomUUID(), outsideEdited)
    ).json(),
  ).toMatchObject({ created: 0, revised: 0, unchanged: 1 });

  await updateDirectKnowledgeRecord(database.db, actor, source.id, {
    expectedRevision: 2,
    path: "Rules/Verified",
    reason: "Move the canonical rule",
    idempotencyKey: randomUUID(),
  });
  const collection = await snapshotExport(
    jsonRequest(exportPath, { projectId, recordIds: [note.id, source.id] }),
  );
  const movedZip = new AdmZip(Buffer.from(await collection.arrayBuffer()));

  await updateDirectKnowledgeRecord(database.db, actor, source.id, {
    expectedRevision: 3,
    path: "Rules/Approved",
    reason: "Rename the rule after export",
    idempotencyKey: randomUUID(),
  });
  await createDirectKnowledgeRecord(database.db, actor, {
    owner,
    kind: "lesson",
    title: "Another rule",
    path: "Rules/Verified",
    content: "New occupant of the old path.",
    idempotencyKey: randomUUID(),
  });
  movedZip.updateFile(
    member,
    Buffer.from(
      movedZip.readAsText(member).replace("Read closely", "Read thoroughly"),
    ),
  );
  const movedEdited = movedZip.toBuffer();
  const movedDraft = await (
    await snapshotPreview(uploadSnapshot(previewPath, projectId, movedEdited))
  ).json();

  expect(
    await (
      await apply(movedDraft.previewToken, randomUUID(), movedEdited)
    ).json(),
  ).toMatchObject({ created: 0, revised: 1, unchanged: 1 });
  expect(
    (
      await database.pool.query(
        "SELECT DISTINCT target_id FROM brain_workspace_link_occurrences WHERE record_id=$1 AND revision=4",
        [note.id],
      )
    ).rows,
  ).toEqual([{ target_id: source.id }]);

  const swapExport = await snapshotExport(
    jsonRequest(exportPath, { projectId, recordIds: [note.id, source.id] }),
  );
  const swapZip = new AdmZip(Buffer.from(await swapExport.arrayBuffer()));
  const ruleMember = "Rules/Approved.md";
  const originalTopic = swapZip.readFile(member)!;

  swapZip.updateFile(member, swapZip.readFile(ruleMember)!);
  swapZip.updateFile(ruleMember, originalTopic);
  const swapped = swapZip.toBuffer();
  const swapDraft = await (
    await snapshotPreview(uploadSnapshot(previewPath, projectId, swapped))
  ).json();

  expect(
    await (await apply(swapDraft.previewToken, randomUUID(), swapped)).json(),
  ).toMatchObject({ created: 0, revised: 2, unchanged: 0 });
  expect(
    (
      await database.pool.query(
        "SELECT id,path FROM brain_items WHERE id = ANY($1::text[])",
        [[note.id, source.id]],
      )
    ).rows,
  ).toEqual(
    expect.arrayContaining([
      { id: note.id, path: "Rules/Approved" },
      { id: source.id, path: "Delivery/Topic" },
    ]),
  );

  const { record: reusedPath } = await createDirectKnowledgeRecord(
    database.db,
    actor,
    {
      owner,
      kind: "lesson",
      title: "Replacement policy",
      path: "Delivery/Rule",
      content: "A deliberately selected replacement for the inline link.",
      idempotencyKey: randomUUID(),
    },
  );
  const retargetExport = await snapshotExport(
    jsonRequest(exportPath, { projectId, recordIds: [note.id, source.id] }),
  );
  const retargetZip = new AdmZip(
    Buffer.from(await retargetExport.arrayBuffer()),
  );

  // The old spelling is a deliberate edit here. The untouched relation keeps the old target.
  const exportedNote = retargetZip.readAsText(ruleMember);

  expect(exportedNote).toContain("[[Delivery/Topic|the rule]]");
  retargetZip.updateFile(
    ruleMember,
    Buffer.from(
      exportedNote.replace(
        "[[Delivery/Topic|the rule]]",
        "[[Delivery/Rule|the rule]]",
      ),
    ),
  );
  const retargetArchive = retargetZip.toBuffer();
  const retargetDraft = await (
    await snapshotPreview(
      uploadSnapshot(previewPath, projectId, retargetArchive),
    )
  ).json();

  expect(
    await (
      await apply(retargetDraft.previewToken, randomUUID(), retargetArchive)
    ).json(),
  ).toMatchObject({ created: 0, revised: 1, unchanged: 1 });
  expect(
    (
      await database.pool.query(
        "SELECT kind,target_id FROM brain_workspace_link_occurrences WHERE record_id=$1 AND revision=6 ORDER BY kind",
        [note.id],
      )
    ).rows,
  ).toEqual([
    { kind: "mention", target_id: reusedPath.id },
    { kind: "relation", target_id: source.id },
  ]);
  const retargetRepeat = await (
    await snapshotPreview(
      uploadSnapshot(previewPath, projectId, retargetArchive),
    )
  ).json();

  expect(
    await (
      await apply(retargetRepeat.previewToken, randomUUID(), retargetArchive)
    ).json(),
  ).toMatchObject({ created: 0, revised: 0, unchanged: 2 });

  await database.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [projectId, readerId],
  );
  const deniedApply = await apply(draft.previewToken, key);
  const deniedExport = await reviewExport();

  expect(deniedApply.status).toBe(403);
  expect(await deniedApply.json()).toMatchObject({ code: "UNAUTHORIZED" });
  expect(deniedExport.status).toBe(403);
  expect(await deniedExport.json()).toMatchObject({ code: "UNAUTHORIZED" });
}, 40000);

it("KW-08 exports bracketed paths with operable links, preserves live paths on edits and imports an explicit move", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-path-test-secret");
  const { id: projectId } = await seedProjectRow(database.db);
  const actor = { kind: "user" as const, userId: readerId };
  const owner = { kind: "project" as const, projectId };

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  const create = async (path: string, content: string, frontmatter?: string) =>
    (
      await createDirectKnowledgeRecord(database.db, actor, {
        owner,
        path,
        title: path,
        content,
        frontmatter,
        kind: "lesson",
        idempotencyKey: randomUUID(),
      })
    ).record;
  const rule = await create("Rules/Status", "A rule.");
  const topic = await create(
    "Topics/Review",
    "Apply [[Rules/Status|the rule]].",
    "depends_on: ['[[Rules/Status]]']",
  );
  const reserved = await create("Rules/Status (draft)", "Another rule.");
  const bracketed = "Rules/Status [draft]";

  await updateDirectKnowledgeRecord(database.db, actor, rule.id, {
    expectedRevision: rule.revision,
    path: bracketed,
    reason: "Organize the draft",
    idempotencyKey: randomUUID(),
  });
  const exported = await snapshotExport(
    jsonRequest("/api/knowledge/snapshots/export", {
      projectId,
      recordIds: [rule.id, topic.id, reserved.id],
    }),
  );

  expect(exported.status, await exported.clone().text()).toBe(200);
  let zip = new AdmZip(Buffer.from(await exported.arrayBuffer()));
  const member = zip
    .getEntries()
    .find(
      (entry) =>
        entry.entryName.endsWith(".md") &&
        zip.readAsText(entry).includes(rule.id),
    )!.entryName;
  const portablePath = member.slice(0, -3);

  expect(portablePath).not.toMatch(/[[\]]/);
  expect(zip.readAsText("Rules/Status (draft).md")).toContain(reserved.id);
  expect(zip.readAsText("Topics/Review.md")).toContain(
    `[[${portablePath}|the rule]]`,
  );
  expect(zip.readAsText("Topics/Review.md")).toContain(`[[${portablePath}]]`);
  zip.updateFile(
    member,
    Buffer.from(zip.readAsText(member).replace("A rule.", "Updated rule.")),
  );
  async function importCollection() {
    const bytes = zip.toBuffer();
    const preview = await snapshotPreview(
      uploadSnapshot(
        "/api/knowledge/snapshots/import/preview",
        projectId,
        bytes,
      ),
    );
    const result = await preview.json();
    const applied = await snapshotApply(
      uploadSnapshot(
        "/api/knowledge/snapshots/import/apply",
        projectId,
        bytes,
        {
          previewToken: result.previewToken,
          idempotencyKey: randomUUID(),
          resolutions: "{}",
        },
      ),
    );

    expect(applied.status, await applied.clone().text()).toBe(200);

    return applied.json();
  }

  expect(await importCollection()).toMatchObject({
    revised: 1,
    unchanged: 2,
    created: 0,
  });
  expect(await (await readRecord(rule.id)).json()).toMatchObject({
    path: bracketed,
    assertion: "Updated rule.",
    revision: 3,
  });
  expect(await importCollection()).toMatchObject({
    revised: 0,
    unchanged: 3,
    created: 0,
  });

  const current = await snapshotExport(
    jsonRequest("/api/knowledge/snapshots/export", {
      projectId,
      recordIds: [rule.id, topic.id, reserved.id],
    }),
  );

  zip = new AdmZip(Buffer.from(await current.arrayBuffer()));
  zip.addFile("Published/Status.md", zip.readFile(member)!);
  zip.deleteFile(member);
  zip.updateFile(
    "Topics/Review.md",
    Buffer.from(
      zip
        .readAsText("Topics/Review.md")
        .replaceAll(portablePath, "Published/Status"),
    ),
  );
  expect(await importCollection()).toMatchObject({
    revised: 2,
    unchanged: 1,
    created: 0,
  });
  expect(await (await readRecord(rule.id)).json()).toMatchObject({
    path: "Published/Status",
  });
  expect(
    (
      await database.pool.query(
        "SELECT kind,target_id FROM brain_workspace_link_occurrences WHERE record_id=$1 AND revision=2 ORDER BY kind",
        [topic.id],
      )
    ).rows,
  ).toEqual([
    { kind: "mention", target_id: rule.id },
    { kind: "relation", target_id: rule.id },
  ]);
});

it("KW-08 reviews unresolved ZIP links and binds the reviewed destinations", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-links-test-secret");
  const { id: projectId } = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  const actor = { kind: "user" as const, userId: readerId };
  const owner = { kind: "project" as const, projectId };
  const { record: outside } = await createDirectKnowledgeRecord(
    database.db,
    actor,
    {
      owner,
      kind: "lesson",
      title: "Outside",
      path: "Archive/Outside",
      content: "This existing note is outside the archive.",
      idempotencyKey: randomUUID(),
    },
  );

  for (const title of ["First policy", "Second policy"]) {
    await createDirectKnowledgeRecord(database.db, actor, {
      owner,
      kind: "lesson",
      title,
      aliases: ["Shared policy"],
      content: title,
      idempotencyKey: randomUUID(),
    });
  }
  const zip = new AdmZip();

  const examples =
    "A newly imported note.\n\n~~~md\n![[diagram]]\n~~~\n\n`![alt](diagram.png)` and ![remote](https://example.test/logo.png). <!-- ![[draft]] -->";

  zip.addFile("Atlas/Other.md", Buffer.from(examples));
  zip.addFile(
    "Atlas/Diagram.md",
    Buffer.from("A vault embed ![[diagram.png]]."),
  );
  zip.addFile(
    "Atlas/Local.md",
    Buffer.from("A local image ![diagram](diagram.png)."),
  );
  zip.addFile(
    "Atlas/Allowed.md",
    Buffer.from("Use [Peer](Other.md) and [[Archive/Outside]]."),
  );
  zip.addFile(
    "Atlas/Dependent.md",
    Buffer.from("Start at [[Atlas/Reviewed]]."),
  );
  zip.addFile(
    "Atlas/Reviewed.md",
    Buffer.from(
      "Check [[Shared policy]], [[Missing/Note]] and [[Archive/Outside]].",
    ),
  );
  const archive = zip.toBuffer();
  const preview = await snapshotPreview(
    uploadSnapshot(
      "/api/knowledge/snapshots/import/preview",
      projectId,
      archive,
    ),
  );
  const body = await preview.json();

  expect(preview.status, JSON.stringify(body)).toBe(200);
  expect(body.entries).toEqual([
    {
      path: "Atlas/Allowed",
      outcome: "create",
      linkIssues: [{ target: "Archive/Outside", status: "outside_selection" }],
    },
    {
      path: "Atlas/Dependent",
      outcome: "conflict",
      problem: "missing_link",
      linkIssues: [{ target: "Atlas/Reviewed", status: "missing" }],
    },
    {
      path: "Atlas/Diagram",
      outcome: "unsupported",
      problem: "unsupported_embed",
    },
    {
      path: "Atlas/Local",
      outcome: "unsupported",
      problem: "unsupported_embed",
    },
    { path: "Atlas/Other", outcome: "create" },
    {
      path: "Atlas/Reviewed",
      outcome: "conflict",
      problem: "ambiguous_link",
      linkIssues: [
        { target: "Shared policy", status: "ambiguous" },
        { target: "Missing/Note", status: "missing" },
        { target: "Archive/Outside", status: "outside_selection" },
      ],
    },
  ]);
  assertContract("WorkspaceSnapshotPreview", body);

  const apply = (resolutions: Readonly<Record<string, string>>) =>
    snapshotApply(
      uploadSnapshot(
        "/api/knowledge/snapshots/import/apply",
        projectId,
        archive,
        {
          previewToken: body.previewToken,
          idempotencyKey: randomUUID(),
          resolutions: JSON.stringify(resolutions),
        },
      ),
    );

  expect((await apply({})).status).toBe(409);
  expect(
    (
      await apply({
        "Atlas/Reviewed": "keep",
        "Atlas/Dependent": "keep",
        "Atlas/Allowed": "keep",
      })
    ).status,
  ).toBe(409);
  expect(
    (await apply({ "Atlas/Reviewed": "replace", "Atlas/Dependent": "keep" }))
      .status,
  ).toBe(409);
  const applied = await apply({
    "Atlas/Reviewed": "keep",
    "Atlas/Dependent": "keep",
  });

  expect(applied.status).toBe(200);
  expect(await applied.json()).toMatchObject({ created: 2, revised: 0 });
  const links = await database.pool.query(
    `SELECT target.path, target.id FROM brain_workspace_link_occurrences edge
     JOIN brain_items source ON source.id=edge.record_id
     JOIN brain_items target ON target.id=edge.target_id
     WHERE source.project_id=$1 AND source.path='Atlas/Allowed' ORDER BY target.path`,
    [projectId],
  );

  expect(links.rows).toEqual([
    { path: "Archive/Outside", id: outside.id },
    { path: "Atlas/Other", id: expect.any(String) },
  ]);

  expect(
    (
      await database.pool.query(
        "SELECT content FROM brain_items WHERE project_id=$1 AND path='Atlas/Other'",
        [projectId],
      )
    ).rows,
  ).toEqual([{ content: examples }]);

  const anotherZip = new AdmZip();

  anotherZip.addFile("Follow-up.md", Buffer.from("Read [[Archive/Outside]]."));
  const anotherArchive = anotherZip.toBuffer();
  const anotherPreview = await snapshotPreview(
    uploadSnapshot(
      "/api/knowledge/snapshots/import/preview",
      projectId,
      anotherArchive,
    ),
  );
  const anotherBody = await anotherPreview.json();

  await updateDirectKnowledgeRecord(database.db, actor, outside.id, {
    expectedRevision: 1,
    path: "Archive/Current",
    reason: "Move the reviewed out-of-selection destination",
    idempotencyKey: randomUUID(),
  });
  const stale = await snapshotApply(
    uploadSnapshot(
      "/api/knowledge/snapshots/import/apply",
      projectId,
      anotherArchive,
      {
        previewToken: anotherBody.previewToken,
        idempotencyKey: randomUUID(),
        resolutions: "{}",
      },
    ),
  );

  expect(stale.status).toBe(409);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM brain_items WHERE project_id=$1 AND path='Follow-up'",
        [projectId],
      )
    ).rows,
  ).toEqual([]);
});

it("KW-08 replays a concurrent delivery of the same reviewed snapshot", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-test-secret");
  vi.stubEnv("AUTH_URL", "http://localhost");
  const { id: projectId } = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  const path = "Delivery/Task review";
  const original = "Show task status.";
  const { record } = await createDirectKnowledgeRecord(
    database.db,
    { kind: "user", userId: readerId },
    {
      owner: { kind: "project", projectId },
      kind: "lesson",
      title: "Task review",
      path,
      content: original,
      idempotencyKey: randomUUID(),
    },
  );
  const exported = await snapshotExport(
    jsonRequest("/api/knowledge/snapshots/export", {
      projectId,
      recordIds: [record.id],
    }),
  );

  expect(exported.status).toBe(200);
  const archive = new AdmZip(Buffer.from(await exported.arrayBuffer()));
  const file = `${path}.md`;
  const revised = "Show confirmed task status after review.";

  archive.updateFile(
    file,
    Buffer.from(archive.readAsText(file).replace(original, revised)),
  );
  const bytes = archive.toBuffer();
  const preview = await snapshotPreview(
    uploadSnapshot("/api/knowledge/snapshots/import/preview", projectId, bytes),
  );
  const reviewed = await preview.json();

  expect(preview.status, JSON.stringify(reviewed)).toBe(200);
  expect(reviewed.entries).toMatchObject([{ path, outcome: "edit" }]);
  const idempotencyKey = randomUUID();
  const apply = () =>
    snapshotApply(
      uploadSnapshot(
        "/api/knowledge/snapshots/import/apply",
        projectId,
        bytes,
        {
          previewToken: reviewed.previewToken,
          idempotencyKey,
          resolutions: "{}",
        },
      ),
    );
  const gate = await database.pool.connect();
  let deliveries: Promise<PromiseSettledResult<Response>[]> | undefined;

  try {
    await gate.query("BEGIN");
    const { rows } = await gate.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );

    await gate.query("SELECT id FROM brain_items WHERE id=$1 FOR UPDATE", [
      record.id,
    ]);
    deliveries = Promise.allSettled([apply(), apply()]);

    // The second delivery can queue behind the first transaction's write lock.
    await expect
      .poll(
        async () => {
          const {
            rows: [waiting],
          } = await database.pool.query<{ count: number }>(
            `WITH RECURSIVE blocked(pid) AS (
              SELECT $1::int
              UNION
              SELECT activity.pid FROM pg_stat_activity AS activity
              JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
            )
            SELECT count(*)::int AS count FROM blocked WHERE pid <> $1`,
            [rows[0]!.pid],
          );

          return waiting?.count;
        },
        { timeout: 5_000 },
      )
      .toBe(2);
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
    await deliveries;
  }

  const responses = (await deliveries).map((delivery) => {
    if (delivery.status === "rejected") throw delivery.reason;

    return delivery.value;
  });
  const [first, second] = await Promise.all(
    responses.map(async (response) => ({
      status: response.status,
      body: await response.json(),
    })),
  );

  expect(first).toMatchObject({
    status: 200,
    body: {
      created: 0,
      revised: 1,
      unchanged: 0,
      items: [{ id: record.id, revision: 2 }],
    },
  });
  expect(second).toEqual(first);
  expect(await (await readRecord(record.id)).json()).toMatchObject({
    assertion: revised,
    revision: 2,
  });
  const revisions = await database.pool.query<{ revision: number }>(
    "SELECT revision FROM brain_record_revisions WHERE record_id=$1 ORDER BY revision",
    [record.id],
  );

  expect(revisions.rows).toEqual([{ revision: 1 }, { revision: 2 }]);
  const storedReceipt = await database.pool.query<{ outcome: unknown }>(
    `SELECT outcome FROM brain_workspace_snapshot_receipts
      WHERE project_id=$1 AND actor_user_id=$2 AND delivery_key=$3`,
    [projectId, readerId, idempotencyKey],
  );

  expect(storedReceipt.rows).toEqual([{ outcome: first?.body }]);
});

it("KW-08 links to oversized legacy notes without including them in the snapshot", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-legacy-test-secret");
  vi.stubEnv("AUTH_URL", "http://localhost");
  const { id: projectId } = await seedProjectRow(database.db);
  const legacyId = randomUUID();

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  await database.pool.query(
    `INSERT INTO brain_items(id,project_id,kind,title,content,content_hash,confidence)
     VALUES($1,$2,'state_fact','Legacy rule',$3,$4,0.99)`,
    [legacyId, projectId, "Existing reference. ".repeat(2000), randomUUID()],
  );
  const { record: topic } = await createDirectKnowledgeRecord(
    database.db,
    { kind: "user", userId: readerId },
    {
      owner: { kind: "project", projectId },
      kind: "lesson",
      title: "Current topic",
      path: "Policies/Current topic",
      content: "Read the [[Legacy rule]] for the original decision.",
      idempotencyKey: randomUUID(),
    },
  );
  const exportPath = "/api/knowledge/snapshots/export";
  const external = await snapshotExport(
    jsonRequest(exportPath, { projectId, recordIds: [topic.id] }),
  );

  expect(external.status, await external.clone().text()).toBe(200);
  const zip = new AdmZip(Buffer.from(await external.arrayBuffer()));

  expect(zip.readAsText("Policies/Current topic.md")).toContain(
    `/knowledge/${legacyId}`,
  );
  const included = await snapshotExport(
    jsonRequest(exportPath, { projectId, recordIds: [topic.id, legacyId] }),
  );

  expect(included.status).toBe(413);
});

it("KW-08 recalculates blocked moves after link review and excludes elapsed notes from folder exports", async () => {
  vi.stubEnv("AUTH_SECRET", "workspace-archive-expiry-test-secret");
  vi.stubEnv("AUTH_URL", "http://localhost");
  const { id: projectId } = await seedProjectRow(database.db);
  const actor = { kind: "user", userId: readerId } as const;
  const owner = { kind: "project", projectId } as const;

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, readerId],
  );
  const seed = async (title: string) =>
    (
      await createDirectKnowledgeRecord(database.db, actor, {
        owner,
        kind: "lesson",
        title,
        path: `Atlas/${title}`,
        content: `# ${title}\n\nThis procedure is for ${title}.`,
        idempotencyKey: randomUUID(),
      })
    ).record;
  const [alpha, beta, expired] = await Promise.all([
    seed("Alpha"),
    seed("Beta"),
    seed("Expired"),
  ]);

  await database.pool.query(
    "UPDATE brain_items SET expires_at = now() - interval '1 hour' WHERE id=$1",
    [expired.id],
  );
  const exported = await snapshotExport(
    jsonRequest("/api/knowledge/snapshots/export", {
      projectId,
      folderPaths: ["Atlas"],
    }),
  );

  expect(exported.status).toBe(200);
  const zip = new AdmZip(Buffer.from(await exported.arrayBuffer()));
  const alphaMd = zip.readAsText("Atlas/Alpha.md");
  const betaMd = zip.readAsText("Atlas/Beta.md");

  zip.deleteFile("Atlas/Alpha.md");
  zip.updateFile("Atlas/Beta.md", Buffer.from(alphaMd));
  zip.addFile("Atlas/Gamma.md", Buffer.from(`${betaMd}\n[[Missing/Link]]\n`));
  const preview = await snapshotPreview(
    uploadSnapshot(
      "/api/knowledge/snapshots/import/preview",
      projectId,
      zip.toBuffer(),
    ),
  );

  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({
    entries: [
      {
        path: "Atlas/Beta",
        outcome: "conflict",
        problem: "path_exists",
        current: { id: alpha.id },
      },
      {
        path: "Atlas/Gamma",
        outcome: "conflict",
        problem: "missing_link",
        current: { id: beta.id },
      },
    ],
  });
  expect(zip.getEntry("Atlas/Expired.md")).toBeNull();
});

it("conceals a topic created from a member-restricted project record", async () => {
  const { id: projectId } = await seedProjectRow(database.db);
  const otherId = randomUUID();
  const recordId = randomUUID();
  const principal = { kind: "user", userId: readerId } as const;
  const owner = { kind: "project", projectId } as const;

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [projectId],
  );
  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [otherId, `${otherId}@example.test`],
  );
  for (const userId of [readerId, otherId]) {
    await database.pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
      [randomUUID(), projectId, userId],
    );
  }
  await database.pool.query(
    `INSERT INTO brain_items(id,project_id,title,kind,content,content_hash,confidence,visibility)
     VALUES($1,$2,'Restricted review rule','lesson','Sensitive review instructions',$1,0.3,'restricted')`,
    [recordId, projectId],
  );
  await database.pool.query(
    `INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by)
     VALUES($1,'user',$2,'knowledge:read',$3)`,
    [recordId, readerId, JSON.stringify({ kind: "user", id: readerId })],
  );
  const { record } = await createDirectKnowledgeRecord(database.db, principal, {
    owner,
    kind: "lesson",
    title: "Topic from restricted review material",
    content: "Use the sensitive review instructions.",
    sourceSelections: [{ kind: "knowledge", id: recordId, revision: 1 }],
    idempotencyKey: randomUUID(),
  });

  const page = await searchKnowledge(
    database.db,
    { kind: "user", userId: otherId },
    {
      owner,
      q: "Sensitive review instructions",
      limit: 10,
    },
  );

  expect(page.items.map(({ id }) => id)).not.toContain(record.id);
});

it("fences a legacy Run's ambient sources to selected Space projects", async () => {
  const host = await seedProjectRow(database.db);
  const source = await seedProjectRow(database.db);
  const sourceRecord = randomUUID();
  const principal = { kind: "user", userId: readerId } as const;
  const owner = { kind: "project", projectId: host.id } as const;

  for (const projectId of [host.id, source.id]) {
    await database.pool.query(
      "UPDATE projects SET brain_enabled=true WHERE id=$1",
      [projectId],
    );
    await database.pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
      [randomUUID(), projectId, readerId],
    );
  }
  await database.pool.query(
    `INSERT INTO brain_items(id,project_id,title,kind,content,content_hash,confidence)
     VALUES($1,$2,'Other project procedure','lesson','Read the operational checklist',$1,0.3)`,
    [sourceRecord, source.id],
  );
  const { runId } = await seedScratchRun(database.db, {
    projectId: host.id,
    createdByUserId: readerId,
    visibility: "project",
    status: "Done",
    dialogStatus: "Done",
  });

  await database.pool.query(
    "UPDATE scratch_runs SET ambient_sources=$2 WHERE run_id=$1",
    [
      runId,
      JSON.stringify([{ tier: "owned", recordId: sourceRecord, revision: 1 }]),
    ],
  );

  const read = (projects: readonly string[]) =>
    database.db.transaction((tx) =>
      authorizeWorkspaceRun(tx, principal, owner, runId, {
        projects,
        company: false,
      }),
    );

  await expect(read([host.id])).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
  await expect(read([host.id, source.id])).resolves.toMatchObject({
    restrictions: expect.arrayContaining([
      { kind: "project", projectId: source.id },
    ]),
  });

  const { record: topic } = await createDirectKnowledgeRecord(
    database.db,
    principal,
    {
      owner,
      kind: "lesson",
      title: "Workspace result notes",
      content: "Follow the retained operational checklist.",
      sourceSelections: [{ kind: "run", id: runId }],
      idempotencyKey: randomUUID(),
    },
  );

  await database.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [source.id, readerId],
  );
  const inaccessibleTopic = await getRecord(
    new NextRequest(`http://localhost/api/knowledge/${topic.id}?revision=1`),
    { params: Promise.resolve({ recordId: topic.id }) },
  );

  expect(inaccessibleTopic.status).toBe(404);
  await expect(
    readRunKnowledgeNavigation(database.db, readerId, runId, host.id),
  ).rejects.toMatchObject({
    details: { reason: "knowledge_reference_unavailable" },
  });
});
