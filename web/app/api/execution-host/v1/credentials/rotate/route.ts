import { getDb } from "@/lib/db/client";
import {
  enrollmentError,
  enrollmentJson,
} from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import { credentialScope } from "@/lib/execution-host/enrollment/proof";
import {
  rotateCredential,
  rotationInput,
} from "@/lib/execution-host/enrollment/rotation";
import { readBoundedJson } from "@/lib/http/bounded-json";

export async function POST(request: Request): Promise<Response> {
  try {
    const scope = credentialScope(request.headers.get("authorization"));
    const parsed = rotationInput.safeParse(
      await readBoundedJson(request, 4096),
    );
    if (!parsed.success)
      throw new EnrollmentProblem(
        400,
        "invalid_rotation_request",
        "Provide a signed credential rotation proof",
      );
    return enrollmentJson(
      await rotateCredential(getDb(), scope, parsed.data),
      200,
    );
  } catch (error) {
    return enrollmentError(error, "rotate");
  }
}
