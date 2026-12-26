import type {
  OperationalCleanup,
  OperationalResultV1,
  OperationalTerminal,
} from "@/lib/run-results/operational-types";
import type { Browser, Page } from "@playwright/test";
import type { PoolClient } from "pg";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { withE2EDb, seedDefaultRunSession, singleValue } from "./_seed/db";
import {
  insertOperationalHistory,
  insertOperationalResult,
} from "./_seed/operational-history";
import { activeMemberForCase } from "./_seed/account";
import { loadBrowserBase, type E2EUserFixture } from "./_seed/fixtures";
import { insertUser } from "./_seed/users";
import { chooseSelectOption } from "./_seed/select-field";
import contract from "./_seed/operational-contract.json" with { type: "json" };

const EMPTY_STORAGE = { cookies: [], origins: [] };

async function withStageDHostFixtureTransaction(
  write: (client: PoolClient) => Promise<void>,
): Promise<void> {
  await withE2EDb(async (pool) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('maister.stage_d_host_registry_writer', 'v1', true)",
      );
      await client.query(
        "SELECT set_config('maister.remote_project_source_writer', 'v1', true)",
      );
      await client.query(
        "SELECT set_config('maister.remote_project_ops_writer', 'v1', true)",
      );
      await write(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
}

async function loginAs(browser: Browser, user: E2EUserFixture): Promise<Page> {
  const context = await browser.newContext({ storageState: EMPTY_STORAGE });
  const page = await context.newPage();

  await signIn(page, user);

  return page;
}

async function signIn(page: Page, user: E2EUserFixture): Promise<void> {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(user.email);
  await page.locator('input[name="password"]').fill(user.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 60_000,
  });
}

const projectId = randomUUID();
const slug = `remote-op-ui-${projectId.slice(0, 8)}`;
const packageName = `remote-op-pkg-${projectId.slice(0, 8)}`;
const packageInstallId = randomUUID();
const agentId = `${packageName}:op-none`;
const triagerAgentId = `${packageName}:triager`;
const authorizedHostId = randomUUID();
const revokedHostId = randomUUID();
const doneExhaustedRunId = randomUUID();
const pendingPrepRunId = randomUUID();
const revokedHostRunId = randomUUID();
const triagerDoneRunId = randomUUID();
const diagObjId = randomUUID();
const secretObjId = randomUUID();
let packageRootDir = "";

const AUTH_HOST_NAME = "Authorized Remote Host B";
const REVOKED_HOST_NAME = "Secret Unowned Host Z";

