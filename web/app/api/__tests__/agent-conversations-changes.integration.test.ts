import type { DelegationSeedCtx } from "@/test-support/delegation-seed";
import type { PostgresTestDbTemplate } from "@/test-support/pg-container";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { getToken } from "next-auth/jwt";
import { afterAll, beforeAll, expect, it, vi, onTestFinished } from "vitest";

import {
  CONVERSATION_HTTP_ORIGIN as origin,
  createConversationRequest as request,
  createConversationSessionCookie,
  expectConversationJson as expectJson,
  expectConversationRefusal as expectRefusal,
  raceConfirmBehindLock,
  readHiddenConversationResponse as hiddenResponse,
} from "./helpers/agent-conversations-http-fixtures";
import { insertActivePrincipal } from "@/test-support/active-principal";
import {
  addProjectMember,
  removeProjectMember,
} from "@/test-support/librarian-seed";
import { startMainAndBrainPostgresTestDbTemplate } from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const secret = randomUUID();
let template: PostgresTestDbTemplate;
let currentDb: DelegationSeedCtx["db"];
const requestHeadersStore = new AsyncLocalStorage<Headers>();

function bindRoute<TReq extends Request, TContext, TRes extends Response>(
  handler: (req: TReq, context: TContext) => Promise<TRes>,
): (req: TReq, context: TContext) => Promise<TRes> {
  return (req, context) =>
    requestHeadersStore.run(req.headers, () => handler(req, context));
}

const sessionCookie = (id: string) =>
  createConversationSessionCookie(secret, id);

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => currentDb,
}));

vi.mock("@/auth", () => ({
  auth: async () => {
    const headers = new Headers({
      cookie: requestHeadersStore.getStore()?.get("cookie") ?? "",
    });
    const user = await getToken({ req: { headers }, secret });

    return user ? { user } : null;
  },
}));

vi.mock("next-auth", () => ({
  default: () => ({
    auth: async () => {
      const headers = new Headers({
        cookie: requestHeadersStore.getStore()?.get("cookie") ?? "",
      });
      const user = await getToken({ req: { headers }, secret });

      return user ? { user } : null;
    },
    signIn: vi.fn(),
    signOut: vi.fn(),
    handlers: {},
  }),
}));

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
  template = await startMainAndBrainPostgresTestDbTemplate({
    databaseName: "agent_conversation_changes_http",
    poolMax: 8,
  });
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await template?.stop();
});

async function changeWireCase() {
  const database = await template.createDatabase();

  currentDb = database.db;
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
  vi.stubEnv("DB_URL", database.databaseUrl);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await database.stop();
  });
  const { seedReviewableTurn } =
    await import("@/test-support/conversation-changes");
  const seed = await seedReviewableTurn(database);
  const { agentId, conversationId, turnId, userId, anchor } = seed;
  const { slug } = anchor.primary;
  const params = Promise.resolve({ slug, agentId, conversationId, turnId });
  const url =
    "/api/projects/" +
    slug +
    "/agents/" +
    encodeURIComponent(agentId) +
    "/conversations/" +
    conversationId +
    "/turns/" +
    turnId +
    "/changes/";
  const headers = {
    cookie: await sessionCookie(userId),
    origin,
    "content-type": "application/json",
  };
  const previewRoute = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/changes/preview/route")
    ).POST,
  );
  const confirmRoute = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/changes/confirm/route")
    ).POST,
  );
  const preview = (intent: unknown) =>
    previewRoute(
      request(url + "preview", {
        method: "POST",
        headers,
        body: JSON.stringify(intent),
      }),
      { params },
    );
  const confirm = (input: unknown, key?: string) =>
    confirmRoute(
      request(url + "confirm", {
        method: "POST",
        headers: key ? { ...headers, "Idempotency-Key": key } : headers,
        body: JSON.stringify(input),
      }),
      { params },
    );

  return { database, seed, preview, confirm };
}

