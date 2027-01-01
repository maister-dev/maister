// M34 (ADR-089 D11) — the attach-panel service: attach (conflict-safe),
// one-transaction link PATCH with full schedule replacement (cron validated,
// event kinds taxonomy-checked), detach with token revocation (the ADR-089
// rotation guarantee).

import type { Db } from "@/lib/execution-host/db";
import type {
  PromptChange,
  ChangeContext,
} from "@/lib/agent-conversations/change-contract";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  onTestFinished,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { insertAssignedTask } from "@/test-support/assigned-task";
import {
  seedActiveUser,
  addProjectMember,
} from "@/test-support/librarian-seed";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { seedAgentTokenRunOwner } from "@/test-support/seed-token-run-owner";
import { renderAgentDefinition } from "@/lib/agents/definition";
import { getAgentDefinitionView } from "@/lib/agents/activity-access";
import { loadProjectAgentsPanelData } from "@/lib/agents/project-agents-view";
import { inspectBinding } from "@/lib/agents/external-binding";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { packEvidence } from "@/lib/agent-conversations/packet";
import { ProjectAgentsPanel } from "@/components/agents/project-agents-panel";
import {
  attachAgent,
  detachAgent,
  getProjectAgentsView,
  updateAgentLink,
} from "@/lib/agents/project-links";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import {
  assertAgentResumeAuthority,
  captureProjectAgentProfile,
  connectedAgentMcpRefs,
} from "@/lib/agents/project-instance-profile";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { resolveAgentProfileMcpServers } from "@/lib/agents/launch";
import * as schema from "@/lib/db/schema";
import { connectPlatform } from "@/lib/mcp/binding-service";
import { capturePackageDelivery } from "@/lib/capabilities/capture-package-delivery";
import { resolvePackageSession } from "@/lib/capabilities/package-delivery";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let template: PostgresTestDbTemplate;
let pool: Pool;
let db: StartedPostgresTestDb["db"];

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: operator } }),
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));

const fx = { projectId: "", agentId: "test-pkg:platform-helper" };
let operator: string;

function readDefinition(canEditSettings: boolean) {
  return getAgentDefinitionView({
    ...fx,
    db,
    actor: {
      id: operator,
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    },
    displayName: "Platform Helper",
    attachmentState: "attached",
    canReadDefinition: true,
    canEditSettings,
    canRetry: true,
    canDiscuss: true,
  });
}

it("keeps withheld additions editable and rejects a disconnected grant during binding preview", async () => {
  const effective = await resolveEffectiveAgentDefinition(fx, db);
  const { linkId } = await attachAgent(fx, db);
  const recordId = randomUUID();

  await db.insert(schema.capabilityRecords).values({
    id: recordId,
    projectId: fx.projectId,
    capabilityRefId: "design",
    kind: "mcp",
    source: "project",
    label: "Design",
    agents: ["claude"],
    enforceability: "enforced",
    material: { transport: "http", url: "https://example.test/mcp" },
  });
  await updateAgentLink(
    {
      ...fx,
      actorUserId: operator,
      patch: {
        expectedInstallId: effective.packageInstallId,
        schedulesRevision: 1,
        additionalMcpRefs: ["design"],
      },
    },
    db,
  );
  const retained = await db.transaction((tx) =>
    captureProjectAgentProfile(tx, {
      ...fx,
      packageName: effective.packageName,
      packageInstallId: effective.packageInstallId,
      definition: effective.parsed,
    }),
  );
  const checkResume = async () => {
    const [current] = await db
      .select()
      .from(schema.agentProjectLinks)
      .where(eq(schema.agentProjectLinks.id, linkId));

    await assertAgentResumeAuthority(db, current, retained);
  };

  await checkResume();
  await updateAgentLink({
    ...fx,
    patch: { toolAuthorityOverride: { allowedMcpServers: [] } },
  }, db);
  await expect(checkResume()).rejects.toMatchObject({
    details: { reason: "resumed_link_revoked" },
  });
  await updateAgentLink(
    {
      ...fx,
      patch: { toolAuthorityOverride: { withheldOptionalMcps: ["design"] } },
    },
    db,
  );
  await expect(checkResume()).rejects.toMatchObject({
    details: { reason: "resumed_link_revoked" },
  });
  const view = await readDefinition(true);

  expect(view.instance).toMatchObject({
    additionalMcpRefs: ["design"],
    inactiveAdditionalMcpRefs: ["design"],
  });
  const panel = await loadProjectAgentsPanelData({
    ...fx,
    userId: operator,
    canReadRepoFiles: true,
    mcpRequirements: [{ refId: "design", declaredBy: [`agent:${fx.agentId}`], classification: "ready" }],
  }, db);
  expect(panel.attached[0]).toMatchObject({
    requiredMcpRefs: [], optionalMcpRefs: ["design"], effectiveMcpRefs: [],
    nativeSubagentProhibitionAvailable: false,
  });
  await updateAgentLink({ ...fx, patch: { toolAuthorityOverride: null } }, db);
  expect((await readDefinition(false)).instance?.additionalMcpRefs).toEqual(["design"]);
  await db
    .update(schema.capabilityRecords)
    .set({ disabledAt: new Date() })
    .where(eq(schema.capabilityRecords.id, recordId));
  expect((await readDefinition(false)).instance).toMatchObject({
    additionalMcpRefs: [], connectedMcpRefs: [],
  });
  const { guard } = await readBindingImpact(db, fx);
  const client: Db = db;
  const preview = await client.transaction((tx) =>
    inspectBinding(tx, fx, "test-token", {
      action: "update",
      linkId,
      expectedRevision: guard.expectedRevision!,
      schedulesRevision: guard.schedulesRevision!,
      installRevision: effective.packageInstallId,
      toolAuthorityOverride: { allowedMcpServers: ["design"] },
    }),
  );

  expect(preview.blockers).toContain("tool_authority_exceeds_ceiling");
});

it("saves and materializes a package MCP requirement bound to a live platform target", async () => {
  const ref = "instance-bound-requirement";
  const effective = await resolveEffectiveAgentDefinition(fx, db);

  await attachAgent(fx, db);
  try {
    await db.insert(schema.platformMcpServers).values({
      id: ref,
      transport: "http",
      url: "https://example.test/bound-instance",
      enabled: true,
      trustStatus: "trusted",
    });
    await db.insert(schema.capabilityRecords).values({
      id: randomUUID(),
      projectId: fx.projectId,
      capabilityRefId: ref,
      kind: "mcp",
      source: "flow-package",
      label: ref,
      agents: ["claude"],
      enforceability: "instructed",
      material: {
        packageInstallId: effective.packageInstallId,
        requirement: true,
      },
    });
    await connectPlatform(fx.projectId, ref, undefined, null, db);
    await updateAgentLink(
      {
        ...fx,
        actorUserId: operator,
        patch: {
          expectedInstallId: effective.packageInstallId,
          schedulesRevision: 1,
          additionalMcpRefs: [ref],
        },
      },
      db,
    );
    const captured = await db.transaction((tx) =>
      captureProjectAgentProfile(tx, {
        ...fx,
        packageName: effective.packageName,
        packageInstallId: effective.packageInstallId,
        definition: effective.parsed,
      }),
    );
    const dispatch = {
      db,
      projectId: fx.projectId,
      capabilityProfile: { mcps: captured.additionalMcpRefs },
      frozenTargets: captured.mcpTargets,
      capabilityAgent: "claude",
      execTrust: "trusted" as const,
      runId: randomUUID(),
    };

    expect(await resolveAgentProfileMcpServers(dispatch)).toMatchObject([
      { name: ref, url: "https://example.test/bound-instance" },
    ]);
    await pool.query(
      `UPDATE package_installs SET manifest='{
        "spec":{"schemaVersion":1,"name":"test-pkg"},
        "inventory":{"skills":[],"agents":[],"platformAgents":["platform-helper"]}
      }' WHERE id=$1`,
      [effective.packageInstallId],
    );
    const boundSession = async () => {
      const delivery = await capturePackageDelivery(db, {
        projectId: fx.projectId,
        flowPackageInstallId: effective.packageInstallId,
        flowManifest: {
          nodes: [{ id: "bound", type: "ai_coding", settings: { agent: fx.agentId } }],
        },
        nonPackageMcpRefs: [ref],
      });

      return (requested?: string[]) => resolvePackageSession(delivery!, "bound", requested);
    };
    const before = await boundSession();
    expect(before().mcps).toContain(ref);
    await updateAgentLink({
      ...fx,
      patch: { toolAuthorityOverride: { withheldOptionalMcps: [ref] } },
    }, db);
    const after = await boundSession();
    expect(after().mcps).not.toContain(ref);
    expect(after([ref]).mcps).not.toContain(ref);
    expect(before().mcps).toContain(ref);
    await db.insert(schema.capabilityRecords).values({
      id: randomUUID(),
      projectId: fx.projectId,
      capabilityRefId: ref,
      kind: "mcp",
      source: "platform",
      label: ref,
      agents: ["claude"],
      enforceability: "enforced",
      material: { transport: "http", url: "https://example.test/stale" },
    });
    expect(await resolveAgentProfileMcpServers(dispatch)).toMatchObject([
      { name: ref, url: "https://example.test/bound-instance" },
    ]);
    await db
      .update(schema.platformMcpServers)
      .set({ enabled: false })
      .where(eq(schema.platformMcpServers.id, ref));
    expect(await connectedAgentMcpRefs(db, fx.projectId)).not.toContain(ref);
    expect(await resolveAgentProfileMcpServers(dispatch)).toEqual([]);
  } finally {
    await pool.query(
      "DELETE FROM project_mcp_bindings WHERE project_id=$1 AND ref_id=$2",
      [fx.projectId, ref],
    );
    await pool.query(
      "DELETE FROM capability_records WHERE project_id=$1 AND capability_ref_id=$2",
      [fx.projectId, ref],
    );
    await pool.query("DELETE FROM platform_mcp_servers WHERE id=$1", [ref]);
    await detachAgent(fx, db);
  }
});

