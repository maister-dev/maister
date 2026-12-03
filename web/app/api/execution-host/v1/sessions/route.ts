import { CommandJsonError } from "../../../../../../runtime/command-json";
import { z } from "zod";
import { getDb } from "@/lib/db/client";
import {
  enrollmentError,
  enrollmentJson,
} from "@/lib/execution-host/enrollment/http";
import { credentialScope } from "@/lib/execution-host/enrollment/proof";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import {
  activateDeliverySession,
  sessionActivateInput,
  sessionHandoverInput,
} from "@/lib/execution-host/enrollment/session-lease";
import {
  prepareSessionOffer,
  sessionOfferInput,
} from "@/lib/execution-host/enrollment/session-offer";
import { readBoundedJson } from "@/lib/http/bounded-json";

const sessionInput = z.discriminatedUnion("kind", [
  sessionOfferInput,
  sessionActivateInput,
  sessionHandoverInput,
]);

export async function POST(request: Request): Promise<Response> {
  try {
    const scope = credentialScope(request.headers.get("authorization"));
    const input = sessionInput.safeParse(await readBoundedJson(request, 32768));
    if (!input.success)
      throw new EnrollmentProblem(
        400,
        "invalid_session_offer",
        "Provide a signed versioned session offer",
      );
    if (input.data.kind !== "offer")
      return enrollmentJson(
        await activateDeliverySession(getDb(), scope, input.data),
        200,
      );
    const result = await prepareSessionOffer(getDb(), scope, input.data);
    return enrollmentJson(result.body, result.status);
  } catch (error) {
    if (error instanceof CommandJsonError)
      return enrollmentJson(
        {
          reason: "invalid_session_offer",
          message: "The hello cannot be encoded as canonical JSON",
        },
        400,
      );
    return enrollmentError(error, "session");
  }
}
