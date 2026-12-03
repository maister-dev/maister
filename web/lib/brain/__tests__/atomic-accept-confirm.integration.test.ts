import type { SessionUser } from "@/lib/authz";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { KnowledgeWitnessDto } from "@/lib/brain/knowledge-read-types";

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { Ajv } from "ajv";
import { NextRequest } from "next/server";
import { parse } from "yaml";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { normalizeTokenScopes } from "@/lib/tokens/scopes";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { captureKnowledgeSource } from "@/lib/brain/knowledge-source-capture";
import { sha256 } from "@/lib/brain/codec";
import {
  confirmKnowledgeRecord,
  createBrainProposal,
} from "@/lib/brain/proposals";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import {
  getKnowledgeProposal,
  inspectKnowledgeProposal,
} from "@/lib/brain/knowledge-proposal-read";
import { getProposalReviewDetail } from "@/lib/queries/inbox-review-actions";
import { POST as decideSessionRoute } from "@/app/api/knowledge/proposals/[proposalId]/decision/route";
import { POST as decideExtRoute } from "@/app/api/v1/ext/knowledge/proposals/[proposalId]/decision/route";
import { POST as decideInboxRoute } from "@/app/api/inbox/reviews/[kind]/[proposalId]/decision/route";
import { POST as decideInboxBatchRoute } from "@/app/api/inbox/reviews/decisions/route";

