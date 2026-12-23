import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { Logger } from "pino";
import type { AcpConnection } from "./acp-connection";
import type { CommandOutcome } from "./command-receipts";
import type { HostState } from "./host-state";
import type { ParsedCommand } from "./http-route-helpers";
import type { TurnWorkspaceViewStore } from "./prompt-confinement";
import type { RegistryEntry } from "./registry";
import type { WorkspaceFileRoots } from "./workspace-file-root";

import { steerOnConnection, type SteerAttempt } from "./acp-client";
import { throwIfFenced } from "./http-route-helpers";
import { pendingPermissions } from "./pending-permissions";
import { isWorkspaceFileBlock } from "./prompt-runtime-objects";
import { assertSessionIsolationEffect } from "./session-isolation-authority";
import {
  type CommandEnvelope,
  sessionSteeringSupported,
  type SteerAdapterOutcome,
  type SteerBody,
  SupervisorError,
} from "./types";

export function createSessionSteerExecutor(deps: {
  hostState: HostState;
  turnWorkspaceViews: TurnWorkspaceViewStore;
  steerTimeoutMs: number;
  logger: Logger;
  workspaceFileRootsForTurn: (
    entry: RegistryEntry,
    blocks: readonly unknown[] | undefined,
  ) => WorkspaceFileRoots | undefined;
  preparePromptContentBlocks: (input: {
    entry: RegistryEntry;
    sessionId: string;
    commandId: string;
    fence: CommandEnvelope["fence"];
    blocks: readonly unknown[] | undefined;
    route: "prompt" | "steer";
  }) => Promise<acp.ContentBlock[] | undefined>;
}) {
  const {
    hostState,
    turnWorkspaceViews,
    steerTimeoutMs,
    logger,
    workspaceFileRootsForTurn,
    preparePromptContentBlocks,
  } = deps;

  function steerRefusal(args: {
    sessionId: string;
    commandId: string;
    parentCommandId: string;
    reason: "steer_unsupported" | "steer_no_active_turn" | "steer_timeout";
    message: string;
    activePromptCommandId?: string | null;
    adapterOutcome?: SteerAdapterOutcome;
  }): SupervisorError {
    logger.warn(
      {
        sessionId: args.sessionId,
        commandId: args.commandId,
        parentCommandId: args.parentCommandId,
        reason: args.reason,
        adapterOutcome: args.adapterOutcome ?? null,
      },
      "steer-refused",
    );

    return new SupervisorError("CONFLICT", args.message, {
      details: {
        reason: args.reason,
        parentCommandId: args.parentCommandId,
        ...(args.activePromptCommandId !== undefined
          ? { activePromptCommandId: args.activePromptCommandId }
          : {}),
        ...(args.adapterOutcome ? { adapterOutcome: args.adapterOutcome } : {}),
      },
    });
  }

  function isPromptActive(entry: RegistryEntry, commandId: string): boolean {
    return (
      entry.record.activePromptCommandId === commandId ||
      (entry.record.activePromptCommandIds?.has(commandId) ?? false)
    );
  }

  function assertSteerable(
    entry: RegistryEntry,
    sessionId: string,
    commandId: string,
    parentCommandId: string,
  ): void {
    if (
      entry.record.status !== "live" ||
      entry.child.exitCode !== null ||
      entry.child.signalCode !== null ||
      !entry.connection ||
      !entry.acpSessionId
    ) {
      throw new SupervisorError("PRECONDITION", "session not live");
    }
    if (!sessionSteeringSupported(entry.record)) {
      throw steerRefusal({
        sessionId,
        commandId,
        parentCommandId,
        reason: "steer_unsupported",
        message: "the session's adapter did not advertise steering",
      });
    }
    if (
      entry.record.cancelRequested ||
      !isPromptActive(entry, parentCommandId)
    ) {
      throw steerRefusal({
        sessionId,
        commandId,
        parentCommandId,
        reason: "steer_no_active_turn",
        message: "the parent prompt is not the session's running turn",
        activePromptCommandId: entry.record.activePromptCommandId ?? null,
      });
    }
  }

  async function cancelUnownedTurn(args: {
    entry: RegistryEntry;
    sessionId: string;
    acpSessionId: string;
    commandId: string;
    parentCommandId: string;
  }): Promise<void> {
    logger.warn(
      {
        sessionId: args.sessionId,
        commandId: args.commandId,
        parentCommandId: args.parentCommandId,
      },
      "steer-started-unowned-turn",
    );
    try {
      await args.entry.connection?.cancel({ sessionId: args.acpSessionId });
    } catch (err) {
      logger.error(
        {
          sessionId: args.sessionId,
          commandId: args.commandId,
          err: err instanceof Error ? err.message : String(err),
        },
        "steer-unowned-turn-cancel-failed",
      );
    }
    for (const requestId of pendingPermissions.requestIds(args.sessionId)) {
      pendingPermissions.cancel(
        args.sessionId,
        requestId,
        "steer-unowned-turn",
      );
    }
  }

  return async function executeSteer(input: {
    entry: RegistryEntry;
    sessionId: string;
    parsed: ParsedCommand<SteerBody>;
  }): Promise<CommandOutcome> {
    const { entry, sessionId, parsed } = input;
    const commandId = parsed.envelope.command.id;
    const { parentCommandId } = parsed.payload;
    const startedAt = Date.now();

    assertSteerable(entry, sessionId, commandId, parentCommandId);
    const contentBlocks = (await preparePromptContentBlocks({
      entry,
      sessionId,
      commandId,
      fence: parsed.envelope.fence,
      blocks: parsed.payload.contentBlocks,
      route: "steer",
    })) as acp.ContentBlock[];

    let retainedByParent = false;
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = entry.record.steerInFlight;
    const barrier = previous
      ? Promise.all([previous, current]).then(() => undefined)
      : current;

    entry.record.steerInFlight = barrier;

    try {
      if (previous) await previous;
      throwIfFenced(entry, parsed.envelope);
      assertSessionIsolationEffect(
        hostState,
        entry,
        parsed.envelope.payload.isolationBinding,
      );
      assertSteerable(entry, sessionId, commandId, parentCommandId);
      workspaceFileRootsForTurn(entry, parsed.payload.contentBlocks);
      const connection = entry.connection as AcpConnection;
      const acpSessionId = entry.acpSessionId as string;

      const remainingMs = steerTimeoutMs - (Date.now() - startedAt);
      const attempt: SteerAttempt =
        remainingMs > 0
          ? await steerOnConnection(
              connection,
              {
                adapter: entry.record.adapter,
                acpSessionId,
                contentBlocks,
                timeoutMs: remainingMs,
              },
              logger,
            )
          : { kind: "timeout" };

      throwIfFenced(entry, parsed.envelope);
      if (
        (attempt.kind === "injected" ||
          (attempt.kind === "timeout" && remainingMs > 0)) &&
        isPromptActive(entry, parentCommandId) &&
        parsed.payload.contentBlocks.some(isWorkspaceFileBlock)
      ) {
        (entry.record.injectedSteerViewIds ??= new Map()).set(
          commandId,
          parentCommandId,
        );
        retainedByParent = true;
      }
      if (attempt.kind === "injected") {
        const latencyMs = Date.now() - startedAt;

        logger.info(
          {
            sessionId,
            commandId,
            parentCommandId,
            promptBytes: Buffer.byteLength(
              JSON.stringify(parsed.payload.contentBlocks),
            ),
            latencyMs,
          },
          "steer-injected",
        );

        return {
          status: 200,
          body: { outcome: "injected", parentCommandId, latencyMs },
        };
      }
      if (attempt.kind === "timeout") {
        logger.warn({ sessionId, commandId, parentCommandId }, "steer-timeout");
        throw steerRefusal({
          sessionId,
          commandId,
          parentCommandId,
          reason: "steer_timeout",
          message: `the steer was not answered within ${steerTimeoutMs} ms`,
        });
      }
      if (attempt.adapterOutcome === "startedNewTurn") {
        await cancelUnownedTurn({
          entry,
          sessionId,
          acpSessionId,
          commandId,
          parentCommandId,
        });
      }
      throw steerRefusal({
        sessionId,
        commandId,
        parentCommandId,
        reason: "steer_no_active_turn",
        message: `the adapter answered ${attempt.adapterOutcome} instead of injecting`,
        adapterOutcome: attempt.adapterOutcome,
      });
    } finally {
      release();
      if (entry.record.steerInFlight === barrier)
        delete entry.record.steerInFlight;
      if (!retainedByParent)
        await turnWorkspaceViews.releaseTurnViews(
          entry.record.runId,
          commandId,
        );
    }
  };
}
