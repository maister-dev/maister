import type {
  OperationalHostBaselineV3,
  OperationalHostBaselineV3Owner,
  OperationalIntegrityBaseline,
  OperationalRunIntegrityBaseline,
} from "@/lib/run-results/operational-types";
import type { WorkspaceIntegrityResult } from "../../../runtime/operational-workspace";

import { z } from "zod";

import { GIT_OBJECT_ID } from "../../../runtime/wait-head";

const digest64Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const shaSchema = z.string().regex(GIT_OBJECT_ID);
const nonEmptyIdSchema = z.string().min(1).max(128);
const workspaceHandleSchema = z.string().regex(/^ws_[0-9a-f]{32}$/u);

export const operationalHostBaselineV3OwnerSchema = z.strictObject({
  kind: z.literal("execution_host"),
  executionHostId: nonEmptyIdSchema,
  hostStoreId: nonEmptyIdSchema,
  scopeKind: z.enum(["project", "company"]),
  scopeId: nonEmptyIdSchema,
  resourceId: nonEmptyIdSchema,
  workspaceId: nonEmptyIdSchema,
  workspaceHandle: workspaceHandleSchema,
  workspaceGeneration: z.int().min(1).max(2_147_483_647),
});

export const operationalHostBaselineV3Schema = z
  .strictObject({
    version: z.literal(3),
    generation: z.int().min(0).max(999_999_999),
    resourceKind: z.enum(["worktree", "ephemeral_checkout", "plain_directory"]),
    capturedAt: z.iso.datetime(),
    head: shaSchema.nullable(),
    branch: z.string().min(1).max(256).nullable(),
    observationId: nonEmptyIdSchema,
    baselineDigest: digest64Schema,
    sourceDigest: digest64Schema,
    sourceEntryCount: z.int().min(0).max(999_999_999),
    materializationDigest: digest64Schema.nullable(),
    contextVectorDigest: digest64Schema.nullable(),
    owner: operationalHostBaselineV3OwnerSchema,
    gitIdentity: digest64Schema.nullable(),
    indexDigest: digest64Schema.nullable(),
    indexContentDigest: digest64Schema.nullable(),
    historyDigest: digest64Schema.nullable(),
    gitConfigDigest: digest64Schema.nullable(),
    worktreeConfigDigest: digest64Schema.nullable(),
    refs: z.record(z.string().min(1).max(256), shaSchema),
  })
  .refine((b) => {
    if (b.resourceKind === "plain_directory") {
      return (
        b.head === null &&
        b.branch === null &&
        b.gitIdentity === null &&
        b.indexDigest === null &&
        b.indexContentDigest === null &&
        b.historyDigest === null &&
        b.gitConfigDigest === null &&
        b.worktreeConfigDigest === null &&
        Object.keys(b.refs).length === 0
      );
    }
    return (
      b.head !== null &&
      b.gitIdentity !== null &&
      b.indexDigest !== null &&
      b.indexContentDigest !== null &&
      b.historyDigest !== null &&
      b.gitConfigDigest !== null
    );
  }, "V3 baseline git fields must match resourceKind");

export function isOperationalHostBaselineV3(
  baseline: OperationalRunIntegrityBaseline | null | undefined,
): baseline is OperationalHostBaselineV3 {
  return baseline?.version === 3;
}

export function isLocalOperationalBaseline(
  baseline: OperationalRunIntegrityBaseline | null | undefined,
): baseline is OperationalIntegrityBaseline {
  return baseline !== null && baseline !== undefined && baseline.version !== 3;
}

export function asLocalOperationalBaseline(
  baseline: OperationalRunIntegrityBaseline | null | undefined,
): OperationalIntegrityBaseline | null {
  return isLocalOperationalBaseline(baseline) ? baseline : null;
}

export function parseOperationalHostBaselineV3(
  value: unknown,
): OperationalHostBaselineV3 | null {
  const parsed = operationalHostBaselineV3Schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function readOperationalBaselineHead(
  baseline: OperationalRunIntegrityBaseline | null | undefined,
): string | null {
  return baseline?.head ?? null;
}

export function readOperationalBaselineBranch(
  baseline: OperationalRunIntegrityBaseline | null | undefined,
): string | null {
  return baseline?.branch ?? null;
}

export function readOperationalBaselineGeneration(
  baseline: OperationalRunIntegrityBaseline | null | undefined,
): number | null {
  return baseline ? baseline.generation : null;
}

export function readLocalOperationalBaselineCwd(
  baseline: OperationalRunIntegrityBaseline | null | undefined,
): string | undefined {
  return isLocalOperationalBaseline(baseline) ? baseline.owner?.cwd : undefined;
}

export function buildOperationalHostBaselineV3(args: {
  result: WorkspaceIntegrityResult;
  observationId: string;
  resourceKind: OperationalHostBaselineV3["resourceKind"];
  capturedAt: string;
  owner: OperationalHostBaselineV3Owner;
}): OperationalHostBaselineV3 {
  const { result, observationId, resourceKind, capturedAt, owner } = args;
  return operationalHostBaselineV3Schema.parse({
    version: 3,
    generation: result.generation,
    resourceKind,
    capturedAt,
    head: result.head,
    branch: result.branch,
    observationId,
    baselineDigest: result.baselineDigest,
    sourceDigest: result.sourceDigest,
    sourceEntryCount: result.sourceEntryCount,
    materializationDigest: result.materializationDigest ?? null,
    contextVectorDigest: result.contextVectorDigest ?? null,
    owner,
    gitIdentity: result.gitIdentity,
    indexDigest: result.indexDigest,
    indexContentDigest: result.indexContentDigest,
    historyDigest: result.historyDigest,
    gitConfigDigest: result.gitConfigDigest,
    worktreeConfigDigest: result.worktreeConfigDigest,
    refs: result.refs,
  });
}
