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
    const batch = await receiveHttpsFrames(
      getDb(),
      request.headers.get("authorization"),
      input.data,
      request.signal,
    );
    return batch.frames.length
      ? enrollmentJson(batch, 200)
      : new Response(null, {
          status: 204,
          headers: { "Cache-Control": "private, no-store" },
        });
  } catch (error) {
    return enrollmentError(error, "receive");
  }
}
