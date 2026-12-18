import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";

import { normalizeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";

import { executionHosts } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  evaluateHostCapability,
  type CapabilityDecisionReason,
} from "@/lib/execution-host/capability-decision";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";

type Attachment = Readonly<{ kind: string; value: string }>;

const TRANSIENT_FILE_CAPABILITY_REASONS: ReadonlySet<CapabilityDecisionReason> =
  new Set([
    "host_unavailable",
    "outbound_lease_inactive",
    "evidence_stale_or_missing",
    "assignment_inactive",
  ]);

export function throwScratchFileCapabilityRefusal(
  reason: CapabilityDecisionReason,
): never {
  if (TRANSIENT_FILE_CAPABILITY_REASONS.has(reason)) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected supervisor is temporarily unavailable to verify workspace files",
      { details: { reason } },
    );
  }
  throw new MaisterError(
    "PRECONDITION",
    "The selected supervisor cannot verify workspace files",
    { details: { reason } },
  );
}

export function scratchRelativePath(value: string): string {
  const path = normalizeWorkspaceRelativeFilePath(value);
  if (!path) {
    throw new MaisterError(
      "PRECONDITION",
      "Attachment file path is invalid or outside the workspace",
      { details: { reason: "invalid_file_reference" } },
    );
  }
  return path;
}

export async function requireScratchFileSupport(
  db: Db,
  hostId: string,
  attachments: readonly Attachment[],
): Promise<void> {
  if (!attachments.some((item) => item.kind === "file_path")) return;
  const [host] = await db
    .select({
      id: executionHosts.id,
      kind: executionHosts.kind,
      readiness: executionHosts.readiness,
      retiredAt: executionHosts.retiredAt,
      lastBootId: executionHosts.lastBootId,
      capabilities: executionHosts.capabilities,
    })
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId))
    .for("share");
  const lease =
    host?.kind === "outbound"
      ? await readActiveDeliveryLease(db, hostId)
      : null;
  const decision = evaluateHostCapability(host ?? null, lease, {
    kind: "data_plane_media",
    requireWorkspaceFileRef: true,
  });
  if (!decision.allowed) {
    throwScratchFileCapabilityRefusal(decision.reason);
  }
}
