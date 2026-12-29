import { createHash } from "node:crypto";

import { z } from "zod";

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};

    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const next = (value as Record<string, unknown>)[key];

      if (next !== undefined) {
        out[key] = canonicalizeJson(next);
      }
    }

    return out;
  }

  return value;
}

/**
 * Deterministic SHA-256 digest of a retained `run_results` row bound to its
 * exact Run, revision, pinned schema digest, and canonical JSON payload.
 * Shared across review read models and exact-revision non-code human acceptance
 * (ADR-255 P7/DAD-09 & EDGE-DAD-03).
 */
export function computeRetainedResultDigest(input: Readonly<{
  runId: string;
  revision: number;
  schemaSha256: string;
  value: unknown;
}>): string {
  const payload = JSON.stringify(
    canonicalizeJson({
      runId: input.runId,
      revision: input.revision,
      schemaSha256: input.schemaSha256,
      value: input.value,
    }),
  );

  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function retainedArtifactVersionToken(artifact: Readonly<{
  id: string;
  locator?: unknown;
}>): string {
  const locator =
    artifact.locator &&
    typeof artifact.locator === "object" &&
    !Array.isArray(artifact.locator)
      ? (artifact.locator as Record<string, unknown>)
      : null;
  const sha =
    typeof locator?.sha256 === "string" && locator.sha256.length > 0
      ? locator.sha256
      : null;

  return sha ? `${artifact.id}:${sha}` : artifact.id;
}

export const nonCodeResultAcceptanceSchema = z
  .object({
    runId: z.string().min(1).max(128),
    targetRevision: z.number().int().nonnegative(),
    resultRevision: z.number().int().positive(),
    resultSha256: z.string().regex(/^[a-f0-9]{64}$/),
    artifactVersion: z.string().min(1).max(512).nullable().optional(),
  })
  .strict();

export type NonCodeResultAcceptance = z.infer<
  typeof nonCodeResultAcceptanceSchema
>;
