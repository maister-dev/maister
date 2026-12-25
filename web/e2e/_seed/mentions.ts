import type { Pool } from "pg";

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export async function attachMentionAgents(
  pool: Pool,
  projectId: string,
  runtimeRoot: string,
): Promise<void> {
  // Mention agents ship from their own package_installs row whose installed_path holds
  // real `maister-agents/<stem>.md` files. That is load-bearing, not
  // ceremony: `instrumentation.ts` runs `resyncAgents()` on every Next boot,
  // and the resync DISABLES every agent it cannot re-register from an
  // Installed package — a bare catalog row (or one whose package lays its
  // definitions out the pre-ADR-106 way) comes back `enabled = false` and
  // silently stops being summonable.
  const mentionPkgRoot = path.join(runtimeRoot, "packages", "e2e-mentions");

  mkdirSync(path.join(mentionPkgRoot, "maister-agents"), { recursive: true });

  const mentionPkgInstallId = randomUUID();

  await pool.query(
    `INSERT INTO package_installs
         (id, source_url, name, version_label, resolved_revision, manifest,
          manifest_digest, installed_path, package_status, trust_status)
       VALUES ($1, 'github.com/maister/e2e-mentions-pkg', 'e2e-mentions-pkg',
               'v1.0.0', 'rev-e2e-mentions', '{}'::jsonb, 'digest', $2,
               'Installed', 'trusted')`,
    [mentionPkgInstallId, mentionPkgRoot],
  );
  await pool.query(
    `INSERT INTO project_package_attachments
         (id, project_id, package_install_id, package_name)
       VALUES ($1, $3, $2, 'e2e-mentions-pkg')`,
    [randomUUID(), mentionPkgInstallId, projectId],
  );

  for (const [stem, summonable] of [
    ["summoner", true],
    ["bystander", false],
  ] as const) {
    const agentId = `e2e-mentions-pkg:${stem}`;
    const sourcePath = path.join(
      mentionPkgRoot,
      "maister-agents",
      `${stem}.md`,
    );

    writeFileSync(
      sourcePath,
      `---
name: ${stem}
description: e2e mention fixture agent
workspace: none
mode: session
triggers:
  - domain_event
risk_tier: read_only
---
You answer when summoned by an @mention.
`,
      "utf8",
    );

    await pool.query(
      `INSERT INTO agents
           (id, package_name, version_label, origin, name, description, workspace,
            mode, triggers, risk_tier, source_path)
         VALUES ($1, 'e2e-mentions-pkg', 'v1.0.0', 'git', $2,
                 'e2e mention fixture agent', 'none', 'session',
                 '["domain_event"]'::jsonb, 'read_only', $3)
         ON CONFLICT (id) DO UPDATE
           SET enabled = true, source_path = EXCLUDED.source_path`,
      [agentId, stem, sourcePath],
    );
    await pool.query(
      `INSERT INTO agent_project_links (id, agent_id, project_id)
         VALUES ($1, $2, $3)`,
      [randomUUID(), agentId, projectId],
    );
    if (summonable) {
      await pool.query(
        `INSERT INTO agent_schedules (id, agent_id, project_id, trigger_type)
           VALUES ($1, $2, $3, 'mention')`,
        [randomUUID(), agentId, projectId],
      );
    }
  }
}