let database: StartedPostgresTestDb;
let session: SessionUser | null = null;
let companyId: string;
let reviewerId: string;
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
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function seedCompanyWitness(
  suffix: string,
): Promise<KnowledgeWitnessDto> {
  const captured = await captureKnowledgeSource(
    database.db,
    { kind: "user", userId: reviewerId },
    {
      owner: { kind: "company", companyId },
      title: `Witness ${suffix}`,
      content: `Observed service behavior ${suffix}`,
      idempotencyKey: `${reviewerId}_wit_${suffix}`,
    },
  );

  return captured.witness;
}

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "atomic_accept_confirm",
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
  reviewerId = randomUUID();
  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'member','active')",
    [reviewerId, `${reviewerId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) SELECT $1,'user',$2,action,$2 FROM unnest(ARRAY['knowledge:read','knowledge:propose','knowledge:review','knowledge:confirm']) action",
    [companyId, reviewerId],
  );
  session = {
    id: reviewerId,
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  };
});

it("atomically accepts and confirms across Session, External, and Inbox endpoints, writing changes, confirmations, and domain_events", async () => {
  const principal = { kind: "user" as const, userId: reviewerId };
  const owner = { kind: "company" as const, companyId };
  const token = await issueUserAccessToken(
    {
      ownerUserId: reviewerId,
      name: "Atomic review token",
      scopes: normalizeTokenScopes([
        "knowledge:read",
        "knowledge:review",
        "knowledge:confirm",
      ]),
    },
    database.db,
  );

  const wSession = await seedCompanyWitness("sess");
  const wExt = await seedCompanyWitness("ext");
  const wInbox = await seedCompanyWitness("inbox");

  const mkProposal = async (witness: KnowledgeWitnessDto, key: string) =>
    createBrainProposal(database.db, {
      kind: "knowledge_add",
      owner,
      principal,
      idempotencyKey: key,
      draft: {
        title: `Proposal ${key}`,
        kind: "observation",
        assertion: `Atomic assertion ${key}`,
        basis: "observed",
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
        limitations: [],
      },
    });

  const pSess = await mkProposal(wSession, `${reviewerId}_p_sess`);
  const pExt = await mkProposal(wExt, `${reviewerId}_p_ext`);
  const pInbox = await mkProposal(wInbox, `${reviewerId}_p_inbox`);

  // 1. Session endpoint
  const sessRes = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${pSess.id}/decision`, {
      expectedRevision: 1,
      decision: "accept",
      reason: "Looks accurate",
      idempotencyKey: `${reviewerId}_d_sess`,
      acceptAndConfirm: true,
      confirmWitnessIds: [wSession.id],
      confirmReason: "Confirmed via session",
    }),
    { params: Promise.resolve({ proposalId: pSess.id }) },
  );

  expect(sessRes.status).toBe(200);
  const sessReceipt = await sessRes.json();

  assertContract("CBReceipt", sessReceipt);
  expect(sessReceipt).toMatchObject({
    id: pSess.id,
    status: "accepted",
    duplicate: false,
    confirmationId: expect.any(String),
    confirmationStatus: "confirmed",
  });

  // 2. External endpoint
  const extRes = await decideExtRoute(
    jsonRequest(
      `/api/v1/ext/knowledge/proposals/${pExt.id}/decision`,
      {
        expectedRevision: 1,
        decision: "accept",
        reason: "Looks accurate ext",
        idempotencyKey: `${reviewerId}_d_ext`,
        acceptAndConfirm: true,
        confirmWitnessIds: [wExt.id],
        confirmReason: "Confirmed via ext",
      },
      { Authorization: `Bearer ${token.secret}` },
    ),
    { params: Promise.resolve({ proposalId: pExt.id }) },
  );

  expect(extRes.status).toBe(200);
  const extReceipt = await extRes.json();

  assertContract("CBReceipt", extReceipt);
  expect(extReceipt).toMatchObject({
    id: pExt.id,
    status: "accepted",
    duplicate: false,
    confirmationId: expect.any(String),
    confirmationStatus: "confirmed",
  });

  // 3. Inbox endpoint
  const inboxRes = await decideInboxRoute(
    jsonRequest(`/api/inbox/reviews/knowledge/${pInbox.id}/decision`, {
      expectedVersion: "1",
      requestKey: `${reviewerId}_d_inbox`,
      decision: "accept",
      reason: "Looks accurate inbox",
      acceptAndConfirm: true,
      confirmWitnessIds: [wInbox.id],
      confirmReason: "Confirmed via inbox",
    }),
    { params: Promise.resolve({ kind: "knowledge", proposalId: pInbox.id }) },
  );

  expect(inboxRes.status).toBe(200);
  const inboxReceipt = await inboxRes.json();

  assertContract("HumanKnowledgeDecisionReceipt", inboxReceipt);
  expect(inboxReceipt).toMatchObject({
    id: pInbox.id,
    kind: "knowledge",
    domainState: "accepted",
    replayed: false,
    confirmationId: expect.any(String),
    confirmationStatus: "confirmed",
  });

  // Check DB side-effects for Session proposal's published record
  const pSessRow = (
    await database.pool.query(
      "SELECT published_record_id FROM brain_proposals WHERE id=$1",
      [pSess.id],
    )
  ).rows[0];
  const recordId = pSessRow.published_record_id as string;

  const changes = (
    await database.pool.query(
      "SELECT id FROM brain_record_changes WHERE record_id=$1",
      [recordId],
    )
  ).rows;
  const confirmations = (
    await database.pool.query(
      "SELECT id, decision_sequence, policy_snapshot FROM brain_confirmations WHERE record_id=$1",
      [recordId],
    )
  ).rows;
  const events = (
    await database.pool.query(
      "SELECT payload->>'cause' AS cause FROM domain_events WHERE payload->>'recordId'=$1 ORDER BY id",
      [recordId],
    )
  ).rows;

  expect(changes).toHaveLength(1);
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0].id).toBe(sessReceipt.confirmationId);
  expect(Number(confirmations[0].decision_sequence)).toBeGreaterThan(0);
  expect(confirmations[0].policy_snapshot).toMatchObject({ version: 1 });
  expect(events.map((e) => e.cause)).toEqual(["published", "confirmed"]);

  const record = await getKnowledgeRecord(database.db, principal, { recordId });

  expect(record.confirmation).toMatchObject({
    state: "confirmed",
    decisionId: sessReceipt.confirmationId,
    witnessIds: [wSession.id],
  });
});

