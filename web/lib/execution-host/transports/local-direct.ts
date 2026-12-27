import { protectedFacadeOrigin } from "@/lib/execution-isolation/project-facade";
import {
  registerWorkspaceRetirementReceiptReader,
  type AdoptWorkspaceResult,
  type AdoptWorkspaceWire,
  type CommandReceipt,
  type CreateSessionPayload,
  type ExecutionHostTransport,
  type HostHealth,
  type InputPayload,
  type RuntimeObjectContent,
  type SteerPayload,
  type RuntimeObjectMetadata,
  type WorkspaceRecord,
} from "../contracts";
import type { SelectedExecutionEndpoint } from "../selected-endpoint";
import type { CommandEnvelope, CommandKind, WorkspaceKind } from "../types";

import pino, { type Logger } from "pino";
import { ZodError } from "zod";

import { normalizeCommandReceiptV2 } from "../receipt-primitives";
import {
  isPendingSessionInventory,
  SessionInventoryPending,
} from "../session-inventory";
import { asExecutionWorkspaceId } from "../types";
import {
  RuntimeEventWireEnvelopeSchema,
  RuntimeEventSpanSchema,
} from "../runtime-events";

import * as wire from "@/lib/supervisor-client";
import { isMaisterError, MaisterError } from "@/lib/errors";

// ADR-166 D10: the local-direct transport — the only importer of the
// enveloped `supervisor-client` wire. Pure adaptation: no DB, no ledger, no
// retry; classification (definitive vs unknown-outcome) is the wire's job and
// the deliverer's to act on. `MAISTER_SUPERVISOR_URL` is read by the wire at
// call time — transport configuration, never a domain concept.

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "local-direct" });

const MAX_LOGGED_ISSUE_PATH = 120;

/** Bounded, body-free fields naming why a span read was refused. */
function spanFailureFields(error: unknown): Record<string, unknown> {
  if (error instanceof ZodError) {
    const path = (error.issues[0]?.path ?? []).join(".");

    return {
      failure: "schema",
      issuePath: path.slice(0, MAX_LOGGED_ISSUE_PATH),
    };
  }
  if (isMaisterError(error)) {
    const details = error.details ?? {};

    return {
      failure: "wire",
      code: error.code,
      ...(typeof details.httpStatus === "number"
        ? { httpStatus: details.httpStatus }
        : {}),
      ...(typeof details.reason === "string" ? { reason: details.reason } : {}),
    };
  }

  return {
    failure: "unexpected",
    error: error instanceof Error ? error.name : typeof error,
  };
}

function toHostHealth(status: wire.PlatformStatus): HostHealth {
  if (status.kind !== "ready") return status;

  const health = status.health as typeof status.health & {
    host?: wire.ExecutionHostIdentity;
  };

  return {
    kind: "ready",
    identity: health.host ?? null,
    version: health.version,
    sessions: health.sessions,
    ...(health.stream === undefined ? {} : { stream: health.stream }),
  };
}

function toReceipt(receipt: wire.CommandReceiptWire): CommandReceipt {
  if ("receiptVersion" in receipt) return normalizeCommandReceiptV2(receipt);

  return {
    ...receipt,
    kind: receipt.kind as CommandKind,
    completedAt: receipt.completedAt ?? null,
  };
}

function toWorkspaceRecord(record: wire.WorkspaceRecordWire): WorkspaceRecord {
  return {
    ...record,
    executionWorkspaceId: asExecutionWorkspaceId(record.executionWorkspaceId),
    kind: record.kind as WorkspaceKind,
  };
}

function toRuntimeObjectMetadata(
  metadata: wire.RuntimeObjectWireMetadata,
): RuntimeObjectMetadata {
  return {
    ...metadata,
    kind: metadata.kind as RuntimeObjectMetadata["kind"],
    retentionClass:
      metadata.retentionClass as RuntimeObjectMetadata["retentionClass"],
    state: metadata.state as RuntimeObjectMetadata["state"],
  };
}

