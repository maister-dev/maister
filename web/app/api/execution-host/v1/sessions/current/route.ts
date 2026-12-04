import { getDb } from "@/lib/db/client";
import {
  enrollmentError,
  enrollmentJson,
} from "@/lib/execution-host/enrollment/http";
import { recoverCurrentDeliverySession } from "@/lib/execution-host/enrollment/session-lease";

export async function GET(request: Request): Promise<Response> {
  try {
    return enrollmentJson(
      await recoverCurrentDeliverySession(
        getDb(),
        request.headers.get("authorization"),
      ),
      200,
    );
  } catch (error) {
    return enrollmentError(error, "session");
  }
}
