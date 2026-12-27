import "server-only";

import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { and, eq, isNull } from "drizzle-orm";

import { resolveFacadeLaunch } from "@/lib/agents/facade-launch";
import {
  executionAssignments,
  executionHostEnrollments,
  executionHostInstances,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { configuredSelectedExecutionEndpoint } from "@/lib/execution-host/selected-endpoint";
import { requiresIsolation } from "@/lib/execution-isolation/policy-helpers";

type AgentFacadeToolset =
  | "project-run"
  | "company"
  | "vault"
  | "flow-node"
  | "product-artifact"
  | "product-flow"
  | "scratch-ask"
  | "scratch-knowledge"
  | "scratch-private-knowledge"
  | undefined;

// MCP facade injection (ADR-089 D9): the agent's sanctioned write channel —
// triage/comments/relations over the ext API, authenticated by the per-launch
// ephemeral token. The token rides the literal `env` channel (never logged,
// never streamed, never in session/update). Returns null when the facade is
// not runnable in this deployment — the caller decides whether that is fatal.
export function agentFacadeMcpServer(
  tokenSecret: string,
  toolset: AgentFacadeToolset,
): AgentMcpServer | null {
  const launch = resolveFacadeLaunch();

  if (!launch) return null;

  return {
    ...agentFacadeDescriptor(
      tokenSecret,
      toolset,
      process.env.MAISTER_API_BASE_URL ?? "http://localhost:3000",
    ),
    ...launch,
  };
}

function agentFacadeDescriptor(
  tokenSecret: string,
  toolset: AgentFacadeToolset,
  webOrigin: string,
): AgentMcpServer {
  return {
    name: "maister",
    platformOrigin: "maister_facade",
    transport: "stdio",
    env: {
      MAISTER_API_BASE_URL: webOrigin,
      MAISTER_PROJECT_TOKEN: tokenSecret,
      ...(toolset === undefined ? {} : { MAISTER_MCP_TOOLSET: toolset }),
    },
  };
}

export async function agentFacadeMcpServerForRun(
  db: ExecutionDb,
  runId: string,
  tokenSecret: string,
  toolset: AgentFacadeToolset,
): Promise<AgentMcpServer | null> {
  const [owned] = await db
    .select({
      enrolledHost: executionHostEnrollments.hostId,
      origin: executionHostInstances.origin,
      assignedHost: executionAssignments.executionHostId,
      isolationCaptureVersion: runs.isolationCaptureVersion,
      isolationDecisions: runs.isolationDecisions,
    })
    .from(workspaces)
    .innerJoin(runs, eq(runs.id, workspaces.runId))
    .leftJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
        eq(executionAssignments.state, "active"),
      ),
    )
    .leftJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, workspaces.executionHostId),
    )
    .leftJoin(
      executionHostInstances,
      eq(
        executionHostInstances.instanceId,
        executionHostEnrollments.instanceId,
      ),
    )
    .where(
      and(
        eq(workspaces.runId, runId),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
      ),
    )
    .limit(1);

  if (owned?.enrolledHost) {
    if (owned.enrolledHost !== owned.assignedHost)
      throw new MaisterError(
        "PRECONDITION",
        "The façade requires the Run's current execution host owner",
        {
          details: { reason: "workspace_facade_owner_changed" },
        },
      );
    if (!owned.origin)
      throw new MaisterError(
        "CONFIG",
        "The workspace supervisor has no enrollment origin",
        {
          details: { reason: "workspace_facade_web_origin_missing" },
        },
      );

    return agentFacadeDescriptor(tokenSecret, toolset, owned.origin);
  }
  const requiresProtectedFacade = Boolean(
    owned &&
      owned.isolationCaptureVersion === 1 &&
      requiresIsolation(owned.isolationDecisions),
  );

  if (
    !owned ||
    (!configuredSelectedExecutionEndpoint() && !requiresProtectedFacade)
  )
    return agentFacadeMcpServer(tokenSecret, toolset);

  const origin = process.env.MAISTER_API_BASE_URL;

  if (!origin)
    throw new MaisterError(
      "CONFIG",
      "MAISTER_API_BASE_URL is required for an addressed MCP facade",
      {
        details: { reason: "workspace_facade_web_origin_missing" },
      },
    );

  return agentFacadeDescriptor(tokenSecret, toolset, origin);
}
