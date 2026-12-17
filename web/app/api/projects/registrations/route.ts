import { privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  beginRegistration,
  inspectionInput,
} from "@/lib/project-registration-intent";
import {
  assertRegistrationOrigin,
  registrationError,
  registrationBody,
} from "./responses";

export async function POST(request: Request): Promise<Response> {
  try {
    assertRegistrationOrigin(request);
    const actor = await requireGlobalRole("admin");

    const input = await registrationBody(request, inspectionInput);
    return privateJson(await beginRegistration(getDb(), actor.id, input), 202);
  } catch (error) {
    return registrationError(error);
  }
}