// ADR-156: read the grant straight off the COLUMN. The view projection is
// already covered elsewhere; what is not covered is that the aggregating PATCH
// actually lands (and withholds) the persisted value real Postgres stores.
async function readReachColumn(): Promise<boolean> {
  const rows = await pool.query(
    `SELECT cross_project_reach FROM agent_project_links
     WHERE agent_id = $1 AND project_id = $2`,
    [fx.agentId, fx.projectId],
  );

  return rows.rows[0].cross_project_reach as boolean;
}

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "agent_links_test",
  });
}, 180_000);

beforeEach(async () => {
  const testDatabase = await template.createDatabase();

  onTestFinished(() => testDatabase.stop());

  pool = testDatabase.pool;
  db = testDatabase.db;

  fx.projectId = randomUUID();

  await db.insert(schema.projects).values({
    id: fx.projectId,
    slug: "agent-links",
    name: "Agent Links",
    repoPath: "/tmp/agent-links",
    maisterYamlPath: "/tmp/agent-links/maister.yaml",
    taskKey: "ALK",
  });
  operator = await seedActiveUser(db);
  await addProjectMember(db, {
    projectId: fx.projectId,
    userId: operator,
    role: "admin",
  });
  await db.insert(schema.agents).values({
    id: fx.agentId,
    packageName: "test-pkg",
    versionLabel: "v1.0.0",
    origin: "git",
    name: fx.agentId,
    description: "d",
    workspace: "none",
    mode: "session",
    triggers: ["manual", "cron", "domain_event"],
    riskTier: "read_only",
    sourcePath: `/tmp/agents/platform-helper.md`,
    // The GLOBAL catalog projection. F1: per-instance config writes validate
    // against the project-PINNED definition (.md written below), NOT this row —
    // so this catalog schema deliberately carries an EXTRA `catalog_only_key`
    // absent from the pinned .md (and OMITS the pinned-only `intake_mode`). The
    // version-skew test asserts the pinned definition is the source of truth.
    configSchema: [
      {
        key: "auto_enqueue",
        type: "enum",
        values: ["off", "when_confident", "always"],
        default: "off",
      },
      { key: "detect_duplicates", type: "boolean", default: true },
      { key: "catalog_only_key", type: "boolean", default: false },
    ],
  });

  // RD4 attach gate: the providing package must be enabled in the project.
  const revisionId = randomUUID();

  await pool.query(
    `INSERT INTO "flow_revisions"
       ("id", "flow_ref_id", "source", "version_label", "resolved_revision",
        "manifest_digest", "manifest", "schema_version", "installed_path", "package_status")
     VALUES ($1, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', 'rev-1',
             'digest', '{}'::jsonb, 1, '/tmp/test-pkg', 'Installed')`,
    [revisionId],
  );
  await pool.query(
    `INSERT INTO "flows"
       ("id", "project_id", "flow_ref_id", "source", "version", "installed_path",
        "manifest", "schema_version", "enabled_revision_id", "enablement_state",
        "trust_status", "version_binding")
     VALUES ($1, $2, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', '/tmp/test-pkg',
             '{}'::jsonb, 1, $3, 'Enabled', 'trusted', 'pinned')`,
    [randomUUID(), fx.projectId, revisionId],
  );

  // (ADR-106) Attach the package to the project — attachment IS the enable, so
  // it is what assertAgentPackageAttachable + listEnabledPackageRefs read now.
  const packageInstallId = randomUUID();

  // F1: updateAgentLink now validates per-instance config against the PINNED
  // definition resolveEffectiveAgentDefinition reads from
  // <installedPath>/maister-agents/<stem>.md — write a real pinned definition so
  // config writes validate against it, not the global catalog row. Its schema
  // carries the pinned-only `intake_mode` and OMITS the catalog-only key.
  const pkgRoot = await mkdtemp(path.join(os.tmpdir(), "maister-agentcfg-"));

  onTestFinished(() => rm(pkgRoot, { recursive: true, force: true }));
  await mkdir(path.join(pkgRoot, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(pkgRoot, "maister-agents", "platform-helper.md"),
    renderAgentDefinition({
      id: fx.agentId,
      name: "Platform Helper",
      description: "Routes simple-intent tasks.",
      workspace: "none",
      mode: "session",
      triggers: ["manual", "cron", "domain_event"],
      riskTier: "read_only",
      config: [
        {
          key: "auto_enqueue",
          type: "enum",
          values: ["off", "when_confident", "always"],
          default: "off",
        },
        { key: "detect_duplicates", type: "boolean", default: true },
        {
          key: "intake_mode",
          type: "enum",
          values: ["triage_only", "clarify"],
          default: "clarify",
        },
      ],
      prompt: "You are the platform helper.",
    }),
    "utf8",
  );

  await pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/acme/test-pkg', 'test-pkg', 'v1.0.0', 'rev-pkg-1',
             '{}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [packageInstallId, pkgRoot],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, 'test-pkg')`,
    [randomUUID(), fx.projectId, packageInstallId],
  );
}, 180_000);

afterAll(async () => {
  await template?.stop();
});

it.each([
  { flow: "pinned-flow", catalog: null },
  { flow: null, catalog: "newer-flow" },
])("uses the pinned Flow binding ($flow) in both editors and on save despite catalog drift", async ({ flow, catalog }) => {
  await db.update(schema.agents)
    .set({ versionLabel: "v2.0.0", flowRef: catalog })
    .where(eq(schema.agents.id, fx.agentId));
  if (flow) {
    const { sourcePath } = await resolveEffectiveAgentDefinition(fx, db);
    const source = await readFile(sourcePath, "utf8");

    await writeFile(sourcePath, source.replace(/^---\n/, `---\nflow: ${flow}\n`));
  }
  const panel = () => loadProjectAgentsPanelData({
    projectId: fx.projectId, userId: operator, canReadRepoFiles: true, mcpRequirements: [],
  }, db);

  expect((await panel()).available[0].flowRef).toBe(flow);
  await attachAgent(fx, db);
  const row = (await panel()).attached[0];

  expect(row.agent.flowRef).toBe(flow);
  expect(row.agent.configSchema?.map(({ key }) => key)).toContain("intake_mode");
  const editor = (await readDefinition(true)).instance;

  expect(editor).toBeDefined();
  expect(editor?.nativeSubagentPolicy).toBe(flow ? undefined : "inherited");
  const patch = { toolAuthorityOverride: { allowedMcpServers: [] } };

  if (flow) {
    for (const change of [patch, { nativeSubagentPolicy: "forbidden" as const }]) {
      await expect(updateAgentLink({ ...fx, patch: change }, db)).rejects.toMatchObject({
        details: { reason: "flow_agent_capability_override_unsupported" },
      });
    }
  } else {
    await updateAgentLink({ ...fx, patch }, db);
    expect((await panel()).attached[0].toolAuthorityOverride).toEqual(patch.toolAuthorityOverride);
  }
});

it("preserves mandatory MCPs from attach through edits and rejects empty dispatch after filtering", async () => {
  const effective = await resolveEffectiveAgentDefinition(fx, db);
  const file = path.join(
    effective.installedPath,
    "maister-agents",
    "platform-helper.md",
  );
  const original = await readFile(file, "utf8");

  await writeFile(
    file,
    original.replace(
      /^---\n/,
      "---\ncapability_profile: {mcps: [github-review]}\n",
    ),
  );
  const toolAuthorityOverride = { allowedMcpServers: [] };
  const refusal = { details: { reason: "cannot_withhold_required_mcp" } };

  await expect(
    attachAgent(
      { ...fx, toolAuthorityOverride: { strictEnforcement: true } },
      db,
    ),
  ).rejects.toMatchObject({
    details: { reason: "missing_authority_allowlist" },
  });
  await expect(
    attachAgent({ ...fx, toolAuthorityOverride }, db),
  ).rejects.toMatchObject(refusal);
  await attachAgent(fx, db);
  await expect(
    updateAgentLink({ ...fx, patch: { toolAuthorityOverride } }, db),
  ).rejects.toMatchObject(refusal);
  await expect(
    resolveAgentProfileMcpServers({
      db,
      projectId: fx.projectId,
      capabilityProfile: { mcps: [] },
      requiredMcpRefs: ["github-review"],
      capabilityAgent: "claude",
      execTrust: "trusted",
      runId: randomUUID(),
    }),
  ).rejects.toMatchObject({
    details: { reason: "agent_mcp_target_unavailable" },
  });
});

it("refuses to remove the qualifier procedure or substitute another package with the same skill name", async () => {
  const effective = await resolveEffectiveAgentDefinition(fx, db);
  const file = path.join(
    effective.installedPath,
    "maister-agents",
    "platform-helper.md",
  );

  await writeFile(
    file,
    renderAgentDefinition({
      id: fx.agentId,
      name: "Qualification",
      description: "Review a task.",
      kind: "operational",
      completion: { contract: "operational_v1" },
      taskQualification: { contract: "v1", role: "qualifier" },
      workspace: "repo_read",
      workspaceRef: "task_target",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      prompt: "Qualify this task.",
    }),
  );
  await db
    .update(schema.projects)
    .set({ taskQualificationOverride: "required" })
    .where(eq(schema.projects.id, fx.projectId));
  await pool.query(
    `UPDATE package_installs SET manifest = '{"spec":{"compat":{"engine_min":"3.19.0"}}}' WHERE id = $1`,
    [effective.packageInstallId],
  );
  const refused = { details: { reason: "package_skill_view_integrity" } };

  await expect(
    attachAgent({ ...fx, selectedSkillPins: [] }, db),
  ).rejects.toMatchObject(refused);
  await attachAgent(fx, db);
  await expect(
    updateAgentLink(
      {
        ...fx,
        patch: {
          selectedSkillPins: [
            {
              packageName: "other",
              attachmentId: randomUUID(),
              packageInstallId: randomUUID(),
              resolvedRevision: "v1",
              bundleId: "other-skills",
              slug: "task-qualification",
              treeDigest: "a".repeat(64),
            },
          ],
        },
      },
      db,
    ),
  ).rejects.toMatchObject(refused);
});

