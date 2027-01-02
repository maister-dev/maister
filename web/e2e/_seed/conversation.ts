import type { Page } from "@playwright/test";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "@playwright/test";

import { seedRetainedAgentReport } from "./agent-report";
import { withE2EDb } from "./db";
import { loadBrowserBase } from "./fixtures";
import { PLATFORM_DEFAULT_RUNNER_ID } from "./run-session";
import { browserStatePath } from "./state";

/** A real accepted report with no remaining worktree and a newer unrelated helper. */
export async function acceptedConversationTarget(page: Page) {
  const projectId = randomUUID();
  const slug = "private-" + projectId.slice(0, 8);
  const directory = browserStatePath("project-agents", slug);
  const installed = join(directory, "package");
  const source = join(installed, "maister-agents", "designer.md");

  await mkdir(join(installed, "maister-agents"), { recursive: true });
  await writeFile(
    source,
    "---\nname: Spec Designer\ndescription: Produces specifications\nkind: code_delivery\nmode: session\nworkspace: repo_read\nplatform_mcp: false\ntriggers: [manual]\nrisk_tier: read_only\n---\nReview the specification.\n",
  );
  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES ($1,$2,'Private conversation',$3,$4)",
      [projectId, slug, directory, "PC" + projectId.slice(0, 7).toUpperCase()],
    );
    const member = await pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role) SELECT $1,$2,id,'owner' FROM users WHERE email=$3",
      [randomUUID(), projectId, loadBrowserBase().adminEmail],
    );

    expect(member.rowCount).toBe(1);
  });
  const report = await seedRetainedAgentReport({
    projectId,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
  });
  const packageName = report.agentId.split(":")[0];
  const installId = randomUUID();

  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local',$2,'v1.0.0','fixture-revision','{}','fixture',$3,'Installed','trusted')",
      [installId, packageName, installed],
    );
    await pool.query(
      "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
      [randomUUID(), projectId, installId, packageName],
    );
    await pool.query("UPDATE agents SET source_path=$1 WHERE id=$2", [
      source,
      report.agentId,
    ]);
  });

  await page.goto(`/projects/${slug}/tasks/${report.number}`);
  const main = page.getByRole("main").filter({ visible: true });

  await main
    .getByTestId("task-non-code-report-card")
    .getByRole("button", { name: "Accept result" })
    .click();
  await expect(main.getByTestId("task-result-card")).toContainText("Accepted");
  const helperId = randomUUID();

  await withE2EDb((pool) =>
    pool.query(
      `INSERT INTO runs(id,project_id,task_id,run_kind,agent_kind,agent_id,source_agent_id,
      status,flow_version,flow_revision,agent_workspace,execution_role,launched_at,activity_sort_at,
      activity_timestamp_provenance,agent_activity_snapshot,started_at,ended_at)
      SELECT $1,project_id,task_id,run_kind,agent_kind,agent_id,source_agent_id,
        'Done',flow_version,flow_revision,agent_workspace,'auxiliary',now(),now(),'launch',agent_activity_snapshot,now(),now()
      FROM runs WHERE id=$2`,
      [helperId, report.runId],
    ),
  );

  return {
    ...report,
    helperId,
    projectId,
    slug,
    base: `/projects/${slug}/agents/${encodeURIComponent(report.agentId)}`,
  };
}