it("IT-PAI-01 IT-EDGE-PAI-03 authenticates change previews and confirmation replays on the wire", async () => {
  const { database, seed, preview, confirm } = await changeWireCase();
  const note = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/memory/notes/route")
    ).GET,
  );

  await database.pool.query(
    "ALTER TABLE agent_memory_vaults ADD CONSTRAINT forbid_provisioning CHECK(false)",
  );
  const slug = seed.anchor.primary.slug;
  const lookup = await note(
    request(
      "/api/projects/" +
        slug +
        "/agents/" +
        encodeURIComponent(seed.agentId) +
        "/memory/notes?path=/memories/deploy.md",
      {
        headers: { cookie: await sessionCookie(seed.userId) },
      },
    ),
    { params: Promise.resolve({ slug, agentId: seed.agentId }) },
  );

  expect(lookup.status).toBe(404);
  expect(
    (await database.pool.query("SELECT id FROM agent_memory_vaults")).rows,
  ).toEqual([]);
  await database.pool.query(
    "ALTER TABLE agent_memory_vaults DROP CONSTRAINT forbid_provisioning",
  );
  const intent = {
    action: "vault_create",
    path: "deploy.md",
    rationale: "Reviewed workflow.",
    sourceHandles: seed.sourceHandles,
    base: null,
    body: "Always verify deployed versions.",
  };

  await expectRefusal(
    await preview({ ...intent, agentId: seed.agentId }),
    400,
    "CONFIG",
    "unknown_field",
  );
  await expectRefusal(
    await preview({ ...intent, base: {} }),
    400,
    "CONFIG",
    "invalid_body",
  );
  const proposed = (await expectJson(
    await preview(intent),
    200,
    "ProjectAgentConversationChangePreview",
  )) as { proof: string };
  const key = randomUUID();
  const input = { intent, proof: proposed.proof };

  await expectRefusal(
    await confirm(input),
    400,
    "CONFIG",
    "missing_idempotency_key",
  );
  await expectRefusal(
    await confirm(input, "key"),
    400,
    "CONFIG",
    "invalid_idempotency_key",
  );
  const receipt = await expectJson(
    await confirm(input, key),
    200,
    "ProjectAgentConversationChangeReceipt",
  );

  expect(
    await expectJson(
      await confirm(input, key),
      200,
      "ProjectAgentConversationChangeReceipt",
    ),
  ).toEqual(receipt);
  await expectRefusal(
    await confirm({ ...input, intent: { ...intent, body: "Replaced" } }, key),
    409,
    "CONFLICT",
    "idempotency_payload_mismatch",
  );
  await database.pool.query(
    "UPDATE project_members SET role='member' WHERE project_id=$1",
    [seed.projectId],
  );
  await expectRefusal(
    await confirm(input, key),
    403,
    "UNAUTHORIZED",
    "forbidden_action",
  );
  await database.pool.query("DELETE FROM hitl_requests WHERE id=$1", [
    seed.hitlId,
  ]);
  expect(await hiddenResponse(await preview(intent))).toEqual(
    await hiddenResponse(await confirm(input, key)),
  );
}, 120_000);

async function installPromptPackage({
  database,
  seed,
}: Awaited<ReturnType<typeof changeWireCase>>) {
  const { pool } = database;
  const { projectId, agentId } = seed;
  const { renderAgentDefinition } = await import("@/lib/agents/definition");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const root = await mkdtempReal("review-package-");

  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const [packageName, name] = agentId.split(":");
  const install = randomUUID();
  const inherited = "Verify the change against the project contract.\n";

  await mkdir(root + "/maister-agents");
  await writeFile(
    root + "/maister-agents/" + name + ".md",
    renderAgentDefinition({
      id: agentId,
      name: "Designer",
      description: "Spec report",
      mode: "session",
      workspace: "repo_read",
      riskTier: "read_only",
      triggers: ["manual"],
      prompt: inherited,
    }),
  );
  await pool.query(
    `INSERT INTO package_installs
    (id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status)
    VALUES ($1,'github.com/test/review',$2,'v2.0.0','pin-2','{}','digest',$3,'Installed','trusted')`,
    [install, packageName, root],
  );
  await pool.query(
    `INSERT INTO project_package_attachments(id,project_id,package_name,package_install_id)
    VALUES ($1,$2,$3,$4)`,
    [randomUUID(), projectId, packageName, install],
  );

  return inherited;
}

