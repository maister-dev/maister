import type { Db } from "@/lib/execution-host/db";
import type { PreparedSpecialistAssignment } from "@/lib/specialist-assignments/types";

import { randomUUID } from "node:crypto";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve, sep } from "node:path";

import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { stringify } from "yaml";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { reserveCompanyAgentRun } from "@/lib/agents/company-agent-launch";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { createCompanyFlowBinding } from "@/lib/agents/company-flow-bindings";
import { reserveCompanyFlowRun } from "@/lib/agents/company-flow-launch";
import { parseAgentDefinition } from "@/lib/agents/definition";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { startAgentSession } from "@/lib/agents/launch";
import {
  AMBIENT_PROMPT_HEADER,
  resetAmbientFailureCache,
} from "@/lib/brain/ambient-context";
import { resetHybridSearchCircuitBreaker } from "@/lib/brain/hybrid-search";
import { createDirectKnowledgeRecord } from "@/lib/brain/knowledge-direct";
import {
  createKnowledgeProposal,
  reviewKnowledgeProposal,
} from "@/lib/brain/knowledge-proposals";
import { createCompanyGrants, revokeCompanyGrant } from "@/lib/company/grants";
import * as schema from "@/lib/db/schema";
import { MAISTER_ENGINE_VERSION } from "@/lib/flows/engine-version";
import * as engine from "@/lib/flows/engine-version";
import { runFlow } from "@/lib/flows/runner";
import {
  installPackageRevision,
  trustPackageRevision,
} from "@/lib/packages/attach";
import { resolveFlowExportContract } from "@/lib/run-results/flow-export";
import { createSpecialistAssignment } from "@/lib/specialist-assignments/store";
import {
  fakeExecutionHosts,
  type FakeCall,
} from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";

let database: StartedPostgresTestDb;
let root: string;
let adminId: string;
let userId: string;
let companyId: string;
let runnerId: string;
let installedId: string;
let packagePinRev: string;
let packageName: string;
let standaloneAgentId: string;
let flowCoordinatorAgentId: string;
let standaloneBindingId: string;
let coordinatorBindingId: string;
let coordinatorFlowRevId: string;
let flowManifestDigest: string;
let standaloneResultContract: ReturnType<typeof buildOperationalContract>;
let flowResultContract: NonNullable<
  Awaited<ReturnType<typeof resolveFlowExportContract>>
>;

vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
  closeDb: async () => {},
}));

async function ensureCompanyReadGrant(
  principalType: "user" | "agent",
  principalId: string,
): Promise<string> {
  const existing = await database.db.execute(sql`
    SELECT id FROM company_grants
    WHERE company_id = ${companyId}
      AND principal_type = ${principalType}
      AND principal_id = ${principalId}
      AND action = 'knowledge:read'
      AND revoked_at IS NULL
    LIMIT 1
  `);

  if (existing.rows[0]?.id) return String(existing.rows[0].id);

  await createCompanyGrants(database.db, adminId, {
    principalKind: principalType,
    principalId,
    actions: ["knowledge:read"],
    idempotencyKey: randomUUID(),
  });

  const created = await database.db.execute(sql`
    SELECT id FROM company_grants
    WHERE company_id = ${companyId}
      AND principal_type = ${principalType}
      AND principal_id = ${principalId}
      AND action = 'knowledge:read'
      AND revoked_at IS NULL
    LIMIT 1
  `);

  return String(created.rows[0]!.id);
}

