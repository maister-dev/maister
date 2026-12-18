import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export async function installConsensusWriter(
  database: Pick<StartedPostgresTestDb, "pool">,
  root: string,
  fixture: Readonly<{ projectId: string; runnerId: string }>,
): Promise<void> {
  const installed = path.join(root, "agents");

  await mkdir(path.join(installed, "maister-agents"), { recursive: true });
  const source = path.join(installed, "maister-agents", "writer.md");

  await writeFile(
    source,
    "---\nname: Writer\ndescription: owned consensus participant\nkind: code_delivery\nworkspace: repo_read\nmode: session\ntriggers: [flow]\nrisk_tier: read_only\nplatform_mcp: false\n---\nReview the exact parent request.\n",
  );
  const packageId = randomUUID();
  const skill = path.join(installed, "bundle", "skills", "consensus-writing");

  await mkdir(skill, { recursive: true });
  await writeFile(
    path.join(skill, "SKILL.md"),
    "Retain the accepted consensus runner.",
  );

  await database.pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','consensus-fixture','v1','consensus-revision',$3::jsonb,'digest',$2,'Installed','trusted')",
    [
      packageId,
      installed,
      JSON.stringify({
        spec: {
          schemaVersion: 1,
          name: "consensus-fixture",
          capabilities: [{ id: "writer-bundle", path: "bundle" }],
        },
        inventory: {
          skills: ["consensus-writing"],
          agents: [],
          platformAgents: ["writer"],
        },
      }),
    ],
  );
  await database.pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'consensus-fixture')",
    [randomUUID(), fixture.projectId, packageId],
  );
  await database.pool.query(
    `INSERT INTO capability_imports
       (id,project_id,capability_ref_id,source,version_tag,resolved_revision,
        manifest_digest,manifest,installed_path,package_install_id,package_status,trust_status,setup_status)
     VALUES($1,$2,'writer-bundle','local','v1','consensus-revision','digest','{}',$3,$4,'Installed','trusted','not_required')`,
    [
      randomUUID(),
      fixture.projectId,
      path.join(installed, "bundle"),
      packageId,
    ],
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES('consensus-fixture:writer','consensus-fixture','v1','authored','Writer','owned consensus participant','repo_read','session','[\"flow\"]','read_only',$1,true) ON CONFLICT (id) DO UPDATE SET source_path = EXCLUDED.source_path",
    [source],
  );
  await database.pool.query(
    "INSERT INTO agent_project_links(id,agent_id,project_id,runner_override_id) VALUES($1,'consensus-fixture:writer',$2,$3)",
    [randomUUID(), fixture.projectId, fixture.runnerId],
  );
}