export function createLocalDirectTransport(
  options: Readonly<{
    lagAgeMs?: number;
    logger?: Logger;
    endpoint?: SelectedExecutionEndpoint;
  }> = {},
): ExecutionHostTransport {
  const log = options.logger ?? defaultLog;

  const call = <Args extends unknown[], Result>(
    request: (...args: Args) => Result,
    ...args: Args
  ): Result =>
    options.endpoint
      ? wire.withPinnedSupervisorEndpoint(options.endpoint, () =>
          request(...args),
        )
      : request(...args);

  // Async generators perform their HTTP requests when advanced.
  async function* stream<T>(events: AsyncIterable<T>): AsyncGenerator<T> {
    const iterator = events[Symbol.asyncIterator]();
    const close = iterator.return?.bind(iterator);

    try {
      for (;;) {
        const item = await call(() => iterator.next());

        if (item.done) return;
        yield item.value;
      }
    } finally {
      if (close) await call(close);
    }
  }

  const transport: ExecutionHostTransport = {
    prepareMcp(envelope, opts) {
      return call(wire.prepareMcpEnveloped, envelope, opts);
    },
    async health(opts) {
      return toHostHealth(
        await call(wire.checkSupervisorHealth, {
          ...opts,
          lagAgeMs: options.lagAgeMs,
        }),
      );
    },
    capabilities() {
      return call(wire.getExecutionHostCapabilities);
    },
    diagnostics(opts) {
      return call(wire.checkSupervisorDiagnostics, opts);
    },
    // ADR-179: the caller may pass any number of names; the ROUTE takes at most
    // `ENV_REFS_MAX_PER_CALL`. De-duplicate first (so duplicates never consume
    // the budget), chunk, then merge back in REQUEST order — the route answers
    // in request order per chunk, but a caller must not depend on chunk
    // boundaries.
    async checkEnvRefs(names, opts) {
      const distinct = [...new Set(names)];
      const presence = new Map<string, boolean>();

      for (let i = 0; i < distinct.length; i += wire.ENV_REFS_MAX_PER_CALL) {
        const chunk = distinct.slice(i, i + wire.ENV_REFS_MAX_PER_CALL);

        for (const ref of await call(
          wire.checkSupervisorEnvRefs,
          chunk,
          opts,
        )) {
          presence.set(ref.name, ref.present);
        }
      }

      return distinct.map((name) => ({
        name,
        present: presence.get(name) ?? false,
      }));
    },
    platformStatus(opts) {
      return call(wire.checkSupervisorHealth, {
        ...opts,
        lagAgeMs: options.lagAgeMs,
        includeStream: true,
      });
    },
    resolveModelSuggestions(draft, opts) {
      return call(wire.resolveModelSuggestions, draft, opts);
    },
    probeMcp(req) {
      return call(wire.probeMcpViaSupervisor, req);
    },
    listSessions() {
      return call(wire.listSessions);
    },
    listSessionsForRun(runId) {
      return call(wire.listSessionsForRun, runId);
    },
    streamSession(sessionId, opts) {
      return stream(wire.streamSession(sessionId, opts));
    },
    async *streamRuntimeEvents(opts) {
      const health = toHostHealth(
        await call(wire.checkSupervisorHealth, { lagAgeMs: options.lagAgeMs }),
      );

      if (health.kind !== "ready" || !health.identity) {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "execution host identity is unavailable for runtime event streaming",
        );
      }
      for await (const raw of stream(wire.streamRuntimeEvents(opts))) {
        const parsed = RuntimeEventWireEnvelopeSchema.safeParse(raw);

        if (!parsed.success) {
          throw new MaisterError(
            "ACP_PROTOCOL",
            "execution host emitted an invalid runtime event envelope",
          );
        }
        if (parsed.data.hostKey !== health.identity.hostKey) {
          throw new MaisterError(
            "CONFLICT",
            "execution host event identity differs from its health identity",
            { details: { reason: "host_identity_mismatch" } },
          );
        }
        yield parsed.data;
      }
    },
    acknowledgeRuntimeEvents(input) {
      return call(wire.acknowledgeRuntimeEvents, input);
    },
    // A span read is an optimisation over the canonical feed, so every wire,
    // status, shape or identity failure is an unavailable page, never a throw.
    // The cause is logged: `request_failed` alone cannot tell a transient blip
    // from an older host or schema drift that will never read.
    async readRuntimeEventSpan(input) {
      const failed = (fields: Record<string, unknown>) => {
        log.warn(
          {
            streamId: input.streamId,
            after: input.after,
            through: input.through,
            ...fields,
          },
          "runtime-event-span-read-failed",
        );

        return { state: "unavailable", reason: "request_failed" } as const;
      };

      try {
        const health = toHostHealth(
          await call(wire.checkSupervisorHealth, {
            lagAgeMs: options.lagAgeMs,
          }),
        );

        if (health.kind !== "ready" || !health.identity)
          return failed({ failure: "health", health: health.kind });
        const hostKey = health.identity.hostKey;
        const body = RuntimeEventSpanSchema.parse(
          await call(wire.readRuntimeEventSpan, input),
        );

        if (
          body.streamId !== input.streamId ||
          body.after !== input.after ||
          body.through !== input.through ||
          body.events.some((event) => event.hostKey !== hostKey)
        )
          return failed({ failure: "identity" });
        if (body.state === "unavailable")
          return { state: "unavailable", reason: body.reason };

        return {
          state: body.state,
          nextAfter: body.nextAfter,
          events: body.events,
        };
      } catch (error) {
        return failed(spanFailureFields(error));
      }
    },
    async getCommandReceipt(commandId) {
      const receipt = await call(wire.getCommandReceipt, commandId);

      return receipt ? toReceipt(receipt) : null;
    },
    stopWorkspacePreparation(...args) {
      return call(wire.stopWorkspacePreparation, ...args);
    },
    sendWorkspacePreparation(...args) {
      return call(wire.sendWorkspacePreparation, ...args);
    },
    sendWorkspaceMaterialization(...args) {
      return call(wire.sendWorkspaceMaterialization, ...args);
    },
    sendWorkspaceWorkload(...args) {
      return call(wire.sendWorkspaceWorkload, ...args);
    },
    sendWorkspaceGitCommand(...args) {
      return call(wire.sendWorkspaceGitCommand, ...args);
    },
    sendRetainedWorkspaceCommand(...args) {
      return call(wire.sendRetainedWorkspaceCommand, ...args);
    },
    sendWorkspaceIntegrityCommand(...args) {
      return call(wire.sendWorkspaceIntegrityCommand, ...args);
    },
    getWorkspacePublicationTarget(...args) {
      return call(wire.getWorkspacePublicationTarget, ...args);
    },
    getWorkspacePullRequest(...args) {
      return call(wire.getWorkspacePullRequest, ...args);
    },
    cancelWorkspaceWorkload(...args) {
      return call(wire.cancelWorkspaceWorkload, ...args);
    },
    getWorkspaceCommandReceipt(...args) {
      return call(wire.getWorkspaceCommandReceipt, ...args);
    },
    getWorkspaceStatus(...args) {
      return call(wire.getWorkspaceStatus, ...args);
    },
    getWorkspaceChangeSummary(...args) {
      return call(wire.getWorkspaceChangeSummary, ...args);
    },
    getWorkspaceDiff(...args) {
      return call(wire.getWorkspaceDiff, ...args);
    },
    getWorkspaceRepositoryFiles(...args) {
      return call(wire.getWorkspaceRepositoryFiles, ...args);
    },
    getWorkspaceChangePreview(...args) {
      return call(wire.getWorkspaceChangePreview, ...args);
    },
    getWorkspaceFileMedia(handle, query, signal, representation) {
      return representation === "object"
        ? call(wire.getWorkspaceFileObject, handle, query, signal)
        : call(wire.getWorkspaceFileMedia, handle, query, signal);
    },
    captureWorkspaceAttachment(...args) {
      return call(wire.captureWorkspaceAttachment, ...args);
    },
    verifyWorkspaceOutputs(...args) {
      return call(wire.verifyWorkspaceOutputs, ...args);
    },
    getWorkspaceReviewFingerprint(...args) {
      return call(wire.getWorkspaceReviewFingerprint, ...args);
    },
    getWorkspaceLog(...args) {
      return call(wire.getWorkspaceLog, ...args);
    },
    observeWorkspaceRevision(...args) {
      return call(wire.observeWorkspaceRevision, ...args);
    },
    resolveWorkspaceRevision(...args) {
      return call(wire.resolveWorkspaceRevision, ...args);
    },
    listWorkspaceSourceRefs(...args) {
      return call(wire.listWorkspaceSourceRefs, ...args);
    },
    retireCommand(commandId, request, options) {
      return options?.family === "workspace"
        ? call(wire.retireWorkspaceCommand, commandId, request)
        : call(wire.retireCommand, commandId, request);
    },
    async getWorkspace(executionWorkspaceId) {
      const record = await call(wire.getWorkspace, executionWorkspaceId);

      return record ? toWorkspaceRecord(record) : null;
    },
    async getRuntimeObject(objectId) {
      const metadata = await call(wire.getRuntimeObject, objectId);

      return metadata ? toRuntimeObjectMetadata(metadata) : null;
    },
    async writeSharedMedia(input, signal) {
      return call(wire.writeSharedMedia, input, signal);
    },
    async getRuntimeObjectContent(
      objectId,
      opts,
    ): Promise<RuntimeObjectContent> {
      return call(wire.getRuntimeObjectContent, objectId, opts);
    },
    async openRuntimeObjectContent(objectId, opts) {
      return call(wire.openRuntimeObjectContent, objectId, opts);
    },
    async reserveRuntimeObject(envelope, opts) {
      return toRuntimeObjectMetadata(
        await call(wire.reserveRuntimeObject, envelope, opts),
      );
    },
    async uploadRuntimeObject(input) {
      const bytes =
        input.bytes ??
        (input.readWindow
          ? await input.readWindow(0, input.envelope.payload.sizeBytes)
          : undefined);

      if (!bytes) {
        throw new MaisterError(
          "PRECONDITION",
          "Direct upload requires bytes or a readable window source",
          { details: { reason: "runtime_object_integrity_mismatch" } },
        );
      }

      return toRuntimeObjectMetadata(
        await call(wire.uploadRuntimeObject, { ...input, bytes }),
      );
    },
    deleteRuntimeObject(objectId, envelope, opts) {
      return call(wire.deleteRuntimeObject, objectId, envelope, opts);
    },
    dispatchStandRestart(envelope, opts) {
      return call(wire.dispatchStandRestart, envelope, opts);
    },
    readStandReceipt(input) {
      return call(wire.readStandReceipt, input);
    },
    observeStandOperation(input) {
      return call(wire.observeStandOperation, input);
    },
    verifyStandOperation(input) {
      return call(wire.verifyStandOperation, input);
    },
    readStandLogs(input) {
      return call(wire.readStandLogs, input);
    },
    async adoptWorkspace(
      envelope: CommandEnvelope<AdoptWorkspaceWire>,
      opts,
    ): Promise<AdoptWorkspaceResult> {
      const result = await call(wire.adoptWorkspace, envelope, opts);

      return {
        executionWorkspaceId: asExecutionWorkspaceId(
          result.executionWorkspaceId,
        ),
        kind: result.kind as WorkspaceKind,
        replayed: result.replayed,
      };
    },
    releaseWorkspace(executionWorkspaceId, envelope, opts) {
      return call(wire.releaseWorkspace, executionWorkspaceId, envelope, opts);
    },
    observeWaitWorkspaceHead(executionWorkspaceId, envelope, opts) {
      return call(
        wire.observeWaitWorkspaceHead,
        executionWorkspaceId,
        envelope,
        opts,
      );
    },
    workspacePublication(executionWorkspaceId, envelope, opts) {
      return call(
        wire.workspacePublication,
        executionWorkspaceId,
        envelope,
        opts,
      );
    },
    async createSession(envelope: CommandEnvelope<CreateSessionPayload>, opts) {
      try {
        await call(wire.listSessionsForRun, envelope.fence.runId);
      } catch (error) {
        if (isPendingSessionInventory(error))
          throw new SessionInventoryPending(envelope.fence.runId, error);
        throw error;
      }

      const { beforePost, ...wireOptions } = opts ?? {};

      await beforePost?.();
      return call(wire.createSessionEnveloped, envelope, {
        ...wireOptions,
        ...(envelope.payload.isolationIntent?.policy.mcpIds.length
          ? { protectedWebOrigin: protectedFacadeOrigin() }
          : {}),
      });
    },
    startPrompt(sessionId, envelope, opts) {
      return call(wire.startPromptEnveloped, sessionId, envelope, opts);
    },
    deliverInput(sessionId, envelope: CommandEnvelope<InputPayload>, opts) {
      return call(wire.deliverInputEnveloped, sessionId, envelope, opts);
    },
    steer(sessionId, envelope: CommandEnvelope<SteerPayload>, opts) {
      return call(wire.steerEnveloped, sessionId, envelope, opts);
    },
    cancelPrompt(sessionId, envelope, opts) {
      return call(wire.cancelPromptEnveloped, sessionId, envelope, opts);
    },
    checkpointSession(sessionId, envelope, opts) {
      return call(wire.checkpointSessionEnveloped, sessionId, envelope, opts);
    },
    deleteSession(sessionId, envelope, opts) {
      return call(wire.deleteSessionEnveloped, sessionId, envelope, opts);
    },
  };

  registerWorkspaceRetirementReceiptReader(transport, (commandId) =>
    call(wire.getWorkspaceCommandRetirementReceipt, commandId),
  );

  return transport;
}