async function promptChangeCase() {
  const { previewPromptChange, applyPromptChange } =
    await import("@/lib/agent-conversations/prompt-change");
  await attachAgent(fx, db);
  await updateAgentLink(
    {
      ...fx,
      patch: {
        canWriteBrain: true,
        crossProjectReach: true,
        schedulesRevision: 1,
        schedules: [{ triggerType: "mention" }],
        nativeSubagentPolicy: "forbidden",
      },
    },
    db,
  );
  const capture = async () => {
    const effective = await resolveEffectiveAgentDefinition(fx, db);
    return db.transaction((tx) =>
      captureProjectAgentProfile(tx, {
        ...fx,
        packageName: effective.packageName,
        packageInstallId: effective.packageInstallId,
        definition: effective.parsed,
      }),
    );
  };
  const original = await capture();
  const { guard } = await readBindingImpact(db, fx);
  if (!guard.linkId) throw new Error("Missing reviewed attachment");
  const linkId = guard.linkId;
  const runId = randomUUID();
  await db.insert(schema.runs).values({
    id: runId,
    runKind: "agent",
    projectId: fx.projectId,
    agentId: fx.agentId,
    sourceAgentId: fx.agentId,
    agentLinkId: linkId,
    agentKind: "code_delivery",
    agentWorkspace: "none",
    status: "Done",
    flowVersion: "agent",
    flowRevision: "manual",
    launchedAt: new Date(),
    activitySortAt: new Date(),
    activityTimestampProvenance: "launch",
    projectAgentProfile: original,
  });
  const { sources } = packEvidence(
    { taskId: randomUUID(), runId },
    [
      {
        kind: "instructions",
        sourceId: runId,
        revision: original.promptSha256,
        label: "persona",
        recordedAt: null,
        provenance: "retained_persona",
        excerpt: original.prompt,
      },
    ],
    [],
  );
  const context: ChangeContext = {
    ...fx,
    userId: operator,
    slug: "agent-links",
    agentLinkId: linkId,
    conversationId: randomUUID(),
    turnId: randomUUID(),
    sources,
    restrictions: [],
  };
  const intent = async (prompt: string | null): Promise<PromptChange> => {
    const { guard } = await readBindingImpact(db, fx);
    const {
      rows: [row],
    } = await pool.query<{ prompt: string | null }>(
      "SELECT prompt_override AS prompt FROM agent_project_links WHERE id=$1",
      [linkId],
    );
    if (
      !guard.installRevision ||
      !guard.linkId ||
      !guard.expectedRevision ||
      guard.schedulesRevision === null
    )
      throw new Error("Incomplete review");
    const common = {
      rationale: "Prefer one visible behavior",
      sourceHandles: ["E1"],
      base: {
        installRevision: guard.installRevision,
        linkId: guard.linkId,
        expectedRevision: guard.expectedRevision,
        schedulesRevision: guard.schedulesRevision,
        impactDigest: guard.impactDigest,
        priorPromptSha256:
          row.prompt === null
            ? null
            : createHash("sha256").update(row.prompt).digest("hex"),
      },
    };
    return prompt === null
      ? { ...common, action: "prompt_restore", prompt }
      : { ...common, action: "prompt_replace", prompt };
  };
  const changeDb: Db = db;
  const preview = (request: PromptChange, ctx: ChangeContext = context) =>
    changeDb.transaction((tx) => previewPromptChange(tx, ctx, request));
  const apply = (request: PromptChange) =>
    changeDb.transaction((tx) =>
      applyPromptChange(tx, context, request, randomUUID()),
    );
  const upgrade = async () => {
    const {
      rows: [pin],
    } = await pool.query<{ installed_path: string }>(
      "SELECT installed_path FROM package_installs WHERE id=$1",
      [original.packageInstallId],
    );
    const root = await mkdtemp(
      path.join(os.tmpdir(), "agent-confirm-upgrade-"),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const persona = "maister-agents/platform-helper.md";
    await mkdir(path.join(root, "maister-agents"));
    const markdown = await readFile(
      path.join(pin.installed_path, persona),
      "utf8",
    );
    await writeFile(
      path.join(root, persona),
      markdown.replace(
        original.prompt.trim(),
        "Upgraded package instructions.",
      ),
      "utf8",
    );
    const installId = randomUUID();
    await pool.query(
      `INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status)
      SELECT $1,source_url,name,'v2.0.0','newest',manifest,'next',$2,package_status,trust_status FROM package_installs WHERE id=$3`,
      [installId, root, original.packageInstallId],
    );
    return installId;
  };
  return {
    original,
    runId,
    linkId,
    context,
    intent,
    preview,
    apply,
    capture,
    upgrade,
  };
}

it("IT-PAI-04 compares only verified historical instructions after a package upgrade and withholds unknown or secret evidence", async () => {
  const { original, context, intent, preview, upgrade, capture } =
    await promptChangeCase();
  const upgraded = await upgrade();
  await pool.query(
    "UPDATE project_package_attachments SET package_install_id=$1 WHERE project_id=$2",
    [upgraded, fx.projectId],
  );
  const current = await capture();
  const request = await intent("Review the existing module first.");
  expect(current.prompt).not.toBe(original.prompt);
  await expect(preview(request)).resolves.toMatchObject({
    before: current.prompt,
    after: request.prompt,
    instructions: {
      inherited: current.prompt,
      currentOrigin: "package",
      historicalOrigin: "package",
      historical: original.prompt,
      historicalSha256: original.promptSha256,
      currentSha256: current.promptSha256,
    },
  });
  await expect(
    preview(request, {
      ...context,
      sources: context.sources.map((source) => ({
        ...source,
        revision: null,
        excerpt: null,
        sha256: null,
      })),
    }),
  ).resolves.toMatchObject({
    instructions: {
      historical: null,
      historicalOrigin: "unavailable",
      historicalSha256: null,
    },
  });
  await expect(
    preview(await intent("Use https://person:pass@host.test/api")),
  ).rejects.toMatchObject({ details: { reason: "source_not_exportable" } });
  expect(await capture()).toEqual(current);
});

it("IT-EDGE-PAI-02 reviews full replacements and resets while preserving unrelated fields, another project, the package and previous Run", async () => {
  const { original, runId, linkId, intent, preview, apply, capture } =
    await promptChangeCase();
  const sibling = await seedProjectRow(db);
  await pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'test-pkg')",
    [randomUUID(), sibling.id, original.packageInstallId],
  );
  await attachAgent({ projectId: sibling.id, agentId: fx.agentId }, db);
  const controls = async () =>
    (
      await pool.query(
        `SELECT
    (SELECT to_jsonb(l)-ARRAY['prompt_override','link_revision','schedules_revision','updated_at']::text[] FROM agent_project_links l WHERE l.id=$1) AS fields,
    (SELECT jsonb_agg(to_jsonb(s)) FROM agent_schedules s WHERE s.project_id=$2) AS schedules,
    (SELECT to_jsonb(l) FROM agent_project_links l WHERE l.project_id=$3) AS sibling,
    (SELECT project_agent_profile FROM runs r WHERE r.id=$4) AS previous`,
        [linkId, fx.projectId, sibling.id, runId],
      )
    ).rows[0];
  const before = await controls();
  const first = await intent(
    "Prefer the existing helper.\r\nReview all changes.",
  );
  const accepted = await apply(first);
  expect(accepted).toMatchObject({
    destination: "project_instructions",
    id: linkId,
    state: "applied",
    revision: String(first.base.expectedRevision + 1),
  });
  const applied = await capture();
  expect(applied).toMatchObject({
    prompt: "Prefer the existing helper.\nReview all changes.",
    promptOrigin: "project",
  });
  const restore = await intent(null);
  await expect(preview(restore)).resolves.toMatchObject({
    before: applied.prompt,
    after: original.prompt,
    instructions: { currentOrigin: "project", inherited: original.prompt },
  });
  await expect(
    apply({ ...restore, base: { ...restore.base, priorPromptSha256: null } }),
  ).rejects.toMatchObject({ details: { reason: "base_revision_stale" } });
  await apply(restore);
  expect(await capture()).toMatchObject({
    prompt: original.prompt,
    promptOrigin: "package",
  });
  await apply(await intent("Recheck the selected module."));
  expect(await capture()).toMatchObject({
    prompt: "Recheck the selected module.",
    promptOrigin: "project",
  });
  expect(await controls()).toEqual(before);
  expect((await resolveEffectiveAgentDefinition(fx, db)).parsed.prompt).toBe(
    original.prompt,
  );
});