it("rolls back ALL writes atomically with 409 knowledge_evidence_unavailable when supporting evidence is missing, empty, non-supports, or stale", async () => {
  const principal = { kind: "user" as const, userId: reviewerId };
  const owner = { kind: "company" as const, companyId };
  const witness = await seedCompanyWitness("rollback");

  const pNoEvidence = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${reviewerId}_rb_none`,
    draft: {
      title: "No evidence proposal",
      kind: "assertion",
      assertion: `No evidence ${randomUUID()}`,
      basis: "inferred",
      evidence: [],
      missingEvidence: [{ state: "absent", reason: "No proof" }],
      limitations: [],
    },
  });
  const pDerivedOnly = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${reviewerId}_rb_derived`,
    draft: {
      title: "Derived only proposal",
      kind: "assertion",
      assertion: `Derived only ${randomUUID()}`,
      basis: "inferred",
      evidence: [
        {
          relation: "derived_from",
          reference: {
            kind: "witness",
            id: witness.id,
            version: witness.sourceVersion!,
            sha256: witness.sha256!,
          },
        },
      ],
      missingEvidence: [],
      limitations: [],
    },
  });
  const pWithSupport = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${reviewerId}_rb_empty_override`,
    draft: {
      title: "With support proposal",
      kind: "assertion",
      assertion: `With support ${randomUUID()}`,
      basis: "observed",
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
      limitations: [],
    },
  });

  const assertionsBefore = Number(
    (await database.pool.query("SELECT count(*)::int AS n FROM brain_items"))
      .rows[0].n,
  );
  const eventsBefore = Number(
    (await database.pool.query("SELECT count(*)::int AS n FROM domain_events"))
      .rows[0].n,
  );

  // 0 supports witnesses
  const resNone = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${pNoEvidence.id}/decision`, {
      expectedRevision: 1,
      decision: "accept",
      reason: "Attempt atomic without evidence",
      idempotencyKey: `${reviewerId}_rb_try_1`,
      acceptAndConfirm: true,
    }),
    { params: Promise.resolve({ proposalId: pNoEvidence.id }) },
  );

  expect(resNone.status).toBe(409);
  expect(await resNone.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "knowledge_evidence_unavailable" },
  });

  // Explicit confirmWitnessIds: []
  const resEmpty = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${pWithSupport.id}/decision`, {
      expectedRevision: 1,
      decision: "accept",
      reason: "Attempt empty witnessIds",
      idempotencyKey: `${reviewerId}_rb_try_2`,
      acceptAndConfirm: true,
      confirmWitnessIds: [],
    }),
    { params: Promise.resolve({ proposalId: pWithSupport.id }) },
  );

  expect(resEmpty.status).toBe(409);
  expect(await resEmpty.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "knowledge_evidence_unavailable" },
  });

  // Non-supports witness passed to confirmWitnessIds (tested via Inbox too)
  const resNonSupport = await decideInboxRoute(
    jsonRequest(`/api/inbox/reviews/knowledge/${pDerivedOnly.id}/decision`, {
      expectedVersion: "1",
      requestKey: `${reviewerId}_rb_try_3`,
      decision: "accept",
      reason: "Attempt derived_from as confirm witness",
      acceptAndConfirm: true,
      confirmWitnessIds: [witness.id],
    }),
    {
      params: Promise.resolve({
        kind: "knowledge",
        proposalId: pDerivedOnly.id,
      }),
    },
  );

  expect(resNonSupport.status).toBe(409);
  expect(await resNonSupport.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "knowledge_evidence_unavailable" },
  });

  // Missing witness ID passed in confirmWitnessIds
  const resUnknownWit = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${pWithSupport.id}/decision`, {
      expectedRevision: 1,
      decision: "accept",
      reason: "Attempt missing witness",
      idempotencyKey: `${reviewerId}_rb_try_4`,
      acceptAndConfirm: true,
      confirmWitnessIds: [randomUUID()],
    }),
    { params: Promise.resolve({ proposalId: pWithSupport.id }) },
  );

  expect(resUnknownWit.status).toBe(409);
  expect(await resUnknownWit.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "knowledge_evidence_unavailable" },
  });

  // Genuinely stale witness (project source hash moved)
  const staleProj = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [staleProj.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'admin')",
    [randomUUID(), staleProj.id, reviewerId],
  );
  const srcId = randomUUID();
  const obsId = randomUUID();
  const projWitId = randomUUID();
  const oldContent = "Old captured file content";

  await database.pool.query(
    "INSERT INTO brain_sources(id,project_id,kind,path,source_hash,chunker_id,chunker_version) VALUES($1,$2,'markdown','docs/stale.md',$3,'md','1')",
    [srcId, staleProj.id, "a".repeat(64)],
  );
  await database.pool.query(
    "INSERT INTO brain_evidence_observations(id,project_id,source_id,source_version,content_sha256,attribution) VALUES($1,$2,$3,$4,$5,$6::jsonb)",
    [
      obsId,
      staleProj.id,
      srcId,
      "a".repeat(64),
      "b".repeat(64),
      JSON.stringify({
        kind: "user",
        id: reviewerId,
        runId: null,
        attemptId: null,
      }),
    ],
  );
  await database.pool.query(
    "INSERT INTO brain_evidence_witnesses(id,observation_id,source_version,content_sha256,selector,restrictions,capture_locator) VALUES($1,$2,$3,$4,'docs/stale.md','[]'::jsonb,$5::jsonb)",
    [
      projWitId,
      obsId,
      "a".repeat(64),
      sha256(oldContent),
      JSON.stringify({ kind: "inline", content: oldContent }),
    ],
  );
  const pRealStale = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner: { kind: "project", projectId: staleProj.id },
    principal,
    idempotencyKey: `${reviewerId}_rb_real_stale`,
    draft: {
      title: "Real stale witness proposal",
      kind: "assertion",
      assertion: `Real stale ${randomUUID()}`,
      basis: "observed",
      evidence: [
        {
          relation: "supports",
          reference: {
            kind: "witness",
            id: projWitId,
          },
        },
      ],
      missingEvidence: [],
      limitations: [],
    },
  });

  await database.pool.query(
    "UPDATE brain_sources SET source_hash=$2 WHERE id=$1",
    [srcId, "c".repeat(64)],
  );
  const resRealStale = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${pRealStale.id}/decision`, {
      expectedRevision: 1,
      decision: "accept",
      reason: "Attempt with stale source hash",
      idempotencyKey: `${reviewerId}_rb_try_5`,
      acceptAndConfirm: true,
    }),
    { params: Promise.resolve({ proposalId: pRealStale.id }) },
  );

  expect(resRealStale.status).toBe(409);
  expect(await resRealStale.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "knowledge_evidence_unavailable" },
  });

  // Assert zero leaked rows across all failed attempts
  for (const pid of [
    pNoEvidence.id,
    pDerivedOnly.id,
    pWithSupport.id,
    pRealStale.id,
  ]) {
    const row = (
      await database.pool.query(
        "SELECT status, published_record_id FROM brain_proposals WHERE id=$1",
        [pid],
      )
    ).rows[0];

    expect(row).toEqual({ status: "pending", published_record_id: null });
  }
  const assertionsAfter = Number(
    (await database.pool.query("SELECT count(*)::int AS n FROM brain_items"))
      .rows[0].n,
  );
  const eventsAfter = Number(
    (await database.pool.query("SELECT count(*)::int AS n FROM domain_events"))
      .rows[0].n,
  );

  expect(assertionsAfter).toBe(assertionsBefore);
  expect(eventsAfter).toBe(eventsBefore);

  // Both review surfaces can confirm a draft with one stale and one available witness.
  const projectOwner = { kind: "project" as const, projectId: staleProj.id };
  const available = (
    await captureKnowledgeSource(database.db, principal, {
      owner: projectOwner,
      title: "Current reference",
      content: "Verified reference",
      idempotencyKey: randomUUID(),
    })
  ).witness;

  for (const surface of ["native", "inbox"] as const) {
    const proposal = await createBrainProposal(database.db, {
      kind: "knowledge_add",
      owner: projectOwner,
      principal,
      idempotencyKey: randomUUID(),
      draft: {
        title: "Mixed support",
        assertion: `Mixed ${surface} ${randomUUID()}`,
        kind: "assertion",
        basis: "observed",
        evidence: [projWitId, available.id].map((id) => ({
          relation: "supports",
          reference: { kind: "witness", id },
        })),
        missingEvidence: [],
        limitations: [],
      },
    });
    const preview = await inspectKnowledgeProposal(
      database.db,
      principal,
      proposal.id,
    );

    expect(preview.canAcceptAndConfirm).toBe(true);
    const ids = preview.proposal.evidence.flatMap((entry) =>
      "witness" in entry && entry.witness.availability === "available"
        ? [entry.witness.id]
        : [],
    );

    expect(ids).toEqual([available.id]);
    const decision = {
      decision: "accept",
      reason: "Checked current support",
      acceptAndConfirm: true,
    };
    const accepted =
      surface === "native"
        ? await decideSessionRoute(
            jsonRequest(`/api/knowledge/proposals/${proposal.id}/decision`, {
              ...decision,
              expectedRevision: 1,
              idempotencyKey: randomUUID(),
              confirmWitnessIds: ids,
            }),
            { params: Promise.resolve({ proposalId: proposal.id }) },
          )
        : await decideInboxRoute(
            jsonRequest(
              `/api/inbox/reviews/knowledge/${proposal.id}/decision`,
              {
                ...decision,
                expectedVersion: "1",
                requestKey: randomUUID(),
              },
            ),
            {
              params: Promise.resolve({
                kind: "knowledge",
                proposalId: proposal.id,
              }),
            },
          );
    const receipt = await accepted.json();

    expect(accepted.status, JSON.stringify(receipt)).toBe(200);
    const { rows } = await database.pool.query(
      "SELECT evidence_witnesses FROM brain_confirmations WHERE id=$1",
      [receipt.confirmationId],
    );

    expect(
      rows[0].evidence_witnesses.map((entry: { id: string }) => entry.id),
    ).toEqual([available.id]);
  }
});

it("enforces confirm_authority_required, rejects reject+acceptAndConfirm, blocks agent self-confirm, and preserves solo human owner standalone confirm", async () => {
  const principal = { kind: "user" as const, userId: reviewerId };
  const owner = { kind: "company" as const, companyId };
  const witness = await seedCompanyWitness("authz");

  // 1. decision: "reject" + acceptAndConfirm: true -> 400 session / 422 ext & inbox
  const pReject = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${reviewerId}_authz_reject`,
    draft: {
      title: "Reject test",
      kind: "assertion",
      assertion: `Reject test ${randomUUID()}`,
      basis: "observed",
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
      limitations: [],
    },
  });

  expect(
    (
      await decideSessionRoute(
        jsonRequest(`/api/knowledge/proposals/${pReject.id}/decision`, {
          expectedRevision: 1,
          decision: "reject",
          reason: "Reject cannot confirm",
          idempotencyKey: `${reviewerId}_rej_sess`,
          acceptAndConfirm: true,
        }),
        { params: Promise.resolve({ proposalId: pReject.id }) },
      )
    ).status,
  ).toBe(400);

  const token = await issueUserAccessToken(
    {
      ownerUserId: reviewerId,
      name: "Reject test token",
      scopes: normalizeTokenScopes([
        "knowledge:read",
        "knowledge:review",
        "knowledge:confirm",
      ]),
    },
    database.db,
  );

  expect(
    (
      await decideExtRoute(
        jsonRequest(
          `/api/v1/ext/knowledge/proposals/${pReject.id}/decision`,
          {
            expectedRevision: 1,
            decision: "reject",
            reason: "Reject cannot confirm",
            idempotencyKey: `${reviewerId}_rej_ext`,
            acceptAndConfirm: true,
          },
          { Authorization: `Bearer ${token.secret}` },
        ),
        { params: Promise.resolve({ proposalId: pReject.id }) },
      )
    ).status,
  ).toBe(422);

  expect(
    (
      await decideInboxRoute(
        jsonRequest(`/api/inbox/reviews/knowledge/${pReject.id}/decision`, {
          expectedVersion: "1",
          requestKey: `${reviewerId}_rej_inbox`,
          decision: "reject",
          reason: "Reject cannot confirm",
          acceptAndConfirm: true,
        }),
        {
          params: Promise.resolve({
            kind: "knowledge",
            proposalId: pReject.id,
          }),
        },
      )
    ).status,
  ).toBe(422);

  expect(
    (
      await decideInboxBatchRoute(
        jsonRequest("/api/inbox/reviews/decisions", {
          items: [
            {
              kind: "knowledge",
              id: pReject.id,
              expectedVersion: "1",
              requestKey: `${reviewerId}_rej_batch`,
              decision: "reject",
              reason: "Reject cannot confirm",
              acceptAndConfirm: true,
            },
          ],
        }),
      )
    ).status,
  ).toBe(422);

  // 2. Reviewer with knowledge:review lacking knowledge:confirm on owner -> 403 confirm_authority_required
  await database.pool.query(
    "UPDATE company_grants SET revoked_at=now(), revision=revision+1 WHERE company_id=$1 AND principal_id=$2 AND action='knowledge:confirm'",
    [companyId, reviewerId],
  );
  const noConfirmRes = await decideInboxRoute(
    jsonRequest(`/api/inbox/reviews/knowledge/${pReject.id}/decision`, {
      expectedVersion: "1",
      requestKey: `${reviewerId}_no_confirm`,
      decision: "accept",
      reason: "Try without confirm grant",
      acceptAndConfirm: true,
    }),
    { params: Promise.resolve({ kind: "knowledge", proposalId: pReject.id }) },
  );

  expect(noConfirmRes.status).toBe(403);
  expect(await noConfirmRes.json()).toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "confirm_authority_required" },
  });
  expect(
    (
      await database.pool.query(
        "SELECT status FROM brain_proposals WHERE id=$1",
        [pReject.id],
      )
    ).rows[0].status,
  ).toBe("pending");

  // 3. Reviewer with owner knowledge:confirm lacking knowledge:confirm on restricted target record -> 403 confirm_authority_required
  await database.pool.query(
    "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES($1,'user',$2,'knowledge:confirm',$2)",
    [companyId, reviewerId],
  );
  const restrictedId = randomUUID();

  await database.pool.query(
    "INSERT INTO brain_items(id,company_id,visibility,kind,title,content,content_hash,confidence) VALUES($1,$2,'restricted','assertion','Restricted target','Initial restricted',$3,0.3)",
    [restrictedId, companyId, randomUUID()],
  );
  await database.pool.query(
    `INSERT INTO brain_record_grants(record_id,principal_type,principal_id,action,created_by)
     SELECT $1,'user',$2,act,jsonb_build_object('kind','user','id',$2::text,'runId',null,'attemptId',null)
     FROM unnest(ARRAY['knowledge:read','knowledge:propose','knowledge:review']) act`,
    [restrictedId, reviewerId],
  );
  const pRestricted = await createBrainProposal(database.db, {
    kind: "knowledge_correct",
    owner,
    principal,
    targetRecordId: restrictedId,
    expectedRecordRevision: 1,
    idempotencyKey: `${reviewerId}_restr_prop`,
    draft: {
      title: "Restricted correction",
      kind: "assertion",
      assertion: `Restricted corrected ${randomUUID()}`,
      basis: "observed",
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
      limitations: [],
    },
  });
  const restrNoConfirmRes = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${pRestricted.id}/decision`, {
      expectedRevision: 1,
      decision: "accept",
      reason: "Has review on restricted record but not confirm",
      idempotencyKey: `${reviewerId}_restr_try`,
      acceptAndConfirm: true,
    }),
    { params: Promise.resolve({ proposalId: pRestricted.id }) },
  );

  expect(restrNoConfirmRes.status).toBe(403);
  expect(await restrNoConfirmRes.json()).toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "confirm_authority_required" },
  });
  expect(
    (
      await database.pool.query(
        "SELECT status FROM brain_proposals WHERE id=$1",
        [pRestricted.id],
      )
    ).rows[0].status,
  ).toBe("pending");

  // 4. Solo human owner retains standalone IT-CBK-05 confirm ability, while agent token cannot self-confirm
  const project = await seedProjectRow(database.db);

  await database.pool.query(
    "UPDATE projects SET brain_enabled=true WHERE id=$1",
    [project.id],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'owner')",
    [randomUUID(), project.id, reviewerId],
  );
  const soloProposal = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner: { kind: "project", projectId: project.id },
    principal,
    idempotencyKey: `${reviewerId}_solo_prop`,
    draft: {
      title: "Solo owner fact",
      kind: "assertion",
      assertion: `Solo owner ${randomUUID()}`,
      basis: "observed",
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
      limitations: [],
    },
  });
  const soloAccepted = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${soloProposal.id}/decision`, {
      expectedRevision: 1,
      decision: "accept",
      reason: "Solo accept first",
      idempotencyKey: `${reviewerId}_solo_accept`,
    }),
    { params: Promise.resolve({ proposalId: soloProposal.id }) },
  );

  expect(soloAccepted.status).toBe(200);
  const soloRecordId = (
    await database.pool.query(
      "SELECT published_record_id FROM brain_proposals WHERE id=$1",
      [soloProposal.id],
    )
  ).rows[0].published_record_id as string;

  const soloConfirm = await confirmKnowledgeRecord(database.db, {
    recordId: soloRecordId,
    principal,
    expectedRevision: 1,
    decision: "confirm",
    witnessIds: [witness.id],
    reason: "Solo human owner can still confirm",
    idempotencyKey: `${reviewerId}_solo_confirm`,
  });

  expect(soloConfirm.status).toBe("confirmed");

  // Agent token attempting acceptAndConfirm or confirm on its own/unauthorized class -> 403 UNAUTHORIZED
  const runId = await seedRun(database.db, {
    projectId: project.id,
    status: "Running",
  });
  const packageName = `atomic-${randomUUID().slice(0, 8)}`;
  const agentId = `${packageName}:atomic-agent`;

  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path) VALUES($1,$2,'v1.0.0','git','Atomic agent','Fixture','none','session','[\"manual\"]','read_only','/unused/atomic.md')",
    [agentId, packageName],
  );
  await database.pool.query(
    "INSERT INTO agent_project_links(id,project_id,agent_id,enabled,can_read_brain,can_write_brain) VALUES($1,$2,$3,true,true,true)",
    [randomUUID(), project.id, agentId],
  );
  await database.pool.query(
    'UPDATE runs SET run_kind=\'agent\',agent_id=$2,source_agent_id=$2,launched_at=now(),activity_sort_at=now(),activity_timestamp_provenance=\'launch\',agent_activity_snapshot=$3::jsonb,knowledge_access=\'{"schemaVersion":1,"state":"complete","generation":1,"restrictions":[]}\'::jsonb WHERE id=$1',
    [
      runId,
      agentId,
      JSON.stringify({
        version: 1,
        agentId,
        displayName: "Atomic agent",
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
  const agentRes = await decideExtRoute(
    jsonRequest(
      `/api/v1/ext/knowledge/proposals/${soloProposal.id}/decision`,
      {
        expectedRevision: 1,
        decision: "accept",
        reason: "Agent cannot acceptAndConfirm",
        idempotencyKey: `${reviewerId}_agent_try`,
        acceptAndConfirm: true,
      },
      { Authorization: `Bearer ${agentToken.secret}` },
    ),
    { params: Promise.resolve({ proposalId: soloProposal.id }) },
  );

  expect(agentRes.status).toBe(403);
});

it("handles 128-char idempotencyKey without CHECK overflow, replays confirmationId, and rejects flipped flags with 409 idempotency_payload_mismatch", async () => {
  const principal = { kind: "user" as const, userId: reviewerId };
  const owner = { kind: "company" as const, companyId };
  const witness = await seedCompanyWitness("idem128");
  const proposal = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${reviewerId}_idem_prop`,
    draft: {
      title: "128-char key proposal",
      kind: "observation",
      assertion: `Idempotency 128 ${randomUUID()}`,
      basis: "observed",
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
      limitations: [],
    },
  });
  const longKey = "k".repeat(128);
  const body = {
    expectedRevision: 1,
    decision: "accept",
    reason: "Accept and confirm with max key",
    idempotencyKey: longKey,
    acceptAndConfirm: true,
    confirmWitnessIds: [witness.id],
    confirmReason: "Confirmed with 128-char key",
  };
  const firstRes = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${proposal.id}/decision`, body),
    { params: Promise.resolve({ proposalId: proposal.id }) },
  );

  expect(firstRes.status).toBe(200);
  const first = await firstRes.json();

  assertContract("CBReceipt", first);
  expect(first).toMatchObject({
    status: "accepted",
    duplicate: false,
    confirmationId: expect.any(String),
    confirmationStatus: "confirmed",
  });

  // Exact replay returns duplicate: true with same confirmationId & confirmationStatus
  const replayRes = await decideSessionRoute(
    jsonRequest(`/api/knowledge/proposals/${proposal.id}/decision`, body),
    { params: Promise.resolve({ proposalId: proposal.id }) },
  );

  expect(replayRes.status).toBe(200);
  const replay = await replayRes.json();

  assertContract("CBReceipt", replay);
  expect(replay).toEqual({
    ...first,
    duplicate: true,
  });

  // Flipping acceptAndConfirm or confirmWitnessIds/confirmReason -> 409 idempotency_payload_mismatch
  for (const mutated of [
    { ...body, acceptAndConfirm: false },
    {
      expectedRevision: 1,
      decision: "accept",
      reason: body.reason,
      idempotencyKey: longKey,
    },
    { ...body, confirmReason: "Mutated confirm reason" },
  ]) {
    const mismatchRes = await decideSessionRoute(
      jsonRequest(`/api/knowledge/proposals/${proposal.id}/decision`, mutated),
      { params: Promise.resolve({ proposalId: proposal.id }) },
    );

    expect(mismatchRes.status).toBe(409);
    expect(await mismatchRes.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "idempotency_payload_mismatch" },
    });
  }
});