test.describe("E2E-ROE-06 remote operational Slice S1 UX, localization, redaction, and cleanup rearm", () => {
  test.describe.configure({ mode: "serial" });

  let viewer: E2EUserFixture;

  test.beforeAll(async () => {
    viewer = await activeMemberForCase(test.info());
    const adminId = loadBrowserBase().users.admin.id;
    const viewerId = viewer.id;
    const remoteLocator = "https://example.org/org/remote-op-ui.git";
    const locatorDigest = createHash("sha256").update(remoteLocator).digest("hex");
    const digest = "a".repeat(64);
    packageRootDir = await mkdtemp(path.join(tmpdir(), "maister-e2e-remote-op-"));
    const agentSourcePath = path.join(packageRootDir, "maister-agents", "op-none.md");
    const triagerSourcePath = path.join(packageRootDir, "maister-agents", "triager.md");
    await mkdir(path.dirname(agentSourcePath), { recursive: true });
    await writeFile(
      agentSourcePath,
      `---\nname: Remote Op Dir Agent\ndescription: Directory operational agent\nkind: operational\ncompletion: {contract: operational_v1}\nworkspace: none\nmode: session\ntriggers: [manual]\nrisk_tier: standard\nplatform_mcp: false\n---\nVerify operational status.\n`,
      "utf8",
    );
    await writeFile(
      triagerSourcePath,
      `---\nname: Remote Triager\ndescription: Pinned repo_read qualifier\nkind: operational\ncompletion: {contract: operational_v1}\ntask_qualification: {contract: v1, role: qualifier}\nworkspace: repo_read\nworkspace_ref: task_target\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\n---\nQualify incoming tasks.\n`,
      "utf8",
    );
    const doneAssignId = randomUUID();
    const pendingAssignId = randomUUID();
    const revokedAssignId = randomUUID();
    const triagerAssignId = randomUUID();
    const doneWsId = randomUUID();
    const pendingWsId = randomUUID();
    const revokedWsId = randomUUID();
    const triagerWsId = randomUUID();
    const doneHandle = `ws_${"1".repeat(32)}`;
    const pendingHandle = `ws_${"2".repeat(32)}`;
    const revokedHandle = `ws_${"3".repeat(32)}`;
    const triagerHandle = `ws_${"4".repeat(32)}`;

    await withStageDHostFixtureTransaction(async (client) => {
      const project = await client.query<{ instant: Date }>(
        `INSERT INTO projects (id, slug, name, repo_path, source_kind, repo_url, source_locator_digest, maister_yaml_path, task_key)
         VALUES ($1, $2, 'Remote Op UI', NULL, 'remote', $3, $4, NULL, $5) RETURNING now() AS instant`,
        [
          projectId,
          slug,
          remoteLocator,
          locatorDigest,
          `RO${projectId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
        ],
      );

      await client.query(
        `INSERT INTO project_members (id, project_id, user_id, role)
         VALUES ($1, $2, $3, 'owner'), ($4, $2, $5, 'viewer')
         ON CONFLICT DO NOTHING`,
        [randomUUID(), projectId, adminId, randomUUID(), viewerId],
      );
      await client.query(
        `INSERT INTO package_installs (id, source_url, name, version_label, resolved_revision, manifest, manifest_digest, installed_path, package_status, trust_status)
         VALUES ($1, $2, $3, 'v1', $4, $5::jsonb, 'fixture', $2, 'Installed', 'trusted')`,
        [
          packageInstallId,
          packageRootDir,
          packageName,
          "d".repeat(40),
          JSON.stringify({
            spec: {
              schemaVersion: 1,
              name: packageName,
              flows: [],
              compat: { engine_min: "3.10.0" },
            },
            inventory: { skills: [], agents: [], platformAgents: ["op-none"] },
          }),
        ],
      );
      await client.query(
        `INSERT INTO project_package_attachments (id, project_id, package_install_id, package_name)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), projectId, packageInstallId, packageName],
      );
      await client.query(
        `INSERT INTO agents (id, package_name, version_label, origin, name, description, workspace, mode, triggers, risk_tier, source_path, kind, completion_contract)
         VALUES ($1, $2, 'v1', 'git', 'Remote Op Dir Agent', 'Directory operational agent', 'none', 'session', '["manual"]', 'standard', $3, 'operational', '{"contract":"operational_v1"}'),
                ($4, $2, 'v1', 'git', 'Remote Triager', 'Pinned repo_read qualifier', 'repo_read', 'session', '["manual"]', 'read_only', $5, 'operational', '{"contract":"operational_v1"}')`,
        [agentId, packageName, agentSourcePath, triagerAgentId, triagerSourcePath],
      );
      await client.query(
        `INSERT INTO agent_project_links (id, project_id, agent_id) VALUES ($1, $2, $3), ($4, $2, $5)`,
        [randomUUID(), projectId, agentId, randomUUID(), triagerAgentId],
      );

      // Authorized Host B and Revoked/Unowned Host Z
      for (const [hId, hName, revoked] of [
        [authorizedHostId, AUTH_HOST_NAME, false],
        [revokedHostId, REVOKED_HOST_NAME, true],
      ] as const) {
        const hostKey = `eh_${hId.replaceAll("-", "")}`;
        await client.query(
          `INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, capabilities, readiness)
           VALUES ($1, $2, 'outbound', $3, '{"kind":"outbound"}'::jsonb, '{"workspaceProtocol":[1],"operationalWorkspace":{"version":1,"diagnosticArchive":true,"worktreeBranch":true,"companyWorkspace":true}}'::jsonb, 'ready')`,
          [hId, hostKey, hName],
        );
        await client.query(
          `INSERT INTO execution_host_enrollments (host_id, instance_id, owner_user_id, store_id, slot_ceiling, revision)
           VALUES ($1, $2, NULL, $3, 2, 1)`,
          [hId, `inst-${hId.slice(0, 8)}`, `store-${hId.slice(0, 8)}`],
        );
        await client.query(
          `INSERT INTO execution_host_project_grants (host_id, project_id, revision, approved_by_user_id, repository_id, source_revision, binding_digest, applied_at, revoked_at)
           VALUES ($1, $2, 1, $3, $2, 'rev-1', $4, now(), ${revoked ? "now()" : "NULL"})`,
          [hId, projectId, adminId, digest],
        );
      }

      const recordedAt = project.rows[0].instant.toISOString();

      // 1. Done run with exhausted cleanup and diagnostic_archive evidence
      const doneValue: OperationalResultV1 = {
        schemaVersion: 1,
        outcome: "success",
        summary: "Remote repository-free operational run succeeded cleanly.",
        coverage: { state: "complete", remainingKnown: 0 },
        counts: {
          scanned: 3,
          attempted: 3,
          completed: 3,
          failed: 0,
          skipped: 0,
          created: 0,
        },
        references: [],
        diagnostics: [],
      };
      const doneTerminal: OperationalTerminal = {
        version: 1,
        status: "Done",
        cause: "agent_exit",
        effectiveOutcome: "success",
        successful: true,
        validation: "valid",
        integrity: "clean",
        baselineGeneration: 1,
        resultRevision: 1,
        reasonCodes: [],
        evidenceIds: [],
      };
      const doneCleanup: OperationalCleanup = {
        version: 1,
        resourceKind: "plain_directory",
        workspace: "none",
        state: "exhausted",
        revision: 6,
        armedAt: recordedAt,
        attempts: 5,
        dueAt: null,
        errorCode: "operational_preservation_failed",
        evidenceIds: [diagObjId],
        removedAt: null,
        releasedAt: null,
        lease: null,
        rearmReceipt: null,
      };

      await insertOperationalHistory(client, {
        id: doneExhaustedRunId,
        projectId,
        agentId,
        terminal: doneTerminal,
        cleanup: doneCleanup,
      });
      await insertOperationalResult(client, doneExhaustedRunId, doneValue, "3.17.0");
      await client.query(
        `INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason, execution_workspace_id, ended_at, released_reason)
         VALUES ($1, $2, $3, 1, 'released', 'launch', $4, now(), 'run_terminal')`,
        [doneAssignId, doneExhaustedRunId, authorizedHostId, doneHandle],
      );
      await client.query(
        `UPDATE runs SET execution_assignment_id = $1 WHERE id = $2`,
        [doneAssignId, doneExhaustedRunId],
      );
      await client.query(
        `INSERT INTO workspaces (id, project_id, run_id, branch, ownership_kind, execution_host_id, execution_workspace_id, preparation_assignment_id, workspace_generation, workspace_input_digest, lifecycle_operation_state)
         VALUES ($1, $2, $3, $4, 'host_owned', $5, $6, $7, 1, $8, 'none')`,
        [
          doneWsId,
          projectId,
          doneExhaustedRunId,
          `maister/op-${doneExhaustedRunId.slice(0, 8)}`,
          authorizedHostId,
          doneHandle,
          doneAssignId,
          digest,
        ],
      );
      await client.query(
        `INSERT INTO execution_runtime_objects (id, run_id, execution_host_id, execution_assignment_id, assignment_epoch, kind, logical_name, mime_type, size_bytes, sha256, generation, retention_class, state, sealed_at)
         VALUES ($1, $2, $3, $4, 1, 'diagnostic', 'operational-diagnosis-manifest.ndjson', 'application/x-ndjson', 64, $5, 1, 'run', 'available', now())`,
        [diagObjId, doneExhaustedRunId, authorizedHostId, doneAssignId, digest],
      );

      // 2. Pending host-owned run awaiting initial capture(0)
      await client.query(
        `INSERT INTO runs (id, project_id, run_kind, agent_id, agent_kind, agent_workspace, status, flow_version, result_contract)
         VALUES ($1, $2, 'agent', $3, 'operational', 'none', 'Pending', 'agent', $4::jsonb)`,
        [pendingPrepRunId, projectId, agentId, JSON.stringify(contract)],
      );
      await client.query(
        `INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason, execution_workspace_id)
         VALUES ($1, $2, $3, 1, 'active', 'launch', $4)`,
        [pendingAssignId, pendingPrepRunId, authorizedHostId, pendingHandle],
      );
      await client.query(
        `UPDATE runs SET execution_assignment_id = $1 WHERE id = $2`,
        [pendingAssignId, pendingPrepRunId],
      );
      await client.query(
        `INSERT INTO workspaces (id, project_id, run_id, branch, ownership_kind, execution_host_id, execution_workspace_id, preparation_assignment_id, workspace_generation, workspace_input_digest, lifecycle_operation_state)
         VALUES ($1, $2, $3, $4, 'host_owned', $5, $6, $7, 1, $8, 'none')`,
        [
          pendingWsId,
          projectId,
          pendingPrepRunId,
          `maister/op-${pendingPrepRunId.slice(0, 8)}`,
          authorizedHostId,
          pendingHandle,
          pendingAssignId,
          digest,
        ],
      );

      // 3. Failed run with indeterminate integrity on revoked/unowned host Z
      const indTerminal: OperationalTerminal = {
        version: 1,
        status: "Failed",
        cause: "integrity_indeterminate",
        effectiveOutcome: "failed",
        successful: false,
        validation: "unchecked",
        integrity: "indeterminate",
        baselineGeneration: null,
        resultRevision: null,
        reasonCodes: ["operational_integrity_probe_failed"],
        evidenceIds: [],
      };
      const indCleanup: OperationalCleanup = {
        version: 1,
        resourceKind: "plain_directory",
        workspace: "none",
        state: "retained",
        revision: 1,
        armedAt: recordedAt,
        attempts: 0,
        dueAt: null,
        errorCode: null,
        evidenceIds: [secretObjId],
        removedAt: null,
        releasedAt: null,
        lease: null,
        rearmReceipt: null,
      };

      await insertOperationalHistory(client, {
        id: revokedHostRunId,
        projectId,
        agentId,
        terminal: indTerminal,
        cleanup: indCleanup,
      });
      await client.query(
        `INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason, execution_workspace_id, ended_at, released_reason)
         VALUES ($1, $2, $3, 1, 'released', 'launch', $4, now(), 'run_terminal')`,
        [revokedAssignId, revokedHostRunId, revokedHostId, revokedHandle],
      );
      await client.query(
        `UPDATE runs SET execution_assignment_id = $1 WHERE id = $2`,
        [revokedAssignId, revokedHostRunId],
      );
      await client.query(
        `INSERT INTO workspaces (id, project_id, run_id, branch, ownership_kind, execution_host_id, execution_workspace_id, preparation_assignment_id, workspace_generation, workspace_input_digest, lifecycle_operation_state)
         VALUES ($1, $2, $3, $4, 'host_owned', $5, $6, $7, 1, $8, 'none')`,
        [
          revokedWsId,
          projectId,
          revokedHostRunId,
          `maister/op-${revokedHostRunId.slice(0, 8)}`,
          revokedHostId,
          revokedHandle,
          revokedAssignId,
          digest,
        ],
      );

      // 4. Slice S2 pinned repo_read Triager run completed cleanly on authorized Host B
      const triagerValue: OperationalResultV1 = {
        schemaVersion: 1,
        outcome: "success",
        summary: "Remote pinned Triager qualified the task cleanly.",
        coverage: { state: "complete", remainingKnown: 0 },
        counts: {
          scanned: 1,
          attempted: 1,
          completed: 1,
          failed: 0,
          skipped: 0,
          created: 0,
        },
        references: [],
        diagnostics: [],
      };
      const triagerCleanup: OperationalCleanup = {
        version: 1,
        resourceKind: "ephemeral_checkout",
        workspace: "repo_read",
        state: "released",
        revision: 2,
        armedAt: recordedAt,
        attempts: 1,
        dueAt: null,
        errorCode: null,
        evidenceIds: [],
        removedAt: recordedAt,
        releasedAt: recordedAt,
        lease: null,
        rearmReceipt: null,
      };

      await insertOperationalHistory(client, {
        id: triagerDoneRunId,
        projectId,
        agentId: triagerAgentId,
        terminal: doneTerminal,
        cleanup: triagerCleanup,
      });
      await insertOperationalResult(client, triagerDoneRunId, triagerValue, "3.17.0");
      await client.query(
        `INSERT INTO execution_assignments (id, run_id, execution_host_id, epoch, state, placement_reason, execution_workspace_id, ended_at, released_reason)
         VALUES ($1, $2, $3, 1, 'released', 'launch', $4, now(), 'run_terminal')`,
        [triagerAssignId, triagerDoneRunId, authorizedHostId, triagerHandle],
      );
      await client.query(
        `UPDATE runs SET execution_assignment_id = $1 WHERE id = $2`,
        [triagerAssignId, triagerDoneRunId],
      );
      await client.query(
        `INSERT INTO workspaces (id, project_id, run_id, branch, ownership_kind, execution_host_id, execution_workspace_id, preparation_assignment_id, workspace_generation, workspace_input_digest, lifecycle_operation_state)
         VALUES ($1, $2, $3, $4, 'host_owned', $5, $6, $7, 1, $8, 'none')`,
        [
          triagerWsId,
          projectId,
          triagerDoneRunId,
          `maister/op-${triagerDoneRunId.slice(0, 8)}`,
          authorizedHostId,
          triagerHandle,
          triagerAssignId,
          digest,
        ],
      );
    });

    await withE2EDb(async (pool) => {
      for (const rId of [doneExhaustedRunId, pendingPrepRunId, revokedHostRunId, triagerDoneRunId]) {
        await seedDefaultRunSession(pool, {
          runId: rId,
          runnerId: null,
          capabilityAgent: "claude",
        });
      }
    });
  });

  test.afterAll(async () => {
    try {
      await withStageDHostFixtureTransaction(async (client) => {
        // The rearmed disposition worker fences the workspace before updating
        // its Run. Take the same locks before cascading through these fixtures.
        await client.query(
          "SELECT id FROM workspaces WHERE project_id = $1 ORDER BY id FOR UPDATE",
          [projectId],
        );
        await client.query("DELETE FROM runs WHERE project_id = $1", [projectId]);
        await client.query(
          "DELETE FROM execution_host_project_grants WHERE project_id = $1",
          [projectId],
        );
        await client.query("DELETE FROM projects WHERE id = $1", [projectId]);
        await client.query("DELETE FROM agents WHERE id = ANY($1::text[])", [
          [agentId, triagerAgentId],
        ]);
        await client.query("DELETE FROM package_installs WHERE id = $1", [
          packageInstallId,
        ]);
        await client.query(
          "DELETE FROM execution_host_enrollments WHERE host_id = ANY($1::text[])",
          [[authorizedHostId, revokedHostId]],
        );
        await client.query(
          "DELETE FROM execution_hosts WHERE id = ANY($1::text[])",
          [[authorizedHostId, revokedHostId]],
        );
      });
    } finally {
      if (packageRootDir)
        await rm(packageRootDir, { recursive: true, force: true });
    }
  });

  for (const locale of ["en", "ru"] as const) {
    test(`E2E-ROE-06 displays remote operational host, profile, prep stage, independent Done+exhausted cleanup, and safe refusal in ${locale}`, async ({
      page,
      context,
      baseURL,
    }) => {
      await context.addCookies([
        { name: "NEXT_LOCALE", value: locale, url: baseURL! },
      ]);
      await page.setViewportSize({ width: 1366, height: 768 });

      // 1. Done run with exhausted cleanup displays both independently + authorized evidence + preserves state across reload
      await page.goto(`/runs/${doneExhaustedRunId}`);
      const result = page.locator('[data-testid="operational-result"]:visible');
      await expect(result).toBeVisible();
      await expect(
        page.locator('[data-testid="operational-outcome"]:visible'),
      ).toHaveText(locale === "en" ? "Done" : "Готово");
      await expect(
        page.locator('[data-testid="operational-execution-host"]:visible'),
      ).toContainText(AUTH_HOST_NAME);
      await expect(
        page.locator('[data-testid="operational-workspace-profile"]:visible'),
      ).toContainText(
        locale === "en"
          ? "Repository-free directory"
          : "Директория без репозитория",
      );
      await expect(
        page.locator('[data-testid="operational-cleanup-status"]:visible'),
      ).toContainText(
        locale === "en" ? "Needs operator action" : "Нужно действие оператора",
      );
      await expect(
        page.locator('[data-testid="operational-diagnostic-evidence"]:visible'),
      ).toBeVisible();
      await expect(
        page.getByRole("button", {
          name:
            locale === "en"
              ? "Retry workspace cleanup"
              : "Повторить очистку рабочей области",
        }),
      ).toBeVisible();

      // Reload preserves URL and state
      await page.reload();
      expect(page.url()).toContain(`/runs/${doneExhaustedRunId}`);
      await expect(
        page.locator('[data-testid="operational-outcome"]:visible'),
      ).toHaveText(locale === "en" ? "Done" : "Готово");

      // 2. Pending host-owned run displays host, profile, and capture preparation stage
      await page.goto(`/runs/${pendingPrepRunId}`);
      await expect(
        page.locator('[data-testid="operational-execution-host"]:visible'),
      ).toContainText(AUTH_HOST_NAME);
      await expect(
        page.locator('[data-testid="operational-preparation-stage"]:visible'),
      ).toContainText(
        locale === "en"
          ? "Capturing initial integrity baseline"
          : "Снятие исходного снимка целостности",
      );

      // 3. Indeterminate run on revoked/unowned host shows no-quarantine notice and NEVER reveals revoked host name
      await page.goto(`/runs/${revokedHostRunId}`);
      await expect(
        page.locator('[data-testid="operational-integrity-guidance"]:visible'),
      ).toContainText(
        locale === "en"
          ? "Agent was not quarantined"
          : "Агент не помещён в карантин",
      );
      const bodyText = await page.locator("body").innerText();
      expect(bodyText).not.toContain(REVOKED_HOST_NAME);

      // 4. Refused manual launch against unauthorized/revoked host returns sanitized reason (never raw path/secret)
      const launchResp = await page.request.post(
        `/api/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}/launch`,
        {
          data: {
            placement: { kind: "pinned", executionHostId: revokedHostId },
          },
          headers: { origin: baseURL! },
        },
      );
      expect(launchResp.ok()).toBe(false);
      const launchBody = (await launchResp.json()) as {
        code?: string;
        reason?: string;
        details?: { reason?: string };
      };
      const safeReason = launchBody.details?.reason ?? launchBody.reason;
      expect(safeReason).toBeTruthy();
      expect(JSON.stringify(launchBody)).not.toContain(REVOKED_HOST_NAME);
      expect(JSON.stringify(launchBody)).not.toContain(packageRootDir);

      // 5. Slice S2 pinned repo_read Triager run renders host, read-only profile, and Done status in EN/RU
      await page.goto(`/runs/${triagerDoneRunId}`);
      await expect(
        page.locator('[data-testid="operational-outcome"]:visible'),
      ).toHaveText(locale === "en" ? "Done" : "Готово");
      await expect(
        page.locator('[data-testid="operational-execution-host"]:visible'),
      ).toContainText(AUTH_HOST_NAME);
      await expect(
        page.locator('[data-testid="operational-workspace-profile"]:visible'),
      ).toContainText(
        locale === "en"
          ? "Read-only repository checkout"
          : "Копия репозитория только для чтения",
      );
    });
  }

  test("E2E-ROE-06 hides diagnostic evidence from unauthorized viewer and supports expected-revision cleanup rearm", async ({
    browser,
    page,
    context,
    baseURL,
  }) => {
    // 1. Unauthorized viewer (project role = 'viewer', no readRepoFiles) cannot see diagnostic evidence links or download bytes
    const viewerPage = await loginAs(browser, viewer);
    try {
      await viewerPage.context().addCookies([
        { name: "NEXT_LOCALE", value: "en", url: baseURL! },
      ]);
      await viewerPage.goto(`/runs/${doneExhaustedRunId}`);
      await expect(
        viewerPage.locator('[data-testid="operational-outcome"]:visible'),
      ).toHaveText("Done");
      await expect(
        viewerPage.locator('[data-testid="operational-diagnostic-evidence"]'),
      ).toHaveCount(0);
      const viewerHtml = await viewerPage.content();
      expect(viewerHtml).not.toContain(diagObjId);
      expect(viewerHtml).not.toContain("/runtime-objects/");
      await expect(
        viewerPage.getByRole("button", { name: "Retry workspace cleanup" }),
      ).toHaveCount(0);

      const contentResp = await viewerPage.request.get(
        `/api/runs/${encodeURIComponent(doneExhaustedRunId)}/runtime-objects/${encodeURIComponent(diagObjId)}/content`,
      );
      expect([403, 404]).toContain(contentResp.status());
    } finally {
      await viewerPage.context().close();
    }

    // 2. Authorized admin clicks Retry workspace cleanup -> expected-revision rearm succeeds
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "en", url: baseURL! },
    ]);
    const transcript = Promise.withResolvers<void>();
    const main = page.getByTestId("run-shell-main").filter({ visible: true });
    const retry = main.getByRole("button", {
      name: "Retry workspace cleanup",
      exact: true,
    });
    const history = main.getByTestId("agent-run-transcript");
    const retryPath = `/api/runs/${doneExhaustedRunId}/operational/cleanup/retry`;

    // An empty transcript arriving during the press must not scroll the action
    // away from the pointer. Deliver the real response between down and up.
    await page.route(
      `**/api/runs/${doneExhaustedRunId}/transcript*`,
      async (route) => {
        await transcript.promise;
        await route.continue();
      },
    );
    try {
      await page.goto(`/runs/${doneExhaustedRunId}`);
      await expect(history.getByRole("status")).toContainText("Loading");
      await expect(retry).toBeEnabled();
      await retry.hover();
      await page.mouse.down();
    } finally {
      transcript.resolve();
    }
    await expect(history).toContainText("No conversation has been recorded.");
    const [retryResp] = await Promise.all([
      page.waitForResponse(
        (res) => res.url().endsWith(retryPath) && res.request().method() === "POST",
      ),
      page.mouse.up(),
    ]);

    expect(retryResp.request().postDataJSON()).toEqual({ expectedRevision: 6 });
    expect(retryResp.status()).toBe(202);
    expect(await retryResp.json()).toMatchObject({
      state: "armed",
      revision: 7,
      attempts: 0,
    });
    const receipt = await singleValue<{ expectedRevision: number; revision: number }>(
      "SELECT operational_cleanup->'rearmReceipt' AS value FROM runs WHERE id = $1",
      [doneExhaustedRunId],
    );

    expect(receipt).toEqual({ expectedRevision: 6, revision: 7 });
    await page.reload();
    await expect(
      page.locator('[data-testid="operational-outcome"]:visible'),
    ).toHaveText("Done");
    await expect(
      page.locator('[data-testid="operational-cleanup-status"]:visible'),
    ).not.toContainText("Needs operator action");
  });
});

