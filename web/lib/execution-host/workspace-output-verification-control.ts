import "server-only";

import type { Db, ExecutionDbTransaction } from "./db";
import type {
  WorkspaceOutputVerificationControl,
  WorkspaceOutputVerificationRelay,
} from "../../../runtime/execution-host-control";
import type {
  WorkspaceOutputVerificationEntry,
  WorkspaceOutputVerificationFileRequest,
  WorkspaceOutputVerificationMode,
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../runtime/workspace-output-verification";
import type { NodeDef } from "@/lib/config.schema";
import type {
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
  OutputDeficiencyCode,
  OutputRepairDeficiencyInput,
  OutputRepairVerifiedArtifact,
} from "@/lib/flows/graph/output-repair";
import type { RepairPreservedOutput } from "@/lib/flows/graph/repair-feedback";

import { createHash } from "node:crypto";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { normalizeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";
import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";
import {
  readWorkspaceOutputVerificationRequest,
  workspaceOutputVerificationRequestDigest,
} from "../../../runtime/workspace-output-verification";
import {
  executionAssignments,
  executionHosts,
  flowRevisions,
  nodeAttempts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertFlowDriverClaim } from "@/lib/flows/graph/driver-claim";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";

import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { requireAppliedProjectBinding } from "./project-binding-authority";

const log = pino({
  name: "workspace-output-verification",
  level: process.env.LOG_LEVEL ?? "info",
});

export interface DeclaredAiWorkspaceFile {
  id: string;
  path: string;
  kind: string;
  allowEmpty: boolean;
  requiredSections?: string[];
  visibility?: "internal" | "shared";
  retention?: "run" | "ephemeral";
  requiredFor?: ("review" | "merge")[];
  current?: boolean;
}

export function declaredAiWorkspaceFiles(
  node: NodeDef,
): DeclaredAiWorkspaceFile[] {
  const isAi =
    node.type === "ai_coding" ||
    node.type === "judge" ||
    node.type === "orchestrator";
  if (!isAi) return [];
  const out: DeclaredAiWorkspaceFile[] = [];
  for (const item of node.output?.produces ?? []) {
    if (item.visual_evidence !== undefined || typeof item.path !== "string") {
      continue;
    }
    const normalized = normalizeWorkspaceRelativeFilePath(item.path);
    if (!normalized) continue;
    out.push({
      id: item.id,
      path: normalized,
      kind: item.kind,
      allowEmpty: item.allow_empty ?? true,
      ...(item.required_sections && item.required_sections.length > 0
        ? { requiredSections: [...item.required_sections] }
        : {}),
      visibility: item.visibility,
      retention: item.retention,
      requiredFor: item.requiredFor,
      current: item.current,
    });
  }
  return out;
}

/** Deterministic RFC-4122-shaped UUIDv5 for output verification receipts. */
export function outputVerificationCommandId(input: {
  nodeAttemptId: string;
  mode: WorkspaceOutputVerificationMode;
  promptOrdinal: number;
}): string {
  const key =
    input.mode === "baseline"
      ? `output-verify:${input.nodeAttemptId}:baseline`
      : `output-verify:${input.nodeAttemptId}:ordinal:${input.promptOrdinal}`;
  const hash = createHash("sha256")
    .update("maister.output-verification.command.v1\0")
    .update(key)
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function latestVerifiedArtifactsMap(
  repair: NodeAttemptOutputRepair | null | undefined,
  extra?: readonly OutputRepairVerifiedArtifact[],
): Map<string, OutputRepairVerifiedArtifact> {
  const map = new Map<string, OutputRepairVerifiedArtifact>();
  if (extra !== undefined) {
    for (const art of extra) map.set(art.id, art);
    return map;
  }
  const rounds = repair?.rounds ?? [];
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const list = rounds[i].verifiedArtifacts;
    if (list !== undefined) {
      for (const art of list) map.set(art.id, art);
      break;
    }
  }
  return map;
}

export function buildVerificationFileRequests(input: {
  declared: readonly DeclaredAiWorkspaceFile[];
  mode: WorkspaceOutputVerificationMode;
  baseline: NodeAttemptOutputRepairSnapshot["workspaceFileBaseline"];
  priorCandidates: ReadonlyMap<string, OutputRepairVerifiedArtifact>;
}): WorkspaceOutputVerificationFileRequest[] {
  return input.declared.map((file) => {
    const baseEntry =
      input.baseline?.[file.id] ?? input.baseline?.[file.path] ?? undefined;
    const prior =
      input.mode === "verify" ? input.priorCandidates.get(file.id) : undefined;
    return {
      id: file.id,
      path: file.path,
      allowEmpty: file.allowEmpty,
      ...(file.requiredSections
        ? { requiredSections: file.requiredSections }
        : {}),
      ...(input.mode === "verify"
        ? { baselineSha256: baseEntry?.present ? baseEntry.sha256 : null }
        : {}),
      ...(prior
        ? { priorCandidate: { objectId: prior.objectId, sha256: prior.sha256 } }
        : {}),
    };
  });
}

function staleVerification(reason = "stale_witness", message?: string): never {
  throw new MaisterError(
    "CONFLICT",
    message ??
      "Output verification no longer matches an active running attempt and assignment",
    { details: { reason } },
  );
}

export async function resolveHostStoreId(
  db: Pick<Db, "select">,
  host: { id: string; kind: string; capabilities: unknown },
): Promise<string | null> {
  if (host.kind === "outbound") {
    const lease = await readActiveDeliveryLease(db, host.id);
    if (lease?.storeId) return lease.storeId;
  }
  const caps = (host.capabilities ?? {}) as Record<string, unknown>;
  const evidence = parseCapabilityEvidenceEnvelope(caps.capabilityEvidence);
  return evidence?.storeId ?? null;
}

function loadNodeFromPinnedManifest(
  rawManifest: unknown,
  nodeId: string,
): NodeDef | null {
  const manifest = parseExecutableStoredFlowManifest(rawManifest, {
    code: "CONFIG",
    surface: "output-verification-control",
    manifestLabel: "pinned Flow revision",
  });
  return manifest.nodes.find((n) => n.id === nodeId) ?? null;
}

/**
 * Only `commandId` crosses Web replicas on `W`/`H` relays. Rehydrate the full
 * verification request strictly from Postgres and the pinned `flow_revisions`
 * manifest at dispatch time.
 */
export async function workspaceOutputVerificationControl(
  db: Db,
  hostId: string,
  request: WorkspaceOutputVerificationRelay,
): Promise<WorkspaceOutputVerificationControl> {
  return db.transaction((tx) => rehydrateVerification(tx, hostId, request));
}

async function rehydrateVerification(
  tx: ExecutionDbTransaction,
  hostId: string,
  request: WorkspaceOutputVerificationRelay,
): Promise<WorkspaceOutputVerificationControl> {
  const [commandId] = request.arguments;
  const [row] = await tx
    .select({
      attemptId: nodeAttempts.id,
      nodeId: nodeAttempts.nodeId,
      outputRepair: nodeAttempts.outputRepair,
      snapshot: nodeAttempts.outputRepairSnapshot,
      runId: runs.id,
      projectId: runs.projectId,
      flowRevisionId: runs.flowRevisionId,
      driverToken: runs.flowDriverToken,
      companyCancellationIntent: runs.companyCancellationIntent,
      assignmentId: executionAssignments.id,
      assignmentEpoch: executionAssignments.epoch,
      assignmentState: executionAssignments.state,
      stoppedAt: executionAssignments.addressedStopRequestedAt,
      handle: workspaces.executionWorkspaceId,
      generation: workspaces.workspaceGeneration,
      hostKind: executionHosts.kind,
      hostCapabilities: executionHosts.capabilities,
      manifest: flowRevisions.manifest,
    })
    .from(nodeAttempts)
    .innerJoin(runs, eq(runs.id, nodeAttempts.runId))
    .innerJoin(
      workspaces,
      and(eq(workspaces.runId, runs.id), eq(workspaces.projectId, runs.projectId)),
    )
    .innerJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
        eq(executionAssignments.executionHostId, hostId),
        eq(
          executionAssignments.executionWorkspaceId,
          workspaces.executionWorkspaceId,
        ),
      ),
    )
    .innerJoin(executionHosts, eq(executionHosts.id, hostId))
    .innerJoin(flowRevisions, eq(flowRevisions.id, runs.flowRevisionId))
    .where(
      and(
        eq(nodeAttempts.status, "Running"),
        sql`${nodeAttempts.outputRepairSnapshot}->'pendingVerification'->>'commandId' = ${commandId}`,
        eq(workspaces.ownershipKind, "host_owned"),
        eq(workspaces.executionHostId, hostId),
        isNull(workspaces.removedAt),
      ),
    )
    .limit(1);

  if (
    !row?.handle ||
    !row.generation ||
    !row.projectId ||
    row.assignmentState !== "active" ||
    row.stoppedAt !== null ||
    row.companyCancellationIntent !== null
  ) {
    staleVerification();
  }

  const pending = row.snapshot?.pendingVerification;
  if (!pending || pending.commandId !== commandId) staleVerification();

  if (row.driverToken) {
    await assertFlowDriverClaim(tx, {
      scope: "assignment",
      runId: row.runId,
      assignmentId: row.assignmentId,
      assignmentEpoch: row.assignmentEpoch,
      token: row.driverToken,
    });
  } else {
    staleVerification("stale_driver_claim");
  }

  if (row.hostKind === "outbound") {
    await requireAppliedProjectBinding(tx, hostId, row.projectId);
  }

  const storeId = await resolveHostStoreId(tx, {
    id: hostId,
    kind: row.hostKind,
    capabilities: row.hostCapabilities,
  });
  if (!storeId) {
    staleVerification("stale_workspace_claim", "Execution host store identity is missing");
  }

  const pinnedNode = loadNodeFromPinnedManifest(row.manifest, row.nodeId);
  if (!pinnedNode) staleVerification("invalid_request");
  const declared = declaredAiWorkspaceFiles(pinnedNode);
  if (declared.length === 0) staleVerification("invalid_request");

  const priorCandidates = latestVerifiedArtifactsMap(row.outputRepair);
  const files = buildVerificationFileRequests({
    declared,
    mode: pending.mode,
    baseline: row.snapshot?.workspaceFileBaseline,
    priorCandidates,
  });

  const candidate: WorkspaceOutputVerificationRequest = {
    commandId,
    runId: row.runId,
    assignmentId: row.assignmentId,
    assignmentEpoch: row.assignmentEpoch,
    storeId,
    payload: {
      mode: pending.mode,
      workspaceGeneration: row.generation,
      nodeAttemptId: row.attemptId,
      promptOrdinal: pending.promptOrdinal,
      files,
    },
  };
  const validated = readWorkspaceOutputVerificationRequest(candidate);
  if (!validated) staleVerification("invalid_request");

  const digest = workspaceOutputVerificationRequestDigest(row.handle, validated);
  if (digest !== pending.requestDigest) {
    staleVerification(
      "command_digest_mismatch",
      "Pending output verification digest does not match pinned revision",
    );
  }

  return {
    operation: "verifyWorkspaceOutputs",
    arguments: [row.handle, validated],
  };
}

