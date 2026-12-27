import type { FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type { HostState } from "../host-state";
import type { ModelCatalogCache } from "../model-catalog/cache";
import type { ModelSourceRegistry } from "../model-catalog/registry";
import type { OfflineIsolationDriver } from "../offline-session-launch";
import type { SupervisorRelease } from "../release-manifest";
import type { VerifiedIsolationSource } from "../workload-profile";
import type { OfflineWorkspaceCommandDriver } from "../workspace-workload-isolation";
import type { IntentionalReason, SessionRegistry } from "../registry";
import type { RuntimeEventSubscribers } from "../runtime-event-subscribers";
import type {
  DispatchStandRestart,
  ObserveStandOperation,
  ReadStandLogs,
  ReadStandReceipt,
  VerifyStandOperation,
} from "../stand-operations/contracts";
import type {
  CommandEnvelope,
  CommandKind,
  SessionEvent,
  SessionStatus,
} from "../types";
import type { WorkspaceSources } from "../workspace-source";

import { z } from "zod";

import { SESSION_COMMAND_KINDS } from "../types";

// ADR-166: the `payload` of every enveloped teardown-class command
// (checkpoint, cancel, delete, workspace release) is `{}`. Strict, so callers
// cannot smuggle body-controlled fields onto those surfaces (D11
// identifier-table rule).
export const EmptyPayloadSchema = z.object({}).strict();

export const InputBodySchema = z
  .object({
    kind: z.literal("permission"),
    action: z.enum(["select", "cancel"]),
    requestId: z.string().guid(),
    optionId: z.string().min(1).optional(),
    reason: z.string().min(1).max(256).optional(),
  })
  .refine((b) => (b.action === "select" ? Boolean(b.optionId) : true), {
    message: "optionId is required when action='select'",
    path: ["optionId"],
  });

export const DEFAULT_KILL_GRACE_MS = 5_000;
// ADR-224: diagnostics snapshot freshness (fresh) and stale-servable window.
export const DIAGNOSTICS_TTL_MS = 30_000;
export const DIAGNOSTICS_STALE_WHILE_REVALIDATE_MS = 300_000;
export const SUPERVISOR_STARTED_AT_MS = Date.now();
export const SUPERVISOR_VERSION = process.env.npm_package_version ?? "0.0.1";

// ADR-180: the terminal reasons that mean "parked with its deferreds
// cancelled, so the answer is still good". `fenced` is deliberately absent — a
// fenced session means a newer driver generation owns the run, and
// `assignment_fenced` is that case's existing arm. `intentional` is present
// because a graceful shutdown now also cancels rather than rejects, leaving
// exactly the same answerable-but-sessionless state; its reachability through
// this route is low (the supervisor is going down, so a connection error is
// likelier) but the PREDICATE is the contract, not the reachability.
export const INTENTIONALLY_PARKED: ReadonlySet<IntentionalReason> = new Set([
  "checkpoint",
  "intentional",
]);

export const SESSION_STATUSES: readonly SessionStatus[] = [
  "live",
  "exited",
  "crashed",
];

export type SpawnOverrides = {
  binary?: string;
  preArgs?: string[];
};

export type RegisterRoutesOptions = {
  app: FastifyInstance;
  registry: SessionRegistry;
  logger: Logger;
  runtimeRoot: string;
  softwareRelease?: string;
  verifiedIsolation?: VerifiedIsolationSource;
  offlineIsolation?: OfflineIsolationDriver;
  offlineWorkspaceCommand?: OfflineWorkspaceCommandDriver;
  installedRelease?: SupervisorRelease | null;
  workspaceSources?: WorkspaceSources;
  companyWorkspaceEnabled?: boolean;
  killGraceMs?: number;
  // ADR-182: the host's bound on one steer; tests shorten it.
  steerTimeoutMs?: number;
  // ADR-183: the producer pause bound; tests shorten it (a code constant,
  // never an operator setting).
  producerPauseMaxMs?: number;
  // ADR-224: diagnostics snapshot TTL / SWR overrides for tests (code
  // constants in production, never operator settings).
  diagnosticsCacheTtlMs?: number;
  diagnosticsStaleWhileRevalidateMs?: number;
  spawnOverrides?: SpawnOverrides;
  // ADR-076 model-catalog resolver. Injected so tests can stub the source set
  // and the cache; main.ts wires the real registry (with Phase-2 sources) and
  // the shared cache singleton.
  modelCatalog?: {
    registry: ModelSourceRegistry;
    cache?: ModelCatalogCache;
  };
  // ADR-166: the execution-host state store (identity, fences, receipts,
  // handles) and the realpath'd adoption roots — both derived once, in
  // main.ts (tests build their own).
  hostState: HostState;
  workspaceRoots: string[];
  // ADR-167 amendment 2026-09-25: the per-boot `/runtime-events` subscriber
  // registry. Injected only so a suite can read what a subscriber buffers.
  runtimeEventSubscribers?: RuntimeEventSubscribers;
  dispatchStandRestart?: DispatchStandRestart;
  readStandReceipt?: ReadStandReceipt;
  observeStandOperation?: ObserveStandOperation;
  readStandLogs?: ReadStandLogs;
  verifyStandOperation?: VerifyStandOperation;
};

export type SessionIdParams = { Params: { id: string } };
export type CommandIdParams = { Params: { commandId: string } };

export type ParsedCommand<T> = {
  envelope: CommandEnvelope;
  payload: T;
};

export type SessionCommandKind = (typeof SESSION_COMMAND_KINDS)[number];

export type SessionCommandEvent = Extract<
  SessionEvent,
  { type: "session.command" }
>;

const SESSION_COMMAND_KIND_SET: ReadonlySet<string> = new Set(
  SESSION_COMMAND_KINDS,
);

export function isSessionCommandKind(
  kind: CommandKind,
): kind is SessionCommandKind {
  return SESSION_COMMAND_KIND_SET.has(kind);
}