it("computes canAcceptAndConfirm on inspectKnowledgeProposal and getProposalReviewDetail while keeping CBKnowledgeProposal closed", async () => {
  const principal = { kind: "user" as const, userId: reviewerId };
  const owner = { kind: "company" as const, companyId };
  const witness = await seedCompanyWitness("inspect");

  const withSupport = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${reviewerId}_insp_yes`,
    draft: {
      title: "Inspectable with support",
      kind: "observation",
      assertion: `Inspect support ${randomUUID()}`,
      basis: "observed",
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
      limitations: [],
    },
  });
  const withoutSupport = await createBrainProposal(database.db, {
    kind: "knowledge_add",
    owner,
    principal,
    idempotencyKey: `${reviewerId}_insp_no`,
    draft: {
      title: "Inspectable without support",
      kind: "observation",
      assertion: `Inspect no support ${randomUUID()}`,
      basis: "inferred",
      evidence: [],
      missingEvidence: [{ state: "absent", reason: "None" }],
      limitations: [],
    },
  });

  const inspectedYes = await inspectKnowledgeProposal(
    database.db,
    principal,
    withSupport.id,
  );

  expect(inspectedYes).toMatchObject({
    canReview: true,
    canAcceptAndConfirm: true,
  });
  assertContract("CBKnowledgeProposal", inspectedYes.proposal);
  expect(
    (inspectedYes.proposal as Record<string, unknown>).canAcceptAndConfirm,
  ).toBeUndefined();

  // getKnowledgeProposal keeps CBKnowledgeProposal closed
  assertContract(
    "CBKnowledgeProposal",
    await getKnowledgeProposal(database.db, principal, withSupport.id),
  );

  // 0 supports witnesses -> canAcceptAndConfirm: false
  const inspectedNo = await inspectKnowledgeProposal(
    database.db,
    principal,
    withoutSupport.id,
  );

  expect(inspectedNo).toMatchObject({
    canReview: true,
    canAcceptAndConfirm: false,
  });

  // getProposalReviewDetail exposes canAcceptAndConfirm and validates against HumanKnowledgeReviewDetail
  const detailYes = await getProposalReviewDetail(database.db, reviewerId, {
    kind: "knowledge",
    id: withSupport.id,
  });

  assertContract("HumanKnowledgeReviewDetail", detailYes);
  expect(detailYes).toMatchObject({
    kind: "knowledge",
    canAcceptAndConfirm: true,
  });

  // Revoke knowledge:confirm -> canAcceptAndConfirm becomes false while canReview stays true
  await database.pool.query(
    "UPDATE company_grants SET revoked_at=now(), revision=revision+1 WHERE company_id=$1 AND principal_id=$2 AND action='knowledge:confirm'",
    [companyId, reviewerId],
  );
  const inspectedRevoked = await inspectKnowledgeProposal(
    database.db,
    principal,
    withSupport.id,
  );

  expect(inspectedRevoked).toMatchObject({
    canReview: true,
    canAcceptAndConfirm: false,
  });
});
