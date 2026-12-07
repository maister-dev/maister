import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import {
  dialogueAttachmentMediaErrorResponse,
  parseDialogueMultipartRequest,
  validateDialogueImages,
} from "@/lib/attachments/dialogue-attachments";
import { isMultipartContentType } from "@/lib/http/bounded-multipart";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { requireActiveSession } from "@/lib/authz";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { manualSpecialistAssignmentRequestSchema } from "@/lib/specialist-assignments/intake-types";
import {
  assertManualSpecialistSubmissionPrecheck,
  submitManualSpecialistAssignment,
} from "@/lib/specialist-assignments/manual-intake";
import { getVisibleSpecialistAssignment } from "@/lib/specialist-assignments/store";
import { assignmentPageQuery } from "@/lib/specialist-assignments/http";
import { listAccessibleSpecialistAssignments } from "@/lib/specialist-assignments/pages";

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(request);
    const principal = await interactiveTaskLaunchPrincipal();
    let payload: unknown;
    let files: File[] = [];

    if (isMultipartContentType(request.headers.get("content-type"))) {
      const parsed = await parseDialogueMultipartRequest(request, (raw) => raw);
      payload = parsed.payload;
      files = parsed.files;
    } else {
      payload = await readPrivateJson(request);
    }

    // Validate intake payload shape before decoding uploaded images so malformed
    // requests fail fast without occupying the process-wide sharp decode queue.
    const parsedPayload = manualSpecialistAssignmentRequestSchema.safeParse(payload);
    if (!parsedPayload.success) {
      throw new MaisterError(
        "CONFIG",
        "Specialist submission requires an explicit owner, bounded original request and idempotency key",
      );
    }

    if (files.length > 0) {
      await assertManualSpecialistSubmissionPrecheck(
        getDb(),
        user.id,
        parsedPayload.data.owner,
      );
    }
    const validated = await validateDialogueImages(files, request.signal);
    const receipt = await submitManualSpecialistAssignment(
      getDb(),
      user.id,
      payload,
      principal,
      validated.images.length > 0
        ? {
            attachments: validated.images,
            attachmentDigest: validated.attachmentDigest,
          }
        : undefined,
    );

    if (receipt.projectAdmission?.kind === "accepted")
      wakeAcceptedTaskLaunch(getDb(), receipt.projectAdmission.receipt);
    const assignment = await getVisibleSpecialistAssignment(
      getDb(),
      user.id,
      receipt.assignment.id,
    );

    return privateJson(assignment, receipt.duplicate ? 200 : 201);
  } catch (error) {
    return (
      dialogueAttachmentMediaErrorResponse(error) ??
      privateErrorResponse(error, "POST /api/specialist-assignments")
    );
  }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();

    return privateJson(
      await listAccessibleSpecialistAssignments(
        getDb(),
        user.id,
        assignmentPageQuery(request),
      ),
    );
  } catch (error) {
    return privateErrorResponse(error, "GET /api/specialist-assignments");
  }
}
