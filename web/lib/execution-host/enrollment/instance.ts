import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { parseConfiguredAuthOrigin } from "@/lib/auth/safe-redirect";
import { executionHostInstances } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function configuredOrigin(): string {
  const origin = parseConfiguredAuthOrigin();

  if (!origin || !origin.startsWith("https://") || new URL(origin).port) {
    throw new MaisterError(
      "CONFIG",
      "Set AUTH_URL to the public HTTPS origin on port 443 before enrolling execution hosts",
      { details: { reason: "instance_origin_invalid" } },
    );
  }

  return origin;
}

export async function ensureExecutionHostInstance(
  tx: Transaction,
  origin: string,
): Promise<void> {
  await tx
    .insert(executionHostInstances)
    .values({ id: "singleton", instanceId: randomUUID(), origin })
    .onConflictDoNothing({ target: executionHostInstances.id });
}

export function assertEnrollmentInstanceOrigin(
  instance: { origin: string } | undefined,
  origin: string,
): asserts instance is { origin: string } {
  if (instance?.origin !== origin) {
    throw new MaisterError(
      "CONFIG",
      "AUTH_URL differs from the execution host enrollment origin",
      { details: { reason: "instance_origin_invalid" } },
    );
  }
}
