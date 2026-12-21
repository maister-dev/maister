import { z } from "zod";

export type OperationalResourceKind =
  | "worktree"
  | "ephemeral_checkout"
  | "plain_directory"
  | "shared_repository";

export type OperationalIntegrityVerdict =
  | "clean"
  | "changed"
  | "indeterminate"
  | "unchecked";

export type OperationalIntegrityEntry = {
  path: string;
  type: "file" | "directory" | "symlink" | "absent";
  sha256: string;
  mode: number;
};

export type OperationalIntegrityRef = {
  ref: string;
  sha: string;
};

export type OperationalIntegrityBaselineCore = {
  version: 1 | 2 | 3;
  generation: number;
  resourceKind: OperationalResourceKind;
  capturedAt: string;
  head: string | null;
  branch: string | null;
  indexDigest: string | null;
  indexContentDigest: string | null;
  historyDigest: string | null;
  gitIdentity: string | null;
  gitConfigDigest?: string | null;
  worktreeConfigDigest?: string | null;
  refs: OperationalIntegrityRef[];
  source: OperationalIntegrityEntry[];
  platform: OperationalIntegrityEntry[];
};

export type OperationalIntegrityTree = Omit<
  OperationalIntegrityBaselineCore,
  "version" | "generation" | "resourceKind" | "capturedAt" | "platform"
>;

export type OperationalRefEvidence = {
  kind: "allocated" | "disposed";
  ref: string;
  sha: string;
};

export type OperationalProbeContext = Readonly<{
  runId?: string;
  assignmentId?: string;
  assignmentEpoch?: number;
  preparationId?: string;
  stage?: string;
}>;

export const workspaceIntegrityLimitSchema = z
  .object({
    reason: z.literal("operational_integrity_limit"),
    stage: z.enum([
      "baseline",
      "materialization",
      "dispatch",
      "final_verification",
      "cleanup",
      "evidence_capture",
    ]),
    resource: z.enum(["primary", "context"]),
    limitAxis: z.enum(["bytes", "entries", "time", "worktree_config_bytes"]),
    unit: z.enum(["B", "entries", "ms"]),
    observed: z.number().int().nonnegative(),
    maximum: z.number().int().positive(),
    observedEntries: z.number().int().nonnegative(),
    observedBytes: z.number().int().nonnegative(),
    elapsedMs: z.number().int().nonnegative(),
  })
  .refine(
    ({ limitAxis, unit }) =>
      unit ===
      (limitAxis === "time" ? "ms" : limitAxis === "entries" ? "entries" : "B"),
  );

export type WorkspaceIntegrityLimit = z.infer<
  typeof workspaceIntegrityLimitSchema
>;

export function parseWorkspaceIntegrityLimit(
  value: unknown,
): WorkspaceIntegrityLimit | undefined {
  const result = workspaceIntegrityLimitSchema.safeParse(value);

  return result.success ? result.data : undefined;
}

export function readWorkspaceIntegrityLimit(
  error: unknown,
): WorkspaceIntegrityLimit | undefined {
  if (!error || typeof error !== "object" || !("details" in error))
    return undefined;
  const details = error.details;
  if (!details || typeof details !== "object" || !("integrityLimit" in details))
    return undefined;
  return parseWorkspaceIntegrityLimit(details.integrityLimit);
}

export type OperationalIntegrityResult = {
  verdict: "clean" | "changed" | "indeterminate";
  reasonCodes: string[];
  changedPaths: string[];
  integrityLimit?: WorkspaceIntegrityLimit;
};

export type OperationalIntegrityScanMetrics = Readonly<{
  observedEntries: number;
  observedBytes: number;
  elapsedMs: number;
}>;
