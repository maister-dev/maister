import "server-only";

import type { AgentSelectedSkillPin } from "./capability-controls-schema";
import type { EffectiveAgentDefinition } from "./effective";
import type { Db } from "@/lib/execution-host/db";
import type { ParsedAgentDefinition } from "@/lib/agents/definition";
import type { TaskQualificationMode } from "@/lib/tasks/qualification-types";

import { eq, sql } from "drizzle-orm";

import { QUALIFICATION_SKILL } from "@/lib/capabilities/inline-skill";
import { projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

export function effectiveTaskQualificationPolicy(project: {
  taskQualificationBaseline: TaskQualificationMode;
  taskQualificationOverride: TaskQualificationMode | null;
}): TaskQualificationMode {
  return project.taskQualificationOverride ?? project.taskQualificationBaseline;
}

/** The inline qualification procedure belongs to the package that owns the qualifier. */
export function assertQualifierSkillSelection(
  effective: EffectiveAgentDefinition,
  pins: readonly AgentSelectedSkillPin[] | null,
): void {
  if (effective.parsed.taskQualification?.role !== "qualifier" || !pins) return;
  if (
    !pins.some(
      (pin) =>
        pin.packageName === effective.packageName &&
        pin.packageInstallId === effective.packageInstallId &&
        pin.slug === QUALIFICATION_SKILL,
    )
  )
    throw new MaisterError(
      "PRECONDITION",
      `The qualifier requires ${effective.packageName}:${QUALIFICATION_SKILL} from its pinned release`,
      { details: { reason: "package_skill_view_integrity" } },
    );
}

export async function assertAgentQualificationPolicy(
  db: Db,
  projectId: string,
  definition: ParsedAgentDefinition,
): Promise<void> {
  if (!definition.taskQualification) return;
  const [project] = await db
    .select({
      baseline: projects.taskQualificationBaseline,
      override: projects.taskQualificationOverride,
    })
    .from(projects)
    .where(eq(projects.id, projectId));

  if (!project || (project.override ?? project.baseline) !== "required")
    throw new MaisterError(
      "PRECONDITION",
      "Enable project.task_qualification=required before activating this intake or qualifier",
      { details: { reason: "qualification_policy_required" } },
    );
}

export async function assertAttachedQualificationAgentsPolicy(
  db: Db,
  projectId: string,
  definitions: readonly ParsedAgentDefinition[],
): Promise<void> {
  const qualifying = definitions.filter(
    (definition) => definition.taskQualification !== null,
  );

  if (!qualifying.length) return;
  const active =
    await db.execute(sql`SELECT agent_id FROM agent_project_links WHERE project_id=${projectId}
    AND enabled=true AND agent_id IN ${qualifying.map((definition) => definition.id)} LIMIT 1`);

  if (active.rows.length)
    await assertAgentQualificationPolicy(db, projectId, qualifying[0]);
}
