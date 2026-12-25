import type { Page } from "@playwright/test";
import type { prepareInstalledHost } from "./stage-d-installed-run";
import type { StartedPostgresTestDb } from "../test-support/pg-container";
import type { RemoteOperationalRunProof } from "./stage-d-run-proof";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "@playwright/test";

import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { resolveCompanyBindingPlacementDemand } from "@/lib/agents/company-remote-workspace";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import {
  countPredecessorExecutedWorkloads,
  observeInstalledOperationalRun,
  validateRemoteOperationalProof,
} from "./stage-d-run-proof";

export type RemoteOperationalInstalledPeer = Readonly<{
  hostId: string;
  storeId: string;
  bootId: string;
  mode: "wss" | "httpsPoll";
  artifact: Awaited<ReturnType<typeof prepareInstalledHost>>;
}>;

export type RemoteOperationalPredecessorCheck = Readonly<{
  predecessorHostId: string;
  predecessorBuildId: string;
  projectId: string;
  agentId: string;
  predecessorArtifact?: Awaited<ReturnType<typeof prepareInstalledHost>>;
}>;

export type SeededRemoteOperationalFixtures = Readonly<{
  projectAgentNoneId: string;
  projectAgentRepoReadId: string;
  repoReadTaskId: string;
  companyId: string;
  companySpecialistBindingId: string;
}>;

/**
 * Seeds a real local package containing repository-free (`none`), read-only
 * (`repo_read` with `workspace_ref: task_target`), and company specialist
 * (`company_none`) operational agents plus the singleton company, admin grants,
 * and specialist binding so Stage D `--remote-operational` runs real workloads.
 */
