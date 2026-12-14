import { getDb } from "@/lib/db/client";
import { enrollmentError, enrollmentJson } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { enrollmentRecoveryInput, recoverCommittedEnrollment } from "@/lib/execution-host/enrollment/redemption";
import { readBoundedJson } from "@/lib/http/bounded-json";

export async function POST(request: Request): Promise<Response> {
  try {
    const parsed = enrollmentRecoveryInput.safeParse(await readBoundedJson(request, 4096));
    if (!parsed.success)
      throw new EnrollmentProblem(400, "invalid_enrollment_request", "Provide a signed enrollment recovery proof");
    return enrollmentJson(await recoverCommittedEnrollment(getDb(), parsed.data), 200);
  } catch (error) {
    return enrollmentError(error, "recoverEnrollment");
  }
}
