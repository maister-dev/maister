import "server-only";

import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { Owner } from "@/lib/company/types";
import type { Db } from "@/lib/execution-host/db";
import type { SpecialistIntakeAttachmentOptions } from "./intake";
import type { SpecialistIntakeReceipt } from "./intake-types";

import { authorizeAssignment } from "./access";
import { manualSpecialistAssignmentRequestSchema } from "./intake-types";
import { submitCompanyManualAssignment } from "./company-manual-intake";
import { submitProjectManualAssignment } from "./project-manual-intake";

import { MaisterError } from "@/lib/errors";

/**
 * Lightweight target-authority precheck run before expensive multipart image
 * decoding so unprivileged callers cannot occupy the process-wide sharp queue.
 */
export async function assertManualSpecialistSubmissionPrecheck(
  db: Db,
  userId: string,
  owner: Owner,
): Promise<void> {
  const actions =
    owner.kind === "project"
      ? (["assignments:read", "assignments:submit", "assignments:update"] as const)
      : (["assignments:read", "assignments:submit"] as const);

  await db.transaction(async (tx) => {
    for (const action of actions) {
      await authorizeAssignment(tx, userId, owner, action, {
        preset: "supervised",
      });
    }
  });
}

/** Session and personal-token requests use the same strict input and canonical identity. */
export async function submitManualSpecialistAssignment(
  db: Db,
  userId: string,
  value: unknown,
  launchPrincipal?: InteractiveTaskLaunchPrincipal,
  attachmentOptions?: SpecialistIntakeAttachmentOptions,
): Promise<SpecialistIntakeReceipt> {
  const parsed = manualSpecialistAssignmentRequestSchema.safeParse(value);

  if (!parsed.success)
    throw new MaisterError(
      "CONFIG",
      "Specialist submission requires an explicit owner, bounded original request and idempotency key",
    );

  return parsed.data.owner.kind === "project"
    ? submitProjectManualAssignment(
        db,
        userId,
        parsed.data,
        launchPrincipal,
        attachmentOptions,
      )
    : submitCompanyManualAssignment(db, userId, parsed.data, attachmentOptions);
}
