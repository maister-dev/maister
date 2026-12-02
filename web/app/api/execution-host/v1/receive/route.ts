import { getDb } from "@/lib/db/client";
import {
  enrollmentError,
  enrollmentJson,
} from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import {
  receiveHttpsFrames,
  receiveInput,
} from "@/lib/execution-host/transports/https-poll";
import { readBoundedJson } from "@/lib/http/bounded-json";

export async function POST(request: Request): Promise<Response> {
  try {
    const input = receiveInput.safeParse(await readBoundedJson(request, 4096));
    if (!input.success)
      throw new EnrollmentProblem(
        400,
        "invalid_receive",
        "Provide the active lease and poll identity",
      );
    return enrollmentJson(
      await receiveHttpsFrames(
        getDb(),
        request.headers.get("authorization"),
        input.data,
        request.signal,
      ),
      200,
    );
  } catch (error) {
    return enrollmentError(error, "receive");
  }
}
