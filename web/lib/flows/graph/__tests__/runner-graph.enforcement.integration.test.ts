import type { NodeAttempt, Run } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type {
  FakeCall,
  FakeExecutionHost,
} from "@/test-support/fake-execution-host";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { captureAddressedFlowPersonas } from "@/lib/agents/addressed-flow-persona";
import { frozenAgentDefinitionSchema } from "@/lib/agents/frozen-definition";
import { retryDigest } from "@/lib/agents/retry-digest";
import { capturePackageDelivery } from "@/lib/capabilities/capture-package-delivery";
import { sessionNameForPackageNode } from "@/lib/capabilities/package-delivery";
import { stagePackageSkillInputs } from "@/lib/capabilities/package-skills";
import { buildResolvedCapabilitySet, loadSelectableCapabilities } from "@/lib/capabilities/resolver";
import { encodeWorkspaceInputCapture } from "@/lib/execution-host/workspace-input-capture";
import { compileManifest } from "@/lib/flows/graph/compile";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { runFlow } from "@/lib/flows/runner";
import { seedReviewSkillPins } from "@/test-support/agent-grants";
import { fakeGraphHosts } from "@/test-support/fake-execution-host";
import { schema, seedGraphRun } from "@/test-support/graph-run-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "enforcement_test",
  });

  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

async function getRun(runId: string): Promise<Run> {
  const rows = (await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))) as unknown as Run[];

  return rows[0];
}

async function getAttempts(runId: string): Promise<NodeAttempt[]> {
  return (await db
    .select()
    .from(schema.nodeAttempts)
    .where(eq(schema.nodeAttempts.runId, runId))) as unknown as NodeAttempt[];
}

// ADR-166: a fake execution host + a spy on every `session.create` payload.
// The refusal path MUST never reach the host — a create would mean an agent
// process was spawned and a permission deferred could leak. The pass path
// (instruct-only) WOULD spawn; the fake's clean end-turn lets the run finish
// without a real agent.
async function makeSupervisorSpy(runId: string): Promise<{
  hosts: ExecutionHosts;
  fake: FakeExecutionHost;
  createSpy: ReturnType<typeof vi.fn>;
}> {
  const createSpy = vi.fn();
  const { hosts, fake } = await fakeGraphHosts(db, runId);

  fake.onCall("createSession", (call: FakeCall) => {
    createSpy(call.envelope?.payload);
  });

  return { hosts, fake, createSpy };
}

// ai_coding node declaring strict skills — REFUSED on the ADR-130 table:
// skills is `instructed` for every agent (not seam-interceptable), so the
// static gate throws CONFIG. strict tools/mcps no longer refuse here — the
// seam flip made them `enforced` for all agents, admission-gated by the async
// evidence gate instead (EXECUTOR_UNAVAILABLE, covered in
// enforcement-evidence.test.ts).
const strictRefusalFlow = {
  schemaVersion: 1,
  name: "g",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/aif-implement" },
      transitions: { success: "done" },
      settings: { enforcement: { skills: "strict" } },
    },
  ],
};

// ai_coding node declaring only instruct enforcement — passes the gate.
const passFlow = {
  schemaVersion: 1,
  name: "g",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/aif-implement" },
      transitions: { success: "done" },
      settings: {
        tools: { claude: ["Edit"] },
        enforcement: { mcps: "instruct", tools: "instruct" },
      },
    },
  ],
};

const restrictedTools = {
  allowedTools: ["Read"], allowedMcpServers: ["design"], withheldOptionalMcps: ["ops"],
};

