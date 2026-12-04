import { and, eq, inArray, sql } from "drizzle-orm";

import {
  LOCAL_SLOT_CLAIMS_CAPABILITY,
  LOCAL_SLOT_PROOF_MAX_BYTES,
  readSlotReleaseRequest,
} from "../../../../../../runtime/execution-host-slot-claims";
import { getDb } from "@/lib/db/client";
import { executionAssignments } from "@/lib/db/schema";
import { authorizeDeliveryRequest } from "@/lib/execution-host/enrollment/delivery-proof";
import { enrollmentError, enrollmentJson } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { occupiesExecutionHostSlot } from "@/lib/execution-host/host-capacity-evidence";
import { readBoundedJson } from "@/lib/http/bounded-json";

export async function POST(request: Request): Promise<Response> {
  try {
    const input = readSlotReleaseRequest(await readBoundedJson(request, LOCAL_SLOT_PROOF_MAX_BYTES));
    if (!input)
      throw new EnrollmentProblem(400, "invalid_local_slot_claims", "Provide bounded assignment IDs for the active delivery session");
    const { sessionId, generation, held } = input;
    const released = await getDb().transaction(async (tx) => {
      const { lease } = await authorizeDeliveryRequest(tx, request.headers.get("authorization"), "slotReleases", input);
      if (!lease.effectiveOperations.includes(LOCAL_SLOT_CLAIMS_CAPABILITY))
        throw new EnrollmentProblem(409, "local_slot_claims_not_negotiated", "Negotiate local slot accounting on this delivery session");
      if (held.length === 0) return [];
      const rows = await tx.select({ id: executionAssignments.id }).from(executionAssignments)
        .where(and(eq(executionAssignments.executionHostId, lease.hostId), inArray(executionAssignments.id, held),
          sql`NOT ${occupiesExecutionHostSlot()}`));
      return rows.map(({ id }) => id);
    });
    return enrollmentJson({ sessionId, generation, released }, 200);
  } catch (error) {
    return enrollmentError(error, "slotReleases");
  }
}
