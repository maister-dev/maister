import type { PendingPermissionRegistry } from "./pending-permissions";
import type { RegistryEntry, SessionRegistry } from "./registry";
import type { Logger } from "pino";

import { conversationSafeLogFields } from "./private-log-fields";
import { terminateSessionProcess } from "./execution-fence";
import { SupervisorError } from "./types";

// ADR-180 permission cap; ADR-183 a producer paused by outbox pressure past
// PRODUCER_PAUSE_MAX_MS.
export type CheckpointCause = "permission_cap" | "outbox_pressure";

/** The two registry operations a park needs — a harness holding several
 * registries behind one cap handler satisfies it without being one. */
export type CheckpointRegistry = Pick<
  SessionRegistry,
  "get" | "markIntentionalShutdown"
>;

export type CheckpointSessionInput = {
  entry: RegistryEntry;
  registry: CheckpointRegistry;
  // Injected, never imported: this module owns teardown, `pending-permissions`
  // owns deferred lifetime, and neither learns the other's internals.
  permissions: PendingPermissionRegistry;
  logger: Logger;
  killGraceMs: number;
  // Rides the emitted `session.exited` payload (ADR-180), and for
  // `outbox_pressure` names the park on the interrupted prompt's rejection
  // (`throwIfParkedByPressure`, ADR-183 D7).
  cause?: CheckpointCause;
};

export type CheckpointSessionResult = {
  alreadyCheckpointed: boolean;
  monotonicId: number;
  pendingPermissionCount: number;
};

/** Park a session and keep its ACP handle resumable.
 *
 * Shared verbatim by `POST /sessions/:id/checkpoint` and by the host's own
 * absolute permission cap (ADR-180). The route wraps it in the ADR-166 command
 * envelope; the cap has none. The two teardowns in `http-api.ts` for DELETE and
 * cancel are NOT folded in — they answer different questions with different
 * post-conditions.
 */
export async function checkpointSession(
  input: CheckpointSessionInput,
): Promise<CheckpointSessionResult> {
  const { entry, registry, permissions, killGraceMs, cause } = input;
  const sessionId = entry.record.sessionId;
  const log = input.logger.child({ name: "supervisor-checkpoint" });
  const startedAt = Date.now();
  const alreadyCheckpointed =
    entry.record.status === "exited" || entry.record.status === "crashed";
  const requestIds = alreadyCheckpointed
    ? []
    : permissions.requestIds(sessionId);

  log.info(
    conversationSafeLogFields(entry.record.purpose, {
      sessionId,
      pendingPermissionCount: requestIds.length,
      alreadyCheckpointed,
      cause,
    }),
    "checkpoint requested",
  );

  for (const requestId of requestIds) {
    permissions.cancel(sessionId, requestId, "checkpoint");
  }

  if (!alreadyCheckpointed)
    registry.markIntentionalShutdown(sessionId, "checkpoint", cause);

  const termination = await terminateSessionProcess(entry, killGraceMs, log);

  if (termination !== "confirmed")
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "Checkpoint could not confirm retirement of the owned session process group",
      {
        details: {
          reason: "session_process_owner_unconfirmed",
          runId: entry.record.runId,
          sessionId,
          stage: termination,
        },
      },
    );

  log.info(
    conversationSafeLogFields(entry.record.purpose, {
      sessionId,
      latencyMs: Date.now() - startedAt,
      pendingPermissionCount: requestIds.length,
      alreadyCheckpointed,
      cause,
    }),
    "checkpoint complete",
  );

  return {
    alreadyCheckpointed,
    monotonicId: entry.record.monotonicId,
    pendingPermissionCount: requestIds.length,
  };
}

/** Install the host's absolute-permission-cap teardown.
 *
 * ADR-180: the cap timer knows a `(sessionId, requestId)` and nothing else
 * — the registry that owns the child process is not in its scope. Both boot
 * paths (production `main.ts` and the in-process test harness) MUST call this;
 * a registration checklist nothing executes is an unverified claim, so the
 * wiring lives in one function rather than in two hand-copied closures.
 */
export function installPermissionCapTeardown(deps: {
  registry: CheckpointRegistry;
  permissions: PendingPermissionRegistry;
  logger: Logger;
  killGraceMs: number;
}): void {
  deps.permissions.setCapHandler((sessionId, requestId) => {
    const entry = deps.registry.get(sessionId);

    if (!entry) {
      deps.permissions.cancel(sessionId, requestId, "permission_cap");

      return;
    }

    void checkpointSession({
      entry,
      registry: deps.registry,
      permissions: deps.permissions,
      logger: deps.logger,
      killGraceMs: deps.killGraceMs,
      cause: "permission_cap",
    }).catch((err: unknown) => {
      // Host-internal: there is no caller to return this to, and the web
      // sweeper's own `client.checkpoint` is the retry.
      deps.logger.error(
        conversationSafeLogFields(entry.record.purpose, {
          sessionId,
          requestId,
          err: err instanceof Error ? err.message : String(err),
        }),
        "checkpoint-cap-escalated",
      );
    });
  });
}