async function seedBoundGraph(generation: "legacy" | "current" | "pinned") {
  const pkg = `design-${randomUUID().slice(0, 8)}`;
  const agentId = `${pkg}:dev`;
  const manifest = {
    ...passFlow,
    nodes: passFlow.nodes.map((node) => ({
      ...node, settings: { agent: agentId },
    })),
  };
  const seeded = await seedGraphRun(db, manifest, { flowRevision: true });
  const { projectId, runId, runtimeRoot } = seeded;
  const installId = randomUUID();
  const linkId = randomUUID();
  const agentDir = path.join(runtimeRoot, "maister-agents");
  const source = path.join(agentDir, "dev.md");

  await mkdir(agentDir);
  const content = "---\nname: Design\ndescription: designer\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [flow]\nrisk_tier: read_only\nplatform_mcp: false\n---\nDesign the task.\n";
  await writeFile(source, content);
  await testDatabase.pool.query(
    `INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status)
     VALUES($1,'local',$2,'v1','rev-1',$4,'digest',$3,'Installed','trusted')`,
    [installId, pkg, runtimeRoot, {
      spec: { schemaVersion: 1, name: pkg, delivery: { version: 1 }, compat: { engine_min: "3.19.0" } },
      inventory: { skills: [], agents: [], platformAgents: ["dev"] },
    }],
  );
  await testDatabase.pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
    [randomUUID(), projectId, installId, pkg],
  );
  await testDatabase.pool.query(
    `INSERT INTO agents(id,package_name,version_label,origin,name,description,kind,workspace,mode,triggers,risk_tier,source_path,enabled)
     VALUES($1,$2,'v1','authored','Design','designer','code_delivery','worktree','session','["flow"]','read_only',$3,true)`,
    [agentId, pkg, source],
  );
  const selectedSkillPins = generation === "pinned"
    ? await seedReviewSkillPins(testDatabase, projectId, runtimeRoot)
    : null;
  await db.insert(schema.agentProjectLinks).values({
    id: linkId, projectId, agentId, enabled: true, selectedSkillPins,
    ...(generation === "current" ? {
      toolAuthorityOverride: restrictedTools, nativeSubagentPolicy: "forbidden",
    } : {}),
  });
  for (const ref of ["design", "ops"]) {
    await db.insert(schema.capabilityRecords).values({
      id: randomUUID(), projectId, capabilityRefId: ref, kind: "mcp",
      source: "project", label: ref, agents: ["claude"], enforceability: "enforced",
      material: { transport: "http", url: `https://example.test/${ref}` },
    });
    await db.insert(schema.agentProjectMcpAdditions).values({ linkId, refId: ref });
  }
  const delivery = await capturePackageDelivery(testDatabase.db, {
    projectId, flowPackageInstallId: installId, flowManifest: manifest, nonPackageMcpRefs: [],
  });
  if (!delivery?.bindings.implement.authority || !seeded.flowRevisionId)
    throw new Error("Missing captured Flow persona");
  if (selectedSkillPins) {
    const bundles = await db.select().from(schema.capabilityImports)
      .where(eq(schema.capabilityImports.projectId, projectId));
    await stagePackageSkillInputs({ cwd: seeded.worktreePath, runId, delivery, bundles });
  }
  if (generation === "legacy") {
    // Exact canonical definition captured on cc867c534, before route_when.
    // Keep the real skill namespace and link revision of that writer.
    const legacyDefinition = {
      id: agentId, name: "Design", description: "designer", kind: "code_delivery",
      completion: null, runner: null, workspace: "worktree", workspaceRef: null,
      mode: "session", triggers: ["flow"], capabilityProfile: null, platformMcp: false,
      riskTier: "read_only", flow: null, recommended: null, hooks: null, config: null,
      memory: "none", prompt: "Design the task.\n",
    };
    // The old parser retained taskQualification: null in the stored role,
    // but its canonical digest omitted that optional field.
    const frozen = { ...legacyDefinition, taskQualification: null };
    expect(frozenAgentDefinitionSchema.parse(frozen)).toEqual(frozen);
    delivery.bindings.implement = {
      agentId, installId, mode: "session", definitionDigest: retryDigest(legacyDefinition),
      mcpRefs: ["design", "ops"], promptOverride: null,
      linkRevision: delivery.bindings.implement.linkRevision,
    };
  }
  const snapshot = buildResolvedCapabilitySet({
    flowRevisionId: seeded.flowRevisionId, flowOrigin: "authored",
    records: await loadSelectableCapabilities(projectId, testDatabase.db),
  });
  await db.update(schema.runs).set({ resolvedCapabilitySet: { ...snapshot, delivery } })
    .where(eq(schema.runs.id, runId));
  await db.update(schema.runSessions).set({
    sessionName: sessionNameForPackageNode(delivery, "implement", "default"),
  }).where(eq(schema.runSessions.runId, runId));
  const api = await makeSupervisorSpy(runId);

  return {
    ...api, runId, linkId, source, content, selectedSkillPins, manifest, projectId, worktreePath: seeded.worktreePath,
    dispatch: () => runFlow(runId, { db, runtimeRoot, executionHosts: api.hosts }),
  };
}