it.each(["upgrade", "editor", "detach"] as const)(
  "IT-EDGE-PAI-02 refuses a stale prompt review after concurrent %s",
  async (mode) => {
    const { linkId, intent, preview, apply, upgrade } =
      await promptChangeCase();
    const request = await intent("Never apply stale content.");
    await preview(request);
    const writer = await pool.connect();
    try {
      const {
        rows: [{ pid }],
      } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await writer.query("BEGIN");
      if (mode === "upgrade")
        await writer.query(
          "UPDATE project_package_attachments SET package_install_id=$1 WHERE project_id=$2",
          [await upgrade(), fx.projectId],
        );
      else if (mode === "editor")
        await writer.query(
          "UPDATE agent_project_links SET prompt_override='Newer editor',schedules_revision=schedules_revision+1 WHERE id=$1",
          [linkId],
        );
      else
        await writer.query("DELETE FROM agent_project_links WHERE id=$1", [
          linkId,
        ]);
      const result = apply(request).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                [pid],
              )
            ).rows.length,
          { timeout: 10_000, interval: 20 },
        )
        .toBeGreaterThan(0);
      await writer.query("COMMIT");
      await expect(result).resolves.toMatchObject({
        error: { code: "CONFLICT", details: { reason: "binding_changed" } },
      });
      expect(
        (
          await pool.query(
            "SELECT 1 FROM agent_project_links WHERE prompt_override=$1",
            [request.prompt],
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  },
);

it("IT-CAP-05 fences link capability edits to the adopted package revision and restores package defaults", async () => {
  const {
    rows: [pin],
  } = await pool.query<{ id: string; installed_path: string }>(
    "SELECT id, installed_path FROM package_installs WHERE name = 'test-pkg'",
  );
  const packageFile = path.join(
    pin.installed_path,
    "maister-agents",
    "platform-helper.md",
  );
  const original = await readFile(packageFile, "utf8");

  const secondProject = await seedProjectRow(db);
  const siblingId = "test-pkg:sibling";

  await pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES ($1,$2,$3,'test-pkg')",
    [randomUUID(), secondProject.id, pin.id],
  );
  await attachAgent({ projectId: secondProject.id, agentId: fx.agentId }, db);
  await pool.query(
    `INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
     SELECT $1,package_name,version_label,origin,'Sibling',description,workspace,mode,triggers,risk_tier,source_path FROM agents WHERE id=$2`,
    [siblingId, fx.agentId],
  );
  await pool.query(
    "INSERT INTO agent_project_links(id,project_id,agent_id) VALUES($1,$2,$3)",
    [randomUUID(), fx.projectId, siblingId],
  );
  await pool.query(
    `INSERT INTO capability_records(id,project_id,capability_ref_id,kind,label,source,agents,enforceability,material)
     VALUES($1,$2,'foreign','mcp','Other project','project','["claude"]','enforced','{"transport":"http","url":"https://example.test/foreign"}')`,
    [randomUUID(), secondProject.id],
  );
  await attachAgent(fx, db);
  try {
    const save = (patch: Parameters<typeof updateAgentLink>[0]["patch"]) =>
      updateAgentLink({ ...fx, actorUserId: operator, patch }, db);
    const conditions = { expectedInstallId: pin.id, schedulesRevision: 1 };

    await expect(
      save({
        ...conditions,
        expectedInstallId: "stale",
        promptOverride: "draft",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      save({ ...conditions, additionalMcpRefs: ["foreign"] }),
    ).rejects.toMatchObject({ code: "CONFIG" });
    await pool.query(
      `INSERT INTO capability_records
      (id, project_id, capability_ref_id, kind, label, source, agents, enforceability, selected_by_default, selectable, material, created_at, updated_at)
      VALUES ($1,$2,'design','mcp','Design','project','["claude"]','enforced',false,true,'{"origin":"project-mcp","transport":"http","url":"https://example.test/mcp"}',now(),now())`,
      [randomUUID(), fx.projectId],
    );
    await save({
      ...conditions,
      promptOverride: "Local\r\npersona.",
      additionalMcpRefs: ["design"],
    });
    await expect(
      save({ ...conditions, promptOverride: null }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const { readProjectAgentProfile } =
      await import("@/lib/agents/project-instance-profile");

    expect(await readProjectAgentProfile(db, fx.projectId, fx.agentId)).toEqual(
      {
        revision: 2,
        promptOverride: "Local\npersona.",
        additionalMcpRefs: ["design"],
      },
    );
    for (const [otherProject, otherAgent] of [
      [secondProject.id, fx.agentId],
      [fx.projectId, siblingId],
    ]) {
      expect(
        await readProjectAgentProfile(db, otherProject, otherAgent),
      ).toEqual({ revision: 1, promptOverride: null, additionalMcpRefs: [] });
    }
    const { captureProjectAgentProfile, applyProjectAgentProfile } =
      await import("@/lib/agents/project-instance-profile");
    const { resolveEffectiveAgentDefinition } =
      await import("@/lib/agents/effective");
    const effective = await resolveEffectiveAgentDefinition(fx, db);
    const captured = await db.transaction((tx) =>
      captureProjectAgentProfile(tx, {
        ...fx,
        packageName: effective.packageName,
        packageInstallId: effective.packageInstallId,
        definition: effective.parsed,
      }),
    );

    await save({
      ...conditions,
      schedulesRevision: 2,
      promptOverride: null,
      additionalMcpRefs: [],
    });
    expect(captured).toMatchObject({
      version: 1,
      agentId: fx.agentId,
      projectId: fx.projectId,
      packageInstallId: pin.id,
      linkRevision: 2,
      prompt: "Local\npersona.",
      promptOrigin: "project",
      additionalMcpRefs: ["design"],
    });
    const { resolveAgentProfileMcpServers } =
      await import("@/lib/agents/launch");
    const dispatch = {
      db,
      projectId: fx.projectId,
      capabilityProfile: { mcps: captured.additionalMcpRefs },
      frozenTargets: captured.mcpTargets,
      capabilityAgent: "claude",
      execTrust: "trusted" as const,
      runId: randomUUID(),
    };

    expect(await resolveAgentProfileMcpServers(dispatch)).toMatchObject([
      { name: "design", url: "https://example.test/mcp" },
    ]);
    await pool.query(
      `UPDATE capability_records SET material=jsonb_set(material,'{url}','"https://changed.example.test/mcp"'::jsonb)
      WHERE project_id=$1 AND capability_ref_id='design'`,
      [fx.projectId],
    );
    expect(await resolveAgentProfileMcpServers(dispatch)).toEqual([]);
    await expect(
      resolveAgentProfileMcpServers({
        ...dispatch,
        requiredMcpRefs: ["design"],
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { refId: "design" },
    });
    await pool.query(
      "UPDATE capability_records SET source='flow-package', material=material||jsonb_build_object('packageInstallId',$2::text) WHERE project_id=$1 AND capability_ref_id='design'",
      [fx.projectId, pin.id],
    );
    const { connectedAgentMcpRefs, availableAgentMcpCatalog } =
      await import("@/lib/agents/project-instance-profile");

    expect(await connectedAgentMcpRefs(db, fx.projectId)).toContain("design");
    await pool.query(
      "UPDATE package_installs SET trust_status='untrusted' WHERE id=$1",
      [pin.id],
    );
    try {
      expect(await connectedAgentMcpRefs(db, fx.projectId)).not.toContain(
        "design",
      );
      expect(
        (await availableAgentMcpCatalog(db, fx.projectId)).map(
          (record) => record.capabilityRefId,
        ),
      ).not.toContain("design");
    } finally {
      await pool.query(
        "UPDATE package_installs SET trust_status='trusted' WHERE id=$1",
        [pin.id],
      );
    }
    const inherited = {
      ...effective.parsed,
      capabilityProfile: { mcps: ["design"] },
    };
    const restored = applyProjectAgentProfile(
      inherited,
      await readProjectAgentProfile(db, fx.projectId, fx.agentId),
    );

    expect(restored).toEqual({
      prompt: effective.parsed.prompt,
      mcpRefs: ["design"],
    });
    expect(await readProjectAgentProfile(db, fx.projectId, fx.agentId)).toEqual(
      {
        revision: 3,
        promptOverride: null,
        additionalMcpRefs: [],
      },
    );
    expect(await readFile(packageFile, "utf8")).toBe(original);
  } finally {
    await pool.query("DELETE FROM projects WHERE id=$1", [secondProject.id]);
    await pool.query("DELETE FROM agents WHERE id=$1", [siblingId]);
    await detachAgent(fx, db);
  }
});

it("retains server-reviewed native automation authority with atomic CAS and explicit clearing", async () => {
  const [install] = await db
    .select()
    .from(schema.packageInstalls)
    .where(eq(schema.packageInstalls.name, "test-pkg"));
  const sourcePath = path.join(
    install.installedPath,
    "maister-agents",
    "platform-helper.md",
  );
  const original = await readFile(sourcePath, "utf8");
  const reviewer = randomUUID();
  const secondReviewer = randomUUID();
  const member = randomUUID();

  await pool.query(
    "INSERT INTO users(id,email,role,account_status) VALUES($1,$2,'admin','active'),($3,$4,'member','active'),($5,$6,'admin','active')",
    [
      reviewer,
      `${reviewer}@example.test`,
      member,
      `${member}@example.test`,
      secondReviewer,
      `${secondReviewer}@example.test`,
    ],
  );
  await pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), fx.projectId, member],
  );

  // This case owns its attachment; subsequent legacy cases attach theirs independently.
  await attachAgent({ projectId: fx.projectId, agentId: fx.agentId }, db);
  const current = async () =>
    (await getProjectAgentsView(fx.projectId, db)).attached[0];
  const schedules = [
    {
      triggerType: "cron" as const,
      cronExpr: "* * * * *",
      timezone: "UTC",
      requestAtLaunch: "Inspect the authorized component",
      reviewForAssignments: true,
    },
    {
      triggerType: "event" as const,
      eventKinds: ["run.done"],
      reviewForAssignments: true,
      shareEventContext: true,
    },
    { triggerType: "mention" as const },
  ];

  try {
    await writeFile(
      sourcePath,
      original.replace(
        "---\n",
        "---\nspecialist: {responsibilities: [Inspect authorized state], targetClasses: [stand]}\n",
      ),
    );
    const before = await current();

    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        actorUserId: reviewer,
        patch: { schedulesRevision: before.schedulesRevision, schedules },
      },
      db,
    );
    const reviewed = await current();

    expect(reviewed.schedules[0]).toMatchObject({
      assignmentReview: {
        schemaVersion: 1,
        reviewerUserId: reviewer,
        reviewedAt: expect.any(String),
        sourceRevision: reviewed.schedulesRevision,
        sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(reviewed.schedules[1]).toMatchObject({
      assignmentReview: {
        schemaVersion: 2,
        reviewerUserId: reviewer,
        sourceSharing: "producing_run",
        eventCursor: expect.stringMatching(/^(0|[1-9][0-9]*)$/),
      },
    });
    expect(reviewed.schedules[2]).toMatchObject({ assignmentReview: null });
    const stored = (
      await pool.query(
        "SELECT project_source_review,created_by FROM agent_schedules WHERE id=$1",
        [reviewed.schedules[0].id],
      )
    ).rows[0];

    expect(stored.created_by).toBeNull();

    const panelInput = {
      slug: "agent-links",
      projectId: fx.projectId,
      canManage: false,
      runners: [],
      mcpRequirements: [],
    };
    const privatePanel = await ProjectAgentsPanel({
      ...panelInput,
      canReadRepoFiles: true,
    });
    const viewerPanel = await ProjectAgentsPanel({
      ...panelInput,
      canReadRepoFiles: false,
    });

    expect(JSON.stringify(privatePanel.props)).toContain(
      stored.project_source_review.sourceSha256,
    );
    expect(JSON.stringify(viewerPanel.props)).not.toContain(
      stored.project_source_review.sourceSha256,
    );
    expect(JSON.stringify(viewerPanel.props)).not.toContain(
      "Inspect the authorized component",
    );

    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { canReadBrain: true },
      },
      db,
    );
    expect(
      (
        await pool.query(
          "SELECT project_source_review FROM agent_schedules WHERE id=$1",
          [reviewed.schedules[0].id],
        )
      ).rows[0].project_source_review,
    ).toEqual(stored.project_source_review);
    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          actorUserId: member,
          patch: {
            schedulesRevision: reviewed.schedulesRevision,
            schedules: reviewed.schedules.map((source) => ({
              ...source,
              reviewForAssignments: source.triggerType !== "mention",
            })),
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect((await current()).schedulesRevision).toBe(
      reviewed.schedulesRevision,
    );

    const competing = await Promise.allSettled(
      [reviewer, secondReviewer].map((actorUserId) =>
        updateAgentLink(
          {
            projectId: fx.projectId,
            agentId: fx.agentId,
            actorUserId,
            patch: {
              schedulesRevision: reviewed.schedulesRevision,
              schedules: reviewed.schedules.map((source) =>
                source.triggerType === "cron"
                  ? {
                      ...source,
                      reviewForAssignments: true,
                      requestAtLaunch: `Request reviewed by ${actorUserId}`,
                    }
                  : {
                      ...source,
                      reviewForAssignments: source.triggerType !== "mention",
                    },
              ),
            },
          },
          db,
        ),
      ),
    );

    expect(
      competing.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      competing.find((result) => result.status === "rejected"),
    ).toMatchObject({ reason: { code: "CONFLICT" } });
    const beforeResave = await current();
    const originalCron = beforeResave.schedules.find(
      (source) => source.triggerType === "cron",
    )!;

    expect(originalCron.requestAtLaunch).toBe(
      `Request reviewed by ${originalCron.assignmentReview?.reviewerUserId}`,
    );
    const priorEvent = beforeResave.schedules.find(
      (source) => source.triggerType === "event",
    )!;
    const observed = (
      await pool.query<{ id: string }>(
        "INSERT INTO domain_events(kind,project_id,actor_type,actor_id,payload,occurred_at) VALUES('task.created',$1,'user',$2,'{}'::jsonb,clock_timestamp()) RETURNING id",
        [fx.projectId, reviewer],
      )
    ).rows[0]!;

    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        actorUserId: secondReviewer,
        patch: {
          schedulesRevision: beforeResave.schedulesRevision,
          schedules: beforeResave.schedules.map((source) => ({
            ...source,
            reviewForAssignments: source.triggerType !== "mention",
          })),
        },
      },
      db,
    );
    const resaved = await current();
    const resavedEvent = resaved.schedules.find(
      (source) => source.triggerType === "event",
    )!;

    expect(resavedEvent.assignmentReview).toMatchObject({
      schemaVersion: 2,
      eventCursor:
        priorEvent.assignmentReview?.schemaVersion === 2
          ? priorEvent.assignmentReview.eventCursor
          : undefined,
    });
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        actorUserId: secondReviewer,
        patch: {
          schedulesRevision: resaved.schedulesRevision,
          schedules: resaved.schedules.map((source) => ({
            ...source,
            ...(source.triggerType === "event"
              ? { eventKinds: ["run.failed"] }
              : {}),
            reviewForAssignments: source.triggerType !== "mention",
          })),
        },
      },
      db,
    );
    expect(
      (await current()).schedules.find(
        (source) => source.triggerType === "event",
      )!.assignmentReview,
    ).toMatchObject({ schemaVersion: 2, eventCursor: String(observed.id) });
    const retained = await current();
    const retainedCron = retained.schedules.find(
      (source) => source.triggerType === "cron",
    )!;

    expect(retainedCron.requestAtLaunch).toBe(originalCron.requestAtLaunch);
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: retained.schedulesRevision,
          schedules: retained.schedules,
        },
      },
      db,
    );
    expect(
      (await current()).schedules.map((source) => source.assignmentReview),
    ).toEqual([null, null, null]);
    await writeFile(
      sourcePath,
      "---\nname: Broken pin\nmode: unsupported\n---\nRepair must remain available.\n",
    );
    const repairRevision = (await current()).schedulesRevision;

    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        actorUserId: reviewer,
        patch: {
          schedulesRevision: repairRevision,
          schedules: [
            {
              triggerType: "cron",
              cronExpr: "* * * * *",
              timezone: "UTC",
              requestAtLaunch: null,
              enabled: false,
            },
            { triggerType: "event", eventKinds: ["run.done"], enabled: false },
          ],
        },
      },
      db,
    );
    expect(
      (await current()).schedules.map((source) => source.assignmentReview),
    ).toEqual([null, null]);
    await expect(
      pool.query(
        "UPDATE agent_schedules SET project_source_review=$2::jsonb WHERE id=$1",
        [
          (await current()).schedules[0].id,
          JSON.stringify({
            ...stored.project_source_review,
            reviewerUserId: "",
          }),
        ],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await writeFile(sourcePath, original);
    await detachAgent({ projectId: fx.projectId, agentId: fx.agentId }, db);
  }
});

