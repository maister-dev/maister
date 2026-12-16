import type { Logger } from "pino";

import { z } from "zod";

import {
  EXECUTION_HOST_CAPABILITY_LIMITS,
  EXECUTION_HOST_DATA_PLANE_VERSION,
  parseExecutionHostCapabilities,
  parseStructuredAskFileRunnersEnv,
  type ExecutionHostCapabilitiesWire,
} from "../../runtime/structured-ask-capability";

export { EXECUTION_HOST_CAPABILITY_LIMITS, EXECUTION_HOST_DATA_PLANE_VERSION };

// Single canonical schema delegated to runtime/structured-ask-capability.ts.
export const ExecutionHostCapabilitiesSchema: z.ZodType<ExecutionHostCapabilitiesWire> =
  z.unknown().transform((raw, ctx) => {
    const parsed = parseExecutionHostCapabilities(raw);

    if (!parsed.ok) {
      ctx.addIssue({
        code: "custom",
        message: `invalid execution-host capabilities: ${parsed.reason}`,
      });

      return z.NEVER;
    }

    return parsed.value;
  });

export type ExecutionHostCapabilities = ExecutionHostCapabilitiesWire;

export function executionHostCapabilities(opts?: {
  identity?: {
    hostKey?: string;
    bootId?: string;
    storeId?: string;
  };
  logger?: Pick<Logger, "warn">;
}): ExecutionHostCapabilities {
  const parsedEnv = parseStructuredAskFileRunnersEnv(
    process.env.MAISTER_STRUCTURED_ASK_FILE_RUNNERS,
  );
  let fileRunners: string[] | undefined;

  if (parsedEnv.ok) {
    fileRunners = parsedEnv.runners;
  } else {
    opts?.logger?.warn(
      { reason: parsedEnv.reason },
      "structured-ask-file-runners-env-invalid-fail-closed",
    );
  }

  return {
    dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
    ...(opts?.identity?.hostKey ? { hostKey: opts.identity.hostKey } : {}),
    ...(opts?.identity?.bootId ? { bootId: opts.identity.bootId } : {}),
    ...(opts?.identity?.storeId ? { storeId: opts.identity.storeId } : {}),
    eventStream: true,
    asyncPrompt: true,
    runtimeObjects: true,
    multiWindowUploadV2: true,
    workspaceFileRefV1: true,
    ...(fileRunners
      ? {
          structuredAskMediaVersion: 2 as const,
          structuredAskFileRunners: fileRunners,
        }
      : {}),
    limits: EXECUTION_HOST_CAPABILITY_LIMITS,
  };
}
