import { privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  readRegistration,
  cancelRegistration,
} from "@/lib/project-registration-intent";
import {
  type IntentContext,
  assertRegistrationOrigin,
  registrationError,
} from "../responses";

export async function GET(
  request: Request,
  context: IntentContext,
): Promise<Response> {
  try {
    assertRegistrationOrigin(request);
    const actor = await requireGlobalRole("admin");
    const { intentId } = await context.params;

    return privateJson(
      await readRegistration(getDb(), actor.id, intentId),
      200,
    );
  } catch (error) {
    return registrationError(error);
  }
}

export async function DELETE(
  request: Request,
  context: IntentContext,
): Promise<Response> {
  try {
    assertRegistrationOrigin(request);
    const actor = await requireGlobalRole("admin");
    const { intentId } = await context.params;

    return privateJson(
      await cancelRegistration(getDb(), actor.id, intentId),
      200,
    );
  } catch (error) {
    return registrationError(error);
  }
}