export async function seedInstalledRemoteOperationalFixtures(
  database: StartedPostgresTestDb,
  root: string,
  input: Readonly<{
    projectId: string;
    projectSlug: string;
    runnerId: string;
    adminUserId: string;
  }>,
): Promise<SeededRemoteOperationalFixtures> {
  const pkgRoot = join(root, "stage-d-remote-operational-pkg");
  const agentsDir = join(pkgRoot, "maister-agents");
  await mkdir(agentsDir, { recursive: true });
  await writeFile(
    join(pkgRoot, "maister-package.yaml"),
    [
      "schemaVersion: 1",
      "name: stage-d-op",
      "compat:",
      '  engine_min: "3.9.0"',
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(agentsDir, "op-none.md"),
    [
      "---",
      "name: Stage D Operational None",
      "description: Repository-free Stage D remote operational qualification agent",
      "kind: operational",
      "mode: session",
      "risk_tier: read_only",
      "workspace: none",
      "platform_mcp: false",
      "completion:",
      "  contract: operational_v1",
      "triggers:",
      "  - manual",
      "---",
      "Inspect the taskless remote runtime environment and submit an operational_v1 result.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(agentsDir, "op-read.md"),
    [
      "---",
      "name: Stage D Operational Repo Read",
      "description: Pinned read-only Stage D remote operational qualification agent",
      "kind: operational",
      "mode: session",
      "risk_tier: read_only",
      "workspace: repo_read",
      "workspace_ref: main",
      "platform_mcp: false",
      "completion:",
      "  contract: operational_v1",
      "triggers:",
      "  - manual",
      "---",
      "Inspect the pinned read-only checkout and submit an operational_v1 result.",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(agentsDir, "company-op.md"),
    [
      "---",
      "name: Stage D Company Specialist",
      "description: Projectless Stage D company operational specialist",
      "kind: operational",
      "mode: session",
      "risk_tier: read_only",
      "workspace: none",
      "platform_mcp: true",
      "completion:",
      "  contract: operational_v1",
      "triggers:",
      "  - manual",
      "specialist:",
      "  responsibilities:",
      "    - Verify projectless remote company operational execution",
      "  targetClasses:",
      "    - company",
      "---",
      "Execute company diagnostic check and return a structured operational_v1 result.",
      "",
    ].join("\n"),
    "utf8",
  );

  const previousHome = process.env.HOME;
  let packageInstallId = "";
  try {
    process.env.HOME = join(root, "stage-d-op-package-home");
    const pkg = await installPackageRevision({
      db: database.db as never,
      source: pkgRoot,
      version: "local",
      trustStatus: "trusted_by_policy",
    });
    packageInstallId = pkg.id;
    await attachPackage({
      db: database.db as never,
      projectId: input.projectId,
      projectSlug: input.projectSlug,
      packageInstallId: pkg.id,
    });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }

  const projectAgentNoneId = "stage-d-op:op-none";
  const projectAgentRepoReadId = "stage-d-op:op-read";
  const companyAgentId = "stage-d-op:company-op";

  for (const agentId of [projectAgentNoneId, projectAgentRepoReadId]) {
    await database.pool.query(
      `INSERT INTO agent_project_links(id, agent_id, project_id, enabled, runner_override_id)
       VALUES ($1, $2, $3, true, $4)
       ON CONFLICT (agent_id, project_id) DO UPDATE SET enabled = true, runner_override_id = EXCLUDED.runner_override_id`,
      [randomUUID(), agentId, input.projectId, input.runnerId],
    );
  }

  const repoReadTaskId = randomUUID();
  const { rows: maxNumRows } = await database.pool.query<{ next_num: number }>(
    `SELECT COALESCE(MAX(number), 0)::int + 1 AS next_num FROM tasks WHERE project_id = $1`,
    [input.projectId],
  );
  await database.pool.query(
    `INSERT INTO tasks(id, project_id, number, title, prompt, base_branch)
     VALUES ($1, $2, $3, $4, $5, 'main')`,
    [
      repoReadTaskId,
      input.projectId,
      maxNumRows[0]?.next_num ?? 100,
      "Stage D remote repo_read target",
      "Verify pinned remote read-only operational checkout.",
    ],
  );

  const existingCompany = await database.pool.query<{ id: string }>(
    `SELECT id FROM companies LIMIT 1`,
  );
  let companyId = existingCompany.rows[0]?.id;
  if (!companyId) {
    companyId = randomUUID();
    await database.pool.query(`INSERT INTO companies(id) VALUES ($1)`, [
      companyId,
    ]);
  }

  for (const action of [
    "hosts:manage",
    "specialists:read",
    "specialists:manage",
    "assignments:read",
    "assignments:submit",
    "assignments:update",
    "knowledge:read",
  ]) {
    await database.pool.query(
      `INSERT INTO company_grants(id, company_id, principal_type, principal_id, action, created_by)
       SELECT $1, $2, 'user', $3, $4, $3
       WHERE NOT EXISTS (
         SELECT 1 FROM company_grants
         WHERE company_id = $2 AND principal_type = 'user' AND principal_id = $3 AND action = $4 AND revoked_at IS NULL
       )`,
      [randomUUID(), companyId, input.adminUserId, action],
    );
  }
  await database.pool.query(
    `INSERT INTO company_grants(id, company_id, principal_type, principal_id, action, created_by)
     SELECT $1, $2, 'agent', $3, 'assignments:read', $4
     WHERE NOT EXISTS (
       SELECT 1 FROM company_grants
       WHERE company_id = $2 AND principal_type = 'agent' AND principal_id = $3 AND action = 'assignments:read' AND revoked_at IS NULL
     )`,
    [randomUUID(), companyId, companyAgentId, input.adminUserId],
  );

  const resolvedCompanyAgent = await resolveInstalledAgentDefinition(
    database.db as never,
    { agentId: companyAgentId, packageInstallId },
  );
  const binding = await createCompanySpecialistBinding(
    database.db as never,
    input.adminUserId,
    companyAgentId,
    {
      owner: { kind: "company", companyId },
      packageInstallId,
      packageRevision: resolvedCompanyAgent.resolvedRevision!,
      definitionSha256: agentDefinitionSha256(resolvedCompanyAgent.parsed),
      runnerId: input.runnerId,
      enabled: true,
      configuration: {},
      grantActions: ["assignments:read"],
      idempotencyKey: randomUUID(),
    },
  );

  return {
    projectAgentNoneId,
    projectAgentRepoReadId,
    repoReadTaskId,
    companyId,
    companySpecialistBindingId: binding.specialist.bindingId,
  };
}

/**
 * Installed-artifact remote operational qualification helper (ADR-251 T43).
 * Exercises `none`, pinned `repo_read`, and `company_none` operational profiles
 * against real enrolled supervisor peers (WSS and HTTPS-only proxy) plus explicit
 * refusal on a predecessor release lacking `workspace.integrity.v1`.
 */
export async function qualifyInstalledRemoteOperational(input: Readonly<{
  database: StartedPostgresTestDb;
  page: Page;
  origin: string;
  candidateSha: string;
  webBuildId: string;
  artifactBuild: string;
  projectSlug: string;
  projectAgentNoneId: string;
  projectAgentRepoReadId: string;
  repoReadTaskId: string;
  companyId: string;
  companySpecialistBindingId: string;
  peers: readonly RemoteOperationalInstalledPeer[];
  predecessor?: RemoteOperationalPredecessorCheck;
}>): Promise<Record<string, unknown>> {
  const { database, page, origin, peers } = input;
  assert(peers.length >= 2, "Remote operational qualification requires both WSS and HTTPS-only peers");
  const wssPeer = peers.find((p) => p.mode === "wss");
  const httpsPeer = peers.find((p) => p.mode === "httpsPoll");
  assert(wssPeer && httpsPeer, "Remote operational qualification requires distinct wss and httpsPoll peers");
  assert(origin.startsWith("https://"), "Installed remote operational qualification requires HTTPS origin");

  const runs: RemoteOperationalRunProof[] = [];

  const readDeliveryMode = async (hostId: string): Promise<"wss" | "httpsPoll"> => {
    const { rows } = await database.pool.query<{ mode: string }>(
      `SELECT mode FROM execution_host_delivery WHERE host_id = $1 LIMIT 1`,
      [hostId],
    );
    const mode = rows[0]?.mode;
    assert(
      mode === "wss" || mode === "httpsPoll",
      `Expected observed delivery mode wss or httpsPoll for ${hostId}, got ${String(mode)}`,
    );
    return mode;
  };

  // 1. Repository-free project operational agent (`none`) on WSS peer
  const wssModeBeforeNone = await readDeliveryMode(wssPeer.hostId);
  assert.equal(wssModeBeforeNone, "wss", "Expected WSS peer delivery mode to be wss");
  const launchNone = await page.request.post(
    `/api/projects/${encodeURIComponent(input.projectSlug)}/agents/${encodeURIComponent(input.projectAgentNoneId)}/launch`,
    {
      headers: { origin },
      data: {
        placement: { kind: "pinned", executionHostId: wssPeer.hostId },
      },
    },
  );
  assert.equal(launchNone.status(), 202, `Expected 202 for none launch on WSS (got ${launchNone.status()}: ${await launchNone.text()})`);
  const noneBody = (await launchNone.json()) as { runId: string };
  assert(noneBody.runId);
  runs.push(
    await observeInstalledOperationalRun(database, wssPeer.artifact, {
      runId: noneBody.runId,
      profile: "none",
      transport: await readDeliveryMode(wssPeer.hostId),
      transportOrigin: origin,
      hostId: wssPeer.hostId,
      storeId: wssPeer.storeId,
    }),
  );

  // 2. Pinned read-only project operational agent (`repo_read`) on HTTPS-only peer
  assert.equal(
    await readDeliveryMode(httpsPeer.hostId),
    "httpsPoll",
    "Expected HTTPS-only peer to remain on httpsPoll before repo_read launch",
  );
  const launchRead = await page.request.post(
    `/api/projects/${encodeURIComponent(input.projectSlug)}/agents/${encodeURIComponent(input.projectAgentRepoReadId)}/launch`,
    {
      headers: { origin },
      data: {
        taskId: input.repoReadTaskId,
        placement: { kind: "pinned", executionHostId: httpsPeer.hostId },
      },
    },
  );
  assert.equal(launchRead.status(), 202, `Expected 202 for repo_read launch on HTTPS poll (got ${launchRead.status()}: ${await launchRead.text()})`);
  const readBody = (await launchRead.json()) as { runId: string };
  assert(readBody.runId);
  const observedHttpsMode = await readDeliveryMode(httpsPeer.hostId);
  assert.equal(
    observedHttpsMode,
    "httpsPoll",
    "HTTPS-only peer must remain on httpsPoll during repo_read execution",
  );
  runs.push(
    await observeInstalledOperationalRun(database, httpsPeer.artifact, {
      runId: readBody.runId,
      profile: "repo_read",
      transport: observedHttpsMode,
      transportOrigin: origin,
      hostId: httpsPeer.hostId,
      storeId: httpsPeer.storeId,
    }),
  );
  assert.equal(
    await readDeliveryMode(httpsPeer.hostId),
    "httpsPoll",
    "HTTPS-only peer must still be on httpsPoll after repo_read completion",
  );

  // 3. Company specialist (`company_none`) on WSS peer with explicit company grant
  const grantRes = await page.request.put(
    `/api/admin/execution-hosts/${encodeURIComponent(wssPeer.hostId)}/company-grants/${encodeURIComponent(input.companyId)}`,
    { headers: { origin }, data: { expectedRevision: 0 } },
  );
  assert([200, 409].includes(grantRes.status()), `Company host grant failed (${grantRes.status()}: ${await grantRes.text()})`);

  const demand = await resolveCompanyBindingPlacementDemand(database.db, {
    companyId: input.companyId,
    bindingId: input.companySpecialistBindingId,
  });

  assert(demand.runnerIds.length, "Stage D requires a resolved company runner");
  await expect
    .poll(
      async () => {
        const { rows } = await database.pool.query<{ ready: boolean }>(
          `SELECT (
             g.applied_at IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM unnest($3::text[]) AS required(runner_id)
               WHERE NOT EXISTS (
                 SELECT 1 FROM execution_host_company_readiness r
                 WHERE r.host_id = g.host_id
                   AND r.company_id = g.company_id
                   AND r.runner_id = required.runner_id
                   AND r.grant_revision = g.revision
                   AND r.ready = true
               )
             )
           ) AS ready
           FROM execution_host_company_grants g
           WHERE g.host_id = $1 AND g.company_id = $2 AND g.revoked_at IS NULL
           ORDER BY g.revision DESC LIMIT 1`,
          [wssPeer.hostId, input.companyId, demand.runnerIds],
        );
        return rows[0]?.ready ?? false;
      },
      { timeout: 45_000, message: "Wait for company binding and runner readiness on WSS peer" },
    )
    .toBe(true);

  const companySubmit = await page.request.post("/api/specialist-assignments", {
    headers: { origin },
    data: {
      owner: { kind: "company", companyId: input.companyId },
      specialistBindingId: input.companySpecialistBindingId,
      objective: "Stage D remote company operational qualification",
      expectedOutcome: "Return verified structured result",
      input: "Verify projectless company execution on enrolled host.",
      targetIds: [],
      inputRefs: [],
      constraints: [],
      verification: [{ kind: "result", referenceId: null, required: true }],
      idempotencyKey: randomUUID(),
      placement: { kind: "pinned", executionHostId: wssPeer.hostId },
    },
  });
  assert([200, 201, 202].includes(companySubmit.status()), `Company assignment failed (${companySubmit.status()}: ${await companySubmit.text()})`);
  const companyBody = (await companySubmit.json()) as {
    id?: string;
    assignment?: { id?: string };
  };
  const assignmentId = companyBody.id ?? companyBody.assignment?.id;
  assert(assignmentId, "Expected specialist assignment ID");

  let companyRunId: string | null = null;
  await expect.poll(
    async () => {
      const { rows } = await database.pool.query<{ run_id: string }>(
        `SELECT run_id FROM specialist_run_links WHERE assignment_id=$1 ORDER BY linked_at DESC LIMIT 1`,
        [assignmentId],
      );
      companyRunId = rows[0]?.run_id ?? null;
      return companyRunId;
    },
    { timeout: 30_000 },
  ).not.toBeNull();
  assert(companyRunId);
  runs.push(
    await observeInstalledOperationalRun(database, wssPeer.artifact, {
      runId: companyRunId,
      profile: "company_none",
      transport: await readDeliveryMode(wssPeer.hostId),
      transportOrigin: origin,
      hostId: wssPeer.hostId,
      storeId: wssPeer.storeId,
    }),
  );

  // 4. Predecessor supervisor refusal check (no workspace.integrity.v1 -> explicit refusal)
  let predecessorRefusal:
    | {
        predecessorBuildId: string;
        reason: string;
        executedRemoteWorkload: boolean;
      }
    | undefined;
  if (input.predecessor) {
    assert.notEqual(
      input.predecessor.predecessorBuildId,
      input.artifactBuild,
      "Predecessor supervisor build must be distinct from the candidate artifact",
    );
    const refuseResp = await page.request.post(
      `/api/projects/${encodeURIComponent(input.projectSlug)}/agents/${encodeURIComponent(input.predecessor.agentId)}/launch`,
      {
        headers: { origin },
        data: {
          placement: {
            kind: "pinned",
            executionHostId: input.predecessor.predecessorHostId,
          },
        },
      },
    );
    assert(!refuseResp.ok(), "Predecessor supervisor must refuse remote operational workload");
    const refuseBody = (await refuseResp.json()) as {
      details?: { reason?: string };
      reason?: string;
    };
    const reason = refuseBody.details?.reason ?? refuseBody.reason ?? "";
    const { rows: pgPredRows } = await database.pool.query<{ count: string }>(
      `SELECT (
         (SELECT count(*) FROM execution_assignments WHERE execution_host_id = $1) +
         (SELECT count(*) FROM execution_commands WHERE execution_host_id = $1)
       )::text AS count`,
      [input.predecessor.predecessorHostId],
    );
    let executedRemoteWorkload = Number(pgPredRows[0]?.count ?? "0") > 0;
    if (input.predecessor.predecessorArtifact) {
      if (countPredecessorExecutedWorkloads(input.predecessor.predecessorArtifact) > 0) {
        executedRemoteWorkload = true;
      }
    }
    predecessorRefusal = {
      predecessorBuildId: input.predecessor.predecessorBuildId,
      reason,
      executedRemoteWorkload,
    };
  }

  const artifacts = peers.map((p) => ({
    hostId: p.hostId,
    storeId: p.storeId,
    buildId: p.artifact.manifest.buildId,
  }));

  // `evidence` MUST be the first key so line.startsWith('{"evidence":"installed-remote-operational"') matches.
  const bundle = {
    evidence: "installed-remote-operational" as const,
    schemaVersion: 1 as const,
    candidateSha: input.candidateSha,
    webBuildId: input.webBuildId,
    artifactBuild: input.artifactBuild,
    artifacts,
    runs,
    ...(predecessorRefusal ? { predecessorRefusal } : {}),
  };

  validateRemoteOperationalProof(bundle, {
    candidateSha: input.candidateSha,
    webBuildId: input.webBuildId,
    artifactBuild: input.artifactBuild,
    artifacts: peers.map((p) => ({ hostId: p.hostId, storeId: p.storeId })),
    requireFullProfiles: true,
    requirePredecessorRefusal: Boolean(input.predecessor),
  });

  return bundle;
}
