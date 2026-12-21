import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { AgentRetryAllocationResource } from "@/lib/agents/retry-types";
import type { WorkspaceRetainedRequest } from "../../../../runtime/workspace-prepare";

import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { agentRetryIntents, executionHosts } from "@/lib/db/schema";

export type AuthorizedRetryDisposalCommand = Readonly<{
  intentId: string;
  hostKey: string;
  target: string;
  request: WorkspaceRetainedRequest;
}>;

/**
 * Reconstructs a server-authoritative `workspace.preserve` or `workspace.release`
 * request for an abandoned host-owned `agent_retry_intents` allocation so
 * outbound WSS/HTTPS gateways and receipt reads never trust transient caller
 * payloads and never require a synthetic `runs` row.
 */
export async function findRetryDisposalCommand(
  db: Db,
  hostId: string,
  commandId: string,
  options: Readonly<{ requireActiveLease: boolean }>,
): Promise<AuthorizedRetryDisposalCommand | null> {
  const [host] = await db
    .select({ hostKey: executionHosts.hostKey })
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId))
    .limit(1);
  if (!host) return null;

  const rows = await db
    .select({
      id: agentRetryIntents.id,
      leaseFence: agentRetryIntents.leaseFence,
      allocation: agentRetryIntents.allocation,
    })
    .from(agentRetryIntents)
    .where(
      and(
        eq(agentRetryIntents.state, "refused"),
        isNull(agentRetryIntents.createdRunId),
        isNotNull(agentRetryIntents.allocation),
        ...(options.requireActiveLease
          ? [sql`${agentRetryIntents.leaseExpiresAt} > clock_timestamp()`]
          : []),
        sql`EXISTS (
          SELECT 1
          FROM jsonb_array_elements(${agentRetryIntents.allocation}->'resources') AS r
          WHERE r->>'ownershipKind' = 'host_owned'
            AND r->>'hostId' = ${hostId}
            AND r->>'executionWorkspaceId' IS NOT NULL
            AND (r->>'preserveCommandId' = ${commandId} OR r->>'releaseCommandId' = ${commandId})
        )`,
      ),
    )
    .limit(1);

  const intent = rows[0];
  if (!intent?.allocation) return null;

  const resource = intent.allocation.resources.find(
    (item: AgentRetryAllocationResource) =>
      item.ownershipKind === "host_owned" &&
      item.hostId === hostId &&
      Boolean(item.executionWorkspaceId) &&
      (item.preserveCommandId === commandId ||
        item.releaseCommandId === commandId),
  );
  if (!resource?.executionWorkspaceId) return null;

  const handle = resource.executionWorkspaceId;
  const generation = resource.workspaceGeneration ?? 1;

  if (resource.preserveCommandId === commandId) {
    if (!resource.preserveIssuedAt) return null;
    const disposition =
      resource.preparedMode === "ownWorktree"
        ? ("archive" as const)
        : resource.preparedMode === "readOnlyCheckout"
          ? ("clean_verified" as const)
          : ("empty_verified" as const);
    const fence = resource.preserveFence ?? Math.max(1, intent.leaseFence);
    const issuedAt = resource.preserveIssuedAt;

    return {
      intentId: intent.id,
      hostKey: host.hostKey,
      target: handle,
      request: {
        workspaceProtocol: 1,
        command: {
          id: commandId,
          kind: "workspace.preserve",
          issuedAt,
        },
        owner: {
          kind: "workspaceOperation",
          hostKey: host.hostKey,
          workspaceHandle: handle,
          workspaceGeneration: generation,
          claimId: intent.id,
          fence,
        },
        payload: {
          generation,
          disposition,
          quiescenceId: intent.id,
        },
      },
    };
  }

  const receipt = resource.preservationReceipt;
  if (!receipt || !resource.releaseIssuedAt) return null;

  const issuedAt = resource.releaseIssuedAt;
  return {
    intentId: intent.id,
    hostKey: host.hostKey,
    target: handle,
    request: {
      workspaceProtocol: 1,
      command: {
        id: commandId,
        kind: "workspace.release",
        issuedAt,
      },
      owner: {
        kind: "workspaceOperation",
        hostKey: host.hostKey,
        workspaceHandle: handle,
        workspaceGeneration: generation,
        claimId: intent.id,
        fence: receipt.fence,
      },
      payload: {
        generation,
        dispositionId: receipt.dispositionId,
        quiescenceId: receipt.quiescenceId,
        disposition: receipt.disposition,
        proof: receipt.proof,
      },
    },
  };
}
