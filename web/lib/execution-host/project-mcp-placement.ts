import "server-only";
import type { Db } from "./db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { platformRuntimeSettings, projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  interactiveProjectPlacementPolicy,
  selectInteractiveProjectHost,
} from "./project-placement";
import { resolveTaskLaunchPlacement } from "./project-preference";

export async function projectProbeSettings(db: Db, projectId: string) {
  const [row] = await db
    .select({
      project: projects,
      runnerId: sql<
        string | null
      >`coalesce(${projects.defaultRunnerId}, ${platformRuntimeSettings.defaultRunnerId})`,
    })
    .from(projects)
    .leftJoin(
      platformRuntimeSettings,
      eq(platformRuntimeSettings.id, "singleton"),
    )
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
    .for("share", { of: projects });
  if (!row)
    throw new MaisterError(
      "PRECONDITION",
      "Project unavailable for the MCP probe",
    );
  return row;
}

export async function projectMcpPlacement(
  db: Db,
  projectId: string,
  options?: Readonly<{ runnerId?: string | null }>,
) {
  const { project, runnerId: defaultRunnerId } = await projectProbeSettings(
    db,
    projectId,
  );
  const runnerId = options?.runnerId ?? defaultRunnerId;
  const policy = await interactiveProjectPlacementPolicy(db, project);
  if (!policy) {
    if (project.sourceKind === "remote") {
      throw new MaisterError(
        "PRECONDITION",
        "Remote projects require an approved execution host for MCP probes",
        { details: { reason: "host_ineligible" } },
      );
    }
    const placement = await resolveTaskLaunchPlacement(db, project, undefined);
    return placement
      ? { hostId: placement.selection.effectiveExecutionHostId, runnerId: null }
      : null;
  }
  if (!runnerId)
    throw new MaisterError(
      "PRECONDITION",
      "MCP probes require a configured project runner",
      { details: { reason: "host_readiness_probe_unavailable" } },
    );
  const { hostId, witness } = await selectInteractiveProjectHost(
    db,
    projectId,
    runnerId,
    policy,
  );
  return { hostId, runnerId: witness.kind === "outbound" ? runnerId : null };
}
