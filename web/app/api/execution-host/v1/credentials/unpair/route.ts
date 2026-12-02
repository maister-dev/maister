import { getDb } from "@/lib/db/client";
import {
  enrollmentError,
  enrollmentJson,
} from "@/lib/execution-host/enrollment/http";
import { credentialScope } from "@/lib/execution-host/enrollment/proof";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import {
  unpairHost,
  unpairInput,
} from "@/lib/execution-host/enrollment/unpair";
import { readBoundedJson } from "@/lib/http/bounded-json";

export async function POST(request: Request): Promise<Response> {
  try {
    const scope = credentialScope(request.headers.get("authorization"));
    const input = unpairInput.safeParse(await readBoundedJson(request, 4096));
    if (!input.success)
      throw new EnrollmentProblem(
        400,
        "invalid_unpair_request",
        "Provide a signed unpair proof",
      );
    return enrollmentJson(await unpairHost(getDb(), scope, input.data), 200);
  } catch (error) {
    return enrollmentError(error, "unpair");
  }
}