async function revokeKnowledgeReadGrant(
  principalType: "user" | "agent",
  principalId: string,
): Promise<void> {
  const rows = await database.db.execute(sql`
    SELECT id, revision FROM company_grants
    WHERE company_id = ${companyId}
      AND principal_type = ${principalType}
      AND principal_id = ${principalId}
      AND action = 'knowledge:read'
      AND revoked_at IS NULL
  `);

  for (const row of rows.rows) {
    await revokeCompanyGrant(database.db, adminId, String(row.id), {
      expectedRevision: Number(row.revision),
      reason: "negative authority matrix test",
      idempotencyKey: randomUUID(),
    });
  }
}

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "maister_ambient_company_specialists",
  });
  root = await mkdtempReal("ambient-company-specialists-");
  vi.stubEnv("MAISTER_WORKTREES_ROOT", join(root, "worktrees"));
  vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
  vi.spyOn(os, "homedir").mockReturnValue(root);

  adminId = await seedActiveUser(database.db, { role: "admin" });
  userId = await seedActiveUser(database.db, { role: "member" });

  const companyRow = await database.db.execute(
    sql`SELECT id FROM companies LIMIT 1`,
  );

  companyId = String(companyRow.rows[0]!.id);

  runnerId = `r-${randomUUID().slice(0, 8)}`;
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
    .values({
      id: "singleton",
      defaultRunnerId: runnerId,
      ambientMemoryEnabled: true,
    })
    .onConflictDoUpdate({
      target: schema.platformRuntimeSettings.id,
      set: { defaultRunnerId: runnerId, ambientMemoryEnabled: true },
    });

  await createCompanyGrants(database.db, adminId, {
    principalKind: "user",
    principalId: userId,
    actions: [
      "specialists:read",
      "specialists:manage",
      "assignments:read",
      "assignments:submit",
      "assignments:update",
      "knowledge:read",
      "knowledge:propose",
      "knowledge:review",
    ],
    idempotencyKey: randomUUID(),
  });

  const source = join(root, "source");

  await cp(resolve("test-fixtures/rah-native"), source, {
    recursive: true,
    filter: (p) => !p.split(sep).includes(".git"),
  });

  const primaryAgentMd = `---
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
`;

  await writeFile(
    join(source, "maister-agents/evidence-researcher.md"),
    primaryAgentMd,
    "utf8",
  );

  const flowAgentMd = `---
name: Stand Flow Coordinator
description: Coordinate stand diagnosis flow
specialist:
  responsibilities: [Coordinate authorized diagnosis]
  targetClasses: [stand]
flow: rah-control
mode: session
workspace: none
triggers: [manual, flow]
risk_tier: read_only
---
Coordinate the diagnostic flow.
`;

  await writeFile(
    join(source, "maister-agents/flow-coordinator.md"),
    flowAgentMd,
    "utf8",
  );

  const flowManifest = {
    schemaVersion: 1,
    name: "rah-control",
    compat: { engine_min: "3.12.0", engine_max: MAISTER_ENGINE_VERSION },
    execution: { workspace: "none", completion: "result" },
    result: {
      export: {
        schema: "./schemas/evidence-findings.v1.json",
        native_contract: "evidence_findings_v1",
        from: ["diagnose"],
        required: true,
      },
    },
    nodes: [
      {
        id: "diagnose",
        type: "ai_coding",
        action: {
          prompt:
            "Diagnose {{ assignment.objective }} on {{ assignment.input }}.\nfixture-output:" +
            JSON.stringify({
              bytes: 0,
              text:
                "```json maister:output\n" +
                JSON.stringify({
                  schemaVersion: 1,
                  findings: [],
                  knowledgeProposals: [],
                  selection: [],
                }) +
                "\n```",
            }),
        },
        output: {
          result: {
            schema: "./schemas/evidence-findings.v1.json",
            required: true,
          },
        },
        transitions: { success: "done" },
      },
    ],
  };

  await writeFile(
    join(source, "flows/rah-control/flow.yaml"),
    stringify(flowManifest),
    "utf8",
  );

  await initRepo(source);
  await git(source, "tag", "-a", "rah/ambient-v1", "-m", "Ambient test");

  const installed = await installPackageRevision({
    db: database.db,
    source,
    version: "rah/ambient-v1",
  });

  await trustPackageRevision({
    db: database.db,
    packageInstallId: installed.id,
  });

  installedId = installed.id;
  standaloneAgentId = "rah:evidence-researcher";
  flowCoordinatorAgentId = "rah:flow-coordinator";

  const standaloneDef = await resolveInstalledAgentDefinition(database.db, {
    agentId: standaloneAgentId,
    packageInstallId: installedId,
  });

  packagePinRev = standaloneDef.resolvedRevision!;
  packageName = standaloneDef.packageName;
  standaloneResultContract = buildOperationalContract(standaloneDef);

  const standaloneBinding = await createCompanySpecialistBinding(
    database.db,
    userId,
    standaloneAgentId,
    {
      owner: { kind: "company", companyId },
      packageInstallId: installedId,
      packageRevision: packagePinRev,
      definitionSha256: agentDefinitionSha256(standaloneDef.parsed),
      enabled: true,
      configuration: {},
      grantActions: ["knowledge:read", "knowledge:propose"],
      idempotencyKey: randomUUID(),
    },
  );

  standaloneBindingId = standaloneBinding.specialist.bindingId;

  const flowRow = (
    await database.pool.query<{
      id: string;
      manifest_digest: string;
      installed_path: string;
    }>(
      "SELECT id, manifest_digest, installed_path FROM flow_revisions WHERE flow_ref_id = 'rah-f-rah-control' AND resolved_revision = $1",
      [packagePinRev],
    )
  ).rows[0]!;

  coordinatorFlowRevId = flowRow.id;
  flowManifestDigest = flowRow.manifest_digest;

  const flowDef = parseAgentDefinition(
    flowCoordinatorAgentId,
    await readFile(
      join(flowRow.installed_path, "../../maister-agents/flow-coordinator.md"),
      "utf8",
    ).catch(async () =>
      readFile(join(source, "maister-agents/flow-coordinator.md"), "utf8"),
    ),
  );

  const coordSpecialist = await createCompanySpecialistBinding(
    database.db,
    userId,
    flowCoordinatorAgentId,
    {
      owner: { kind: "company", companyId },
      packageInstallId: installedId,
      packageRevision: packagePinRev,
      definitionSha256: agentDefinitionSha256(flowDef),
      coordinatorFlowRevisionId: coordinatorFlowRevId,
      enabled: true,
      configuration: {},
      grantActions: ["knowledge:read", "knowledge:propose"],
      idempotencyKey: randomUUID(),
    },
  );

  const compatSpy = vi.spyOn(engine, "isEngineCompatible").mockReturnValue({
    compatible: true,
    reason: null,
  });

  try {
    const coordinator = await createCompanyFlowBinding(database.db, userId, {
      owner: { kind: "company", companyId },
      specialistBindingId: coordSpecialist.specialist.bindingId,
      specialistRevision: coordSpecialist.specialist.configRevision,
      flowRevisionId: coordinatorFlowRevId,
      manifestSha256: flowManifestDigest,
      execution: { workspace: "none", completion: "result" },
      enabled: true,
      roleMappings: {},
      idempotencyKey: randomUUID(),
    });

    coordinatorBindingId = coordinator.binding.id;
    (
      globalThis as unknown as {
        __coordSpecBindingId?: string;
      }
    ).__coordSpecBindingId = coordSpecialist.specialist.bindingId;
  } finally {
    compatSpy.mockRestore();
  }

  flowResultContract = (await resolveFlowExportContract({
    flowRefId: "rah-f-rah-control",
    manifest: flowManifest as never,
    revision: {
      id: coordinatorFlowRevId,
      installedPath: flowRow.installed_path,
      resolvedRevision: packagePinRev,
    },
  }))!;
}, 180_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await database?.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  resetAmbientFailureCache();
  resetHybridSearchCircuitBreaker();
  await ensureCompanyReadGrant("user", userId);
  await ensureCompanyReadGrant("agent", standaloneAgentId);
  await ensureCompanyReadGrant("agent", flowCoordinatorAgentId);
});

