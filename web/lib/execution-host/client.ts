import type { ExecutionAssignment, ExecutionHost } from "@/lib/db/schema";
import type { ExecutionHostTransport } from "./contracts";
import type {
  BindRunOptions,
  BoundClient,
  ExecutionHosts,
  ExecutionHostsDeps,
  HostAdminClient,
} from "./client/types";

import pino from "pino";

import {
  getActiveAssignment,
  getAssignmentById,
  getLatestAssignment,
} from "./assignment-queries";
import { ensureAssignment } from "./placement";
import { hostForAssignment } from "./resolver";
import { defaultTransport, transportForExecutionHost } from "./default-transport";
import { asExecutionWorkspaceId } from "./types";
import { createBoundClientContext } from "./client/context";
import { createBoundWorkspaceMethods } from "./client/bound-workspace";
import { createBoundSessionMethods } from "./client/bound-sessions";
import { createBoundRuntimeObjectMethods } from "./client/bound-runtime-objects";
import { createHostAdminClient, dispatchProjectOperation } from "./client/host-admin";
import { MaisterError } from "@/lib/errors";
import { getDb } from "@/lib/db/client";

export type {
  BindRunOptions,
  BoundClient,
  CreateSessionOptions,
  ExecutionBinding,
  ExecutionHosts,
  ExecutionHostsDeps,
  HostAdminClient,
  PreparedInput,
  PreparedSteer,
  ReserveRuntimeObjectOptions,
  RuntimeObjectDeleteOptions,
  UploadRuntimeObjectOptions,
} from "./client/types";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "client" });

export function createExecutionHosts(
  deps: ExecutionHostsDeps = {},
): ExecutionHosts {
  const resolveDefaultHostTransport = (): ExecutionHostTransport =>
    deps.transport ?? defaultTransport();
  const logger = deps.logger ?? defaultLog;
  const dbOf = () => deps.db ?? getDb();

  function bind(
    assignment: ExecutionAssignment,
    host: ExecutionHost,
  ): BoundClient {
    const hostTransport = transportForExecutionHost(
      host,
      resolveDefaultHostTransport(),
    );
    const clientRef: { current?: BoundClient } = {};
    const ctx = createBoundClientContext({
      db: dbOf(),
      assignment,
      host,
      hostTransport,
      logger,
      deps,
      getClient: () => {
        if (!clientRef.current)
          throw new Error("BoundClient accessed before initialization");

        return clientRef.current;
      },
    });
    const client: BoundClient = {
      get assignment() {
        return ctx.getCurrent();
      },
      host,
      ...createBoundWorkspaceMethods(ctx),
      ...createBoundSessionMethods(ctx),
      ...createBoundRuntimeObjectMethods(ctx),
    };

    clientRef.current = client;

    return client;
  }

  const adminForRun = (
    runId?: string,
    explicitTransport?: ExecutionHostTransport,
  ): HostAdminClient =>
    createHostAdminClient({
      dbOf,
      runId,
      transportOf: () => explicitTransport ?? resolveDefaultHostTransport(),
    });
  const admin = adminForRun();
  const bindHost = async (assignment: ExecutionAssignment) =>
    bind(
      assignment,
      await hostForAssignment(dbOf(), assignment, {
        logger,
        transport: resolveDefaultHostTransport(),
      }),
    );

  async function forAssignment(
    assignmentOrId: ExecutionAssignment | { id: string },
  ): Promise<BoundClient> {
    const assignment =
      "runId" in assignmentOrId
        ? assignmentOrId
        : await getAssignmentById(dbOf(), assignmentOrId.id);

    if (!assignment)
      throw new MaisterError(
        "PRECONDITION",
        `execution assignment ${assignmentOrId.id} not found`,
        {
          details: {
            reason: "assignment_missing",
            assignmentId: assignmentOrId.id,
          },
        },
      );

    return bindHost(assignment);
  }

  async function forRun(
    runId: string,
    opts?: BindRunOptions,
  ): Promise<BoundClient> {
    const db = dbOf();
    const assignment =
      (await getActiveAssignment(db, runId)) ??
      (opts?.teardown ? await getLatestAssignment(db, runId) : null) ??
      (await ensureAssignment(db, runId, opts?.reason ?? "legacy_backfill", {
        logger,
        transport: resolveDefaultHostTransport(),
      }));

    return bindHost(assignment);
  }

  return {
    get transport() {
      return resolveDefaultHostTransport();
    },
    forAssignment,
    forRun,
    async executionFor(runId, opts) {
      const client = opts?.assignmentId
        ? await forAssignment({ id: opts.assignmentId })
        : await forRun(runId, opts);

      return {
        client,
        admin: adminForRun(
          runId,
          transportForExecutionHost(client.host, resolveDefaultHostTransport()),
        ),
      };
    },
    async inventoryForRun(runId) {
      const previous = await getLatestAssignment(dbOf(), runId);

      return previous
        ? (await forAssignment(previous)).sessionsForRun()
        : admin.listSessionsForRun(runId);
    },
    local: () => admin,
  };
}

declare global {
  var __maisterExecutionHosts: ExecutionHosts | undefined;
}

// HMR-safe process singleton over the local-direct transport.
export const executionHosts: ExecutionHosts =
  globalThis.__maisterExecutionHosts ?? createExecutionHosts();

globalThis.__maisterExecutionHosts = executionHosts;

export { asExecutionWorkspaceId, dispatchProjectOperation };
