import { getDb } from "@/lib/db/client";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import {
  acceptHttpsFrames,
  sendInput,
} from "@/lib/execution-host/transports/https-poll";
import { readBoundedJson } from "@/lib/http/bounded-json";

export async function POST(request: Request): Promise<Response> {
  try {
    const input = sendInput.safeParse(
      await readBoundedJson(request, 2 * 1024 * 1024),
    );
    if (!input.success)
      throw new EnrollmentProblem(
        400,
        "invalid_send",
        "Provide current-generation delivery frames",
      );
    await acceptHttpsFrames(
      getDb(),
      request.headers.get("authorization"),
      input.data,
    );
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return enrollmentError(error, "send");
  }
}
