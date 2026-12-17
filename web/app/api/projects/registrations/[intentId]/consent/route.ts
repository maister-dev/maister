import { privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  reviewConsent,
  decideConsent,
  consentInput,
} from "@/lib/project-registration-intent";
import {
  type IntentContext,
  assertRegistrationOrigin,
  registrationError,
  registrationBody,
} from "../../responses";

export async function GET(
  request: Request,
  context: IntentContext,
): Promise<Response> {
  try {
    assertRegistrationOrigin(request);
    const actor = await requireActiveSession();
    const { intentId } = await context.params;

    return privateJson(await reviewConsent(getDb(), actor.id, intentId), 200);
  } catch (error) {
    return registrationError(error);
  }
}

export async function POST(
  request: Request,
  context: IntentContext,
): Promise<Response> {
  try {
    assertRegistrationOrigin(request);
    const actor = await requireActiveSession();
    const { intentId } = await context.params;
    const input = await registrationBody(request, consentInput);
    return privateJson(
      await decideConsent(getDb(), actor.id, intentId, input),
      202,
    );
  } catch (error) {
    return registrationError(error);
  }
}