async function adoptBoundGraph({
  runId, hosts, worktreePath, manifest, projectId,
}: Awaited<ReturnType<typeof seedBoundGraph>>): Promise<void> {
  const client = await hosts.forRun(runId);
  const { executionWorkspaceId } = await client.adoptWorkspace({
    runId, projectSlug: "addressed", kind: "directory", path: worktreePath,
  });
  const graph = compileManifest(parseExecutableStoredFlowManifest(manifest, {
    code: "CONFIG", surface: "fixture", manifestLabel: "bound graph",
  }));
  const capture = encodeWorkspaceInputCapture(await captureAddressedFlowPersonas(
    testDatabase.db, projectId, graph, null, "ordinary",
  ));
  const [workspace] = await db.update(schema.workspaces).set({
    ownershipKind: "host_owned", worktreePath: null, parentRepoPath: null,
    executionHostId: client.host.id,
    preparationAssignmentId: client.assignment.id,
    workspaceGeneration: 1, workspaceInputDigest: capture.contentDigest,
  }).where(eq(schema.workspaces.runId, runId)).returning();
  await db.insert(schema.workspaceInputCaptures).values({
    workspaceId: workspace.id, originUserId: (await getRun(runId)).createdByUserId,
    requirementProbeCount: 0, ...capture,
  });
  await db.update(schema.workspaces).set({
    executionWorkspaceId, workspaceMaterializationGeneration: 1,
  }).where(eq(schema.workspaces.id, workspace.id));
}

