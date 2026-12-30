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
  hash?: string | null;
  locator?: unknown;
}>): string {
  const locator =
    artifact.locator &&
    typeof artifact.locator === "object" &&
    !Array.isArray(artifact.locator)
      ? (artifact.locator as Record<string, unknown>)
      : null;
  const sha =
    typeof artifact.hash === "string" && artifact.hash.length > 0
      ? artifact.hash
      : typeof locator?.sha256 === "string" && locator.sha256.length > 0
        ? locator.sha256
        : null;

  return sha ? `${artifact.id}:${sha}` : artifact.id;
}

export type RequiredResultArtifactRef = Readonly<{
  artifactId: string;
  sha256: string | null;
}>;

/**
 * Extracts the exact set of retained Run artifact IDs (and optional pinned
 * SHA-256 digests) referenced by a frozen `agent_task` result's
 * `evidenceReferences` and `verification.observedChecks` (ADR-255 F05).
 */
export function extractRequiredResultArtifactRefs(
  value: unknown,
): RequiredResultArtifactRef[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const obj = value as Record<string, unknown>;
  const byId = new Map<string, string | null>();

  if (Array.isArray(obj.evidenceReferences)) {
    for (const entry of obj.evidenceReferences) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const ref = entry as Record<string, unknown>;

      if (ref.kind !== "artifact" || typeof ref.artifactId !== "string") {
        continue;
      }
      const artifactId = ref.artifactId.trim();

      if (!artifactId) continue;
      const sha =
        typeof ref.sha256 === "string" && ref.sha256.length > 0
          ? ref.sha256
          : null;
      const existing = byId.get(artifactId);

      if (existing === undefined || (existing === null && sha !== null)) {
        byId.set(artifactId, sha);
      }
    }
  }

  const verification =
    obj.verification &&
    typeof obj.verification === "object" &&
    !Array.isArray(obj.verification)
      ? (obj.verification as Record<string, unknown>)
      : null;

  if (verification && Array.isArray(verification.observedChecks)) {
    for (const entry of verification.observedChecks) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const check = entry as Record<string, unknown>;

      if (typeof check.verificationId !== "string") continue;
      const verificationId = check.verificationId.trim();

      if (!verificationId) continue;
      if (!byId.has(verificationId)) {
        byId.set(verificationId, null);
      }
    }
  }

  return [...byId.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([artifactId, sha256]) => ({ artifactId, sha256 }));
}

export type BoundResultArtifactSetCheck =
  | Readonly<{
      ok: true;
      required: boolean;
      token: string | null;
    }>
  | Readonly<{
      ok: false;
      reason:
        | "artifact_withdrawn_or_missing"
        | "artifact_hash_mismatch"
        | "report_artifact_withdrawn";
      artifactId: string;
    }>;

/**
 * Verifies the exact artifact evidence set required by a frozen non-code
 * result against the Run's current `artifact_instances` rows and derives its
 * canonical bound `artifactVersion` token (ADR-255 F05).
 */
export function computeBoundResultArtifactSetToken(
  requiredRefs: readonly RequiredResultArtifactRef[],
  artifacts: readonly Readonly<{
    id: string;
    kind: string;
    validity: string;
    hash?: string | null;
    locator?: unknown;
  }>[],
): BoundResultArtifactSetCheck {
  const byId = new Map(artifacts.map((row) => [row.id, row]));

  if (requiredRefs.length > 0) {
    const tokens: Array<[string, string]> = [];

    for (const ref of requiredRefs) {
      const row = byId.get(ref.artifactId);

      if (!row || row.validity !== "current") {
        return {
          ok: false,
          reason: "artifact_withdrawn_or_missing",
          artifactId: ref.artifactId,
        };
      }
      if (ref.sha256 !== null) {
        const locator =
          row.locator &&
          typeof row.locator === "object" &&
          !Array.isArray(row.locator)
            ? (row.locator as Record<string, unknown>)
            : null;
        const effectiveHash =
          typeof row.hash === "string" && row.hash.length > 0
            ? row.hash
            : typeof locator?.sha256 === "string" && locator.sha256.length > 0
              ? locator.sha256
              : null;

        if (effectiveHash !== ref.sha256) {
          return {
            ok: false,
            reason: "artifact_hash_mismatch",
            artifactId: ref.artifactId,
          };
        }
      }
      tokens.push([ref.artifactId, retainedArtifactVersionToken(row)]);
    }

    if (tokens.length === 1) {
      return { ok: true, required: true, token: tokens[0]![1] };
    }

    const digest = createHash("sha256")
      .update(JSON.stringify(tokens), "utf8")
      .digest("hex");

    return { ok: true, required: true, token: `set:${digest}` };
  }

  // No explicit artifact references in result JSON: bind to the Run's current
  // `report` artifact if any `report` artifacts exist on the Run; refuse if
  // report artifacts existed and were all withdrawn.
  const reportArtifacts = artifacts.filter((row) => row.kind === "report");

  if (reportArtifacts.length === 0) {
    return { ok: true, required: false, token: null };
  }

  const currentReports = reportArtifacts
    .filter((row) => row.validity === "current")
    .sort((left, right) => left.id.localeCompare(right.id));

  if (currentReports.length === 0) {
    return {
      ok: false,
      reason: "report_artifact_withdrawn",
      artifactId: reportArtifacts[0]!.id,
    };
  }

  if (currentReports.length === 1) {
    return {
      ok: true,
      required: true,
      token: retainedArtifactVersionToken(currentReports[0]!),
    };
  }

  const digest = createHash("sha256")
    .update(
      JSON.stringify(
        currentReports.map((row) => [row.id, retainedArtifactVersionToken(row)]),
      ),
      "utf8",
    )
    .digest("hex");

  return { ok: true, required: true, token: `set:${digest}` };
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
