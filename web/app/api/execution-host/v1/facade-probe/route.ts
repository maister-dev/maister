import { facadeHttpsProbeCapability, facadeProbeHeader, readFacadeProbeScope } from "../../../../../../runtime/execution-host-facade-probe";

import { getDb } from "@/lib/db/client";
import { authorizeDeliveryRequest } from "@/lib/execution-host/enrollment/delivery-proof";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { requireAppliedProjectBinding } from "@/lib/execution-host/project-binding-delivery";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { isMaisterError } from "@/lib/errors";

export async function POST(request: Request): Promise<Response> {
  try {
    const proof = readFacadeProbeScope(await readBoundedJson(request, 4096));
    if (!proof)
      throw new EnrollmentProblem(400, "invalid_facade_probe", "Provide the current host binding and readiness challenge");
    const auth = request.headers.get("authorization");
    if (auth?.split(".")[3] !== proof.challenge)
      throw new EnrollmentProblem(401, "invalid_facade_probe_proof", "Sign the exact readiness challenge");
    await getDb().transaction(async (tx) => {
      const { lease } = await authorizeDeliveryRequest(tx, auth, "facadeProbe", proof);
      if (!lease.effectiveOperations.includes(facadeHttpsProbeCapability))
        throw new EnrollmentProblem(409, "facade_probe_not_negotiated", "The session must negotiate authenticated façade checks");
      const binding = await requireAppliedProjectBinding(tx, lease.hostId, proof.repositoryId);
      if (binding.revision !== proof.revision || binding.digest !== proof.digest)
        throw new EnrollmentProblem(403, "project_binding_required", "The current binding must match the signed probe");
    });
    return new Response(null, { status: 204, headers: { [facadeProbeHeader]: proof.challenge, "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "project_binding_required")
      return enrollmentError(new EnrollmentProblem(403, "project_binding_required", error.message), "facadeProbe");
    return enrollmentError(error, "facadeProbe");
  }
}