it("IT-PAI-04 permits extending verified current instructions without exporting historical-only or private text", async () => {
  const wire = await changeWireCase();
  const { database, seed, preview, confirm } = wire;
  const { readBindingImpact } = await import("@/lib/agents/binding-review");
  const { prompt, promptSha256 } = seed.anchor.primary.projectAgentProfile;
  const replacement = async (priorPromptSha256: string | null) => ({
    action: "prompt_replace",
    base: {
      ...(await readBindingImpact(seed.db, seed.actor)).guard,
      priorPromptSha256,
    },
    rationale: "Require evidence when handing off.",
    prompt: prompt + "\nCite the exact verification check.",
    sourceHandles: seed.sourceHandles,
  });
  const refused = async (change: unknown) =>
    expectRefusal(
      await preview(change),
      422,
      "PRECONDITION",
      "source_not_exportable",
    );

  await installPromptPackage(wire);
  await refused(await replacement(null));
  await database.pool.query(
    "UPDATE agent_project_links SET prompt_override=$2,link_revision=link_revision+1 WHERE id=$1",
    [seed.fixture.linkId, prompt],
  );
  const intent = await replacement(promptSha256);

  for (const text of [
    "PRIVATE reason?",
    "No recorded reason",
    "https://user:password@example.com",
  ])
    await refused({ ...intent, prompt: intent.prompt + "\n" + text });
  await refused({
    action: "vault_create",
    base: null,
    path: "review.md",
    body: intent.prompt,
    rationale: intent.rationale,
    sourceHandles: intent.sourceHandles,
  });
  const proposed = (await expectJson(
    await preview(intent),
    200,
    "ProjectAgentConversationChangePreview",
  )) as { proof: string };

  expect(proposed).toMatchObject({
    before: prompt,
    after: intent.prompt,
    instructions: {
      currentSha256: promptSha256,
      historicalSha256: promptSha256,
    },
  });
  expect(
    await expectJson(
      await confirm({ intent, proof: proposed.proof }, randomUUID()),
      200,
      "ProjectAgentConversationChangeReceipt",
    ),
  ).toMatchObject({ destination: "project_instructions", state: "applied" });
  expect(
    (
      await database.pool.query(
        "SELECT prompt_override FROM agent_project_links WHERE id=$1",
        [seed.fixture.linkId],
      )
    ).rows,
  ).toEqual([{ prompt_override: intent.prompt }]);
}, 120_000);