describe("project agent links (attach panel service)", () => {
  it("attaches once, then refuses the duplicate with CONFLICT", async () => {
    const { linkId } = await attachAgent(
      { projectId: fx.projectId, agentId: fx.agentId },
      db,
    );

    expect(linkId).toBeTruthy();

    await expect(
      attachAgent({ projectId: fx.projectId, agentId: fx.agentId }, db),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("refuses attach when the providing package is not enabled in the project (RD4)", async () => {
    // A catalog agent from a package that has NO pin in fx.projectId.
    await db.insert(schema.agents).values({
      id: "orphan-pkg:helper",
      packageName: "orphan-pkg",
      versionLabel: "v1.0.0",
      origin: "git",
      name: "helper",
      description: "d",
      workspace: "none",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      sourcePath: "/tmp/orphan/helper.md",
    });

    await expect(
      attachAgent(
        { projectId: fx.projectId, agentId: "orphan-pkg:helper" },
        db,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // The available-list filter hides it for the same reason.
    const view = await getProjectAgentsView(fx.projectId, db);
    const availableIds = view.available.map((a) => a.id);

    expect(availableIds).not.toContain("orphan-pkg:helper");
  });

  it("PATCH replaces the trigger bindings wholesale and validates cron + event kinds", async () => {
    await attachAgent(fx, db);
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: 1,
          schedules: [
            { triggerType: "cron", cronExpr: "*/15 * * * *", timezone: "UTC" },
            { triggerType: "event", eventKinds: ["task.created"] },
          ],
        },
      },
      db,
    );

    let view = await getProjectAgentsView(fx.projectId, db);

    expect(view.attached[0].schedules).toHaveLength(2);

    // Full replacement — the second PATCH leaves exactly one binding.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: 2,
          schedules: [
            { triggerType: "event", eventKinds: ["task.comment_added"] },
          ],
        },
      },
      db,
    );

    view = await getProjectAgentsView(fx.projectId, db);
    expect(view.attached[0].schedules).toHaveLength(1);
    expect(view.attached[0].schedules[0]).toMatchObject({
      triggerType: "event",
      eventKinds: ["task.comment_added"],
      enabled: true,
    });

    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: {
            schedulesRevision: 3,
            schedules: [
              { triggerType: "cron", cronExpr: "not a cron", timezone: "UTC" },
            ],
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: {
            schedulesRevision: 3,
            schedules: [{ triggerType: "event", eventKinds: ["not.a.kind"] }],
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  // ADR-151: the mention binding is a bare grant. It round-trips with all-null
  // cron/event columns (no agent_schedules migration was needed), refuses
  // stray schedule fields, and allows at most one ENABLED row per agent.
  it("PATCH round-trips a mention binding and enforces at-most-one-enabled", async () => {
    await attachAgent(fx, db);
    const revision = async (): Promise<number> =>
      (await getProjectAgentsView(fx.projectId, db)).attached[0]
        .schedulesRevision;

    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: await revision(),
          schedules: [{ triggerType: "mention" }],
        },
      },
      db,
    );

    const view = await getProjectAgentsView(fx.projectId, db);

    expect(view.attached[0].schedules).toEqual([
      {
        id: expect.any(String),
        requestAtLaunch: null,
        assignmentReview: null,
        triggerType: "mention",
        enabled: true,
      },
    ]);

    const rows = await pool.query(
      `select trigger_type, cron_expr, timezone, next_fire_at, event_match
       from agent_schedules where project_id = $1 and agent_id = $2`,
      [fx.projectId, fx.agentId],
    );

    expect(rows.rows[0]).toEqual({
      trigger_type: "mention",
      cron_expr: null,
      timezone: null,
      next_fire_at: null,
      event_match: null,
    });

    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: {
            schedulesRevision: await revision(),
            schedules: [
              { triggerType: "mention", eventKinds: ["task.comment_added"] },
            ],
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: {
            schedulesRevision: await revision(),
            schedules: [{ triggerType: "mention" }, { triggerType: "mention" }],
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // A disabled second row is fine — only ENABLED rows contend.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: await revision(),
          schedules: [
            { triggerType: "mention" },
            { triggerType: "mention", enabled: false },
          ],
        },
      },
      db,
    );

    const after = await getProjectAgentsView(fx.projectId, db);

    expect(after.attached[0].schedules).toHaveLength(2);
  });

  it("detach removes link + bindings and revokes every live (agent, project) token", async () => {
    await attachAgent(fx, db);
    await updateAgentLink(
      {
        ...fx,
        patch: {
          schedulesRevision: 1,
          schedules: [
            { triggerType: "mention" },
            { triggerType: "mention", enabled: false },
          ],
        },
      },
      db,
    );
    expect(
      (await getProjectAgentsView(fx.projectId, db)).attached[0].schedules,
    ).toHaveLength(2);
    await issueAgentRunToken({
      agentId: fx.agentId,
      projectId: fx.projectId,
      runId: await seedAgentTokenRunOwner(db, {
        projectId: fx.projectId,
        agentId: fx.agentId,
      }),
      db,
    });

    await detachAgent({ projectId: fx.projectId, agentId: fx.agentId }, db);

    const links = await pool.query(
      `SELECT count(*)::int AS n FROM agent_project_links WHERE agent_id = $1`,
      [fx.agentId],
    );
    const schedules = await pool.query(
      `SELECT count(*)::int AS n FROM agent_schedules WHERE agent_id = $1`,
      [fx.agentId],
    );
    const liveTokens = await pool.query(
      `SELECT count(*)::int AS n FROM project_tokens
       WHERE agent_id = $1 AND revoked_at IS NULL`,
      [fx.agentId],
    );

    expect(links.rows[0].n).toBe(0);
    expect(schedules.rows[0].n).toBe(0);
    expect(liveTokens.rows[0].n).toBe(0);

    // Idempotency contract: a second detach is a 404-shaped PRECONDITION.
    await expect(
      detachAgent({ projectId: fx.projectId, agentId: fx.agentId }, db),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // The agent is attachable again afterwards.
    const again = await attachAgent(
      { projectId: fx.projectId, agentId: fx.agentId },
      db,
    );

    expect(again.linkId).toBeTruthy();
  });

  it("disabling the agent flips its schedules off + revokes tokens; re-enabling restores schedules, not tokens (T6.2)", async () => {
    // Self-contained: start from a clean attached link with two schedules.
    await attachAgent(fx, db);
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: 1,
          schedules: [
            { triggerType: "cron", cronExpr: "*/15 * * * *", timezone: "UTC" },
            { triggerType: "event", eventKinds: ["task.created"] },
          ],
        },
      },
      db,
    );
    await issueAgentRunToken({
      agentId: fx.agentId,
      projectId: fx.projectId,
      runId: await seedAgentTokenRunOwner(db, {
        projectId: fx.projectId,
        agentId: fx.agentId,
      }),
      db,
    });

    // DISABLE → every schedule flipped off + every live token revoked. The link
    // row survives (disabled, not detached) so the bindings can be restored.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { enabled: false },
      },
      db,
    );

    const offRows = await pool.query(
      `SELECT enabled FROM agent_schedules WHERE agent_id = $1 AND project_id = $2`,
      [fx.agentId, fx.projectId],
    );

    expect(offRows.rows).toHaveLength(2);
    expect(offRows.rows.every((r) => r.enabled === false)).toBe(true);

    const liveAfterDisable = await pool.query(
      `SELECT count(*)::int AS n FROM project_tokens WHERE agent_id = $1 AND revoked_at IS NULL`,
      [fx.agentId],
    );

    expect(liveAfterDisable.rows[0].n).toBe(0);

    const linkAfterDisable = await pool.query(
      `SELECT enabled FROM agent_project_links WHERE agent_id = $1 AND project_id = $2`,
      [fx.agentId, fx.projectId],
    );

    expect(linkAfterDisable.rows[0].enabled).toBe(false);

    // RE-ENABLE → schedules restored; the revoked token is NOT resurrected.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { enabled: true },
      },
      db,
    );

    const onRows = await pool.query(
      `SELECT enabled FROM agent_schedules WHERE agent_id = $1 AND project_id = $2`,
      [fx.agentId, fx.projectId],
    );

    expect(onRows.rows).toHaveLength(2);
    expect(onRows.rows.every((r) => r.enabled === true)).toBe(true);

    const liveAfterEnable = await pool.query(
      `SELECT count(*)::int AS n FROM project_tokens WHERE agent_id = $1 AND revoked_at IS NULL`,
      [fx.agentId],
    );

    expect(liveAfterEnable.rows[0].n).toBe(0);
  });

  it("PATCH persists per-instance branchBase + executionPolicyOverride and clears each with null (T6.1)", async () => {
    await attachAgent(fx, db);

    // SET both instance overrides.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          branchBase: "develop",
          executionPolicyOverride: {
            autoApply: "full",
            onBudgetBreach: "terminate_restorable",
          },
        },
      },
      db,
    );

    let view = await getProjectAgentsView(fx.projectId, db);

    expect(view.attached[0].branchBase).toBe("develop");
    expect(view.attached[0].executionPolicyOverride).toEqual({
      autoApply: "full",
      onBudgetBreach: "terminate_restorable",
    });

    // A field omitted from the patch is untouched (SET/CLEAR symmetry):
    // overriding only the policy leaves branchBase as it was.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { executionPolicyOverride: { autoApply: "permissions" } },
      },
      db,
    );

    view = await getProjectAgentsView(fx.projectId, db);
    expect(view.attached[0].executionPolicyOverride).toEqual({
      autoApply: "permissions",
    });
    expect(view.attached[0].branchBase).toBe("develop");

    // CLEAR both with explicit null → effective resolution falls back to the
    // agent `recommended` (then project/platform default).
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { branchBase: null, executionPolicyOverride: null },
      },
      db,
    );

    view = await getProjectAgentsView(fx.projectId, db);
    expect(view.attached[0].branchBase).toBeNull();
    expect(view.attached[0].executionPolicyOverride).toBeNull();
  });

  it("PATCH persists per-instance config and clears it with null (ADR-111 SET/CLEAR)", async () => {
    await attachAgent(fx, db);

    // Fresh attach → no instance config yet.
    let view = await getProjectAgentsView(fx.projectId, db);

    expect(view.attached[0].config).toBeNull();

    // SET the per-instance config in the one aggregating PATCH alongside another
    // field — proves it rides the same transaction, not a separate write.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          enabled: true,
          config: { auto_enqueue: "always", detect_duplicates: false },
        },
      },
      db,
    );

    view = await getProjectAgentsView(fx.projectId, db);
    expect(view.attached[0].config).toEqual({
      auto_enqueue: "always",
      detect_duplicates: false,
    });

    // A patch that omits config leaves the column untouched (SET/CLEAR symmetry).
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { branchBase: "develop" },
      },
      db,
    );

    view = await getProjectAgentsView(fx.projectId, db);
    expect(view.attached[0].config).toEqual({
      auto_enqueue: "always",
      detect_duplicates: false,
    });

    // CLEAR with explicit null → column null → resolve falls back to declared
    // defaults.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { config: null },
      },
      db,
    );

    view = await getProjectAgentsView(fx.projectId, db);
    expect(view.attached[0].config).toBeNull();
  });

  it("rejects a per-instance config value that violates the declared schema (ADR-111)", async () => {
    await attachAgent(fx, db);

    // Out-of-range enum value → CONFIG.
    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: { config: { auto_enqueue: "bogus" } },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // Wrong scalar type for a boolean param → CONFIG.
    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: { config: { detect_duplicates: "yes" } },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // Unknown key → CONFIG.
    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: { config: { not_a_param: 1 } },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // None of the rejected writes touched the link — config stays null.
    const view = await getProjectAgentsView(fx.projectId, db);

    expect(view.attached[0].config).toBeNull();
  });

  it("validates config against the PINNED definition, not the global catalog (F1 version skew)", async () => {
    await attachAgent(fx, db);

    // `catalog_only_key` is declared in the GLOBAL catalog row but NOT in the
    // pinned definition the project runs → REJECTED. If validation used the
    // catalog (the skew bug) this would be accepted and then silently defaulted
    // at launch (which reads the pinned definition).
    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: { config: { catalog_only_key: true } },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // `intake_mode` is declared ONLY in the pinned definition (absent from the
    // catalog) → ACCEPTED, proving the pinned .md is the validation source.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { config: { intake_mode: "clarify" } },
      },
      db,
    );

    const view = await getProjectAgentsView(fx.projectId, db);

    expect(view.attached[0].config).toEqual({ intake_mode: "clarify" });
  });

  // ADR-156 (T24/T25): the cross-project reach grant against the real column.
  // The route test covers the wire→service forwarding; this covers what Postgres
  // ends up holding, including the "absent means untouched" half that a
  // `!== undefined` idiom gets wrong the moment someone rewrites it as `if (x)`.
  it("PATCH grants, revokes, and never silently drops cross_project_reach (ADR-156)", async () => {
    await attachAgent(fx, db);

    // A fresh attach never carries reach — the column is NOT NULL DEFAULT false
    // and `attachAgent` has no grant path at all.
    expect(await readReachColumn()).toBe(false);

    // GRANT.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { crossProjectReach: true },
      },
      db,
    );

    expect(await readReachColumn()).toBe(true);

    const view = await getProjectAgentsView(fx.projectId, db);

    expect(view.attached[0].crossProjectReach).toBe(true);

    // An UNRELATED patch must leave the grant standing. Ridden alongside a real
    // field change so this proves omission-is-untouched, not "no UPDATE ran".
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { branchBase: "develop" },
      },
      db,
    );

    expect(await readReachColumn()).toBe(true);

    // REVOKE with an explicit false.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { crossProjectReach: false },
      },
      db,
    );

    expect(await readReachColumn()).toBe(false);

    // Untouched in the other direction too — an omitted field never re-grants.
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: { branchBase: null },
      },
      db,
    );

    expect(await readReachColumn()).toBe(false);
  });

  // ADR-156: the grant rides the SAME UPDATE as `schedules_revision`, so a
  // schedules replacement that loses the revision race must not land it. This
  // case covers the STALE-EDITOR guard: the client sent a revision that no
  // longer matches, which the pre-transaction check refuses outright.
  it("refuses a stale-revision schedules replacement without landing the grant (ADR-156)", async () => {
    await attachAgent(fx, db);

    const { schedulesRevision } = (await getProjectAgentsView(fx.projectId, db))
      .attached[0];

    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: {
            crossProjectReach: true,
            schedulesRevision: schedulesRevision - 1,
            schedules: [{ triggerType: "mention" }],
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await readReachColumn()).toBe(false);
  });

  // ADR-156: and this case covers the CAS predicate itself — the guard the
  // stale-editor check above can never reach. Here the supplied revision is
  // FRESH (the pre-check passes) and a concurrent writer bumps the row between
  // updateAgentLink's read and its UPDATE, so only the `schedules_revision`
  // equality on the UPDATE can fence the grant. Without it, the last writer
  // would win and silently land cross-project reach.
  it("fences the grant on the CAS predicate when a concurrent writer bumps the revision (ADR-156)", async () => {
    await attachAgent(fx, db);

    const { schedulesRevision } = (await getProjectAgentsView(fx.projectId, db))
      .attached[0];

    // The interleave: bump the revision on a separate connection at the moment
    // updateAgentLink opens its transaction — after it has already read the link.
    // FIXME(any): the injected `Db` is `any` (dual drizzle-orm peer-dep variants).
    const racingDb = new Proxy(db as any, {
      get(target: any, prop: string | symbol) {
        if (prop === "transaction") {
          return async (fn: unknown): Promise<unknown> => {
            await pool.query(
              `UPDATE agent_project_links
                 SET schedules_revision = schedules_revision + 1
               WHERE agent_id = $1 AND project_id = $2`,
              [fx.agentId, fx.projectId],
            );

            return target.transaction(fn);
          };
        }

        const value = Reflect.get(target, prop);

        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: {
            crossProjectReach: true,
            schedulesRevision,
            schedules: [{ triggerType: "mention" }],
          },
        },
        racingDb,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // The whole transaction rolled back: no grant, and the mention binding the
    // same patch carried never landed either.
    expect(await readReachColumn()).toBe(false);

    const schedules = await pool.query(
      `SELECT count(*)::int AS n FROM agent_schedules
       WHERE agent_id = $1 AND project_id = $2`,
      [fx.agentId, fx.projectId],
    );

    expect(schedules.rows[0].n).toBe(0);
  });
  it("normalizes independent cron requests and preserves omission/cadence before explicit clearing", async () => {
    await attachAgent(fx, db);
    const revision = (await getProjectAgentsView(fx.projectId, db)).attached[0]
      .schedulesRevision;

    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: revision,
          schedules: [
            {
              triggerType: "cron",
              cronExpr: "*/15 * * * *",
              timezone: "UTC",
              requestAtLaunch: "  Отчёт\r\n😀  ",
            },
            {
              triggerType: "cron",
              cronExpr: "0 9 * * *",
              timezone: "UTC",
              requestAtLaunch: "Second",
            },
          ],
        },
      },
      db,
    );
    const attached = (await getProjectAgentsView(fx.projectId, db)).attached[0];

    expect(attached.schedules.map((row) => row.requestAtLaunch)).toEqual([
      "Отчёт\n😀",
      "Second",
    ]);
    const first = attached.schedules.find(
      (row) => row.cronExpr === "*/15 * * * *",
    )!;
    const future = new Date("2040-01-01T00:00:00Z");

    await pool.query("UPDATE agent_schedules SET next_fire_at=$2 WHERE id=$1", [
      first.id,
      future,
    ]);
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: attached.schedulesRevision,
          schedules: attached.schedules.map(
            ({ requestAtLaunch: _text, ...row }) => row,
          ),
        },
      },
      db,
    );
    const preserved = (await getProjectAgentsView(fx.projectId, db))
      .attached[0];

    expect(preserved.schedules.map((row) => row.requestAtLaunch)).toEqual(
      expect.arrayContaining(["Отчёт\n😀", "Second"]),
    );
    expect(
      (
        await pool.query(
          "SELECT next_fire_at FROM agent_schedules WHERE id=$1",
          [first.id],
        )
      ).rows[0].next_fire_at,
    ).toEqual(future);
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: preserved.schedulesRevision,
          schedules: preserved.schedules.map((row) => ({
            ...row,
            requestAtLaunch: row.id === first.id ? " \n " : row.requestAtLaunch,
          })),
        },
      },
      db,
    );
    expect(
      (await getProjectAgentsView(fx.projectId, db)).attached[0].schedules.map(
        (row) => row.requestAtLaunch,
      ),
    ).toEqual(expect.arrayContaining([null, "Second"]));
  });

  it.each(["😀".repeat(8001), "bad\0text", "\ud800"])(
    "rejects invalid request input before persistence",
    async (requestAtLaunch) => {
      await attachAgent(fx, db);
      const revision = (await getProjectAgentsView(fx.projectId, db))
        .attached[0].schedulesRevision;

      await expect(
        updateAgentLink(
          {
            projectId: fx.projectId,
            agentId: fx.agentId,
            patch: {
              schedulesRevision: revision,
              schedules: [
                {
                  triggerType: "cron",
                  cronExpr: "* * * * *",
                  timezone: "UTC",
                  requestAtLaunch,
                },
              ],
            },
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "CONFIG" });
    },
  );

  it("accepts the Unicode limit and requires explicit clear when converting a cron binding", async () => {
    await attachAgent(fx, db);
    const attached = (await getProjectAgentsView(fx.projectId, db)).attached[0];

    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: attached.schedulesRevision,
          schedules: [
            {
              triggerType: "cron",
              cronExpr: "* * * * *",
              timezone: "UTC",
              requestAtLaunch: "😀".repeat(8000),
            },
          ],
        },
      },
      db,
    );
    const saved = (await getProjectAgentsView(fx.projectId, db)).attached[0];

    expect(saved.schedules[0].requestAtLaunch).toBe("😀".repeat(8000));
    await expect(
      updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: {
            schedulesRevision: saved.schedulesRevision,
            schedules: [{ id: saved.schedules[0].id, triggerType: "mention" }],
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
    await updateAgentLink(
      {
        projectId: fx.projectId,
        agentId: fx.agentId,
        patch: {
          schedulesRevision: saved.schedulesRevision,
          schedules: [
            {
              id: saved.schedules[0].id,
              triggerType: "mention",
              requestAtLaunch: null,
            },
          ],
        },
      },
      db,
    );
    expect(
      (await getProjectAgentsView(fx.projectId, db)).attached[0].schedules[0]
        .requestAtLaunch,
    ).toBeNull();
  });
  it("refuses nonempty requests on subagents while explicit clearing remains available", async () => {
    await attachAgent(fx, db);
    const [install] = await db
      .select()
      .from(schema.packageInstalls)
      .where(eq(schema.packageInstalls.name, "test-pkg"));
    const sourcePath = path.join(
      install.installedPath,
      "maister-agents",
      "platform-helper.md",
    );
    const original = await readFile(sourcePath, "utf8");
    const revision = (await getProjectAgentsView(fx.projectId, db)).attached[0]
      .schedulesRevision;

    try {
      await writeFile(
        sourcePath,
        original.replace("mode: session", "mode: subagent"),
      );
      await expect(
        updateAgentLink(
          {
            projectId: fx.projectId,
            agentId: fx.agentId,
            patch: {
              schedulesRevision: revision,
              schedules: [
                {
                  triggerType: "cron",
                  cronExpr: "* * * * *",
                  timezone: "UTC",
                  requestAtLaunch: "Do the work",
                },
              ],
            },
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "CONFIG" });
      await updateAgentLink(
        {
          projectId: fx.projectId,
          agentId: fx.agentId,
          patch: {
            schedulesRevision: revision,
            schedules: [
              {
                triggerType: "cron",
                cronExpr: "* * * * *",
                timezone: "UTC",
                requestAtLaunch: null,
              },
            ],
          },
        },
        db,
      );
    } finally {
      await writeFile(sourcePath, original);
    }
  });

  it("IT-DTA-10: configures per-attachment maxConcurrentRuns without preemption, counts legacy unstamped rows conservatively without relabeling, and wakes on cap increase", async () => {
    const { linkId } = await attachAgent(
      { ...fx, maxConcurrentRuns: 3 },
      db,
    );

    const initialView = (await getProjectAgentsView(fx.projectId, db))
      .attached[0];
    expect(initialView.linkId).toBe(linkId);
    expect(initialView.maxConcurrentRuns).toBe(3);

    // Invalid caps (zero, negative, non-integer) are refused with CONFIG.
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(
        updateAgentLink(
          {
            ...fx,
            patch: { maxConcurrentRuns: bad },
          },
          db,
        ),
      ).rejects.toMatchObject({
        code: "CONFIG",
        details: { reason: "invalid_max_concurrent_runs" },
      });
    }

    // DB CHECK refuses <= 0 and writer fence blocks v3-only writers.
    await expect(
      pool.query(
        `UPDATE agent_project_links SET max_concurrent_runs = 0 WHERE id = $1`,
        [linkId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "agent_project_links_max_concurrent_runs_check",
    });

    const v3Client = await pool.connect();
    try {
      await v3Client.query("BEGIN");
      await v3Client.query(
        `SELECT set_config('maister.direct_task_assignment_writer', '', true)`,
      );
      await expect(
        v3Client.query(
          `UPDATE agent_project_links SET max_concurrent_runs = 2 WHERE id = $1`,
          [linkId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "direct_task_assignment_writer_required",
      });
      await v3Client.query("ROLLBACK");
    } finally {
      v3Client.release();
    }

    // Seed:
    //  - 1 legacy unstamped live standalone agent run (agent_link_id IS NULL)
    //  - 1 stamped live standalone agent run (agent_link_id = linkId)
    //  - 1 graph flow run in the same project (excluded)
    //  - 1 live standalone agent run with the SAME agentId in a DIFFERENT project (excluded)
    //  - 1 terminal Done run for this link (excluded)
    const legacyRunId = randomUUID();
    const stampedRunId = randomUUID();
    const flowRunId = randomUUID();
    const otherProjectId = randomUUID();
    const otherProjectRunId = randomUUID();
    const doneRunId = randomUUID();

    await seedProjectRow(db, {
      id: otherProjectId,
      slug: "other-project-cap",
      name: "Other Project Cap",
      repoPath: "/tmp/other-project-cap",
      taskKey: "OPC",
    });

    await db.insert(schema.runs).values([
      {
        id: legacyRunId,
        runKind: "agent",
        projectId: fx.projectId,
        agentId: fx.agentId,
        sourceAgentId: fx.agentId,
        agentLinkId: null,
        agentKind: "code_delivery",
        agentWorkspace: "none",
        status: "Running",
        flowVersion: "agent",
        flowRevision: "manual",
        launchedAt: new Date(),
        activitySortAt: new Date(),
        activityTimestampProvenance: "launch",
      },
      {
        id: stampedRunId,
        runKind: "agent",
        projectId: fx.projectId,
        agentId: fx.agentId,
        sourceAgentId: fx.agentId,
        agentLinkId: linkId,
        agentKind: "code_delivery",
        agentWorkspace: "none",
        status: "Running",
        flowVersion: "agent",
        flowRevision: "manual",
        launchedAt: new Date(),
        activitySortAt: new Date(),
        activityTimestampProvenance: "launch",
      },
      {
        id: flowRunId,
        runKind: "flow",
        projectId: fx.projectId,
        status: "Running",
        flowVersion: "1.0.0",
        flowRevision: "rev-1",
      },
      {
        id: otherProjectRunId,
        runKind: "agent",
        projectId: otherProjectId,
        agentId: fx.agentId,
        sourceAgentId: fx.agentId,
        agentKind: "code_delivery",
        agentWorkspace: "none",
        status: "Running",
        flowVersion: "agent",
        flowRevision: "manual",
        launchedAt: new Date(),
        activitySortAt: new Date(),
        activityTimestampProvenance: "launch",
      },
      {
        id: doneRunId,
        runKind: "agent",
        projectId: fx.projectId,
        agentId: fx.agentId,
        sourceAgentId: fx.agentId,
        agentLinkId: linkId,
        agentKind: "code_delivery",
        agentWorkspace: "none",
        status: "Done",
        flowVersion: "agent",
        flowRevision: "manual",
        launchedAt: new Date(),
        activitySortAt: new Date(),
        activityTimestampProvenance: "launch",
      },
    ]);

    const { checkAttachmentCapacityForLink } = await import(
      "@/lib/scheduler/attachment-capacity"
    );

    const atCap3 = await checkAttachmentCapacityForLink(db, {
      id: linkId,
      projectId: fx.projectId,
      agentId: fx.agentId,
      maxConcurrentRuns: 3,
    });
    // Only the 2 live project standalone runs (1 legacy unstamped + 1 stamped) count.
    expect(atCap3.used).toBe(2);
    expect(atCap3.limit).toBe(3);
    expect(atCap3.available).toBe(true);

    // Legacy unstamped run must NOT be relabeled and immutability trigger blocks relabeling.
    const legacyAfterCheck = await pool.query(
      `SELECT agent_link_id, status FROM runs WHERE id = $1`,
      [legacyRunId],
    );
    expect(legacyAfterCheck.rows[0].agent_link_id).toBeNull();
    await expect(
      pool.query(`UPDATE runs SET agent_link_id = $1 WHERE id = $2`, [
        linkId,
        legacyRunId,
      ]),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "runs_agent_link_immutable",
    });

    // Lowering cap from 3 -> 1 stops new claims WITHOUT preempting the 2 running sessions.
    const revBeforeLower = (await getProjectAgentsView(fx.projectId, db))
      .attached[0].linkRevision;
    await updateAgentLink(
      {
        ...fx,
        patch: { maxConcurrentRuns: 1 },
      },
      db,
    );
    const afterLowerView = (await getProjectAgentsView(fx.projectId, db))
      .attached[0];
    expect(afterLowerView.linkRevision).toBe(revBeforeLower + 1);
    expect(afterLowerView.maxConcurrentRuns).toBe(1);

    const statusesAfterLower = await pool.query(
      `SELECT id, status FROM runs WHERE id = ANY($1::text[])`,
      [[legacyRunId, stampedRunId]],
    );
    expect(statusesAfterLower.rows.every((r) => r.status === "Running")).toBe(
      true,
    );

    const atCap1 = await checkAttachmentCapacityForLink(db, {
      id: linkId,
      projectId: fx.projectId,
      agentId: fx.agentId,
      maxConcurrentRuns: 1,
    });
    expect(atCap1.used).toBe(2);
    expect(atCap1.available).toBe(false);

    // Clearing cap to null restores unlimited attachment ceiling (bounded by agent pool)
    // and wakes the launch projection bus.
    const { runEventWakeBus } = await import(
      "@/lib/execution-host/events/run-wake"
    );
    const wakeSpy = vi.spyOn(runEventWakeBus, "wakeProjection");
    try {
      await updateAgentLink(
        {
          ...fx,
          patch: { maxConcurrentRuns: null },
        },
        db,
      );
      expect(wakeSpy).toHaveBeenCalled();
    } finally {
      wakeSpy.mockRestore();
    }

    const afterClearView = (await getProjectAgentsView(fx.projectId, db))
      .attached[0];
    expect(afterClearView.maxConcurrentRuns).toBeNull();
    const afterClearCap = await checkAttachmentCapacityForLink(db, {
      id: linkId,
      projectId: fx.projectId,
      agentId: fx.agentId,
      maxConcurrentRuns: null,
    });
    expect(afterClearCap.limit).toBeNull();
    expect(afterClearCap.available).toBe(true);
  });

  it("inspectBinding evaluates update eligibility, disabled skip, and detach task blockers against Postgres (R17)", async () => {
    const { linkId } = await attachAgent(fx, db);
    const { guard } = await readBindingImpact(db, fx);
    const installRevision = guard.installRevision!;
    const client: Db = db;

    // Disabling an attachment skips task eligibility evaluation cleanly.
    const disablePreview = await client.transaction((tx) =>
      inspectBinding(tx, fx, "preview-token", {
        action: "update",
        linkId,
        expectedRevision: guard.expectedRevision!,
        schedulesRevision: guard.schedulesRevision!,
        installRevision,
        enabled: false,
      }),
    );

    expect(disablePreview.blockers).toEqual([]);

    // Detach preview blocks when an assigned task exists and clears when clearAssignedTasks=true.
    const taskId = randomUUID();

    await insertAssignedTask(db, {
      id: taskId,
      projectId: fx.projectId,
      number: 9991,
      title: "Preview detach blocker task",
      prompt: "Check detach blockers",
      assignedAgentLinkId: linkId,
      targetRevision: 1,
      targetSource: "explicit",
    });

    const detachBlocked = await client.transaction((tx) =>
      inspectBinding(tx, fx, "preview-token", {
        action: "detach",
        linkId,
        expectedRevision: guard.expectedRevision!,
        schedulesRevision: guard.schedulesRevision!,
        installRevision,
      }),
    );

    expect(detachBlocked.blockers).toEqual(["agent_detach_assigned_tasks_exist"]);

    const detachCleared = await client.transaction((tx) =>
      inspectBinding(tx, fx, "preview-token", {
        action: "detach",
        linkId,
        expectedRevision: guard.expectedRevision!,
        schedulesRevision: guard.schedulesRevision!,
        installRevision,
        clearAssignedTasks: true,
      }),
    );

    expect(detachCleared.blockers).toEqual([]);
  });
});