describe("runGraph — per-node enforcement gate (3.5 / 3.6 / 2.2)", () => {
  it.each(["unchanged", "definition", "mcp", "tools", "subagents"])(
    "rechecks a persisted pre-upgrade ai_coding binding before session creation (%s)",
    async (change) => {
      const { createSpy, runId, linkId, dispatch, source, content } = await seedBoundGraph("legacy");
      if (change === "definition")
        await writeFile(source, content.replace("name: Design", "name: Design\nroute_when: UX"));
      if (change === "mcp")
        await db.delete(schema.agentProjectMcpAdditions).where(eq(schema.agentProjectMcpAdditions.linkId, linkId));
      if (change === "tools")
        await db.update(schema.agentProjectLinks).set({ toolAuthorityOverride: { allowedTools: ["Read"] } })
          .where(eq(schema.agentProjectLinks.id, linkId));
      if (change === "subagents")
        await db.update(schema.agentProjectLinks).set({ nativeSubagentPolicy: "forbidden" })
          .where(eq(schema.agentProjectLinks.id, linkId));
      await dispatch();
      if (change === "unchanged") {
        expect((await getRun(runId)).status).toBe("Review");
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(createSpy.mock.calls[0][0].mcpServers.map((server: { name: string }) => server.name))
          .toEqual(["design", "ops", "maister"]);
      } else {
        expect((await getRun(runId)).status).toBe("Failed");
        expect(await getAttempts(runId)).toMatchObject([{ errorCode: "PRECONDITION" }]);
        expect(createSpy).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["local", "retained"], ["local", "reattached"],
    ["addressed", "retained"], ["addressed", "reattached"],
  ])("checks explicit Flow skill attachment identity before %s dispatch (%s)", async (workspace, change) => {
    const seeded = await seedBoundGraph("pinned");
    const { runId, createSpy, dispatch, selectedSkillPins } = seeded;
    const [pin] = selectedSkillPins ?? [];

    if (!pin) throw new Error("Missing captured review skill");
    if (workspace === "addressed") await adoptBoundGraph(seeded);
    if (change === "reattached") {
      const [previous] = await db.delete(schema.projectPackageAttachments)
        .where(eq(schema.projectPackageAttachments.id, pin.attachmentId)).returning();
      await db.insert(schema.projectPackageAttachments).values({ ...previous, id: randomUUID() });
    }
    await dispatch();
    if (change === "retained") {
      expect((await getRun(runId)).status).toBe("Review");
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0][0]).toMatchObject(workspace === "addressed"
        ? { addressedPackageSkills: [{ slug: pin.slug, treeDigest: pin.treeDigest }] }
        : { packageSkillView: { skillsDigest: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    } else {
      expect((await getRun(runId)).status).toBe("Failed");
      expect(await getAttempts(runId)).toMatchObject([{ errorCode: "PRECONDITION" }]);
      expect(createSpy).not.toHaveBeenCalled();
    }
  });

  it("applies the captured ai_coding persona MCP, tool and native-subagent limits to the host session", async () => {
    const { fake, hosts, runId, createSpy, dispatch } = await seedBoundGraph("current");
    const checkedAt = new Date().toISOString();
    const smoke = { status: "ok" as const, checkedAt, reason: null, protocolVersion: 1 };
    const hostId = (await hosts.forRun(runId)).host.id;
    fake.setDiagnostics({
      kind: "ready",
      diagnostics: {
        status: "ready", version: "1", checkedAt, envRefs: [],
        adapters: [{
          id: "claude", binary: "claude-agent-acp", source: "path", path: "/usr/bin/claude",
          available: true, version: "0.75.1", error: null,
          smoke: {
            ...smoke,
            readOnlySession: { ...smoke, probeVersion: 1, staleReason: null },
            capabilityEnforcement: smoke,
            nativeSubagentProhibition: {
              status: "ok", checkedAt, reason: null, probeVersion: 1, staleReason: null,
              hostId, adapterVersion: "0.75.1", mode: "native", resumeVerified: true,
              policyDigest: retryDigest({ toolAuthorityOverride: restrictedTools, nativeSubagentPolicy: "forbidden" }),
            },
          },
        }],
      },
    });
    await dispatch();
    expect((await getRun(runId)).status).toBe("Review");
    expect(createSpy).toHaveBeenCalledTimes(1);
    const payload = createSpy.mock.calls[0][0];
    expect(payload.mcpServers.map((server: { name: string }) => server.name))
      .toEqual(["design", "maister"]);
    expect(payload.enforcementProfile).toMatchObject({
      forbidNativeSubagents: true,
      tools: { allow: ["Read"] },
      mcps: { allowServers: ["design", "maister"] },
    });
  });
  it("refuses a strict-skills ai_coding node: attempt Failed errorCode=CONFIG, run Failed, NO supervisor spawn", async () => {
    const seeded = await seedGraphRun(db, strictRefusalFlow);
    const api = await makeSupervisorSpy(seeded.runId);

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: api.hosts,
    });

    // Run goes terminal Failed.
    expect((await getRun(seeded.runId)).status).toBe("Failed");

    // The node attempt is recorded Failed with the typed errorCode.
    const attempt = (await getAttempts(seeded.runId)).find(
      (a) => a.nodeId === "implement",
    );

    expect(attempt).toBeDefined();
    expect(attempt!.status).toBe("Failed");
    expect(attempt!.errorCode).toBe("CONFIG");

    // 3.6 deferred-release: NO agent session was ever spawned for the refused
    // node, so no permission deferred can leak.
    expect(api.createSpy).not.toHaveBeenCalled();
  }, 60_000);

  it("writes node_attempts.enforcement_snapshot on the REFUSAL path (2.2)", async () => {
    const seeded = await seedGraphRun(db, strictRefusalFlow);
    const api = await makeSupervisorSpy(seeded.runId);

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: api.hosts,
    });

    const attempt = (await getAttempts(seeded.runId)).find(
      (a) => a.nodeId === "implement",
    );

    expect(attempt?.enforcementSnapshot).not.toBeNull();
    expect(attempt!.enforcementSnapshot).toContainEqual({
      class: "skills",
      declared: "strict",
      capability: "instructed",
      verdict: "refused",
    });
  }, 60_000);

  it("uses the assigned host's evidence before spawning a strict tools node", async () => {
    const seeded = await seedGraphRun(db, {
      ...passFlow,
      nodes: passFlow.nodes.map((node) => ({
        ...node,
        settings: {
          ...node.settings,
          enforcement: { tools: "strict" },
        },
      })),
    });
    const api = await makeSupervisorSpy(seeded.runId);
    const checkedAt = new Date().toISOString();
    const smoke = {
      status: "ok" as const,
      reason: null,
      checkedAt,
      protocolVersion: 1,
    };

    api.fake.setDiagnostics({
      kind: "ready",
      diagnostics: {
        status: "ready",
        checkedAt,
        version: "test",
        envRefs: [],
        adapters: [
          {
            id: "claude",
            binary: "fake-acp",
            source: "override",
            path: null,
            available: true,
            version: null,
            error: null,
            smoke: {
              ...smoke,
              capabilityEnforcement: smoke,
              readOnlySession: { ...smoke, probeVersion: 1, staleReason: null },
            },
          },
        ],
      },
    });

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: api.hosts,
    });

    expect((await getRun(seeded.runId)).status).toBe("Review");
    expect(api.fake.callsOf("diagnostics")).toHaveLength(1);
    expect(api.createSpy).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("writes node_attempts.enforcement_snapshot on the PASS path (2.2)", async () => {
    const seeded = await seedGraphRun(db, passFlow);
    const api = await makeSupervisorSpy(seeded.runId);

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: api.hosts,
    });

    // The spy models a clean end-turn, so the run must finish Review with the
    // node Succeeded — a CONFIG-Failed run here means a runner seam fell back
    // to env getDb() (DB_URL is unset in vitest workers) instead of the
    // injected db.
    expect((await getRun(seeded.runId)).status).toBe("Review");

    const attempt = (await getAttempts(seeded.runId)).find(
      (a) => a.nodeId === "implement",
    );

    expect(attempt?.status).toBe("Succeeded");
    expect(attempt?.enforcementSnapshot).not.toBeNull();
    // Every class here is declared `instruct`, which resolves to `instructed`
    // regardless of the agent's capability — never `refused`.
    const verdicts = (attempt!.enforcementSnapshot ?? []).map((e) => e.verdict);

    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts).not.toContain("refused");
  }, 60_000);
});
