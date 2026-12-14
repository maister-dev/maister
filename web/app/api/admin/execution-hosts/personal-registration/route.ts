import { privateJson } from "@/lib/api/private-json";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  assertBrowserSessionOnly,
  assertHostAuthorizationOrigin,
  hostBrowserPrivateError,
} from "@/lib/execution-host/enrollment/browser-interactive-http";
import {
  parsePersonalRegistrationRevision,
  personalRegistrationPolicyInput,
  readPersonalRegistrationPolicy,
  setPersonalRegistrationPolicy,
} from "@/lib/execution-host/enrollment/personal-registration-policy";
import { readBoundedJson } from "@/lib/http/bounded-json";

const pathname = "/api/admin/execution-hosts/personal-registration";

function policyJson(
  policy: Awaited<ReturnType<typeof readPersonalRegistrationPolicy>>,
): Response {
  const response = privateJson(policy);

  response.headers.set("ETag", `"${policy.policyRevision}"`);

  return response;
}

export async function GET(request: Request): Promise<Response> {
  try {
    assertBrowserSessionOnly(request);
    await requireGlobalRole("admin");

    return policyJson(await readPersonalRegistrationPolicy(getDb()));
  } catch (error) {
    return hostBrowserPrivateError(error, pathname);
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    assertBrowserSessionOnly(request);
    assertHostAuthorizationOrigin(request);
    const actor = await requireGlobalRole("admin");
    const revision = parsePersonalRegistrationRevision(
      request.headers.get("if-match"),
    );
    const input = personalRegistrationPolicyInput.safeParse(
      await readBoundedJson(request, 4096),
    );

    if (!input.success) {
      throw new MaisterError(
        "CONFIG",
        "Specify whether personal registration is enabled",
        { details: { reason: "invalid_request" } },
      );
    }

    return policyJson(
      await setPersonalRegistrationPolicy(getDb(), {
        actorId: actor.id,
        expectedRevision: revision,
        enabled: input.data.enabled,
      }),
    );
  } catch (error) {
    return hostBrowserPrivateError(error, pathname);
  }
}
