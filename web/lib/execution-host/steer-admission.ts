import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { CapabilityHostSnapshot } from "./capability-decision";
import { and, eq, inArray } from "drizzle-orm";
import { runSessionIncarnations } from "@/lib/db/schema";
import { evaluateHostCapability } from "./capability-decision";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

/** Adapter support belongs to a single live incarnation. Transport support
 * belongs to the lease that will carry this prompt's follow-up. */
export async function canSteerPrompt(
  db: Db,
  host: CapabilityHostSnapshot,
  parent: ExecutionCommand,
  incarnationId: string,
): Promise<boolean> {
  if (
    parent.kind !== "session.prompt" ||
    parent.state !== "accepted" ||
    !parent.targetSessionId ||
    parent.executionHostId !== host.id
  )
    return false;
  const [incarnation] = await db
    .select({ steeringSupported: runSessionIncarnations.steeringSupported })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.id, incarnationId),
        eq(runSessionIncarnations.runId, parent.runId),
        eq(runSessionIncarnations.hostSessionId, parent.targetSessionId),
        eq(runSessionIncarnations.executionHostId, host.id),
        eq(
          runSessionIncarnations.executionAssignmentId,
          parent.executionAssignmentId,
        ),
        eq(runSessionIncarnations.assignmentEpoch, parent.assignmentEpoch),
        inArray(runSessionIncarnations.state, ["created", "active"]),
      ),
    );
  if (incarnation?.steeringSupported !== true) return false;
  const lease =
    host.kind === "outbound"
      ? await readActiveDeliveryLease(db, host.id)
      : null;
  return evaluateHostCapability(host, lease, { kind: "steer" }).allowed;
}