it("IT-EDGE-PAI-03 binds prompt confirmation and its private receipt atomically across concurrent HTTP replay, failure and revocation", async () => {
  const wire = await changeWireCase();
  const { database, seed, preview, confirm } = wire;
  const { pool } = database;
  const { projectId, fixture, db, userId } = seed;
  const { getConversation } =
    await import("@/lib/agent-conversations/thread-store");
  const offeredActions = async () =>
    (await getConversation(db, seed.owner, () => ({ limit: 1 }))).turns.items[0]
      .actions;

  expect(await offeredActions()).toContain("preview_change");
  const { readBindingImpact } = await import("@/lib/agents/binding-review");
  const inherited = await installPromptPackage(wire);
  const { guard } = await readBindingImpact(db, seed.actor);
  const intent = {
    action: "prompt_replace",
    base: { ...guard, priorPromptSha256: null },
    rationale: "Establish a project-wide verification rule.",
    prompt: "Cite the exact verification check before handing work off.",
    sourceHandles: seed.sourceHandles,
  };
  const proposed = (await expectJson(
    await preview(intent),
    200,
    "ProjectAgentConversationChangePreview",
  )) as { proof: string };

  expect(proposed).toMatchObject({
    before: inherited,
    after: intent.prompt,
    instructions: {
      inherited,
      historical: "Original persona",
      historicalOrigin: "project",
      currentOrigin: "package",
    },
  });
  const key = randomUUID();
  const submit = () => confirm({ intent, proof: proposed.proof }, key);
  const effects = async () =>
    (
      await pool.query(
        `SELECT l.prompt_override AS prompt,l.link_revision AS revision,
      (SELECT count(*)::int FROM project_agent_conversation_change_receipts) receipts
    FROM agent_project_links l WHERE id=$1`,
        [fixture.linkId],
      )
    ).rows[0];
  const original = await effects();

  expect(original).toEqual({
    prompt: null,
    revision: guard.expectedRevision,
    receipts: 0,
  });
  await expectRefusal(
    await preview({ ...intent, toolAuthorityOverride: {} }),
    400,
    "CONFIG",
    "unknown_field",
  );
  await expectRefusal(
    await confirm(
      {
        intent: { ...intent, prompt: "Unreviewed override" },
        proof: proposed.proof,
      },
      key,
    ),
    409,
    "CONFLICT",
    "preview_mismatch",
  );
  await pool.query(
    "ALTER TABLE project_agent_conversation_change_receipts ADD CONSTRAINT fail_after_override CHECK(false)",
  );
  const failure = await expectJson(
    await submit(),
    500,
    "ProjectAgentConversationErrorBody",
  );

  expect(JSON.stringify(failure)).not.toContain(intent.prompt);
  expect(await effects()).toEqual(original);
  await pool.query(
    "ALTER TABLE project_agent_conversation_change_receipts DROP CONSTRAINT fail_after_override",
  );
  const [response, concurrent] = await raceConfirmBehindLock(
    pool,
    seed.owner.turnId,
    key,
    submit,
  );
  const receipt = await expectJson(
    response,
    200,
    "ProjectAgentConversationChangeReceipt",
  );

  expect(receipt).toEqual({
    destination: "project_instructions",
    state: "applied",
    id: fixture.linkId,
    revision: String(original.revision + 1),
  });
  expect(
    await expectJson(concurrent, 200, "ProjectAgentConversationChangeReceipt"),
  ).toEqual(receipt);
  expect(
    await expectJson(
      await submit(),
      200,
      "ProjectAgentConversationChangeReceipt",
    ),
  ).toEqual(receipt);
  await expectRefusal(
    await confirm(
      {
        intent: { ...intent, prompt: "Changed after commit" },
        proof: proposed.proof,
      },
      key,
    ),
    409,
    "CONFLICT",
    "idempotency_payload_mismatch",
  );
  await expectRefusal(
    await preview(intent),
    409,
    "CONFLICT",
    "binding_changed",
  );
  await pool.query(
    "UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2",
    [projectId, userId],
  );
  expect(await offeredActions()).not.toContain("preview_change");
  await expectRefusal(await submit(), 403, "UNAUTHORIZED", "forbidden_action");
  expect(await effects()).toEqual({
    prompt: intent.prompt,
    revision: original.revision + 1,
    receipts: 1,
  });
}, 120_000);