describe("Task 14: Ambient injection for Platform & Company Specialists", () => {
  it.each([200, 6000])("captures only fitted facts (%i)", async (maxChars) => {
    const fits = maxChars === 6000;
    const originalBudget = process.env.MAISTER_AMBIENT_MEMORY_MAX_CHARS;

    process.env.MAISTER_AMBIENT_MEMORY_MAX_CHARS = String(maxChars);
    onTestFinished(() => {
      if (originalBudget === undefined)
        delete process.env.MAISTER_AMBIENT_MEMORY_MAX_CHARS;
      else process.env.MAISTER_AMBIENT_MEMORY_MAX_CHARS = originalBudget;
    });
    const runbook = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId },
      {
        owner: { kind: "company", companyId },
        kind: "procedure",
        title: fits
          ? "Stand Worker Drain Procedure"
          : "Stand Worker Drain Procedure ".repeat(7).trim(),
        content: `Inspect stand-worker queue drain behavior and check eu-west-stand stand-worker status for confirmed safe drain sequence before restart. Runbook edition ${maxChars}.`,
        tags: ["stand-worker"],
        idempotencyKey: randomUUID(),
      },
    );

    const def = await resolveInstalledAgentDefinition(database.db, {
      agentId: standaloneAgentId,
      packageInstallId: installedId,
    });
    const assignmentInput: PreparedSpecialistAssignment = {
      owner: { kind: "company", companyId },
      specialistBindingId: standaloneBindingId,
      responsibleAgentId: standaloneAgentId,
      standingDefinition: {
        schemaVersion: 1,
        agentId: standaloneAgentId,
        packageInstallId: installedId,
        packageName,
        packageRevision: packagePinRev,
        definitionSha256: agentDefinitionSha256(def.parsed),
        definition: def.parsed,
        configuration: {},
      },
      objectiveInput: {
        objective: "Inspect stand-worker queue drain behavior",
        expectedOutcome: "Confirmed safe drain sequence",
        input: "Check eu-west-stand stand-worker status",
        targetIds: ["eu-west-stand"],
        inputRefs: [],
        constraints: ["Read only"],
        expectedResult: {
          schemaRef: standaloneResultContract.schemaRef,
          schemaVersion: standaloneResultContract.schemaVersion,
          sha256: standaloneResultContract.sha256,
          required: true,
        },
        verification: [],
      },
      scheduledRequest: null,
      sourceRestrictions: [],
      executionPolicy: { preset: "supervised" },
      origin: { kind: "manual", interactionId: randomUUID() },
      destination: { kind: "inbox", userId },
    };

    const assignment = await createSpecialistAssignment(
      database.db,
      userId,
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
    const reserved = await reserveCompanyAgentRun(
      database.db as unknown as Db,
      userId,
      {
        companyId,
        assignmentId: assignment.id,
        assignmentRevision: 1,
        inputRevision: 1,
        bindingId: standaloneBindingId,
        bindingRevision: 1,
        triggerSource: "manual",
      },
      hosts,
    );

    await database.db
      .update(schema.runs)
      .set({ status: "Running" })
      .where(eq(schema.runs.id, reserved.runId));

    let knowledgeAccessAtSend: unknown = null;
    let snapshotCountAtSend = 0;
    const sentPrompts: string[] = [];

    fake.onCall("sendPrompt", async (call: FakeCall) => {
      const payload = call.envelope?.payload as { prompt?: string } | undefined;

      if (payload?.prompt) sentPrompts.push(payload.prompt);

      const [r] = await database.db
        .select({ knowledgeAccess: schema.runs.knowledgeAccess })
        .from(schema.runs)
        .where(eq(schema.runs.id, reserved.runId));

      knowledgeAccessAtSend = r?.knowledgeAccess;

      const snaps = await database.db.execute(sql`
        SELECT count(*)::int AS n FROM brain_snapshots
        WHERE run_id = ${reserved.runId} AND surface = 'company_agent'
      `);

      snapshotCountAtSend = Number(snaps.rows[0]?.n);
    });

    await startAgentSession(reserved.runId, {
      db: database.db as unknown as Db,
      executionHosts: hosts,
    });

    expect(sentPrompts).toHaveLength(1);
    if (!fits) {
      expect(sentPrompts[0]).not.toContain(AMBIENT_PROMPT_HEADER);
      expect(snapshotCountAtSend).toBe(0);
      expect(knowledgeAccessAtSend).toMatchObject({
        state: "complete",
        restrictions: expect.not.arrayContaining([
          { kind: "record", recordId: runbook.record.id },
        ]),
      });

      return;
    }
    expect(sentPrompts[0]).toContain(AMBIENT_PROMPT_HEADER);
    expect(sentPrompts[0]).toContain("Stand Worker Drain Procedure");
    expect(sentPrompts[0]).toContain(
      "## Retained execution policy\nThis historical snapshot does not grant current permissions. Platform authorization and human approvals govern every action.",
    );

    expect(snapshotCountAtSend).toBe(1);
    expect(knowledgeAccessAtSend).toMatchObject({
      state: "complete",
      restrictions: expect.arrayContaining([
        expect.objectContaining({
          kind: "record",
          recordId: runbook.record.id,
        }),
      ]),
    });

    const snapRows = await database.db.execute(sql`
      SELECT surface, company_id, project_id, node_attempt_id
      FROM brain_snapshots
      WHERE run_id = ${reserved.runId}
    `);

    expect(snapRows.rows[0]).toMatchObject({
      surface: "company_agent",
      company_id: companyId,
      project_id: null,
      node_attempt_id: null,
    });
  });

  it("injects matching Company Brain records into company flow node, writes surface='company_flow' snapshot + knowledge_access before dispatch, and preserves coordinator prompt intact", async () => {
    const obs = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId },
      {
        owner: { kind: "company", companyId },
        kind: "observation",
        title: "Flow Coordinator Stand Telemetry",
        content:
          "Collect systemd journal latency metrics for stand-telemetry target.",
        tags: ["telemetry"],
        idempotencyKey: randomUUID(),
      },
    );

    const coordSpecBindingId = (
      globalThis as unknown as { __coordSpecBindingId: string }
    ).__coordSpecBindingId;
    const def = await resolveInstalledAgentDefinition(database.db, {
      agentId: flowCoordinatorAgentId,
      packageInstallId: installedId,
    });

    const assignment = await createSpecialistAssignment(database.db, userId, {
      owner: { kind: "company", companyId },
      specialistBindingId: coordSpecBindingId,
      responsibleAgentId: flowCoordinatorAgentId,
      standingDefinition: {
        schemaVersion: 1,
        agentId: flowCoordinatorAgentId,
        packageInstallId: installedId,
        packageName,
        packageRevision: packagePinRev,
        definitionSha256: agentDefinitionSha256(def.parsed),
        definition: def.parsed,
        configuration: {},
      },
      objectiveInput: {
        objective: "Analyze stand-telemetry systemd latency",
        expectedOutcome: "Evidence findings",
        input: "Check systemd journal latency",
        targetIds: ["stand-telemetry"],
        inputRefs: [],
        constraints: ["Read only"],
        expectedResult: {
          schemaRef: flowResultContract.schemaRef,
          schemaVersion: flowResultContract.schemaVersion,
          sha256: flowResultContract.sha256,
          required: true,
        },
        verification: [],
      },
      scheduledRequest: null,
      sourceRestrictions: [],
      executionPolicy: { preset: "supervised" },
      origin: { kind: "manual", interactionId: randomUUID() },
      destination: { kind: "inbox", userId },
    });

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
    const reserved = await reserveCompanyFlowRun(
      database.db as unknown as Db,
      userId,
      {
        companyId,
        assignmentId: assignment.id,
        assignmentRevision: 1,
        inputRevision: 1,
        bindingId: coordSpecBindingId,
        bindingRevision: 1,
        coordinatorBindingId,
        coordinatorBindingRevision: 1,
        triggerSource: "manual",
      },
      hosts,
    );

    await database.db
      .update(schema.runs)
      .set({ status: "Running" })
      .where(eq(schema.runs.id, reserved.runId));

    const sentPrompts: string[] = [];

    fake.onCall("sendPrompt", (call: FakeCall) => {
      const payload = call.envelope?.payload as { prompt?: string } | undefined;

      if (payload?.prompt) sentPrompts.push(payload.prompt);
    });

    const compatSpy = vi.spyOn(engine, "isEngineCompatible").mockReturnValue({
      compatible: true,
      reason: null,
    });

    try {
      await runFlow(reserved.runId, {
        db: database.db as unknown as Db,
        runtimeRoot: join(root, "runtime"),
        executionHosts: hosts,
      });
    } finally {
      compatSpy.mockRestore();
    }

    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain(AMBIENT_PROMPT_HEADER);
    expect(sentPrompts[0]).toContain("Flow Coordinator Stand Telemetry");
    expect(sentPrompts[0]).toContain(
      "Coordinate the diagnostic flow.\n\n## Specialist configuration\n{}",
    );

    const [attempt] = await database.db
      .select()
      .from(schema.nodeAttempts)
      .where(eq(schema.nodeAttempts.runId, reserved.runId));

    const snaps = await database.db.execute(sql`
      SELECT surface, company_id, project_id, node_attempt_id
      FROM brain_snapshots
      WHERE run_id = ${reserved.runId}
    `);

    expect(snaps.rows).toHaveLength(1);
    expect(snaps.rows[0]).toMatchObject({
      surface: "company_flow",
      company_id: companyId,
      project_id: null,
      node_attempt_id: attempt!.id,
    });

    const [runRow] = await database.db
      .select({ knowledgeAccess: schema.runs.knowledgeAccess })
      .from(schema.runs)
      .where(eq(schema.runs.id, reserved.runId));

    expect(runRow?.knowledgeAccess?.restrictions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "record", recordId: obs.record.id }),
      ]),
    );
  });

  it("enforces negative authority matrix: revoking agent grant, initiating user grant, or transitive source_restrictions grant immediately excludes record", async () => {
    // 1. Seed a public/owner_grants company record AND a record with a transitive source_restrictions dependency on a restricted project
    const unrestricted = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId },
      {
        owner: { kind: "company", companyId },
        kind: "procedure",
        title: "Unrestricted Matrix Runbook",
        content: "MatrixCheck unrestricted stand diagnostic procedure.",
        tags: ["matrix"],
        idempotencyKey: randomUUID(),
      },
    );

    const restrictedProjId = randomUUID();

    await database.db.insert(schema.projects).values({
      id: restrictedProjId,
      slug: `priv-proj-${restrictedProjId.slice(0, 8)}`,
      name: "Private Transitive Project",
      taskKey: `PV${restrictedProjId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      repoPath: join(root, `priv-${restrictedProjId.slice(0, 8)}`),
      maisterYamlPath: join(root, "priv-m.yaml"),
      brainEnabled: true,
    });

    await database.db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId: restrictedProjId,
      userId: adminId,
      role: "owner",
    });

    await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: adminId,
      actions: ["knowledge:read", "knowledge:propose", "knowledge:review"],
      idempotencyKey: randomUUID(),
    });

    const privProjRec = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: adminId },
      {
        owner: { kind: "project", projectId: restrictedProjId },
        kind: "observation",
        title: "Private Project Evidence",
        content: "Restricted transitive source dependency evidence.",
        idempotencyKey: randomUUID(),
      },
    );
    const prop = await createKnowledgeProposal(database.db, {
      principal: { kind: "user", userId: adminId },
      owner: { kind: "company", companyId },
      kind: "knowledge_add",
      draft: {
        title: "Transitively Restricted Matrix Note",
        kind: "procedure",
        assertion: "MatrixCheck secret transitive dependency note.",
        basis: "observed",
        evidence: [
          {
            relation: "supports",
            reference: {
              kind: "knowledge",
              id: privProjRec.record.id,
              revision: 1,
            },
          },
        ],
        missingEvidence: [],
        limitations: [],
      },
      idempotencyKey: randomUUID(),
    });

    await reviewKnowledgeProposal(database.db, {
      principal: { kind: "user", userId: adminId },
      proposalId: prop.id,
      expectedRevision: prop.revision,
      decision: "accept",
      reason: "Seed transitively restricted company record",
      idempotencyKey: randomUUID(),
    });

    const def = await resolveInstalledAgentDefinition(database.db, {
      agentId: standaloneAgentId,
      packageInstallId: installedId,
    });

    async function runStandaloneMatrixCheck(): Promise<string> {
      const assignment = await createSpecialistAssignment(database.db, userId, {
        owner: { kind: "company", companyId },
        specialistBindingId: standaloneBindingId,
        responsibleAgentId: standaloneAgentId,
        standingDefinition: {
          schemaVersion: 1,
          agentId: standaloneAgentId,
          packageInstallId: installedId,
          packageName,
          packageRevision: packagePinRev,
          definitionSha256: agentDefinitionSha256(def.parsed),
          definition: def.parsed,
          configuration: {},
        },
        objectiveInput: {
          objective: "MatrixCheck diagnostic procedure",
          expectedOutcome: "Check authorized records only",
          input: "MatrixCheck",
          targetIds: [],
          inputRefs: [],
          constraints: [],
          expectedResult: {
            schemaRef: standaloneResultContract.schemaRef,
            schemaVersion: standaloneResultContract.schemaVersion,
            sha256: standaloneResultContract.sha256,
            required: true,
          },
          verification: [],
        },
        scheduledRequest: null,
        sourceRestrictions: [],
        executionPolicy: { preset: "supervised" },
        origin: { kind: "manual", interactionId: randomUUID() },
        destination: { kind: "inbox", userId },
      });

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
      const reserved = await reserveCompanyAgentRun(
        database.db as unknown as Db,
        userId,
        {
          companyId,
          assignmentId: assignment.id,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: standaloneBindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hosts,
      );

      await database.db
        .update(schema.runs)
        .set({ status: "Running" })
        .where(eq(schema.runs.id, reserved.runId));

      let capturedPrompt = "";

      fake.onCall("sendPrompt", (call: FakeCall) => {
        const payload = call.envelope?.payload as
          { prompt?: string } | undefined;

        if (payload?.prompt) capturedPrompt = payload.prompt;
      });

      await startAgentSession(reserved.runId, {
        db: database.db as unknown as Db,
        executionHosts: hosts,
      });

      return capturedPrompt;
    }

    // Case A: Both grants present -> unrestricted injected, transitively restricted EXCLUDED!
    const promptWithBothGrants = await runStandaloneMatrixCheck();

    expect(promptWithBothGrants).toContain("Unrestricted Matrix Runbook");
    expect(promptWithBothGrants).not.toContain(
      "Transitively Restricted Matrix Note",
    );

    // Case B: Revoke agent's knowledge:read grant -> neither injected!
    await revokeKnowledgeReadGrant("agent", standaloneAgentId);
    const promptAgentRevoked = await runStandaloneMatrixCheck();

    expect(promptAgentRevoked).not.toContain(AMBIENT_PROMPT_HEADER);
    expect(promptAgentRevoked).not.toContain("Unrestricted Matrix Runbook");

    // Restore agent grant, revoke initiating user's knowledge:read grant -> neither injected!
    await ensureCompanyReadGrant("agent", standaloneAgentId);
    await revokeKnowledgeReadGrant("user", userId);
    const promptUserRevoked = await runStandaloneMatrixCheck();

    expect(promptUserRevoked).not.toContain(AMBIENT_PROMPT_HEADER);
    expect(promptUserRevoked).not.toContain("Unrestricted Matrix Runbook");
    expect(unrestricted.record.id).toBeTruthy();
  });
});
