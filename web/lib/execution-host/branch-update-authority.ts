import "server-only";

import type { Db } from "./db";
import type { ExecutionHost } from "@/lib/db/schema";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import {
  WORKSPACE_RETAINED_BRANCH_UPDATE,
  workloadVariants,
} from "../../../runtime/execution-host-profile";
import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";
import { executionHosts } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { isDirectEvidenceFresh } from "./capability-decision";
import { evidenceMatchesActiveLease } from "./capability-evidence";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

const log = pino({
  name: "execution-host-branch-update-authority",
  level: process.env.LOG_LEVEL ?? "info",
});

export type VerifiedBranchUpdateHost = Readonly<{
  host: ExecutionHost;
  storeId: string;
  transportMode: "direct" | "wss" | "httpsPoll";
}>;

/**
 * ADR-257 (P9 / T45a / XRB-02 & EDGE-XRB-01): pre-admission capability gate
 * for cross-run existing-branch updates on an execution host.
 *
 * Refuses older, unverified, or downgraded hosts BEFORE any command row is
 * persisted to `execution_commands`, leaving the host command ledger empty.
 */
export async function assertRetainedBranchUpdateSupported(
  db: Db,
  hostId: string,
): Promise<VerifiedBranchUpdateHost> {
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(and(eq(executionHosts.id, hostId), isNull(executionHosts.retiredAt)));

  if (!host) {
    log.warn(
      { hostId, reason: "workspace_branch_update_unsupported" },
      "refusing existing-branch update: execution host unavailable or retired",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The owning execution host is unavailable for existing-branch update",
      {
        details: {
          reason: "workspace_branch_update_unsupported",
          hostId,
        },
      },
    );
  }

  const evidence = parseCapabilityEvidenceEnvelope(
    host.capabilities.capabilityEvidence,
  );
  const rawProtocol = host.capabilities.workspaceProtocol;
  const hasProtocol =
    Array.isArray(rawProtocol) && rawProtocol.includes(1);
  const hasCapability = host.capabilities.workspaceBranchUpdate === 1;

  if (!evidence || !hasProtocol || !hasCapability) {
    log.warn(
      {
        hostId: host.id,
        hostKind: host.kind,
        hasEvidence: Boolean(evidence),
        hasProtocol,
        hasCapability,
        reason: "workspace_branch_update_unsupported",
      },
      "refusing existing-branch update: host lacks workspace.retained.branch-update.v1 capability",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The owning execution host does not support verified existing-branch updates; upgrade or use a fresh branch",
      {
        details: {
          reason: "workspace_branch_update_unsupported",
          hostId: host.id,
        },
      },
    );
  }

  if (host.kind === "outbound") {
    const lease = await readActiveDeliveryLease(db, host.id);

    if (!lease) {
      log.warn(
        { hostId: host.id, reason: "host_channel_unavailable" },
        "refusing existing-branch update: outbound host channel unavailable",
      );
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The execution host channel is unavailable for existing-branch update",
        {
          details: {
            reason: "workspace_branch_update_unsupported",
            hostId: host.id,
          },
        },
      );
    }

    const requiredOps = [
      "sendRetainedWorkspaceCommand",
      workloadVariants.sendRetainedWorkspaceCommand.token,
      WORKSPACE_RETAINED_BRANCH_UPDATE,
    ];
    const negotiated = requiredOps.every((op) =>
      lease.effectiveOperations.includes(op),
    );

    if (!evidenceMatchesActiveLease(evidence, lease) || !negotiated) {
      log.warn(
        {
          hostId: host.id,
          leaseMode: lease.mode,
          negotiated,
          reason: "workspace_branch_update_unsupported",
        },
        "refusing existing-branch update: stale or missing outbound lease demand",
      );
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The active execution host lease has not negotiated verified existing-branch updates",
        {
          details: {
            reason: "workspace_branch_update_unsupported",
            hostId: host.id,
          },
        },
      );
    }

    log.debug(
      {
        hostId: host.id,
        capability: WORKSPACE_RETAINED_BRANCH_UPDATE,
        workspaceProtocol: 1,
        transportMode: lease.mode,
      },
      "verified outbound execution-host existing-branch update capability",
    );

    return { host, storeId: lease.storeId, transportMode: lease.mode };
  }

  if (
    host.readiness !== "ready" ||
    !isDirectEvidenceFresh(evidence, host) ||
    !evidence.storeId
  ) {
    log.warn(
      {
        hostId: host.id,
        readiness: host.readiness,
        hasStoreId: Boolean(evidence.storeId),
        reason: "workspace_branch_update_unsupported",
      },
      "refusing existing-branch update: direct host evidence stale or not ready",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The owning execution host is not ready or capability evidence is stale for existing-branch update",
      {
        details: {
          reason: "workspace_branch_update_unsupported",
          hostId: host.id,
        },
      },
    );
  }

  log.debug(
    {
      hostId: host.id,
      capability: WORKSPACE_RETAINED_BRANCH_UPDATE,
      workspaceProtocol: 1,
      transportMode: "direct",
    },
    "verified direct execution-host existing-branch update capability",
  );

  return { host, storeId: evidence.storeId, transportMode: "direct" };
}