it("IT-PAI-05 IT-EDGE-PAI-03 binds exact vault promotion to one HTTP receipt and refuses native review after a missing dependency", async () => {
  const { database, seed, preview, confirm } = await changeWireCase();
  const { pool } = database;
  const { seedPromotionSource } =
    await import("@/test-support/conversation-promotion");
  const { intent, wording } = await seedPromotionSource(database, seed);
  const effects = async () =>
    (
      await pool.query(`SELECT
    (SELECT count(*)::int FROM agent_memory_promotions) promotions,
    (SELECT count(*)::int FROM brain_evidence_witnesses) witnesses,
    (SELECT count(*)::int FROM brain_proposals) proposals,
    (SELECT count(*)::int FROM project_agent_conversation_change_receipts WHERE action_kind='promote') receipts`)
    ).rows[0];

  await expectRefusal(
    await preview({
      ...intent,
      base: { ...intent.base, contentSha256: "f".repeat(64) },
    }),
    409,
    "CONFLICT",
    "base_revision_stale",
  );
  const proposed = (await expectJson(
    await preview(intent),
    200,
    "ProjectAgentConversationChangePreview",
  )) as { proof: string };

  expect(proposed).toMatchObject({
    destination: "knowledge_add",
    before: null,
    after: wording,
  });
  const key = randomUUID();
  const submit = () => confirm({ intent, proof: proposed.proof }, key);

  await pool.query(
    "ALTER TABLE project_agent_conversation_change_receipts ADD CONSTRAINT fail_promotion CHECK(action_kind<>'promote')",
  );
  const failed = await expectJson(
    await submit(),
    500,
    "ProjectAgentConversationErrorBody",
  );

  expect(JSON.stringify(failed)).not.toContain(wording);
  expect(await effects()).toEqual({
    promotions: 0,
    witnesses: 0,
    proposals: 0,
    receipts: 0,
  });
  await pool.query(
    "ALTER TABLE project_agent_conversation_change_receipts DROP CONSTRAINT fail_promotion",
  );
  const pair = await raceConfirmBehindLock(
    pool,
    seed.owner.turnId,
    key,
    submit,
  );
  const receipt = (await expectJson(
    pair[0],
    200,
    "ProjectAgentConversationChangeReceipt",
  )) as { id: string };

  expect(receipt).toMatchObject({
    destination: "knowledge_add",
    state: "pending",
    revision: null,
  });
  for (const response of [pair[1], await submit()])
    expect(
      await expectJson(response, 200, "ProjectAgentConversationChangeReceipt"),
    ).toEqual(receipt);
  await expectRefusal(
    await confirm(
      { intent: { ...intent, destination: "brain" }, proof: proposed.proof },
      key,
    ),
    409,
    "CONFLICT",
    "idempotency_payload_mismatch",
  );
  expect(await effects()).toEqual({
    promotions: 1,
    witnesses: 1,
    proposals: 1,
    receipts: 1,
  });
  const { listProposalReviews, readProposalReviewCounter } =
    await import("@/lib/queries/knowledge-memory-reviews");
  const pending = async () =>
    (await listProposalReviews(seed.db, seed.userId, { limit: 10 })).items;
  const count = async () =>
    (await readProposalReviewCounter(seed.db, seed.userId)).reviews;

  expect(await pending()).toMatchObject([
    { id: receipt.id, kind: "knowledge" },
  ]);
  expect(await count()).toBe(1);
  await pool.query("DELETE FROM hitl_requests WHERE id=$1", [seed.hitlId]);
  expect(await pending()).toEqual([]);
  expect(await count()).toBe(0);
  expect(await hiddenResponse(await submit())).toEqual(
    await hiddenResponse(await preview(intent)),
  );
  const { reviewKnowledgeProposal } =
    await import("@/lib/brain/knowledge-proposals");

  await expect(
    reviewKnowledgeProposal(seed.db, {
      principal: { kind: "user", userId: seed.userId },
      proposalId: receipt.id,
      expectedRevision: 1,
      decision: "accept",
      reason: "Review after withdrawal",
      idempotencyKey: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION" });
  expect(
    (
      await pool.query(
        "SELECT status,published_record_id FROM brain_proposals WHERE id=$1",
        [receipt.id],
      )
    ).rows,
  ).toEqual([{ status: "pending", published_record_id: null }]);
}, 120_000);
