import "server-only";

import type { HostAdminClient } from "@/lib/execution-host";
import type {
  McpReadinessContext,
  McpReadinessInput,
} from "@/lib/mcp/readiness";

import type { EnvironmentProbe } from "../../../runtime/project-runner-probe";
import { readPresence } from "../../../runtime/project-runner-probe";
import pino from "pino";

import { getDb } from "@/lib/db/client";

import { MaisterError } from "@/lib/errors";
import { executionHosts } from "@/lib/execution-host/client";
import { transportForSelectedHostId } from "@/lib/execution-host/default-transport";
import { projectMcpPlacement } from "@/lib/execution-host/project-mcp-placement";
import {
  currentRunnerProbe,
  requireRunnerProbe,
} from "@/lib/execution-host/project-runner-probes";
import { referencedEnvNames } from "@/lib/mcp/value-grammar";

// ADR-179 (D18): the ONE place the two host READS behind MCP readiness happen.
// Shared by all three write-time cache sites — the platform routes, the project
// MCP service, and package attach/upgrade ingestion — so a host failure degrades
// the same way everywhere.
//
// These are READS, not side effects: they are issued BEFORE the transaction, any
// failure yields `Unknown` plus one WARN naming the host cause, and the write
// commits anyway. There is no idempotency marker because there is nothing to
// make idempotent.

const log = pino({
  name: "mcp-readiness-host",
  level: process.env.LOG_LEVEL ?? "info",
});

function causeOf(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    return String((err as { code: unknown }).code);
  }

  return err instanceof Error ? err.name : "unknown";
}

/** Probe settings against the host the project would select for a new Run. */
export async function mcpAdminForProject(
  projectId: string,
): Promise<Pick<HostAdminClient, "diagnostics" | "checkEnvRefs" | "probeMcp">> {
  const db = getDb();
  const selection = await db.transaction((tx) =>
    projectMcpPlacement(tx, projectId),
  );
  if (!selection) return executionHosts.local();
  const { hostId, runnerId } = selection;
  const transport = await transportForSelectedHostId(db, hostId);
  if (!runnerId) return transport;
  return {
    diagnostics: (opts) => transport.diagnostics(opts),
    async probeMcp() {
      throw new MaisterError(
        "PRECONDITION",
        "An outbound MCP probe requires a scoped project claim",
      );
    },
    async checkEnvRefs(names) {
      if (!names.length) return [];
      if (!transport.probeProjectEnvRefs)
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Environment observation unsupported",
        );
      const distinct = [...new Set(names)];
      const presentByName = new Map<string, boolean>();
      const MAX_PER_PROBE = 128;
      for (let i = 0; i < distinct.length; i += MAX_PER_PROBE) {
        const chunk = distinct.slice(i, i + MAX_PER_PROBE);
        const request = await db.transaction(async (tx) => {
          const { scope } = await currentRunnerProbe(
            tx,
            hostId,
            projectId,
            runnerId,
          );
          const probe: EnvironmentProbe = {
            operation: "probeProjectEnvRefs",
            arguments: [projectId, { ...scope, envRefNames: chunk }],
          };
          await requireRunnerProbe(tx, hostId, probe);
          return probe;
        });
        const result = await transport.probeProjectEnvRefs(request);
        await db.transaction((tx) => requireRunnerProbe(tx, hostId, request));
        if (result.status !== 200)
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "Environment observation unavailable",
          );
        try {
          const observed = readPresence(request, result.body);
          for (const entry of observed) {
            presentByName.set(entry.name, entry.present);
          }
        } catch (error) {
          throw new MaisterError(
            "ACP_PROTOCOL",
            "The execution host returned an invalid environment observation",
            { cause: error },
          );
        }
      }
      return distinct.map((name) => ({
        name,
        present: presentByName.get(name) ?? false,
      }));
    },
  };
}

// `rows` is every row whose readiness this write recomputes — one chunked
// `checkEnvRefs` over the UNION of their referenced names, not one call per row.
export async function loadMcpReadinessContext(
  rows: readonly Pick<
    McpReadinessInput,
    "env" | "headers" | "bearerTokenEnv"
  >[],
  logContext: Record<string, unknown> = {},
  projectId?: string,
): Promise<McpReadinessContext> {
  const names = [...new Set(rows.flatMap((row) => referencedEnvNames(row)))];
  const admin = await (
    projectId
      ? mcpAdminForProject(projectId)
      : Promise.resolve(executionHosts.local())
  ).catch((error: unknown) => {
    log.warn(
      { ...logContext, cause: causeOf(error) },
      "mcp-readiness-host-unavailable",
    );

    return null;
  });

  if (!admin) return { presence: null, adapters: null };
  const adapters = await admin.diagnostics().catch((err: unknown) => {
    log.warn(
      { ...logContext, cause: causeOf(err) },
      "mcp-readiness-host-unavailable",
    );

    return null;
  });

  log.debug(
    { ...logContext, referencedNames: names.length },
    "mcp-readiness-env-refs",
  );

  if (names.length === 0) return { presence: [], adapters };

  const presence = await admin.checkEnvRefs(names).catch((err: unknown) => {
    log.warn(
      { ...logContext, cause: causeOf(err) },
      "mcp-readiness-host-unavailable",
    );

    return null;
  });

  return { presence, adapters };
}
