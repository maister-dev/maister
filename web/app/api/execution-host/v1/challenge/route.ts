import { getDb } from "@/lib/db/client";
import {
  enrollmentError,
  enrollmentJson,
} from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import {
  enrollmentChallengeInput,
  issueEnrollmentChallenge,
} from "@/lib/execution-host/enrollment/redemption";
import { readBoundedJson } from "@/lib/http/bounded-json";

export async function POST(request: Request): Promise<Response> {
  try {
    const parsed = enrollmentChallengeInput.safeParse(
      await readBoundedJson(request, 4096),
    );
    if (!parsed.success)
      throw new EnrollmentProblem(
        400,
        "invalid_challenge_request",
        "Provide the enrollment instance and attempt identifiers",
      );
    return enrollmentJson(
      await issueEnrollmentChallenge(getDb(), parsed.data),
      200,
    );
  } catch (error) {
    return enrollmentError(error, "challenge");
  }
}