test.describe("E2E-ROC-10 remote company operational host grants, personal offers, preferences, and admin surface", () => {
  test.describe.configure({ mode: "default" });

  let companyId = "";
  let admin: E2EUserFixture;
  let member: E2EUserFixture;
  let companyGrantHostId: string;
  let companyPersonalHostId: string;
  let companyForbiddenHostId: string;

  type Placement = { host: string | null; automatic: boolean };

  let originalPlacement: Placement | undefined;
  const COMPANY_GRANT_HOST_NAME = "Company Granted Remote Host C";
  const COMPANY_PERSONAL_HOST_NAME = "Company Member Personal Host P";
  const COMPANY_FORBIDDEN_HOST_NAME = "Company Unbound Secret Host Q";

  test.beforeEach(async () => {
    companyGrantHostId = randomUUID();
    companyPersonalHostId = randomUUID();
    companyForbiddenHostId = randomUUID();
    originalPlacement = undefined;
    // Policy changes must never grant capabilities to another journey's principal.
    [admin, member] = await withE2EDb(
      async (pool) =>
        [
          await insertUser(pool, {
            name: "Host Grant Administrator",
            email: `grant-admin-${companyGrantHostId}@example.test`,
            role: "admin",
            password: randomUUID(),
            accountStatus: "active",
            mustChangePassword: false,
          }),
          await insertUser(pool, {
            name: "Personal Host Owner",
            email: `host-owner-${companyPersonalHostId}@example.test`,
            role: "member",
            password: randomUUID(),
            accountStatus: "active",
            mustChangePassword: false,
          }),
        ] as const,
    );
    const adminId = admin.id;
    const memberId = member.id;

    await withStageDHostFixtureTransaction(async (client) => {
      const existingCo = await client.query<{ id: string }>(
        `SELECT id FROM companies LIMIT 1`,
      );
      if (existingCo.rows[0]?.id) {
        companyId = existingCo.rows[0].id;
      } else {
        companyId = randomUUID();
        await client.query(`INSERT INTO companies (id) VALUES ($1)`, [companyId]);
      }

      const placement = await client.query<Placement>(
        `SELECT default_execution_host_id AS host, execution_host_auto_placement AS automatic
         FROM companies WHERE id = $1`,
        [companyId],
      );

      originalPlacement = placement.rows[0];
      for (const action of [
        "hosts:manage",
        "specialists:read",
        "assignments:read",
        "knowledge:read",
      ]) {
        await client.query(
          `INSERT INTO company_grants (id, company_id, principal_type, principal_id, action, created_by)
           VALUES ($1, $2, 'user', $3, $4, $3)`,
          [randomUUID(), companyId, adminId, action],
        );
      }
      // Grant company membership (knowledge:read only, NOT hosts:manage) to member so they can offer their personal host
      await client.query(
        `INSERT INTO company_grants (id, company_id, principal_type, principal_id, action, created_by)
         VALUES ($1, $2, 'user', $3, 'knowledge:read', $4)`,
        [randomUUID(), companyId, memberId, adminId],
      );

      for (const [hId, hName, ownerUserId] of [
        [companyGrantHostId, COMPANY_GRANT_HOST_NAME, null],
        [companyPersonalHostId, COMPANY_PERSONAL_HOST_NAME, memberId],
        [companyForbiddenHostId, COMPANY_FORBIDDEN_HOST_NAME, null],
      ] as const) {
        const hostKey = `eh_${hId.replaceAll("-", "")}`;
        await client.query(
          `INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, capabilities, readiness)
           VALUES ($1, $2, 'outbound', $3, '{"kind":"outbound"}'::jsonb, '{"workspaceProtocol":[1],"operationalWorkspace":{"version":1,"diagnosticArchive":true,"worktreeBranch":true,"companyWorkspace":true}}'::jsonb, 'ready')`,
          [hId, hostKey, hName],
        );
        await client.query(
          `INSERT INTO execution_host_enrollments (host_id, instance_id, owner_user_id, store_id, slot_ceiling, revision)
           VALUES ($1, $2, $3, $4, 2, 1)`,
          [hId, `inst-${hId.slice(0, 8)}`, ownerUserId, `store-${hId.slice(0, 8)}`],
        );
      }
    });
  });

  test.afterEach(async () => {
    const placement = originalPlacement;

    if (!placement) return;
    await withStageDHostFixtureTransaction(async (client) => {
      await client.query(
        `DELETE FROM execution_host_company_grants WHERE host_id = ANY($1::text[])`,
        [[companyGrantHostId, companyPersonalHostId, companyForbiddenHostId]],
      );
      await client.query(
        `DELETE FROM execution_host_company_offers WHERE host_id = ANY($1::text[])`,
        [[companyGrantHostId, companyPersonalHostId, companyForbiddenHostId]],
      );
      await client.query(
        `UPDATE companies SET default_execution_host_id = $2,
           execution_host_auto_placement = $3,
           execution_host_preference_revision = execution_host_preference_revision + 1
         WHERE id = $1 AND (default_execution_host_id IS NULL OR default_execution_host_id = $4)
           AND (default_execution_host_id, execution_host_auto_placement) IS DISTINCT FROM ($2, $3)`,
        [companyId, placement.host, placement.automatic, companyGrantHostId],
      );
      await client.query(
        `DELETE FROM company_grants WHERE company_id = $1 AND principal_type = 'user'
           AND principal_id = ANY($2::text[]) AND created_by = $3`,
        [companyId, [admin.id, member.id], admin.id],
      );
      await client.query(
        `DELETE FROM execution_host_enrollments WHERE host_id = ANY($1::text[])`,
        [[companyGrantHostId, companyPersonalHostId, companyForbiddenHostId]],
      );
      await client.query(
        `DELETE FROM execution_hosts WHERE id = ANY($1::text[])`,
        [[companyGrantHostId, companyPersonalHostId, companyForbiddenHostId]],
      );
    });
  });

  test.beforeEach(async ({ page, context, baseURL }) => {
    await context.clearCookies();
    await signIn(page, admin);

    // 1. Authorized admin grants shared company host (rev 1)
    const grantRes = await page.request.put(
      `/api/admin/execution-hosts/${encodeURIComponent(companyGrantHostId)}/company-grants/${encodeURIComponent(companyId)}`,
      {
        data: { expectedRevision: 0 },
        headers: { origin: baseURL! },
      },
    );
    expect(grantRes.status()).toBe(200);
    expect(grantRes.headers()["etag"]).toBe('"1"');
  });

  test("E2E-ROC-10 enforces grant and preference revisions, personal offers and member access", async ({
    browser,
    page,
    baseURL,
  }) => {
    const staleGrantRes = await page.request.delete(
      `/api/admin/execution-hosts/${encodeURIComponent(companyGrantHostId)}/company-grants/${encodeURIComponent(companyId)}`,
      {
        headers: { origin: baseURL!, "if-match": '"99"' },
      },
    );
    expect(staleGrantRes.status()).toBe(409);

    // 2. Personal host cannot be granted before owner offers it -> 403 company_host_offer_required
    const prematurePersonalGrant = await page.request.put(
      `/api/admin/execution-hosts/${encodeURIComponent(companyPersonalHostId)}/company-grants/${encodeURIComponent(companyId)}`,
      {
        data: { expectedRevision: 0 },
        headers: { origin: baseURL! },
      },
    );
    expect(prematurePersonalGrant.status()).toBe(403);
    expect(await prematurePersonalGrant.json()).toMatchObject({
      details: { reason: "company_host_offer_required" },
    });

    // 3. Company host preferences GET + PATCH with CAS + ungranted host refusal (403)
    const prefGetRes = await page.request.get(
      `/api/companies/${encodeURIComponent(companyId)}/execution-host-preferences`,
    );
    expect(prefGetRes.status()).toBe(200);
    const prefBefore = (await prefGetRes.json()) as {
      executionHostPreferenceRevision: number;
    };

    const ungrantedPrefRes = await page.request.patch(
      `/api/companies/${encodeURIComponent(companyId)}/execution-host-preferences`,
      {
        data: {
          expectedRevision: prefBefore.executionHostPreferenceRevision,
          defaultExecutionHostId: companyForbiddenHostId,
        },
        headers: { origin: baseURL! },
      },
    );
    expect(ungrantedPrefRes.status()).toBe(403);
    expect(await ungrantedPrefRes.text()).not.toContain(COMPANY_FORBIDDEN_HOST_NAME);

    const conflictingPrefRes = await page.request.patch(
      `/api/companies/${encodeURIComponent(companyId)}/execution-host-preferences`,
      {
        data: {
          expectedRevision: prefBefore.executionHostPreferenceRevision,
          defaultExecutionHostId: companyGrantHostId,
          executionHostAutoPlacement: true,
        },
        headers: { origin: baseURL! },
      },
    );
    expect(conflictingPrefRes.status()).toBe(400);
    expect(await conflictingPrefRes.json()).toMatchObject({
      details: { reason: "invalid_request" },
    });

    const prefPinRes = await page.request.patch(
      `/api/companies/${encodeURIComponent(companyId)}/execution-host-preferences`,
      {
        data: {
          expectedRevision: prefBefore.executionHostPreferenceRevision,
          defaultExecutionHostId: companyGrantHostId,
          executionHostAutoPlacement: false,
        },
        headers: { origin: baseURL! },
      },
    );
    expect(prefPinRes.status()).toBe(200);
    const prefAfterPin = (await prefPinRes.json()) as {
      companyId: string;
      defaultExecutionHostId: string | null;
      executionHostAutoPlacement: boolean;
      executionHostPreferenceRevision: number;
    };
    expect(prefAfterPin).toMatchObject({
      companyId,
      defaultExecutionHostId: companyGrantHostId,
      executionHostAutoPlacement: false,
    });

    const prefAutoRes = await page.request.patch(
      `/api/companies/${encodeURIComponent(companyId)}/execution-host-preferences`,
      {
        data: {
          expectedRevision: prefAfterPin.executionHostPreferenceRevision,
          executionHostAutoPlacement: true,
        },
        headers: { origin: baseURL! },
      },
    );
    expect(prefAutoRes.status()).toBe(200);
    const prefAfterAuto = (await prefAutoRes.json()) as {
      companyId: string;
      defaultExecutionHostId: string | null;
      executionHostAutoPlacement: boolean;
      executionHostPreferenceRevision: number;
    };
    expect(prefAfterAuto).toMatchObject({
      companyId,
      defaultExecutionHostId: null,
      executionHostAutoPlacement: true,
    });

    // 4. Personal host owner offers -> admin grants -> owner withdraws (auto-revoking grant);
    //    and non-admin member without hosts:manage is denied admin routes (403) with zero host leaks
    const memberPage = await loginAs(browser, member);
    try {
      const offerRes = await memberPage.request.put(
        `/api/execution-hosts/${encodeURIComponent(companyPersonalHostId)}/company-offers/${encodeURIComponent(companyId)}`,
        {
          data: { expectedRevision: 0 },
          headers: { origin: baseURL! },
        },
      );
      expect(offerRes.status()).toBe(200);
      expect(offerRes.headers()["etag"]).toBe('"1"');

      const personalGrantRes = await page.request.put(
        `/api/admin/execution-hosts/${encodeURIComponent(companyPersonalHostId)}/company-grants/${encodeURIComponent(companyId)}`,
        {
          data: { expectedRevision: 0 },
          headers: { origin: baseURL! },
        },
      );
      expect(personalGrantRes.status()).toBe(200);

      const withdrawRes = await memberPage.request.delete(
        `/api/execution-hosts/${encodeURIComponent(companyPersonalHostId)}/company-offers/${encodeURIComponent(companyId)}`,
        {
          headers: { origin: baseURL!, "if-match": '"1"' },
        },
      );
      expect(withdrawRes.status()).toBe(200);

      const forbiddenGrant = await memberPage.request.put(
        `/api/admin/execution-hosts/${encodeURIComponent(companyForbiddenHostId)}/company-grants/${encodeURIComponent(companyId)}`,
        {
          data: { expectedRevision: 0 },
          headers: { origin: baseURL! },
        },
      );
      expect(forbiddenGrant.status()).toBe(403);
      expect(await forbiddenGrant.text()).not.toContain(COMPANY_FORBIDDEN_HOST_NAME);

      const forbiddenPref = await memberPage.request.patch(
        `/api/companies/${encodeURIComponent(companyId)}/execution-host-preferences`,
        {
          data: {
            expectedRevision: prefAfterAuto.executionHostPreferenceRevision,
            defaultExecutionHostId: companyForbiddenHostId,
          },
          headers: { origin: baseURL! },
        },
      );
      expect(forbiddenPref.status()).toBe(403);

      // Non-admin member navigating to /admin/execution-host must be denied with zero host/company counts leaked
      const adminPageResp = await memberPage.goto("/admin/execution-host");
      expect(adminPageResp?.status()).toBe(403);
      const memberHtml = await memberPage.content();
      expect(memberHtml).not.toContain(COMPANY_GRANT_HOST_NAME);
      expect(memberHtml).not.toContain(COMPANY_FORBIDDEN_HOST_NAME);
      await expect(
        memberPage.locator('[data-testid="company-execution-host-grants"]'),
      ).toHaveCount(0);
    } finally {
      await memberPage.context().close();
    }
  });

  test("E2E-ROC-10 persists grants, placement and personal offers through the EN and RU host inventory", async ({
    browser,
    page,
    context,
    baseURL,
  }) => {
    // Admin execution-hosts inventory and interactive company grants panel:
    //    - CAS revoke & re-authorize through real UI buttons with reload preservation
    //    - Error path (403 company_host_offer_required on unoffered personal host) shows role="alert" AND restores keyboard focus
    for (const locale of ["en", "ru"] as const) {
      await context.addCookies([
        { name: "NEXT_LOCALE", value: locale, url: baseURL! },
      ]);
      await page.goto("/admin/execution-host");
      const main = page.getByRole("main");
      await expect(
        main.getByText(COMPANY_GRANT_HOST_NAME, { exact: true }).first(),
      ).toBeVisible();
      const grantsPanel = main.locator('[data-testid="company-execution-host-grants"]');
      await expect(grantsPanel).toBeVisible();
      await expect(
        grantsPanel.locator(`[data-testid="company-grant-row-${companyGrantHostId}"]`),
      ).toBeVisible();

      if (locale === "en") {
        // Unoffered personal host Authorize button is disabled in UI, and direct API PUT fails closed with 403 company_host_offer_required
        const personalGrantBtn = grantsPanel.locator(
          `[data-testid="company-grant-authorize-${companyPersonalHostId}"]`,
        );
        await expect(personalGrantBtn).toBeDisabled();
        const directOfferErr = await page.request.put(
          `/api/admin/execution-hosts/${encodeURIComponent(companyPersonalHostId)}/company-grants/${encodeURIComponent(companyId)}`,
          {
            headers: { origin: baseURL! },
            data: { expectedRevision: 0 },
          },
        );
        expect(directOfferErr.status()).toBe(403);

        // Revoke active shared company grant via ConfirmDialog (CAS If-Match) + focus restoration + reload persistence
        const revokeBtn = grantsPanel.locator(
          `[data-testid="company-grant-revoke-${companyGrantHostId}"]`,
        );
        await revokeBtn.click();
        const revokeDialog = page.locator(
          `[data-testid="company-grant-revoke-dialog-${companyGrantHostId}"]`,
        );
        await expect(revokeDialog).toBeVisible();
        const revokeRespPromise = page.waitForResponse(
          (res) =>
            res.url().includes(`/company-grants/${companyId}`) &&
            res.request().method() === "DELETE",
        );
        await revokeDialog
          .locator('[data-testid="company-grant-revoke-confirm"]')
          .click();
        expect((await revokeRespPromise).status()).toBe(200);
        await expect(revokeDialog).toBeHidden();
        const reAuthBtnAfterRevoke = grantsPanel.locator(
          `[data-testid="company-grant-authorize-${companyGrantHostId}"]`,
        );
        await expect(reAuthBtnAfterRevoke).toBeVisible();
        await expect(reAuthBtnAfterRevoke).toBeFocused();
        await page.reload();
        await expect(
          main.locator(`[data-testid="company-grant-authorize-${companyGrantHostId}"]`),
        ).toBeVisible();

        // Re-authorize shared company grant via UI button (CAS expectedRevision: 1 -> rev 2) + reload persistence
        const reAuthBtn = main.locator(
          `[data-testid="company-grant-authorize-${companyGrantHostId}"]`,
        );
        const reAuthRespPromise = page.waitForResponse(
          (res) =>
            res.url().includes(`/company-grants/${companyId}`) &&
            res.request().method() === "PUT",
        );
        await reAuthBtn.click();
        expect((await reAuthRespPromise).status()).toBe(200);
        await expect(
          main.locator(`[data-testid="company-grant-revoke-${companyGrantHostId}"]`),
        ).toBeVisible();

        // Update company placement preferences via UI (auto-placement toggle) + reload persistence
        const prefsSection = main.locator(
          '[data-testid="company-execution-host-preferences"]',
        );
        await expect(prefsSection).toBeVisible();
        const autoToggle = prefsSection.locator(
          '[data-testid="company-auto-placement-toggle"]',
        );
        const autoToggleInput = autoToggle.locator('input[type="checkbox"]');
        const wasChecked = await autoToggleInput.isChecked();
        await autoToggle.click();
        const prefsRespPromise = page.waitForResponse(
          (res) =>
            res.url().includes(`/companies/${companyId}/execution-host-preferences`) &&
            res.request().method() === "PATCH",
        );
        await prefsSection.locator('[data-testid="company-preferences-save"]').click();
        expect((await prefsRespPromise).status()).toBe(200);
        await expect(
          prefsSection.locator('[data-testid="company-preferences-status"]'),
        ).toBeVisible();
        await page.reload();
        expect(
          await main
            .locator(
              '[data-testid="company-auto-placement-toggle"] input[type="checkbox"]',
            )
            .isChecked(),
        ).toBe(!wasChecked);

        // Personal host owner offers & withdraws their personal host to the company via /settings UI
        const ownerPage = await loginAs(browser, member);
        try {
          await ownerPage.goto(
            `/settings?host=${encodeURIComponent(companyPersonalHostId)}#personal-execution-hosts`,
          );
          const ownerMain = ownerPage.getByRole("main");
          const companyOffersBox = ownerMain.locator(
            '[data-testid="personal-company-offers"]',
          );
          await expect(companyOffersBox).toBeVisible();
          await chooseSelectOption(
            companyOffersBox,
            { testId: "personal-company-offer-select" },
            { value: companyId },
          );
          const offerPutPromise = ownerPage.waitForResponse(
            (res) =>
              res.url().includes(`/company-offers/${companyId}`) &&
              res.request().method() === "PUT",
          );
          await companyOffersBox
            .locator('[data-testid="personal-company-offer-action"]')
            .click();
          expect((await offerPutPromise).status()).toBe(200);
          await expect(
            ownerMain.locator(
              `[data-testid="personal-company-offer-row-${companyPersonalHostId}-${companyId}"]`,
            ),
          ).toBeVisible();

          await companyOffersBox
            .locator('[data-testid="personal-company-offer-action"]')
            .click();
          const withdrawDialog = ownerPage.locator(
            '[data-testid="withdraw-company-execution-host"]',
          );
          await expect(withdrawDialog).toBeVisible();
          const offerDelPromise = ownerPage.waitForResponse(
            (res) =>
              res.url().includes(`/company-offers/${companyId}`) &&
              res.request().method() === "DELETE",
          );
          await withdrawDialog
            .getByRole("button", {
              name: /Withdraw company offer|Отозвать предложение/i,
            })
            .click();
          expect((await offerDelPromise).status()).toBe(200);
          await expect(withdrawDialog).toBeHidden();
        } finally {
          await ownerPage.context().close();
        }
      }

      await page.reload();
      expect(page.url()).toContain("/admin/execution-host");
      await expect(
        main.locator(`[data-testid="company-grant-revoke-${companyGrantHostId}"]`),
      ).toBeVisible();
    }
  });
});
