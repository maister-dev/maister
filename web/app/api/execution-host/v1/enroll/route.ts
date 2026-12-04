import { getDb } from "@/lib/db/client";
import {
  enrollmentError,
  enrollmentJson,
} from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import {
  enrollmentProofInput,
  redeemInvitation,
} from "@/lib/execution-host/enrollment/redemption";
import { readBoundedJson } from "@/lib/http/bounded-json";

export async function POST(request: Request): Promise<Response> {
  try {
    const parsed = enrollmentProofInput.safeParse(
      await readBoundedJson(request, 4096),
    );
    if (!parsed.success)
      throw new EnrollmentProblem(
        400,
        "invalid_enrollment_request",
        "Provide a signed enrollment proof",
      );
    const result = await redeemInvitation(getDb(), parsed.data);
    return enrollmentJson(result.body, result.created ? 201 : 200);
  } catch (error) {
    return enrollmentError(error, "enroll");
  }
}