function mapEntryStatusToDeficiencyCode(
  entry: WorkspaceOutputVerificationEntry,
  hadPriorCandidate: boolean,
): OutputDeficiencyCode | null {
  switch (entry.status) {
    case "baseline":
    case "sealed":
      return null;
    case "missing":
      return hadPriorCandidate ? "file_disappeared" : "file_missing";
    case "empty_file":
      return "file_empty";
    case "missing_sections":
      return "file_missing_sections";
    case "invalid_encoding":
      return "file_invalid_encoding";
    case "stale_unchanged":
      return "file_stale_unchanged";
    case "too_large":
      return "file_too_large";
    case "symlink_or_escape":
      return "file_symlink_or_escape";
    case "hardlink_anomaly":
      return "file_hardlink_anomaly";
    case "not_regular_file":
      return "file_not_regular";
    case "changed_during_read":
      return "file_changed_during_read";
    case "workspace_root_unverified":
      return "workspace_root_unverified";
    case "unreadable":
      return "file_unreadable";
    case "storage_unavailable":
      return "evidence_storage_unavailable";
  }
}

export interface ReconciledArtifactCandidates {
  verifiedArtifacts: OutputRepairVerifiedArtifact[];
  deficiencies: OutputRepairDeficiencyInput[];
  preservedOutputs: RepairPreservedOutput[];
}

