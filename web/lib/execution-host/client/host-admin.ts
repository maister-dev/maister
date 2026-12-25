import type { ProjectOperationRelay } from "../../../../runtime/execution-host-project-operation";
import type { ExecutionHostReadResult } from "../../../../runtime/execution-host-reads";
import type { Db } from "../db";
import type { ExecutionHostTransport } from "../contracts";
import type { HostAdminClient } from "./types";

import { eq } from "drizzle-orm";

import { commandSignals } from "../signals";
import { streamCanonicalSessionEvents } from "../events/session-stream";
import { MaisterError } from "@/lib/errors";
import { runs } from "@/lib/db/schema";

export function createHostAdminClient(args: {
  dbOf: () => Db;
  transportOf: () => ExecutionHostTransport;
  runId?: string;
}): HostAdminClient {
  const { dbOf, transportOf, runId } = args;

  return {
    health(opts) {
      return transportOf().health(opts);
    },
    diagnostics(opts) {
      return transportOf().diagnostics(opts);
    },
    checkEnvRefs(names, opts) {
      return transportOf().checkEnvRefs(names, opts);
    },
    platformStatus(opts) {
      return transportOf().platformStatus(opts);
    },
    resolveModelSuggestions(draft, opts) {
      return transportOf().resolveModelSuggestions(draft, opts);
    },
    probeMcp(req) {
      return transportOf().probeMcp(req);
    },
    listSessions() {
      return transportOf().listSessions();
    },
    listSessionsForRun(targetRunId) {
      return transportOf().listSessionsForRun(targetRunId);
    },
    async *streamSession(sessionId, opts) {
      if (runId) {
        const modeRows = await dbOf()
          .select({ executionDataPlaneMode: runs.executionDataPlaneMode })
          .from(runs)
          .where(eq(runs.id, runId))
          .limit(1);

        if (!modeRows[0]) {
          throw new MaisterError(
            "PRECONDITION",
            `run ${runId} is missing while streaming an execution session`,
            { details: { reason: "run_missing", runId } },
          );
        }
        yield* streamCanonicalSessionEvents({
          db: dbOf(),
          runId,
          hostSessionId: sessionId,
          lastEventId: opts?.lastEventId,
          signal: opts?.signal,
        });

        return;
      }
      for await (const event of transportOf().streamSession(sessionId, opts)) {
        commandSignals.publishLegacy(event);
        yield event;
      }
    },
    getCommandReceipt(commandId) {
      return transportOf().getCommandReceipt(commandId);
    },
    retireCommand(commandId, request) {
      return transportOf().retireCommand(commandId, request);
    },
    getWorkspace(executionWorkspaceId) {
      return transportOf().getWorkspace(executionWorkspaceId);
    },
  };
}

/** Send a durable reference. The delivering replica loads and authorizes the private payload. */
export async function dispatchProjectOperation(
  transport: ExecutionHostTransport,
  request: ProjectOperationRelay,
): Promise<ExecutionHostReadResult> {
  const method = request.operation;

  if (
    method === "inspectRegistrationSource" &&
    transport.inspectRegistrationSource
  )
    return transport.inspectRegistrationSource({
      ...request,
      operation: method,
    });
  if (method === "disposeProjectCheckout" && transport.disposeProjectCheckout)
    return transport.disposeProjectCheckout({ ...request, operation: method });
  if (method === "runProjectSetup" && transport.runProjectSetup)
    return transport.runProjectSetup({ ...request, operation: method });
  if (method === "probeProjectMcp" && transport.probeProjectMcp)
    return transport.probeProjectMcp({ ...request, operation: method });
  if (method === "persistProjectConfig" && transport.persistProjectConfig)
    return transport.persistProjectConfig({ ...request, operation: method });
  if (method === "pushProjectConfig" && transport.pushProjectConfig)
    return transport.pushProjectConfig({ ...request, operation: method });
  if (method === "manageProjectRemotes" && transport.manageProjectRemotes)
    return transport.manageProjectRemotes({ ...request, operation: method });
  if (
    method === "getProjectOperationReceipt" &&
    transport.getProjectOperationReceipt
  )
    return transport.getProjectOperationReceipt({
      ...request,
      operation: method,
    });
  if (method === "settleProjectOperation" && transport.settleProjectOperation)
    return transport.settleProjectOperation({ ...request, operation: method });
  if (method === "retireProjectOperation" && transport.retireProjectOperation)
    return transport.retireProjectOperation({ ...request, operation: method });
  if (method === "transferProjectWindow" && transport.transferProjectWindow)
    return transport.transferProjectWindow({ ...request, operation: method });
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Project delivery is unavailable on the original host",
    { details: { reason: "project_binding_required" } },
  );
}
