import "server-only";

import type { ExecutionHost } from "@/lib/db/schema";
import type { EnsureLocalHostOptions, RegistrationResult } from "./registrar";
import type { AdditionalExecutionEndpoint } from "./selected-endpoint";

import pino from "pino";

import {
  defaultTransport,
  pinnedExecutionHostTransport,
} from "./default-transport";
import { startRuntimeEventConsumer } from "./events/consumer";
import {
  ensureAdditionalExecutionHost,
  ensureLocalExecutionHost,
} from "./registrar";
import { configuredAdditionalExecutionEndpoints } from "./selected-endpoint";

import { getDb } from "@/lib/db/client";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "event-plane" });

function supportsRuntimeEventStream(
  host: Pick<ExecutionHost, "capabilities">,
): boolean {
  const capabilities = host.capabilities;

  if (!capabilities || typeof capabilities !== "object") return false;
  const dataPlane = (capabilities as Record<string, unknown>).dataPlane;

  return (
    Boolean(dataPlane) &&
    typeof dataPlane === "object" &&
    (dataPlane as Record<string, unknown>).eventStream === true
  );
}

function startRegisteredConsumer(
  result: RegistrationResult,
  plane: Omit<
    Parameters<typeof startRuntimeEventConsumer>[0],
    "executionHostId"
  >,
): void {
  if (result.status === "registered" && supportsRuntimeEventStream(result.host))
    startRuntimeEventConsumer({ ...plane, executionHostId: result.host.id });
}

export async function ensureAdditionalExecutionDataPlane(
  peer: AdditionalExecutionEndpoint,
  opts: EnsureLocalHostOptions,
): Promise<RegistrationResult> {
  const plane = {
    db: opts.db ?? getDb(),
    logger: opts.logger ?? defaultLog,
    transport: pinnedExecutionHostTransport(peer),
  };
  const result = await ensureAdditionalExecutionHost(peer, {
    ...opts,
    ...plane,
  });

  startRegisteredConsumer(result, plane);

  return result;
}

export async function ensurePrimaryExecutionDataPlane(
  opts: EnsureLocalHostOptions = {},
): Promise<RegistrationResult> {
  const plane = {
    db: opts.db ?? getDb(),
    logger: opts.logger ?? defaultLog,
    transport: opts.transport ?? defaultTransport(),
  };
  const result = await ensureLocalExecutionHost({ ...opts, ...plane });

  startRegisteredConsumer(result, plane);

  return result;
}

/** Boot and recovery activate ingestion on all configured endpoints. */
export async function ensureLocalExecutionDataPlane(
  opts: EnsureLocalHostOptions = {},
): Promise<RegistrationResult> {
  const peers = configuredAdditionalExecutionEndpoints();
  const [primary] = await Promise.all([
    ensurePrimaryExecutionDataPlane(opts),
    ...peers.map((peer) => ensureAdditionalExecutionDataPlane(peer, opts)),
  ]);

  return primary;
}
