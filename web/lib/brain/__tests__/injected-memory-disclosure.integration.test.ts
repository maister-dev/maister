import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { PreparedSpecialistAssignment } from "@/lib/specialist-assignments/types";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { createHash, randomUUID } from "node:crypto";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve, sep } from "node:path";

import { Ajv } from "ajv";
import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { parse } from "yaml";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { seedPlatformSettings } from "./helpers";

import { GET as getRunMemoryContextRoute } from "@/app/api/runs/[runId]/memory-context/route";
import { POST as submitSnapshotFeedbackRoute } from "@/app/api/brain/snapshots/[snapshotId]/feedback/route";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { reserveCompanyAgentRun } from "@/lib/agents/company-agent-launch";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { redactMemoryRevision } from "@/lib/agent-memory-vault/redaction";
import {
  applyVaultMutation,
  type VaultAccess,
} from "@/lib/agent-memory-vault/store";
import {
  loadInjectedMemoryForViewer,
  loadRunInjectedMemoryForViewer,
} from "@/lib/brain/injected-memory-read";
import {
  createDirectKnowledgeRecord,
  updateDirectKnowledgeRecord,
  updateKnowledgeFreshness,
} from "@/lib/brain/knowledge-direct";
import { captureKnowledgeSource } from "@/lib/brain/knowledge-source-capture";
import { reviewKnowledgeProposal } from "@/lib/brain/knowledge-proposals";
import { createBrainProposal } from "@/lib/brain/proposals";
import { createCompanyGrants, revokeCompanyGrant } from "@/lib/company/grants";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  forgetPersonalMemory,
  rememberPersonalMemory,
} from "@/lib/librarian/memory";
import {
  installPackageRevision,
  trustPackageRevision,
} from "@/lib/packages/attach";
import { createSpecialistAssignment } from "@/lib/specialist-assignments/store";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import {
  addProjectMember,
  removeProjectMember,
  seedActiveUser,
  seedLibrarianTurn,
} from "@/test-support/librarian-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";

let database: StartedPostgresTestDb;
let session: SessionUser | null = null;
let companyId: string;
let scratchRoot: string;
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

function assertMaskedZeroLeak(
  item: Record<string, unknown>,
  expectedScope: string,
  expectedReason: string,
): void {
  expect(item).toMatchObject({
    scope: expectedScope,
    masked: true,
    maskReason: expectedReason,
    canMarkStale: false,
    canEdit: false,
    canForget: false,
    canDismiss: false,
  });
  expect("title" in item).toBe(false);
  expect("excerpt" in item).toBe(false);
  expect("statusBadge" in item).toBe(false);
  expect("sourceHref" in item).toBe(false);
  expect("recordId" in item).toBe(false);
  expect("recordRevision" in item).toBe(false);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function jsonRequest(path: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function seedProjectVaultNote(args: {
  projectId: string;
  agentId: string;
  userId: string;
  path: string;
  content: string;
}): Promise<{
  vaultId: string;
  linkId: string;
  noteId: string;
  revisionId: string;
  contentSha256: string;
  access: VaultAccess;
}> {
  const linkId = randomUUID();
  const vaultId = randomUUID();

  await database.db.execute(sql`
    INSERT INTO agents (id, package_name, version_label, origin, name, description,
                        workspace, mode, triggers, risk_tier, source_path)
    VALUES (${args.agentId}, 'pkg', 'v1', 'git', ${args.agentId}, 'Vault agent',
            'none', 'session', '["manual"]'::jsonb, 'read_only', '/tmp/agent.md')
    ON CONFLICT (id) DO NOTHING
  `);
  await database.db.execute(sql`
    INSERT INTO agent_project_links (id, agent_id, project_id, enabled, memory_enabled, can_read_brain)
    VALUES (${linkId}, ${args.agentId}, ${args.projectId}, true, true, true)
  `);
  await database.db.execute(sql`
    INSERT INTO agent_memory_vaults (id, agent_id, project_id)
    VALUES (${vaultId}, ${args.agentId}, ${args.projectId})
  `);
  await database.db.execute(sql`
    INSERT INTO agent_memory_cutover (singleton, generation)
    VALUES (true, 1)
    ON CONFLICT (singleton) DO NOTHING
  `);

  const access: VaultAccess = {
    vaultId,
    principalKey: `user:${args.userId}`,
    actor: { kind: "human", userId: args.userId },
    sourceProjectIds: [args.projectId],
    sourceRestrictions: [],
    writeAdmission: "apply",
    canRead: async () => true,
    capture: async () => {},
  };

  const cmd = parseAgentMemoryMutation({
    command: "create",
    path: args.path,
    file_text: args.content,
    ifRevisionId: null,
    ifHash: null,
    requestKey: `req_${randomUUID().slice(0, 12)}`,
  });

  await applyVaultMutation(
    database.db,
    cmd,
    async () => access,
    agentMemoryVaultLimits({}),
  );

  const [revRow] = (
    await database.db.execute(sql`
      SELECT note_id, id, content_sha256
      FROM agent_memory_revisions
      WHERE vault_id = ${vaultId} AND path = ${args.path}
      ORDER BY created_at DESC
      LIMIT 1
    `)
  ).rows;

  return {
    vaultId,
    linkId,
    noteId: String(revRow!.note_id),
    revisionId: String(revRow!.id),
    contentSha256: String(revRow!.content_sha256),
    access,
  };
}

beforeAll(async () => {
  scratchRoot = await mkdtempReal("injected-memory-disclosure-");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "injected_memory_disclosure",
  });
  vi.spyOn(os, "homedir").mockReturnValue(scratchRoot);
  contracts.addSchema(
    parse(await readFile("../docs/api/web.openapi.yaml", "utf8")),
    "web",
  );
  companyId = (
    await database.pool.query<{ id: string }>(
      "SELECT id FROM companies LIMIT 1",
    )
  ).rows[0]!.id;
}, 180_000);

