import type { StartedPostgresTestDb } from "./pg-container";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { listAvailableProjectPackageSkills } from "@/lib/capabilities/selected-skills";
import { canonicalSelectedSkillPins } from "@/lib/tasks/agent-attachment-digest";

/** Attach one trusted skill independently of the agent's providing package. */
export async function seedReviewSkillPins(
  { db, pool }: StartedPostgresTestDb,
  projectId: string,
  tmpRoot: string,
) {
  const skillsDir = path.join(tmpRoot, "tools", "skills", "review");
  const installId = randomUUID();
  const pkgDir = path.join(tmpRoot, "tools");
  await mkdir(skillsDir, { recursive: true });
  await writeFile(path.join(skillsDir, "SKILL.md"), "# Review\n");
  await pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','tools','v1','rev-1','{}','digest',$2,'Installed','trusted')",
    [installId, pkgDir],
  );
  await pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'tools')",
    [randomUUID(), projectId, installId],
  );
  await pool.query(
    `INSERT INTO capability_imports(id,project_id,package_install_id,capability_ref_id,source,version_tag,resolved_revision,manifest_digest,manifest,installed_path,setup_status,package_status,trust_status)
     VALUES($1,$2,$3,'tools','flow-package','v1','rev-1','digest','{}',$4,'not_required','Installed','trusted')`,
    [randomUUID(), projectId, installId, pkgDir],
  );
  const pins = canonicalSelectedSkillPins(await listAvailableProjectPackageSkills(db, projectId));
  if (pins?.length !== 1 || pins[0].slug !== "review")
    throw new Error("Expected one attached review skill");

  return pins;
}
