import { createHash } from "node:crypto";

import { z } from "zod";

export function canonicalizeJson(value: unknown): unknown {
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
export function computeRetainedResultDigest(
  input: Readonly<{
    runId: string;
    revision: number;
    schemaSha256: string;
    value: unknown;
  }>,
): string {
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

export function retainedArtifactVersionToken(
  artifact: Readonly<{
    id: string;
    hash?: string | null;
    locator?: unknown;
  }>,
): string | null {
  const locator =
    artifact.locator &&
    typeof artifact.locator === "object" &&
    !Array.isArray(artifact.locator)
      ? (artifact.locator as Record<string, unknown>)
      : null;
  const sha = artifact.hash ?? locator?.sha256;

  if (typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha)) return null;
  if (locator?.sha256 != null && locator.sha256 !== sha) return null;

  return `${artifact.id}:${sha}`;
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
  const refs = [...requiredRefs];

  if (refs.length === 0) {
    // Implicit reports must meet the same version requirement as explicit
    // references, including each member of a multi-artifact set.
    const reports = artifacts.filter((row) => row.kind === "report");

    if (!reports.length) return { ok: true, required: false, token: null };
    for (const row of reports) {
      if (row.validity === "current")
        refs.push({ artifactId: row.id, sha256: null });
    }
    if (!refs.length) {
      return {
        ok: false,
        reason: "report_artifact_withdrawn",
        artifactId: reports[0]!.id,
      };
    }
  }

  const tokens: Array<[string, string]> = [];

  for (const { artifactId, sha256 } of refs) {
    const row = byId.get(artifactId);

    if (!row || row.validity !== "current") {
      return { ok: false, reason: "artifact_withdrawn_or_missing", artifactId };
    }
    const token = retainedArtifactVersionToken(row);

    if (!token || (sha256 !== null && token !== `${artifactId}:${sha256}`)) {
      return { ok: false, reason: "artifact_hash_mismatch", artifactId };
    }
    tokens.push([artifactId, token]);
  }

  if (tokens.length === 1) {
    return { ok: true, required: true, token: tokens[0]![1] };
  }

  tokens.sort(([left], [right]) => left.localeCompare(right));
  const digest = createHash("sha256")
    .update(JSON.stringify(tokens), "utf8")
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
