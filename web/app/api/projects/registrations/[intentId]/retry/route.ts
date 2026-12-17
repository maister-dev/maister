import { privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  retryRegistration,
  retryInput,
} from "@/lib/project-registration-intent";
import {
  type IntentContext,
  assertRegistrationOrigin,
  registrationError,
  registrationBody,
} from "../../responses";

export async function POST(
  request: Request,
  context: IntentContext,
): Promise<Response> {
  try {
    assertRegistrationOrigin(request);
    const actor = await requireGlobalRole("admin");
    const { intentId } = await context.params;
    const input = await registrationBody(request, retryInput);
    return privateJson(
      await retryRegistration(
        getDb(),
        actor.id,
        intentId,
        input.previewRevision,
      ),
      202,
    );
  } catch (error) {
    return registrationError(error);
  }
}
