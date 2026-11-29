import "server-only";

import type { spaceReleaseTargets } from "@/lib/db/schema";
import type { Observation } from "../release-step-contract";

import pino from "pino";
import { z } from "zod";

import { MaisterError } from "@/lib/errors";

type Target = typeof spaceReleaseTargets.$inferSelect;
const log = pino({
  name: "spaces.release-observer",
  level: process.env.LOG_LEVEL ?? "info",
});
const registrationSchema = z.record(
  z.string(),
  z
    .object({
      endpoint: z.url(),
      principalId: z.string().uuid(),
      bearer: z.string().min(1).max(4096).optional(),
    })
    .strict(),
);
const installedStateSchema = z
  .object({
    deploymentScopeKey: z.string().min(1).max(256),
    installedRef: z.string().regex(/^(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/u),
    materialDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    observedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

function readRegistration(target: Target) {
  if (!process.env.MAISTER_SPACE_RELEASE_OBSERVERS) return null;
  let decoded: unknown;

  try {
    decoded = JSON.parse(process.env.MAISTER_SPACE_RELEASE_OBSERVERS);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new MaisterError("CONFIG", "Invalid release observer registry");
  }
  const parsed = registrationSchema.safeParse(decoded);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid release observer registry");
  const registration = parsed.data[target.deploymentScopeKey];

  if (
    !registration ||
    (target.observerPrincipalId &&
      target.observerPrincipalId !== registration.principalId)
  )
    return null;
  const endpoint = new URL(registration.endpoint);
  const loopback =
    ["127.0.0.1", "[::1]"].includes(endpoint.hostname) &&
    target.environmentTier === "dev";

  if (
    endpoint.protocol !== "https:" &&
    (endpoint.protocol !== "http:" || !loopback)
  )
    throw new MaisterError(
      "CONFIG",
      "Release observer must use a configured HTTPS endpoint",
    );
  if (endpoint.username || endpoint.password || endpoint.hash)
    throw new MaisterError("CONFIG", "Invalid configured release observer URL");

  return { ...registration, endpoint };
}

export function registeredSpaceReleaseObserver(target: Target): string | null {
  return readRegistration(target)?.principalId ?? null;
}

export async function readExternalReleaseState(
  target: Target,
): Promise<Observation | null> {
  const registration = readRegistration(target);

  if (!registration) return null;
  try {
    const response = await fetch(registration.endpoint, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: registration.bearer
        ? { Authorization: `Bearer ${registration.bearer}` }
        : {},
    });

    if (!response.ok) {
      log.warn(
        { targetId: target.id, status: response.status },
        "release observer readback refused",
      );

      return null;
    }
    const payload = await response.text();
    const value =
      payload.length <= 16_384
        ? installedStateSchema.safeParse(JSON.parse(payload))
        : null;

    if (
      !value?.success ||
      value.data.deploymentScopeKey !== target.deploymentScopeKey
    )
      return null;
    const observedAt = new Date(value.data.observedAt);
    const age = Date.now() - observedAt.getTime();

    if (age < -10_000 || age > 120_000) return null;

    return {
      sourceKind: "external_observer",
      observedAt,
      producer: registration.principalId,
      state: {
        ref: value.data.installedRef,
        digest: value.data.materialDigest,
        installId: null,
        attachmentId: null,
        effectiveGeneration: null,
      },
    };
  } catch (error) {
    log.warn(
      {
        targetId: target.id,
        errorType: error instanceof Error ? error.name : "Unknown",
      },
      "release observer unavailable",
    );

    return null;
  }
}
