import type { Pool } from "pg";

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { E2E_WORKER_AGENT } from "./fixtures";

export function writeAgentDefinition(args: {
  agentsRoot: string;
  id: string;
  workspace: "none" | "repo_read" | "worktree";
  triggers: string[];
  body: string;
  riskTier?: "read_only" | "standard" | "destructive";
}): string {
  // ADR-106: ids are package-qualified `<pkg>:<stem>` and the definition file
  // is `maister-agents/<stem>.md` at the package ROOT — the one layout
  // `registry.ts` (listAgentFileStems) and `effective.ts` scan off
  // `package_installs.installed_path`. The pre-ADR-106 `agents/<stem>.md` here
  // made every boot `resyncAgents()` fail to re-register these fixtures and
  // flip them to `enabled = false`.
  const stem = args.id.split(":").pop() ?? args.id;
  const dir = path.join(args.agentsRoot, "maister-agents");

  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${stem}.md`);

  writeFileSync(
    file,
    `---
name: ${stem}
description: e2e fixture agent
workspace: ${args.workspace}
mode: session
triggers:
${args.triggers.map((t) => `  - ${t}`).join("\n")}
risk_tier: ${args.riskTier ?? "read_only"}
---
${args.body}
`,
    "utf8",
  );

  return file;
}

export type OrchestratorPackage = Readonly<{
  agentsRoot: string;
  packageInstallId: string;
  revisionId: string;
}>;

// The global `e2e-orc-pkg` agent package: definition file, catalog row, and the
// Installed package_install every consuming project attaches to.
export async function seedOrchestratorAgentPackage(
  pool: Pool,
  agentsRoot: string,
): Promise<OrchestratorPackage> {
  const workerPath = writeAgentDefinition({
    agentsRoot,
    id: E2E_WORKER_AGENT,
    workspace: "none",
    triggers: ["manual"],
    body: "You are an e2e delegated worker. Do the sub-task tersely.",
  });

  await pool.query(
    `INSERT INTO agents
       (id, package_name, version_label, origin, name, description, workspace,
        mode, triggers, risk_tier, source_path)
     VALUES ($1, 'e2e-orc-pkg', 'v1.0.0', 'git', $1, 'e2e worker agent', 'none',
        'session', '["manual"]'::jsonb, 'read_only', $2)`,
    [E2E_WORKER_AGENT, workerPath],
  );

  const orcPkgRevisionId = randomUUID();

  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision,
        manifest_digest, manifest, schema_version, installed_path, package_status)
     VALUES ($1, 'e2e-orc-pkg', 'github.com/maister/e2e-orc-pkg', 'v1.0.0',
             'rev-e2e-orc', 'digest', '{}'::jsonb, 1, $2, 'Installed')`,
    [orcPkgRevisionId, agentsRoot],
  );
  const orcPkgInstallId = randomUUID();

  await pool.query(
    `INSERT INTO package_installs
       (id, source_url, name, version_label, resolved_revision, manifest,
        manifest_digest, installed_path, package_status, trust_status)
     VALUES ($1, 'github.com/maister/e2e-orc-pkg', 'e2e-orc-pkg', 'v1.0.0',
             'rev-e2e-orc', '{}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [orcPkgInstallId, agentsRoot],
  );

  return {
    agentsRoot,
    packageInstallId: orcPkgInstallId,
    revisionId: orcPkgRevisionId,
  };
}

// Attach the global `e2e-orc-pkg` package to ONE project: the project flow row,
// the package attachment, and the agent link.
//
// (ADR-106) Same contract as the platform-agents fixture: the boot
// `resyncAgents()` re-registers agents from Installed `package_installs` rows
// and DISABLES every catalog row it cannot re-register, and the delegate route
// resolves the effective definition through the project's attachment. Without
// both, the coordinator's delegation is refused with PRECONDITION
// `agent "e2e-orc-pkg:e2e-worker" is disabled`.
export async function attachOrchestratorAgentPackage(
  pool: Pool,
  args: OrchestratorPackage,
  projectId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO flows
       (id, project_id, flow_ref_id, source, version, installed_path,
        manifest, schema_version, enabled_revision_id, enablement_state,
        trust_status, version_binding)
     VALUES ($1, $2, 'e2e-orc-pkg', 'github.com/maister/e2e-orc-pkg', 'v1.0.0',
             $3, '{}'::jsonb, 1, $4, 'Enabled', 'trusted', 'pinned')`,
    [randomUUID(), projectId, args.agentsRoot, args.revisionId],
  );
  await pool.query(
    `INSERT INTO project_package_attachments
       (id, project_id, package_install_id, package_name)
     VALUES ($1, $2, $3, 'e2e-orc-pkg')`,
    [randomUUID(), projectId, args.packageInstallId],
  );
  await pool.query(
    `INSERT INTO agent_project_links (id, agent_id, project_id) VALUES ($1, $2, $3)`,
    [randomUUID(), E2E_WORKER_AGENT, projectId],
  );
}