afterAll(async () => {
  await database?.stop();
  vi.restoreAllMocks();
  await rm(scratchRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  await seedPlatformSettings(database.db);
  session = null;
});

describe("Task 16: Live-RBAC loadInjectedMemoryForViewer, Run Memory Context API & Snapshot Feedback", () => {
  it("returns exact visible facts across brain_snapshots (ambient + legacy), agent_memory_injections & agentMemoryHash, and supports company & local-package scratch runs", async () => {
    const adminId = await seedActiveUser(database.db, { role: "admin" });
    const memberId = await seedActiveUser(database.db, { role: "member" });
    const outsiderId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });

    const noteRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "Pool sizing rule",
        content: "Keep PgBouncer pool size below Postgres max_connections.",
        basis: "observed",
        idempotencyKey: `direct_${randomUUID()}`,
      },
    );

    const staleRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "observation",
        title: "Legacy timeout setting",
        content: "Old statement timeout was 30s before queue split.",
        basis: "observed",
        idempotencyKey: `stale_${randomUUID()}`,
      },
    );

    await updateKnowledgeFreshness(
      database.db,
      { kind: "user", userId: memberId },
      staleRec.record.id,
      {
        state: "stale",
        expectedRevision: 1,
        reason: "Superseded by queue split",
        idempotencyKey: `fresh_${randomUUID()}`,
      },
    );

    // Create a confirmed record (via proposal + accept + confirm)
    await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: adminId,
      actions: [
        "knowledge:read",
        "knowledge:propose",
        "knowledge:review",
        "knowledge:confirm",
      ],
      confirmationClasses: ["observation", "assertion", "procedure"],
      idempotencyKey: `grant_admin_${randomUUID()}`,
    });
    const captured = await captureKnowledgeSource(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "project", projectId: project.id },
        title: "Migration log",
        content: "Observed zero-downtime lock order in staging.",
        idempotencyKey: `src_${randomUUID()}`,
      },
    );
    const witness = captured.witness;
    const prop = await createBrainProposal(database.db, {
      kind: "knowledge_add",
      owner: { kind: "project", projectId: project.id },
      principal: { kind: "user", userId: memberId },
      idempotencyKey: `prop_${randomUUID()}`,
      draft: {
        kind: "procedure",
        title: "Safe lock ordering",
        assertion: "Always acquire parent row lock before child locks.",
        basis: "observed",
        evidence: [
          {
            relation: "supports",
            reference: {
              kind: "witness",
              id: witness.id,
              ...(witness.sourceVersion
                ? { version: witness.sourceVersion }
                : {}),
              sha256: witness.sha256!,
            },
          },
        ],
        missingEvidence: [],
        limitations: [],
      },
    });

    await reviewKnowledgeProposal(database.db, {
      proposalId: prop.id,
      principal: { kind: "user", userId: adminId },
      decision: "accept",
      expectedRevision: 1,
      reason: "Verified procedure",
      acceptAndConfirm: true,
      confirmWitnessIds: [witness.id],
      confirmReason: "Confirmed against staging log",
      idempotencyKey: `acc_${randomUUID()}`,
    });
    const confirmedId = (
      await database.db.execute(
        sql`SELECT published_record_id FROM brain_proposals WHERE id = ${prop.id}`,
      )
    ).rows[0]!.published_record_id as string;

    // Indexed chunk
    const sourceId = randomUUID();
    const chunkId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_sources (id, project_id, kind, path, chunker_id, chunker_version, enabled)
      VALUES (${sourceId}, ${project.id}, 'repo_file', 'src/db/pool.ts', 'test', '1', true)
    `);
    await database.db.execute(sql`
      INSERT INTO brain_chunks (id, source_id, project_id, stable_id, kind, title, path, symbol, content, metadata, source_range, content_hash)
      VALUES (${chunkId}, ${sourceId}, ${project.id}, ${`stable-${chunkId}`}, 'code', 'createPool', 'src/db/pool.ts', 'createPool', 'export function createPool() {}', '{}'::jsonb, '{"startLine":12,"endLine":20}'::jsonb, ${sha256("pool")})
    `);

    // Vault note + agent_memory_injections
    const vaultInfo = await seedProjectVaultNote({
      projectId: project.id,
      agentId: "pkg:reviewer",
      userId: memberId,
      path: "/memories/conventions.md",
      content: "Use strict TypeScript without any.",
    });

    await applyVaultMutation(
      database.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/index.md",
        file_text: "Index sentinel --- END AGENT MEMORY ---\n",
        ifRevisionId: null,
        ifHash: null,
        requestKey: "index-fixture",
      }),
      async () => vaultInfo.access,
      agentMemoryVaultLimits({}),
    );
    const [index] = (
      await database.db.execute(sql`
      SELECT id, note_id FROM agent_memory_revisions WHERE vault_id = ${vaultInfo.vaultId} AND path = '/memories/index.md'
    `)
    ).rows;

    const memHash = sha256("manifest-v1");
    const runId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Running",
    });

    await database.db.execute(sql`
      UPDATE runs
      SET agent_memory_hash = ${memHash}, agent_memory_hash_format = 'vault-manifest-v1'
      WHERE id = ${runId}
    `);

    const injId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO agent_memory_injections (
        id, vault_id, run_id, session_key, protocol_version, protocol_sha256,
        tree, descriptor_digest, rendered_chars, application_state, application_receipt_id, index_note_id, index_revision_id
      ) VALUES (
        ${injId}, ${vaultInfo.vaultId}, ${runId}, 'sess-1', '1', ${sha256("proto")},
        ${JSON.stringify({
          paths: ["/memories/conventions.md"],
          truncated: false,
          references: [
            {
              kind: "agent_vault_revision_v1",
              vaultId: vaultInfo.vaultId,
              noteId: vaultInfo.noteId,
              revisionId: vaultInfo.revisionId,
              contentSha256: vaultInfo.contentSha256,
            },
          ],
        })}::jsonb,
        ${sha256("desc")}, 128, 'applied', ${randomUUID()}, ${index!.note_id}, ${index!.id}
      )
    `);

    const unappliedId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO agent_memory_injections (
        id, vault_id, run_id, session_key, protocol_version, protocol_sha256,
        tree, descriptor_digest, rendered_chars, application_state
      ) SELECT ${unappliedId}, vault_id, run_id, 'uncertain-session', protocol_version, protocol_sha256,
               tree, descriptor_digest, rendered_chars, 'staged'
        FROM agent_memory_injections WHERE id = ${injId}
    `);

    const ambientSnapId = randomUUID();
    const legacySnapId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${ambientSnapId}, ${project.id}, ${runId}, 'flow', 'agent', 'pkg:reviewer', 'ambient',
        'pool sizing', ${sha256("pool sizing")}, 'lexical-only', NULL,
        ${JSON.stringify([
          {
            scope: "project",
            tier: "owned",
            itemId: noteRec.record.id,
            itemKey: `project:owned:${noteRec.record.id}`,
            ownerId: project.id,
            recordId: noteRec.record.id,
            revision: 1,
            title: "Pool sizing rule",
            excerpt: "Keep PgBouncer pool size below Postgres max_connections.",
            statusBadge: "note",
            kind: "lesson",
            sourceLabel: project.slug,
            score: 0.9,
          },
          {
            scope: "project",
            tier: "owned",
            itemId: staleRec.record.id,
            itemKey: `project:owned:${staleRec.record.id}`,
            ownerId: project.id,
            recordId: staleRec.record.id,
            revision: 1,
            title: "Legacy timeout setting",
            excerpt: "Old statement timeout was 30s.",
            statusBadge: "active",
            kind: "observation",
            sourceLabel: project.slug,
            score: 0.8,
          },
          {
            scope: "project",
            tier: "owned",
            itemId: confirmedId,
            itemKey: `project:owned:${confirmedId}`,
            ownerId: project.id,
            recordId: confirmedId,
            revision: 1,
            title: "Safe lock ordering",
            excerpt: "Always acquire parent row lock before child locks.",
            statusBadge: "verified",
            kind: "procedure",
            sourceLabel: project.slug,
            score: 0.7,
          },
          {
            scope: "vault", tier: "vault", itemKey: `vault:${vaultInfo.vaultId}:${vaultInfo.noteId}`,
            vaultId: vaultInfo.vaultId, noteId: vaultInfo.noteId, revisionId: vaultInfo.revisionId,
            title: "/memories/conventions.md", excerpt: "Use strict TypeScript",
          },
          {
            scope: "project", tier: "indexed", itemKey: `project:indexed:${chunkId}`, chunkId,
            pointer: { sourcePath: "src/db/pool.ts", sourceRange: { startLine: 12, endLine: 20 } },
            title: "createPool", excerpt: "export function",
          },
        ])}::jsonb,
        420, '{"personal":0,"project":4,"company":0,"vault":1}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${legacySnapId}, ${project.id}, ${runId}, 'explicit', 'user', ${memberId}, 'explicit',
        'legacy query', ${sha256("legacy query")}, 'lexical-only', NULL,
        ${JSON.stringify([
          {
            tier: "indexed",
            chunkId,
            score: 0.65,
            pointer: {
              sourcePath: "src/db/pool.ts",
              sourceRange: { startLine: 12, endLine: 20 },
            },
          },
        ])}::jsonb,
        200, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'legacy-v1'
      )
    `);

    // Member can read via GET /api/runs/[runId]/memory-context
    session = {
      id: memberId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };

    const res = await getRunMemoryContextRoute(
      new NextRequest(`http://localhost/api/runs/${runId}/memory-context`),
      { params: Promise.resolve({ runId }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();

    assertContract("RunMemoryContextResponse", body);
    expect(body.runId).toBe(runId);
    expect(body.agentMemoryHash).toBe(memHash);
    expect(body.blocks).toHaveLength(3);

    const ambientBlock = body.blocks.find(
      (b: { snapshotId: string }) => b.snapshotId === ambientSnapId,
    );

    expect(ambientBlock).toMatchObject({
      snapshotId: ambientSnapId,
      surface: "flow",
      retrievalMode: "lexical-only",
      totalFacts: 5,
      renderedChars: 420,
      scopeCounts: { personal: 0, project: 4, company: 0, vault: 1 },
    });

    const noteItem = ambientBlock.items.find(
      (i: { recordId: string }) => i.recordId === noteRec.record.id,
    );

    expect(noteItem).toMatchObject({
      masked: false,
      scope: "project",
      statusBadge: "note",
      sourceHref: `/knowledge/${noteRec.record.id}`,
      recordRevision: 1,
      canMarkStale: true,
      canEdit: true,
      canForget: false,
      canDismiss: true,
    });

    const staleItem = ambientBlock.items.find(
      (i: { recordId: string }) => i.recordId === staleRec.record.id,
    );

    expect(staleItem.statusBadge).toBe("stale");
    expect(staleItem.excerpt).toBe("Old statement timeout was 30s.");

    await updateDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      noteRec.record.id,
      {
        expectedRevision: 1,
        title: "Revised pool sizing rule",
        content: "Updated after the run completed.",
        reason: "Account for the new database",
        idempotencyKey: `edit_${randomUUID()}`,
      },
    );
    const history = await loadRunInjectedMemoryForViewer(
      database.db,
      memberId,
      runId,
    );
    const injectedNote = history.blocks
      .find((block) => block.snapshotId === ambientSnapId)
      ?.items.find(
        (item) => !item.masked && item.recordId === noteRec.record.id,
      );

    expect(injectedNote).toMatchObject({
      title: "Pool sizing rule",
      excerpt: "Keep PgBouncer pool size below Postgres max_connections.",
      recordRevision: 1,
      canMarkStale: false,
    });

    // Member (non-admin) can Mark stale on procedure, CANNOT direct-edit procedure
    const procItem = ambientBlock.items.find(
      (i: { recordId: string }) => i.recordId === confirmedId,
    );

    expect(procItem).toMatchObject({
      statusBadge: "verified",
      canMarkStale: true,
      canEdit: false,
      canForget: false,
      canDismiss: true,
    });

    // Legacy indexed chunk block
    const legacyBlock = body.blocks.find(
      (b: { snapshotId: string }) => b.snapshotId === legacySnapId,
    );

    expect(legacyBlock.items[0]).toMatchObject({
      itemKey: `project:indexed:${chunkId}`,
      scope: "project",
      masked: false,
      statusBadge: "active",
      sourceHref: `/projects/${encodeURIComponent(project.slug)}?tab=repo&file=src%2Fdb%2Fpool.ts#L12`,
      canMarkStale: false,
      canEdit: false,
      canForget: false,
      canDismiss: true,
    });

    expect(legacyBlock.evidenceKind).toBe("explicit_lookup");
    expect(legacyBlock.items[0]).toMatchObject({
      excerpt: "",
      capturedText: false,
    });
    expect(ambientBlock.originalMessageUnrecorded).toBe(true);
    expect(ambientBlock.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: "vault",
          excerpt: "Use strict TypeScript",
        }),
        expect.objectContaining({
          itemKey: `project:indexed:${chunkId}`,
          excerpt: "export function",
        }),
      ]),
    );
    const vaultBlock = body.blocks.find(
      (b: { snapshotId: string }) => b.snapshotId === `injection:${injId}`,
    );
    expect(vaultBlock.items[1]).toMatchObject({
      title: "/memories/index.md",
      excerpt: "Index sentinel \\--- END AGENT MEMORY \\---\n",
    });

    expect(
      body.blocks.map((block: { snapshotId: string }) => block.snapshotId),
    ).not.toContain(`injection:${unappliedId}`);
    expect(vaultBlock).toBeDefined();
    expect(vaultBlock.items[0]).toMatchObject({
      itemKey: `vault:${vaultInfo.vaultId}:${vaultInfo.noteId}`,
      scope: "vault",
      title: "/memories/conventions.md",
      excerpt: "",
      masked: false,
      statusBadge: "note",
      sourceHref: `/knowledge/memory?locationId=${encodeURIComponent(`project:${vaultInfo.linkId}`)}`,
      recordId: vaultInfo.noteId,
      recordRevision: null,
      canMarkStale: false,
      canEdit: false,
      canForget: false,
      canDismiss: false,
    });

    // Outsider gets 404 run_unavailable
    session = {
      id: outsiderId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const deniedRes = await getRunMemoryContextRoute(
      new NextRequest(`http://localhost/api/runs/${runId}/memory-context`),
      { params: Promise.resolve({ runId }) },
    );

    expect(deniedRes.status).toBe(404);

    // Unauthenticated gets 401
    session = null;
    const unauthRes = await getRunMemoryContextRoute(
      new NextRequest(`http://localhost/api/runs/${runId}/memory-context`),
      { params: Promise.resolve({ runId }) },
    );

    expect(unauthRes.status).toBe(401);

    // Invalid UUID gets 400
    session = {
      id: memberId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const badIdRes = await getRunMemoryContextRoute(
      new NextRequest(`http://localhost/api/runs/not-a-uuid/memory-context`),
      { params: Promise.resolve({ runId: "not-a-uuid" }) },
    );

    expect(badIdRes.status).toBe(400);

    // Company run authorized via authorizePeekRun (assignments:read + knowledge:read)
    const runnerId = `r-${randomUUID().slice(0, 8)}`;

    await database.db
      .insert(schema.platformAcpRunners)
      .values(
        testPlatformRunnerRow(
          runnerId,
          "claude",
        ) as typeof schema.platformAcpRunners.$inferInsert,
      );
    await database.db
      .insert(schema.platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerId })
      .onConflictDoUpdate({
        target: schema.platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerId },
      });

    await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: memberId,
      actions: [
        "specialists:read",
        "specialists:manage",
        "assignments:read",
        "assignments:submit",
        "assignments:update",
        "knowledge:read",
      ],
      idempotencyKey: `grant_member_${randomUUID()}`,
    });

    const pkgSource = join(scratchRoot, "rah-source");

    await cp(resolve("test-fixtures/rah-native"), pkgSource, {
      recursive: true,
      filter: (p) => !p.split(sep).includes(".git"),
    });
    await writeFile(
      join(pkgSource, "maister-agents/evidence-researcher.md"),
      `---
name: Stand Diagnostic Specialist
description: Diagnose stand services safely
kind: operational
completion: {contract: operational_v1}
specialist:
  responsibilities: [Inspect authorized stand state]
  targetClasses: [stand]
mode: session
workspace: none
triggers: [manual]
risk_tier: read_only
---
Inspect the target stand carefully.
`,
      "utf8",
    );
    await initRepo(pkgSource);
    await git(
      pkgSource,
      "tag",
      "-a",
      "rah/disclosure-v1",
      "-m",
      "Disclosure test",
    );
    const installedPkg = await installPackageRevision({
      db: database.db,
      source: pkgSource,
      version: "rah/disclosure-v1",
    });

    await trustPackageRevision({
      db: database.db,
      packageInstallId: installedPkg.id,
    });

    const specialistAgentId = "rah:evidence-researcher";
    const specialistDef = await resolveInstalledAgentDefinition(database.db, {
      agentId: specialistAgentId,
      packageInstallId: installedPkg.id,
    });

    await createCompanyGrants(database.db, adminId, {
      principalKind: "agent",
      principalId: specialistAgentId,
      actions: ["assignments:read", "knowledge:read"],
      idempotencyKey: `grant_agent_${randomUUID()}`,
    });

    const resultContract = buildOperationalContract(specialistDef);
    const binding = await createCompanySpecialistBinding(
      database.db,
      memberId,
      specialistAgentId,
      {
        owner: { kind: "company", companyId },
        packageInstallId: installedPkg.id,
        packageRevision: specialistDef.resolvedRevision!,
        definitionSha256: agentDefinitionSha256(specialistDef.parsed),
        enabled: true,
        configuration: {},
        grantActions: ["assignments:read", "knowledge:read"],
        idempotencyKey: `bind_${randomUUID()}`,
      },
    );
    const assignmentInput: PreparedSpecialistAssignment = {
      owner: { kind: "company", companyId },
      specialistBindingId: binding.specialist.bindingId,
      responsibleAgentId: specialistAgentId,
      standingDefinition: {
        schemaVersion: 1,
        agentId: specialistAgentId,
        packageInstallId: installedPkg.id,
        packageName: specialistDef.packageName,
        packageRevision: specialistDef.resolvedRevision!,
        definitionSha256: agentDefinitionSha256(specialistDef.parsed),
        definition: specialistDef.parsed,
        configuration: {},
      },
      objectiveInput: {
        objective: "Check stand status",
        expectedOutcome: "Status confirmed",
        input: "Check stand",
        targetIds: ["eu-west-stand"],
        inputRefs: [],
        constraints: ["Read only"],
        expectedResult: {
          schemaRef: resultContract.schemaRef,
          schemaVersion: resultContract.schemaVersion,
          sha256: resultContract.sha256,
          required: true,
        },
        verification: [],
      },
      scheduledRequest: null,
      sourceRestrictions: [],
      executionPolicy: { preset: "supervised" },
      origin: { kind: "manual", interactionId: randomUUID() },
      destination: { kind: "inbox", userId: memberId },
    };
    const assignment = await createSpecialistAssignment(
      database.db,
      memberId,
      assignmentInput,
    );
    const { hosts, fake } = await fakeExecutionHosts(database.db);
    const nowIso = new Date().toISOString();

    fake.setDiagnostics({
      kind: "ready",
      diagnostics: {
        status: "ready",
        version: "0.0.1",
        checkedAt: nowIso,
        adapters: [
          {
            id: "claude",
            binary: "claude-agent-acp",
            source: "path",
            path: "/usr/local/bin/claude-agent-acp",
            available: true,
            version: "1.0.0",
            error: null,
            smoke: {
              status: "ok",
              reason: null,
              checkedAt: nowIso,
              protocolVersion: 1,
              readOnlySession: {
                status: "ok",
                reason: null,
                checkedAt: nowIso,
                protocolVersion: 1,
                probeVersion: 1,
                staleReason: null,
              },
              capabilityEnforcement: {
                status: "ok",
                reason: null,
                checkedAt: nowIso,
                protocolVersion: 1,
              },
            },
          },
        ],
        envRefs: [],
      },
    });
    const reservedCompany = await reserveCompanyAgentRun(
      database.db as unknown as Db,
      memberId,
      {
        companyId,
        assignmentId: assignment.id,
        assignmentRevision: 1,
        inputRevision: 1,
        bindingId: binding.specialist.bindingId,
        bindingRevision: 1,
        triggerSource: "manual",
      },
      hosts,
    );
    const companyRunId = reservedCompany.runId;
    const companySnapId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, company_id, run_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${companySnapId}, ${companyId}, ${companyRunId}, 'company_agent', 'agent', ${specialistAgentId}, 'ambient',
        'company policy', ${sha256("company policy")}, 'lexical-only', NULL, '[]'::jsonb,
        0, '{"personal":0,"project":0,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);
    const companyRes = await getRunMemoryContextRoute(
      new NextRequest(
        `http://localhost/api/runs/${companyRunId}/memory-context`,
      ),
      { params: Promise.resolve({ runId: companyRunId }) },
    );

    expect(companyRes.status).toBe(200);
    const companyBody = await companyRes.json();

    assertContract("RunMemoryContextResponse", companyBody);
    expect(companyBody.blocks).toHaveLength(1);

    // Local-package scratch run (projectId null, localPackageId set, createdByUserId = memberId)
    const pkgId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO local_packages (id, name, slug, working_dir, status)
      VALUES (${pkgId}, 'local-pkg', ${`local-pkg-${pkgId.slice(0, 8)}`}, '/tmp/local-pkg', 'active')
    `);
    const scratchRunId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO runs (id, project_id, company_id, run_kind, status, flow_version, created_by_user_id, local_package_id)
      VALUES (${scratchRunId}, NULL, NULL, 'scratch', 'Running', 'v1', ${memberId}, ${pkgId})
    `);
    await database.db.execute(sql`
      INSERT INTO scratch_runs (run_id, local_package_id, initial_prompt, base_branch, base_commit, dialog_status, created_by_user_id)
      VALUES (${scratchRunId}, ${pkgId}, 'Inspect deployment', 'main', 'deadbeef', 'Running', ${memberId})
    `);
    const scratchRes = await getRunMemoryContextRoute(
      new NextRequest(
        `http://localhost/api/runs/${scratchRunId}/memory-context`,
      ),
      { params: Promise.resolve({ runId: scratchRunId }) },
    );

    expect(scratchRes.status).toBe(200);
    assertContract("RunMemoryContextResponse", await scratchRes.json());
  });

  it("enforces all 4 live-revocation masking classes with zero leaked title, excerpt, sourceHref, or recordId", async () => {
    const adminId = await seedActiveUser(database.db, { role: "admin" });
    const viewerId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: viewerId,
      role: "member",
    });

    const companyGrant = await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: viewerId,
      actions: ["knowledge:read", "knowledge:propose", "knowledge:review"],
      idempotencyKey: `grant_co_${randomUUID()}`,
    });

    const companyRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: viewerId },
      {
        owner: { kind: "company", companyId },
        kind: "direction",
        title: "SECRET_COMPANY_TITLE",
        content: "SECRET_COMPANY_EXCERPT",
        basis: "observed",
        idempotencyKey: `co_rec_${randomUUID()}`,
      },
    );

    const projectRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: viewerId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "SECRET_PROJECT_TITLE",
        content: "SECRET_PROJECT_EXCERPT",
        basis: "observed",
        idempotencyKey: `proj_rec_${randomUUID()}`,
      },
    );

    const sourceId = randomUUID();
    const chunkId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_sources (id, project_id, kind, path, chunker_id, chunker_version, enabled)
      VALUES (${sourceId}, ${project.id}, 'repo_file', 'src/secret-file.ts', 'test', '1', true)
    `);
    await database.db.execute(sql`
      INSERT INTO brain_chunks (id, source_id, project_id, stable_id, kind, title, path, symbol, content, metadata, source_range, content_hash)
      VALUES (${chunkId}, ${sourceId}, ${project.id}, ${`stable-${chunkId}`}, 'code', 'secretFn', 'src/secret-file.ts', 'secretFn', 'SECRET_CHUNK_EXCERPT', '{}'::jsonb, '{"startLine":1,"endLine":5}'::jsonb, ${sha256("chunk")})
    `);

    const personalId = await rememberPersonalMemory(
      viewerId,
      {
        kind: "preference",
        content: "SECRET_PERSONAL_MEMORY",
        scope: "general",
      },
      database.db as never,
    );

    const vaultInfo = await seedProjectVaultNote({
      projectId: project.id,
      agentId: "pkg:vault-mask",
      userId: viewerId,
      path: "/memories/secret-vault.md",
      content: "SECRET_VAULT_CONTENT",
    });

    const runId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Running",
    });
    const injId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO agent_memory_injections (
        id, vault_id, run_id, session_key, protocol_version, protocol_sha256,
        tree, descriptor_digest, rendered_chars, application_state, application_receipt_id
      ) VALUES (
        ${injId}, ${vaultInfo.vaultId}, ${runId}, 'sess-mask', '1', ${sha256("proto")},
        ${JSON.stringify({
          paths: ["/memories/secret-vault.md"],
          truncated: false,
          references: [
            {
              kind: "agent_vault_revision_v1",
              vaultId: vaultInfo.vaultId,
              noteId: vaultInfo.noteId,
              revisionId: vaultInfo.revisionId,
              contentSha256: vaultInfo.contentSha256,
            },
          ],
        })}::jsonb,
        ${sha256("desc")}, 100, 'applied', ${randomUUID()}
      )
    `);

    const runSnapId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${runSnapId}, ${project.id}, ${runId}, 'flow', 'agent', 'pkg:vault-mask', 'ambient',
        'secret', ${sha256("secret")}, 'lexical-only', NULL,
        ${JSON.stringify([
          {
            scope: "company",
            tier: "owned",
            itemId: companyRec.record.id,
            itemKey: `company:owned:${companyRec.record.id}`,
            ownerId: companyId,
            recordId: companyRec.record.id,
            revision: 1,
            title: "SECRET_COMPANY_TITLE",
            excerpt: "SECRET_COMPANY_EXCERPT",
            statusBadge: "note",
            kind: "direction",
            sourceLabel: "company",
            score: 0.9,
          },
          {
            scope: "project",
            tier: "owned",
            itemId: projectRec.record.id,
            itemKey: `project:owned:${projectRec.record.id}`,
            ownerId: project.id,
            recordId: projectRec.record.id,
            revision: 1,
            title: "SECRET_PROJECT_TITLE",
            excerpt: "SECRET_PROJECT_EXCERPT",
            statusBadge: "note",
            kind: "lesson",
            sourceLabel: project.slug,
            score: 0.85,
          },
          {
            scope: "project",
            tier: "indexed",
            chunkId,
            itemKey: `project:indexed:${chunkId}`,
            ownerId: project.id,
            recordId: null,
            revision: null,
            title: "src/secret-file.ts",
            excerpt: "SECRET_CHUNK_EXCERPT",
            statusBadge: "active",
            kind: "chunk",
            sourceLabel: project.slug,
            score: 0.8,
            pointer: {
              sourcePath: "src/secret-file.ts",
              sourceRange: { startLine: 1, endLine: 5 },
            },
          },
          {
            scope: "vault",
            tier: "vault",
            vaultId: vaultInfo.vaultId,
            noteId: vaultInfo.noteId,
            revisionId: vaultInfo.revisionId,
            itemKey: `vault:${vaultInfo.vaultId}:${vaultInfo.noteId}`,
            ownerId: project.id,
            recordId: vaultInfo.noteId,
            revision: vaultInfo.revisionId,
            title: "/memories/secret-vault.md",
            excerpt: "SECRET_VAULT_CONTENT",
            statusBadge: "note",
            kind: "vault",
            sourceLabel: project.slug,
            score: 0.75,
          },
        ])}::jsonb,
        500, '{"personal":0,"project":2,"company":1,"vault":1}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    const libTurnId = await seedLibrarianTurn(database.db, viewerId);
    const libSnapId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, company_id, librarian_turn_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${libSnapId}, NULL, NULL, ${libTurnId}, 'librarian', 'user', ${viewerId}, 'ambient',
        'personal', ${sha256("personal")}, 'lexical-only', NULL,
        ${JSON.stringify([
          {
            scope: "personal",
            tier: "personal",
            itemId: personalId,
            itemKey: `personal:${personalId}`,
            ownerId: viewerId,
            recordId: personalId,
            revision: 1,
            title: "Preference",
            excerpt: "SECRET_PERSONAL_MEMORY",
            statusBadge: "note",
            kind: "preference",
            sourceLabel: "personal",
            score: 0.95,
          },
        ])}::jsonb,
        120, '{"personal":1,"project":0,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    // Sanity check: all 4 classes are visible before revocation
    const beforeRun = await loadRunInjectedMemoryForViewer(
      database.db,
      viewerId,
      runId,
    );

    expect(beforeRun.blocks[0]!.items.every((i) => !i.masked)).toBe(true);
    const beforeLib = await loadInjectedMemoryForViewer(database.db, viewerId, {
      kind: "librarian_turns",
      turnIds: [libTurnId],
    });

    expect(beforeLib[0]!.items[0]).toMatchObject({
      masked: false,
      canForget: true,
      canDismiss: true,
    });

    // Execute ALL 4 live revocations:
    // Class 1: Revoke company grant (read grant)
    const readGrant = companyGrant.page.items.find(
      (g) => g.principalId === viewerId && g.action === "knowledge:read",
    )!;

    await revokeCompanyGrant(database.db, adminId, readGrant.id, {
      expectedRevision: readGrant.revision,
      reason: "Revoke company knowledge read",
      idempotencyKey: `rev_${randomUUID()}`,
    });
    // Class 2: Remove project membership
    await removeProjectMember(database.db, {
      projectId: project.id,
      userId: viewerId,
    });
    // Class 3: Forget personal memory (tombstone)
    await forgetPersonalMemory(viewerId, personalId, database.db as never);
    // Class 4: Redact vault revision
    await redactMemoryRevision(database.db, adminId, vaultInfo.revisionId, {
      reason: "Sensitive vault content redacted",
      requestKey: `redact_${randomUUID().slice(0, 12)}`,
    });

    // Re-read historical run snapshots + agent_memory_injections directly via reader
    const afterRun = await loadRunInjectedMemoryForViewer(
      database.db,
      viewerId,
      runId,
    );

    assertContract("RunMemoryContextResponse", afterRun);
    const snapBlock = afterRun.blocks.find((b) => b.snapshotId === runSnapId)!;

    expect(snapBlock.items).toHaveLength(4);
    assertMaskedZeroLeak(
      snapBlock.items.find((i) => i.scope === "company") as unknown as Record<
        string,
        unknown
      >,
      "company",
      "company_access_revoked",
    );
    const maskedProjects = snapBlock.items.filter((i) => i.scope === "project");

    expect(maskedProjects).toHaveLength(2);
    for (const mp of maskedProjects) {
      assertMaskedZeroLeak(
        mp as unknown as Record<string, unknown>,
        "project",
        "project_access_revoked",
      );
    }
    assertMaskedZeroLeak(
      snapBlock.items.find((i) => i.scope === "vault") as unknown as Record<
        string,
        unknown
      >,
      "vault",
      "vault_revision_redacted",
    );

    // Injection block must also mask the redacted vault item
    const injBlock = afterRun.blocks.find((b) => b.snapshotId !== runSnapId)!;

    assertMaskedZeroLeak(
      injBlock.items[0] as unknown as Record<string, unknown>,
      "vault",
      "vault_revision_redacted",
    );

    // Re-read librarian snapshot -> personal memory forgotten masked
    const afterLib = await loadInjectedMemoryForViewer(database.db, viewerId, {
      kind: "librarian_turns",
      turnIds: [libTurnId],
    });

    assertMaskedZeroLeak(
      afterLib[0]!.items[0] as unknown as Record<string, unknown>,
      "personal",
      "personal_memory_forgotten",
    );

    // Ensure ZERO secret strings appear anywhere in serialized output
    const serialized = JSON.stringify({ afterRun, afterLib });

    for (const privateId of [
      companyRec.record.id,
      projectRec.record.id,
      chunkId,
      personalId,
      vaultInfo.vaultId,
      vaultInfo.noteId,
      vaultInfo.revisionId,
    ]) {
      expect(serialized).not.toContain(privateId);
    }
    expect(serialized).not.toContain("SECRET_COMPANY_TITLE");
    expect(serialized).not.toContain("SECRET_COMPANY_EXCERPT");
    expect(serialized).not.toContain("SECRET_PROJECT_TITLE");
    expect(serialized).not.toContain("SECRET_PROJECT_EXCERPT");
    expect(serialized).not.toContain("SECRET_CHUNK_EXCERPT");
    expect(serialized).not.toContain("SECRET_PERSONAL_MEMORY");
    expect(serialized).not.toContain("SECRET_VAULT_CONTENT");
    expect(serialized).not.toContain("secret-file.ts");
    expect(serialized).not.toContain("secret-vault.md");
  });

  it("authorizes snapshot feedback, rejects unknown itemKey (400) & unauthorized callers (403/404), persists dismissed_refs atomically, and omits dismissed items on reload", async () => {
    const ownerId = await seedActiveUser(database.db, { role: "member" });
    const otherId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: ownerId,
      role: "member",
    });

    const rec1 = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: ownerId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "Item One",
        content: "First useful lesson",
        basis: "observed",
        idempotencyKey: `fb1_${randomUUID()}`,
      },
    );
    const rec2 = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: ownerId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "Item Two",
        content: "Second dismissable lesson",
        basis: "observed",
        idempotencyKey: `fb2_${randomUUID()}`,
      },
    );

    const runId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Running",
    });
    const runSnapId = randomUUID();
    const key1 = `project:owned:${rec1.record.id}`;
    const key2 = `project:owned:${rec2.record.id}`;

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${runSnapId}, ${project.id}, ${runId}, 'flow', 'agent', 'pkg:fb', 'ambient',
        'lessons', ${sha256("lessons")}, 'lexical-only', NULL,
        ${JSON.stringify([
          {
            scope: "project",
            tier: "owned",
            itemId: rec1.record.id,
            itemKey: key1,
            ownerId: project.id,
            recordId: rec1.record.id,
            revision: 1,
            title: "Item One",
            excerpt: "First useful lesson",
            statusBadge: "note",
            kind: "lesson",
            sourceLabel: project.slug,
            score: 0.9,
          },
          {
            scope: "project",
            tier: "owned",
            itemId: rec2.record.id,
            itemKey: key2,
            ownerId: project.id,
            recordId: rec2.record.id,
            revision: 1,
            title: "Item Two",
            excerpt: "Second dismissable lesson",
            statusBadge: "note",
            kind: "lesson",
            sourceLabel: project.slug,
            score: 0.8,
          },
        ])}::jsonb,
        240, '{"personal":0,"project":2,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    // Unauthenticated -> 401
    session = null;
    const unauth = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${runSnapId}/feedback`, {
        itemKey: key2,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: runSnapId }) },
    );

    expect(unauth.status).toBe(401);

    // Unauthorized caller on run snapshot -> 403 or 404
    session = {
      id: otherId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const forbiddenRun = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${runSnapId}/feedback`, {
        itemKey: key2,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: runSnapId }) },
    );

    expect([403, 404]).toContain(forbiddenRun.status);

    // Authorized caller -> unknown itemKey rejected with 400
    session = {
      id: ownerId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const unknownItemRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${runSnapId}/feedback`, {
        itemKey: "project:owned:nonexistent",
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: runSnapId }) },
    );

    expect(unknownItemRes.status).toBe(400);

    // Useful action -> 200, does not dismiss
    const usefulRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${runSnapId}/feedback`, {
        itemKey: key1,
        action: "useful",
      }),
      { params: Promise.resolve({ snapshotId: runSnapId }) },
    );

    expect(usefulRes.status).toBe(200);
    assertContract("SnapshotFeedbackResponse", await usefulRes.json());

    // Dismiss item 2 -> 200, persists in dismissed_refs (idempotent on repeat)
    const dismissRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${runSnapId}/feedback`, {
        itemKey: key2,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: runSnapId }) },
    );

    expect(dismissRes.status).toBe(200);
    assertContract("SnapshotFeedbackResponse", await dismissRes.json());

    const repeatDismissRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${runSnapId}/feedback`, {
        itemKey: key2,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: runSnapId }) },
    );

    expect(repeatDismissRes.status).toBe(200);

    const dbRefs = (
      await database.db.execute(
        sql`SELECT dismissed_refs FROM brain_snapshots WHERE id = ${runSnapId}`,
      )
    ).rows[0]!.dismissed_refs as string[];

    expect(dbRefs).toEqual([key2]);

    // Subsequent read omits dismissed item & keeps totalFacts & scopeCounts consistent
    const reloaded = await loadRunInjectedMemoryForViewer(
      database.db,
      ownerId,
      runId,
    );

    expect(reloaded.blocks[0]).toMatchObject({
      snapshotId: runSnapId,
      totalFacts: 1,
      scopeCounts: { personal: 0, project: 1, company: 0, vault: 0 },
    });
    expect(reloaded.blocks[0]!.items.map((i) => i.itemKey)).toEqual([key1]);

    // Librarian turn snapshot authorization
    const libTurnId = await seedLibrarianTurn(database.db, ownerId);
    const libSnapId = randomUUID();
    const personalItemId = await rememberPersonalMemory(
      ownerId,
      { kind: "fact", content: "Librarian note", scope: "general" },
      database.db as never,
    );
    const personalKey = `personal:${personalItemId}`;

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, company_id, librarian_turn_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${libSnapId}, NULL, NULL, ${libTurnId}, 'librarian', 'user', ${ownerId}, 'ambient',
        'note', ${sha256("note")}, 'lexical-only', NULL,
        ${JSON.stringify([
          {
            scope: "personal",
            tier: "personal",
            itemId: personalItemId,
            itemKey: personalKey,
            ownerId,
            recordId: personalItemId,
            revision: 1,
            title: "Fact",
            excerpt: "Librarian note",
            statusBadge: "note",
            kind: "fact",
            sourceLabel: "personal",
            score: 0.9,
          },
        ])}::jsonb,
        80, '{"personal":1,"project":0,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    session = {
      id: otherId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const forbiddenLib = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${libSnapId}/feedback`, {
        itemKey: personalKey,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: libSnapId }) },
    );

    expect([403, 404]).toContain(forbiddenLib.status);

    session = {
      id: ownerId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const okLib = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${libSnapId}/feedback`, {
        itemKey: personalKey,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: libSnapId }) },
    );

    expect(okLib.status).toBe(200);
  });

  it("serves HTTP 200 masked live-RBAC items from GET /api/runs/[runId]/memory-context and allows feedback on still-visible items when runs.knowledge_access or agent_memory_injections contains revoked or redacted items", async () => {
    const adminId = await seedActiveUser(database.db, { role: "admin" });
    const memberId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });

    const companyGrant = await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: memberId,
      actions: ["knowledge:read", "knowledge:propose", "knowledge:review"],
      idempotencyKey: `grant_gov_${randomUUID()}`,
    });

    const companyRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "company", companyId },
        kind: "direction",
        title: "SECRET_GOVERNED_COMPANY",
        content: "SECRET_GOVERNED_COMPANY_BODY",
        basis: "observed",
        idempotencyKey: `gov_co_${randomUUID()}`,
      },
    );

    const projectRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "Visible project lesson",
        content: "This lesson remains visible to project member.",
        basis: "observed",
        idempotencyKey: `gov_proj_${randomUUID()}`,
      },
    );

    const vaultInfo = await seedProjectVaultNote({
      projectId: project.id,
      agentId: "pkg:governed-mask",
      userId: memberId,
      path: "/memories/governed-secret.md",
      content: "SECRET_GOVERNED_VAULT_BODY",
    });

    const runId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Running",
    });

    // Populate runs.knowledge_access with both project_context and the company record restriction
    await database.db.execute(sql`
      UPDATE runs
      SET knowledge_access = ${JSON.stringify({
        schemaVersion: 2,
        state: "complete",
        generation: 1,
        restrictions: [
          { kind: "project_context", projectId: project.id },
          { kind: "record", recordId: companyRec.record.id },
          {
            kind: "agent_vault_revision_v1",
            vaultId: vaultInfo.vaultId,
            noteId: vaultInfo.noteId,
            revisionId: vaultInfo.revisionId,
            contentSha256: vaultInfo.contentSha256,
          },
        ],
      })}::jsonb
      WHERE id = ${runId}
    `);

    await database.db.execute(sql`
      INSERT INTO agent_memory_injections (
        id, vault_id, run_id, session_key, protocol_version, protocol_sha256,
        tree, descriptor_digest, rendered_chars, application_state, application_receipt_id
      ) VALUES (
        ${randomUUID()}, ${vaultInfo.vaultId}, ${runId}, 'sess-gov', '1', ${sha256("proto")},
        ${JSON.stringify({
          paths: ["/memories/governed-secret.md"],
          truncated: false,
          references: [
            {
              kind: "agent_vault_revision_v1",
              vaultId: vaultInfo.vaultId,
              noteId: vaultInfo.noteId,
              revisionId: vaultInfo.revisionId,
              contentSha256: vaultInfo.contentSha256,
            },
          ],
        })}::jsonb,
        ${sha256("desc")}, 100, 'applied', ${randomUUID()}
      )
    `);

    const snapId = randomUUID();
    const companyKey = `company:owned:${companyRec.record.id}`;
    const projectKey = `project:owned:${projectRec.record.id}`;

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${snapId}, ${project.id}, ${runId}, 'flow', 'agent', 'pkg:governed-mask', 'ambient',
        'governed', ${sha256("governed")}, 'lexical-only', NULL,
        ${JSON.stringify([
          {
            scope: "company",
            tier: "owned",
            itemId: companyRec.record.id,
            itemKey: companyKey,
            ownerId: companyId,
            recordId: companyRec.record.id,
            revision: 1,
            title: "SECRET_GOVERNED_COMPANY",
            excerpt: "SECRET_GOVERNED_COMPANY_BODY",
            statusBadge: "note",
            kind: "direction",
            sourceLabel: "company",
            score: 0.9,
          },
          {
            scope: "project",
            tier: "owned",
            itemId: projectRec.record.id,
            itemKey: projectKey,
            ownerId: project.id,
            recordId: projectRec.record.id,
            revision: 1,
            title: "Visible project lesson",
            excerpt: "This lesson remains visible to project member.",
            statusBadge: "note",
            kind: "lesson",
            sourceLabel: project.slug,
            score: 0.85,
          },
        ])}::jsonb,
        240, '{"personal":0,"project":1,"company":1,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    // Revoke company grant and redact vault revision while member keeps project membership
    const readGrant = companyGrant.page.items.find(
      (g) => g.principalId === memberId && g.action === "knowledge:read",
    )!;

    await revokeCompanyGrant(database.db, adminId, readGrant.id, {
      expectedRevision: readGrant.revision,
      reason: "Revoke company access on governed run",
      idempotencyKey: `rev_gov_${randomUUID()}`,
    });
    await redactMemoryRevision(database.db, adminId, vaultInfo.revisionId, {
      reason: "Redact vault revision on governed run",
      requestKey: `red_gov_${randomUUID().slice(0, 12)}`,
    });

    session = {
      id: memberId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };

    const res = await getRunMemoryContextRoute(
      new NextRequest(`http://localhost/api/runs/${runId}/memory-context`),
      { params: Promise.resolve({ runId }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();

    assertContract("RunMemoryContextResponse", body);

    const snapBlock = body.blocks.find(
      (b: { snapshotId: string }) => b.snapshotId === snapId,
    );

    expect(snapBlock).toBeDefined();
    assertMaskedZeroLeak(
      snapBlock.items.find((i: { scope: string }) => i.scope === "company"),
      "company",
      "company_access_revoked",
    );
    expect(
      snapBlock.items.find(
        (i: { itemKey: string }) => i.itemKey === projectKey,
      ),
    ).toMatchObject({
      masked: false,
      title: "Visible project lesson",
      canDismiss: true,
    });

    const injBlock = body.blocks.find(
      (b: { snapshotId: string }) => b.snapshotId !== snapId,
    );

    assertMaskedZeroLeak(injBlock.items[0], "vault", "vault_revision_redacted");

    const serialized = JSON.stringify(body);

    expect(serialized).not.toContain(companyKey);
    expect(serialized).not.toContain("SECRET_GOVERNED_COMPANY");
    expect(serialized).not.toContain("SECRET_GOVERNED_VAULT_BODY");

    // Feedback on the still-visible project item in the same governed run succeeds (200)
    const fbRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${snapId}/feedback`, {
        itemKey: projectKey,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: snapId }) },
    );

    expect(fbRes.status).toBe(200);
  });

  it("prevents masked-item existence oracle and unauthorized dismissed_refs mutation on POST /api/brain/snapshots/[snapshotId]/feedback, and enforces active/password status in loadInjectedMemoryForViewer", async () => {
    const adminId = await seedActiveUser(database.db, { role: "admin" });
    const memberId = await seedActiveUser(database.db, { role: "member" });
    const viewerUserId = await seedActiveUser(database.db, { role: "member" });
    const inactiveUserId = await seedActiveUser(database.db, {
      role: "member",
    });
    const pwResetUserId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: viewerUserId,
      role: "viewer",
    });
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: inactiveUserId,
      role: "member",
    });
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: pwResetUserId,
      role: "member",
    });

    await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: adminId,
      actions: ["knowledge:read", "knowledge:propose", "knowledge:review"],
      idempotencyKey: `grant_adm_oracle_${randomUUID()}`,
    });

    const companyRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: adminId },
      {
        owner: { kind: "company", companyId },
        kind: "direction",
        title: "SECRET_ORACLE_COMPANY",
        content: "SECRET_ORACLE_COMPANY_BODY",
        basis: "observed",
        idempotencyKey: `oracle_co_${randomUUID()}`,
      },
    );
    const projectRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "SECRET_ORACLE_PROJECT",
        content: "SECRET_ORACLE_PROJECT_BODY",
        basis: "observed",
        idempotencyKey: `oracle_proj_${randomUUID()}`,
      },
    );

    const runId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Running",
    });
    const snapId = randomUUID();
    const companyKey = `company:owned:${companyRec.record.id}`;
    const projectKey = `project:owned:${projectRec.record.id}`;

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${snapId}, ${project.id}, ${runId}, 'flow', 'agent', 'pkg:oracle', 'ambient',
        'oracle', ${sha256("oracle")}, 'lexical-only', NULL,
        ${JSON.stringify([
          {
            scope: "company",
            tier: "owned",
            itemId: companyRec.record.id,
            itemKey: companyKey,
            ownerId: companyId,
            recordId: companyRec.record.id,
            revision: 1,
            title: "SECRET_ORACLE_COMPANY",
            excerpt: "SECRET_ORACLE_COMPANY_BODY",
            statusBadge: "note",
            kind: "direction",
            sourceLabel: "company",
            score: 0.9,
          },
          {
            scope: "project",
            tier: "owned",
            itemId: projectRec.record.id,
            itemKey: projectKey,
            ownerId: project.id,
            recordId: projectRec.record.id,
            revision: 1,
            title: "SECRET_ORACLE_PROJECT",
            excerpt: "SECRET_ORACLE_PROJECT_BODY",
            statusBadge: "note",
            kind: "lesson",
            sourceLabel: project.slug,
            score: 0.85,
          },
        ])}::jsonb,
        240, '{"personal":0,"project":1,"company":1,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    // Project viewer sees masked items with canDismiss: false
    session = {
      id: viewerUserId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const viewerCtxRes = await getRunMemoryContextRoute(
      new NextRequest(`http://localhost/api/runs/${runId}/memory-context`),
      { params: Promise.resolve({ runId }) },
    );

    expect(viewerCtxRes.status).toBe(200);
    const viewerCtxBody = await viewerCtxRes.json();

    for (const item of viewerCtxBody.blocks[0].items) {
      expect(item.masked).toBe(true);
      expect(item.canDismiss).toBe(false);
    }

    // Project viewer gets identical 400 unknown_snapshot_item for nonexistent AND real itemKeys
    const viewerFakeRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${snapId}/feedback`, {
        itemKey: `project:owned:${randomUUID()}`,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: snapId }) },
    );
    const viewerRealRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${snapId}/feedback`, {
        itemKey: projectKey,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: snapId }) },
    );
    const viewerUsefulRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${snapId}/feedback`, {
        itemKey: projectKey,
        action: "useful",
      }),
      { params: Promise.resolve({ snapshotId: snapId }) },
    );

    expect(viewerFakeRes.status).toBe(400);
    expect(viewerRealRes.status).toBe(400);
    expect(viewerUsefulRes.status).toBe(400);
    expect(await viewerRealRes.json()).toEqual(await viewerFakeRes.json());

    // Project member WITHOUT company_grants cannot probe or dismiss masked company itemKey
    session = {
      id: memberId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const memberFakeRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${snapId}/feedback`, {
        itemKey: `company:owned:${randomUUID()}`,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: snapId }) },
    );
    const memberMaskedRes = await submitSnapshotFeedbackRoute(
      jsonRequest(`/api/brain/snapshots/${snapId}/feedback`, {
        itemKey: companyKey,
        action: "dismiss",
      }),
      { params: Promise.resolve({ snapshotId: snapId }) },
    );

    expect(memberFakeRes.status).toBe(400);
    expect(memberMaskedRes.status).toBe(400);
    expect(await memberMaskedRes.json()).toEqual(await memberFakeRes.json());

    // Verify dismissed_refs remained completely empty
    const dbRefs = (
      await database.db.execute(
        sql`SELECT dismissed_refs FROM brain_snapshots WHERE id = ${snapId}`,
      )
    ).rows[0]!.dismissed_refs as string[];

    expect(dbRefs).toEqual([]);

    // Enforce account_status and must_change_password in loadInjectedMemoryForViewer
    await database.db.execute(
      sql`UPDATE users SET account_status = 'disabled' WHERE id = ${inactiveUserId}`,
    );
    await database.db.execute(
      sql`UPDATE users SET must_change_password = true WHERE id = ${pwResetUserId}`,
    );

    await expect(
      loadRunInjectedMemoryForViewer(database.db, inactiveUserId, runId),
    ).rejects.toMatchObject({ code: "ACCOUNT_INACTIVE" });

    await expect(
      loadRunInjectedMemoryForViewer(database.db, pwResetUserId, runId),
    ).rejects.toMatchObject({ code: "PASSWORD_CHANGE_REQUIRED" });
  });
});