/**
 * Reconcile authoritative `verifyWorkspaceOutputs` entries against prior staged
 * candidates. Every declared file is re-checked each round: deleted candidates
 * become `file_disappeared`, replaced files receive their new seal, and
 * reverted files become `file_stale_unchanged`.
 */
export function reconcileArtifactCandidates(input: {
  declared: readonly DeclaredAiWorkspaceFile[];
  response: WorkspaceOutputVerificationResponse;
  priorCandidates: ReadonlyMap<string, OutputRepairVerifiedArtifact>;
  round: number;
  runId?: string;
  nodeAttemptId?: string;
}): ReconciledArtifactCandidates {
  const byId = new Map(input.response.entries.map((e) => [e.id, e]));
  const verifiedArtifacts: OutputRepairVerifiedArtifact[] = [];
  const deficiencies: OutputRepairDeficiencyInput[] = [];
  const preservedOutputs: RepairPreservedOutput[] = [];

  for (const file of input.declared) {
    const entry = byId.get(file.id);
    const prior = input.priorCandidates.get(file.id);

    if (!entry) {
      deficiencies.push({
        code: "evidence_storage_unavailable",
        artifactId: file.id,
        logicalPath: file.path,
        summary: `Verification omitted declared artifact ${file.id} (${file.path})`,
        errorCode: "EXECUTOR_UNAVAILABLE",
      });
      continue;
    }

    if (
      entry.status === "sealed" &&
      entry.objectId &&
      entry.sha256 &&
      entry.sizeBytes !== undefined &&
      entry.mimeType
    ) {
      const transition = !prior
        ? "new"
        : entry.reusedCandidate || prior.sha256 === entry.sha256
          ? "unchanged_candidate"
          : "replaced";
      log.debug(
        {
          runId: input.runId,
          nodeAttemptId: input.nodeAttemptId,
          artifactId: file.id,
          objectId: entry.objectId,
          sizeBytes: entry.sizeBytes,
          transition,
        },
        "output_repair.artifact_transition",
      );
      verifiedArtifacts.push({
        id: file.id,
        path: file.path,
        objectId: entry.objectId,
        sha256: entry.sha256,
        sizeBytes: entry.sizeBytes,
        mimeType: entry.mimeType,
        verifiedAtRound: input.round,
        ...(entry.reusedCandidate ? { reusedCandidate: true } : {}),
      });
      preservedOutputs.push({
        kind: "file",
        id: file.id,
        path: file.path,
      });
      continue;
    }

    const code = mapEntryStatusToDeficiencyCode(entry, prior !== undefined);
    if (prior && entry.status === "missing") {
      log.debug(
        {
          runId: input.runId,
          nodeAttemptId: input.nodeAttemptId,
          artifactId: file.id,
          transition: "disappeared",
        },
        "output_repair.artifact_transition",
      );
    }
    if (code) {
      const summary =
        code === "file_missing"
          ? `Required output file ${file.path} is missing`
          : code === "file_disappeared"
            ? `Previously valid output file ${file.path} was removed during repair`
            : code === "file_empty"
              ? `Output file ${file.path} is empty (allow_empty is false)`
              : code === "file_stale_unchanged"
                ? `Output file ${file.path} is unchanged from before this attempt`
                : code === "file_missing_sections"
                  ? `Output file ${file.path} is missing required section(s): ${(entry.missingSections ?? []).join(", ")}`
                  : code === "file_invalid_encoding"
                    ? `Output file ${file.path} is not valid UTF-8 text`
                    : code === "file_too_large"
                      ? `Output file ${file.path} exceeds the maximum allowed byte size`
                      : `Output file ${file.path} failed host verification (${entry.status})`;
      deficiencies.push({
        code,
        artifactId: file.id,
        logicalPath: file.path,
        summary,
        ...(entry.missingSections && entry.missingSections.length > 0
          ? { missingSections: entry.missingSections }
          : {}),
      });
    }
  }

  return { verifiedArtifacts, deficiencies, preservedOutputs };
}
