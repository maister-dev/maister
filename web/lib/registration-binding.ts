import "server-only";
import type { Db } from "./execution-host/db";
import type { RegistrationIntent } from "./project-registration-intent";
import { eq, isNull, and } from "drizzle-orm";
import pino from "pino";
import { projects } from "./db/schema";
import { isMaisterError, MaisterError } from "./errors";
import { requireAppliedProjectBinding } from "./execution-host/project-binding-authority";

const log = pino({ name: "registration-binding" });

export async function registrationBinding(db: Db, i: RegistrationIntent) {
  const projectId = i.reservedProjectId;
  const [row] = await db
    .select({ projectSlug: projects.slug })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)));
  if (!row)
    throw new MaisterError("PRECONDITION", "Project unavailable", {
      details: { reason: "source_not_visible" },
    });
  try {
    const binding = await requireAppliedProjectBinding(
      db,
      i.executionHostId,
      projectId,
    );
    log.debug(
      { projectId, hostId: i.executionHostId, grantRevision: binding.revision },
      "registration binding applied",
    );
    return { ...row, binding: "applied" as const };
  } catch (error) {
    if (
      !isMaisterError(error) ||
      !["project_binding_required", "project_binding_changed"].includes(
        String(error.details?.reason),
      )
    )
      throw error;
    return { ...row, binding: "pending" as const };
  }
}
