import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { WorkspaceInputFile } from "@/lib/execution-host/workspace-inputs";
import type { CapabilityBundleContent } from "@/lib/execution-host/capability-profile";
import type {
  ExecutionAssignment,
  Run,
  RunSession,
  ScratchAttachment,
  ScratchPlanMode,
  ScratchReasoningEffort,
  ScratchRun,
  ScratchWorkMode,
} from "@/lib/db/schema";

import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { prepareAddressedCapabilityProfile } from "@/lib/capabilities/materialize";
import {
  executionAssignments,
  runMessages,
  runSessions,
  runs,
  scratchRuns,
  scratchAttachments,
  scratchCapabilityProfiles,
  scratchTurnInputBytes,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { livePreviewCaptureSchema } from "@/lib/product-workspace/live-preview-capture";
import { encodeWorkspaceInputCapture } from "@/lib/execution-host/workspace-input-capture";
import { captureScratchBundles } from "@/lib/scratch-runs/package-skills";
import {
  computeScratchTurnManifestDigest,
  type CanonicalTurnInputItem,
} from "@/lib/scratch-runs/canonical-input";
import { verifyScratchLaunchManifest } from "@/lib/scratch-runs/launch-manifest";
import { scratchAttachmentInputSchema } from "@/lib/scratch-runs/types";
import { decoratePromptForPlanMode } from "@/lib/scratch-runs/launch";

type AddressedCapabilityInput = Parameters<
  typeof prepareAddressedCapabilityProfile
>[0];
type AddressedCapabilityResult = ReturnType<
  typeof prepareAddressedCapabilityProfile
>;
type AddressedMcpServers = AddressedCapabilityResult["mcpServers"];
type AddressedClaudePermissions =
  AddressedCapabilityResult["claudePermissions"];

export const SCRATCH_PRE_CREATE_DEADLINE_MS = 15 * 60_000;
export const SCRATCH_PRE_CREATE_LEASE_MS = 2 * 60_000;
export const SCRATCH_MAX_PRE_CREATE_INTENT_BYTES = 4 * 1024 * 1024;

export type SupportedMcpDescriptor = Readonly<{
  capabilityRefId: string;
  source: string;
}>;

const workModeSchema = z.enum(["auto", "plan_first", "manual_approval"]);
const reasoningEffortSchema = z.enum(["low", "high", "extra", "ultra"]);
const planModeSchema = z.enum(["off", "plan-first"]);
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u);

const capabilityBundleContentSchema = z.strictObject({
  profile: z.string(),
  instructions: z.string(),
});

const supportedMcpDescriptorSchema = z.strictObject({
  capabilityRefId: z.string().min(1),
  source: z.string().min(1),
});

const mcpServerRecordSchema = z
  .object({
    name: z.string().min(1),
  })
  .passthrough();

const claudePermissionsSchema = z.strictObject({
  allow: z.array(z.string()).optional(),
  deny: z.array(z.string()).optional(),
});

// Local launches have no addressed workspace capture. Pin the already
// materialized setup and the exact branch turn, including earlier copy work.
const localLaunchSchema = z.strictObject({
  workspaceDigest: sha256HexSchema,
  sourceDigest: sha256HexSchema,
  skillsPrompt: z.string(),
  turnSeq: z.number().int().positive(),
  branchContext: z
    .strictObject({
      prompt: z.string(),
      messagesWithAttachments: z.array(
        z.strictObject({
          childMessageId: z.string().min(1),
          attachments: z.array(scratchAttachmentInputSchema),
          uploadedFiles: z.array(
            z.strictObject({
              fileName: z.string(),
              mimeType: z.string(),
              byteSize: z.number().int().nonnegative(),
              path: z.string().min(1),
              sha256: sha256HexSchema,
              sourceProvenance: livePreviewCaptureSchema.optional(),
            }),
          ),
        }),
      ),
    })
    .nullable(),
});

export type LocalScratchLaunch = z.infer<typeof localLaunchSchema>;

const scratchPreCreateIntentSchema = z.strictObject({
  version: z.literal(1),
  local: localLaunchSchema.optional(),
  runId: z.string().min(1),
  projectId: z.string().min(1),
  createdByUserId: z.string().min(1),
  hasInitialPrompt: z.boolean(),
  messageId: z.string().min(1).nullable(),
  rawPrompt: z.string(),
  prompt: z.string(),
  policy: z.strictObject({
    workMode: workModeSchema,
    reasoningEffort: reasoningEffortSchema,
    planMode: planModeSchema,
  }),
  runnerId: z.string().min(1),
  runnerSnapshotDigest: sha256HexSchema,
  profileDigest: sha256HexSchema,
  bundleContentDigest: sha256HexSchema,
  setupDigest: sha256HexSchema,
  workspaceInputDigest: sha256HexSchema,
  turnInputManifestDigest: sha256HexSchema.nullable().optional(),
  intentDigest: sha256HexSchema,
  addressedCapability: z.strictObject({
    capabilityContent: capabilityBundleContentSchema,
    mcpServers: z.array(mcpServerRecordSchema),
    claudePermissions: claudePermissionsSchema.optional(),
    supportedMcps: z.array(supportedMcpDescriptorSchema),
  }),
});

export type ScratchPreCreateIntentV1 = {
  version: 1;
  local?: LocalScratchLaunch;
  runId: string;
  projectId: string;
  createdByUserId: string;
  hasInitialPrompt: boolean;
  messageId: string | null;
  rawPrompt: string;
  prompt: string;
  policy: {
    workMode: ScratchWorkMode;
    reasoningEffort: ScratchReasoningEffort;
    planMode: ScratchPlanMode;
  };
  runnerId: string;
  runnerSnapshotDigest: string;
  profileDigest: string;
  bundleContentDigest: string;
  setupDigest: string;
  workspaceInputDigest: string;
  turnInputManifestDigest?: string | null;
  intentDigest: string;
  addressedCapability: {
    capabilityContent: CapabilityBundleContent;
    mcpServers: AddressedMcpServers;
    claudePermissions?: AddressedClaudePermissions;
    supportedMcps: SupportedMcpDescriptor[];
  };
};

export type PreparedHostOwnedScratchSetup = Readonly<{
  bundleFiles: readonly WorkspaceInputFile[];
  bundleContentDigest: string;
  setupDigest: string;
  capabilityContent: CapabilityBundleContent;
  mcpServers: AddressedMcpServers;
  claudePermissions?: AddressedClaudePermissions;
  supportedMcps: readonly SupportedMcpDescriptor[];
}>;

export function computeScratchSetupDigest(args: {
  profileDigest: string;
  bundleContentDigest: string;
  capabilityContent: CapabilityBundleContent;
  mcpServers: readonly unknown[];
  claudePermissions?: AddressedClaudePermissions;
  supportedMcps: readonly SupportedMcpDescriptor[];
}): string {
  return contentDigest({
    version: 1,
    profileDigest: args.profileDigest,
    bundleContentDigest: args.bundleContentDigest,
    capabilityContent: args.capabilityContent,
    mcpServers: args.mcpServers,
    claudePermissions: args.claudePermissions ?? null,
    supportedMcps: args.supportedMcps,
  });
}

export function computeScratchWorkspaceInputDigest(args: {
  runId: string;
  baseCommit: string;
  profileDigest: string;
  setupDigest: string;
  prompt: string;
  runnerId: string;
}): string {
  return contentDigest({
    runId: args.runId,
    baseCommit: args.baseCommit,
    profileDigest: args.profileDigest,
    setupDigest: args.setupDigest,
    prompt: args.prompt,
    runnerId: args.runnerId,
  });
}

export function computeScratchRunnerSnapshotDigest(
  runnerSnapshot: unknown,
): string {
  return contentDigest(runnerSnapshot);
}

export function computeScratchIntentDigest(
  intent: Omit<ScratchPreCreateIntentV1, "intentDigest">,
): string {
  return contentDigest({
    version: intent.version,
    ...(intent.local ? { local: intent.local } : {}),
    runId: intent.runId,
    projectId: intent.projectId,
    createdByUserId: intent.createdByUserId,
    hasInitialPrompt: intent.hasInitialPrompt,
    messageId: intent.messageId,
    rawPrompt: intent.rawPrompt,
    prompt: intent.prompt,
    policy: intent.policy,
    runnerId: intent.runnerId,
    runnerSnapshotDigest: intent.runnerSnapshotDigest,
    profileDigest: intent.profileDigest,
    bundleContentDigest: intent.bundleContentDigest,
    setupDigest: intent.setupDigest,
    workspaceInputDigest: intent.workspaceInputDigest,
    ...(intent.turnInputManifestDigest !== undefined
      ? { turnInputManifestDigest: intent.turnInputManifestDigest }
      : {}),
    addressedCapability: {
      capabilityContent: intent.addressedCapability.capabilityContent,
      mcpServers: intent.addressedCapability.mcpServers,
      claudePermissions: intent.addressedCapability.claudePermissions ?? null,
      supportedMcps: intent.addressedCapability.supportedMcps,
    },
  });
}

/**
 * Capture reproducible trusted setup (broad project skill/agent bundles +
 * addressed capability profile) for a host-owned Scratch Run without touching
 * local Web worktree paths.
 */
export async function prepareHostOwnedScratchSetup(
  db: Db,
  args: {
    projectId: string;
    runId: string;
    executor: AddressedCapabilityInput["executor"];
    workMode: ScratchWorkMode;
    reasoningEffort: ScratchReasoningEffort;
    planMode: ScratchPlanMode;
    profile: AddressedCapabilityInput["profile"] & {
      supported?: ReadonlyArray<{
        kind: string;
        capabilityRefId: string;
        source: string;
      }>;
    };
  },
): Promise<PreparedHostOwnedScratchSetup> {
  const bundleFiles = await captureScratchBundles(db, {
    projectId: args.projectId,
    runId: args.runId,
  });
  const encodedBundles = encodeWorkspaceInputCapture(bundleFiles);
  const addressed = prepareAddressedCapabilityProfile({
    runId: args.runId,
    executor: args.executor,
    workMode: args.workMode,
    reasoningEffort: args.reasoningEffort,
    profile: args.profile,
  });
  const supportedMcps: SupportedMcpDescriptor[] = (args.profile.supported ?? [])
    .filter((entry) => entry.kind === "mcp")
    .map((entry) => ({
      capabilityRefId: entry.capabilityRefId,
      source: entry.source,
    }));
  const setupDigest = computeScratchSetupDigest({
    profileDigest: args.profile.profileDigest,
    bundleContentDigest: encodedBundles.contentDigest,
    capabilityContent: addressed.capabilityContent,
    mcpServers: addressed.mcpServers,
    claudePermissions: addressed.claudePermissions,
    supportedMcps,
  });

  return {
    bundleFiles,
    bundleContentDigest: encodedBundles.contentDigest,
    setupDigest,
    capabilityContent: addressed.capabilityContent,
    mcpServers: addressed.mcpServers,
    ...(addressed.claudePermissions
      ? { claudePermissions: addressed.claudePermissions }
      : {}),
    supportedMcps,
  };
}

function postgresJsonbTextByteLength(value: unknown): number {
  if (value === null || typeof value !== "object") {
    return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return 2;
    let total = 2 + (value.length - 1) * 2;
    for (const item of value) {
      total += postgresJsonbTextByteLength(item === undefined ? null : item);
    }
    return total;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([, v]) => v !== undefined,
  );
  if (entries.length === 0) return 2;
  let total = 2 + (entries.length - 1) * 2;
  for (const [k, v] of entries) {
    total += Buffer.byteLength(JSON.stringify(k), "utf8") + 2;
    total += postgresJsonbTextByteLength(v);
  }
  return total;
}

export function buildScratchPreCreateIntent(args: {
  runId: string;
  projectId: string;
  createdByUserId: string;
  hasInitialPrompt: boolean;
  messageId: string | null;
  rawPrompt: string;
  prompt: string;
  policy: {
    workMode: ScratchWorkMode;
    reasoningEffort: ScratchReasoningEffort;
    planMode: ScratchPlanMode;
  };
  runnerId: string;
  runnerSnapshot: unknown;
  baseCommit: string;
  profileDigest: string;
  setup: PreparedHostOwnedScratchSetup;
  local?: LocalScratchLaunch;
  turnInputManifestDigest?: string | null;
}): ScratchPreCreateIntentV1 {
  const runnerSnapshotDigest = computeScratchRunnerSnapshotDigest(
    args.runnerSnapshot,
  );
  const workspaceInputDigest = computeScratchWorkspaceInputDigest({
    runId: args.runId,
    baseCommit: args.baseCommit,
    profileDigest: args.profileDigest,
    setupDigest: args.setup.setupDigest,
    prompt: args.rawPrompt,
    runnerId: args.runnerId,
  });
  const base: Omit<ScratchPreCreateIntentV1, "intentDigest"> = {
    version: 1,
    ...(args.local ? { local: args.local } : {}),
    runId: args.runId,
    projectId: args.projectId,
    createdByUserId: args.createdByUserId,
    hasInitialPrompt: args.hasInitialPrompt,
    messageId: args.messageId,
    rawPrompt: args.rawPrompt,
    prompt: args.prompt,
    policy: args.policy,
    runnerId: args.runnerId,
    runnerSnapshotDigest,
    profileDigest: args.profileDigest,
    bundleContentDigest: args.setup.bundleContentDigest,
    setupDigest: args.setup.setupDigest,
    workspaceInputDigest,
    ...(args.turnInputManifestDigest !== undefined
      ? { turnInputManifestDigest: args.turnInputManifestDigest }
      : {}),
    addressedCapability: {
      capabilityContent: args.setup.capabilityContent,
      mcpServers: args.setup.mcpServers,
      ...(args.setup.claudePermissions
        ? { claudePermissions: args.setup.claudePermissions }
        : {}),
      supportedMcps: args.setup.supportedMcps.map((entry) => ({
        capabilityRefId: entry.capabilityRefId,
        source: entry.source,
      })),
    },
  };

  const intent: ScratchPreCreateIntentV1 = {
    ...base,
    intentDigest: computeScratchIntentDigest(base),
  };

  if (
    postgresJsonbTextByteLength(intent) >
    SCRATCH_MAX_PRE_CREATE_INTENT_BYTES
  ) {
    throw new MaisterError(
      "CONFIG",
      "Scratch launch intent exceeds the maximum allowed size",
      { details: { reason: "payload_too_large" } },
    );
  }

  return intent;
}

export function parseScratchPreCreateIntent(
  raw: unknown,
): ScratchPreCreateIntentV1 | null {
  const parsed = scratchPreCreateIntentSchema.safeParse(raw);

  if (!parsed.success) return null;
  const intent = parsed.data as ScratchPreCreateIntentV1;

  if (intent.hasInitialPrompt && intent.messageId === null) return null;
  if (
    !intent.hasInitialPrompt &&
    (intent.messageId !== null ||
      intent.rawPrompt.length > 0 ||
      intent.prompt.length > 0)
  ) {
    return null;
  }

  return intent;
}

function intentMismatch(mismatch: string): never {
  throw new MaisterError(
    "CONFLICT",
    "Retained Scratch pre-create intent failed integrity verification",
    { details: { reason: "unsafe_to_retry", mismatch } },
  );
}

type ScratchSetupOwner = Readonly<{
    run: Pick<Run, "id" | "projectId" | "executionAssignmentId">;
    scratch: Pick<
      ScratchRun,
      | "runId"
      | "projectId"
      | "createdByUserId"
      | "initialPrompt"
      | "workMode"
      | "reasoningEffort"
      | "planMode"
      | "preCreateIntent"
      | "productSource"
      | "branchSourceRunId"
      | "branchSourceMessageId"
    >;
    session: Pick<RunSession, "runnerId" | "runnerSnapshot">;
    assignment: Pick<
      ExecutionAssignment,
      "id" | "epoch" | "executionHostId" | "executionWorkspaceId"
    >;
  }>;

/**
 * Verify that the retained `pre_create_intent` strictly matches its immutable
 * cryptographic digests, durable policy, source message content, runner
 * snapshot, capability profile, workspace capture, execution owner and
 * workspace generation before any publication or ACP effect occurs.
 */
async function verifyScratchSetup(
  db: Db,
  args: ScratchSetupOwner,
): Promise<{
  intent: ScratchPreCreateIntentV1;
  workspace: Pick<typeof workspaces.$inferSelect, "id" | "workspaceGeneration">;
}> {
  const intent = parseScratchPreCreateIntent(args.scratch.preCreateIntent);

  if (!intent) intentMismatch("intent_malformed");

  if (
    intent.runId !== args.run.id ||
    intent.runId !== args.scratch.runId ||
    args.run.executionAssignmentId !== args.assignment.id ||
    intent.projectId !== args.run.projectId ||
    intent.projectId !== args.scratch.projectId ||
    intent.createdByUserId !== args.scratch.createdByUserId
  ) {
    intentMismatch("intent_owner_mismatch");
  }

  // Recompute trusted setup and canonical intent digests.
  const expectedSetupDigest = computeScratchSetupDigest({
    profileDigest: intent.profileDigest,
    bundleContentDigest: intent.bundleContentDigest,
    capabilityContent: intent.addressedCapability.capabilityContent,
    mcpServers: intent.addressedCapability.mcpServers,
    claudePermissions: intent.addressedCapability.claudePermissions,
    supportedMcps: intent.addressedCapability.supportedMcps,
  });

  if (expectedSetupDigest !== intent.setupDigest) {
    intentMismatch("setup_digest_mismatch");
  }

  const { intentDigest, ...intentBody } = intent;

  if (computeScratchIntentDigest(intentBody) !== intentDigest) {
    intentMismatch("intent_digest_mismatch");
  }

  // Verify durable Scratch policy columns and initial prompt match intent.
  if (
    intent.policy.workMode !== args.scratch.workMode ||
    intent.policy.reasoningEffort !== args.scratch.reasoningEffort ||
    intent.policy.planMode !== args.scratch.planMode
  ) {
    intentMismatch("policy_mismatch");
  }

  if (
    (intent.local?.branchContext
      ? args.scratch.initialPrompt
      : args.scratch.initialPrompt.trim()) !== intent.rawPrompt
  ) {
    intentMismatch("initial_prompt_mismatch");
  }

  const expectedDecoratedPrompt = intent.hasInitialPrompt
    ? decoratePromptForPlanMode({
        planMode: intent.policy.planMode,
        workMode: intent.policy.workMode,
        reasoningEffort: intent.policy.reasoningEffort,
        prompt: intent.rawPrompt,
      })
    : "";

  if (intent.prompt !== expectedDecoratedPrompt) {
    intentMismatch("decorated_prompt_mismatch");
  }

  // Verify runner snapshot binding.
  if (
    !args.session.runnerSnapshot ||
    args.session.runnerId !== intent.runnerId ||
    computeScratchRunnerSnapshotDigest(args.session.runnerSnapshot) !==
      intent.runnerSnapshotDigest
  ) {
    intentMismatch("runner_snapshot_mismatch");
  }

  // Verify durable capability profile digest.
  const [profileRow] = await db
    .select({
      profileDigest: scratchCapabilityProfiles.profileDigest,
      adapterLaunch: scratchCapabilityProfiles.adapterLaunch,
      materializedPath: scratchCapabilityProfiles.materializedPath,
    })
    .from(scratchCapabilityProfiles)
    .where(eq(scratchCapabilityProfiles.runId, args.run.id))
    .limit(1);

  if (!profileRow || profileRow.profileDigest !== intent.profileDigest) {
    intentMismatch("profile_digest_mismatch");
  }

  // Verify active host-owned workspace owner, generation, and input digest.
  const [workspace] = await db
    .select({
      id: workspaces.id,
      ownershipKind: workspaces.ownershipKind,
      worktreePath: workspaces.worktreePath,
      parentRepoPath: workspaces.parentRepoPath,
      executionHostId: workspaces.executionHostId,
      executionWorkspaceId: workspaces.executionWorkspaceId,
      workspaceGeneration: workspaces.workspaceGeneration,
      workspaceMaterializationGeneration:
        workspaces.workspaceMaterializationGeneration,
      workspaceInputDigest: workspaces.workspaceInputDigest,
      baseCommit: workspaces.baseCommit,
    })
    .from(workspaces)
    .where(and(eq(workspaces.runId, args.run.id), isNull(workspaces.removedAt)))
    .limit(1);

  if (intent.local) {
    if (
      !intent.hasInitialPrompt ||
      !intent.turnInputManifestDigest ||
      !workspace ||
      workspace.ownershipKind !== "legacy_path" ||
      !workspace.worktreePath ||
      !workspace.parentRepoPath ||
      !profileRow.materializedPath ||
      contentDigest({
        baseCommit: workspace.baseCommit,
        worktreePath: workspace.worktreePath,
        parentRepoPath: workspace.parentRepoPath,
        materializedPath: profileRow.materializedPath,
        adapterLaunch: profileRow.adapterLaunch,
      }) !== intent.local.workspaceDigest ||
      contentDigest({
        productSource: args.scratch.productSource,
        branchSourceRunId: args.scratch.branchSourceRunId,
        branchSourceMessageId: args.scratch.branchSourceMessageId,
      }) !== intent.local.sourceDigest
    )
      intentMismatch("local_launch_mismatch");
  } else {
    if (
      !workspace ||
      workspace.ownershipKind !== "host_owned" ||
      !workspace.baseCommit ||
      workspace.executionHostId !== args.assignment.executionHostId ||
      workspace.executionWorkspaceId === null ||
      workspace.executionWorkspaceId !== args.assignment.executionWorkspaceId ||
      workspace.workspaceGeneration === null ||
      workspace.workspaceMaterializationGeneration !==
        workspace.workspaceGeneration
    ) {
      intentMismatch("workspace_ownership_mismatch");
    }

    const recomputedWorkspaceDigest = computeScratchWorkspaceInputDigest({
      runId: args.run.id,
      baseCommit: workspace.baseCommit,
      profileDigest: intent.profileDigest,
      setupDigest: intent.setupDigest,
      prompt: intent.rawPrompt,
      runnerId: intent.runnerId,
    });

    if (
      workspace.workspaceInputDigest !== intent.workspaceInputDigest ||
      recomputedWorkspaceDigest !== intent.workspaceInputDigest
    ) {
      intentMismatch("workspace_input_digest_mismatch");
    }

    // Verify retained bundle capture content digest when a capture row exists or was required.
    const [capture] = await db
      .select({ contentDigest: workspaceInputCaptures.contentDigest })
      .from(workspaceInputCaptures)
      .where(eq(workspaceInputCaptures.workspaceId, workspace.id))
      .limit(1);

    if (capture) {
      if (capture.contentDigest !== intent.bundleContentDigest) {
        intentMismatch("bundle_capture_digest_mismatch");
      }
    } else if (
      intent.bundleContentDigest !==
      encodeWorkspaceInputCapture([]).contentDigest
    ) {
      intentMismatch("bundle_capture_missing");
    }
  }

  // Verify source user message identity and exact prompt content.
  if (intent.hasInitialPrompt) {
    if (!intent.messageId) intentMismatch("source_message_missing");
    const [message] = await db
      .select({
        id: runMessages.id,
        role: runMessages.role,
        sequence: runMessages.sequence,
        content: runMessages.content,
      })
      .from(runMessages)
      .where(
        and(
          eq(runMessages.id, intent.messageId),
          eq(runMessages.runId, args.run.id),
          eq(runMessages.role, "user"),
        ),
      )
      .limit(1);

    if (
      !message ||
      message.content !== intent.rawPrompt ||
      (intent.local && message.sequence !== intent.local.turnSeq)
    ) {
      intentMismatch("source_message_mismatch");
    }
  }

  return { intent, workspace };
}

// Launch attachment identities are verified before the initial create. A later
// checkpoint resume binds uploaded files to the successor assignment instead.
export async function verifyScratchPreCreateIntent(
  db: Db,
  args: ScratchSetupOwner,
): Promise<{
  intent: ScratchPreCreateIntentV1;
  attachments: ScratchAttachment[];
}> {
  const { intent, workspace } = await verifyScratchSetup(db, args);
  if (intent.turnInputManifestDigest) {
    const attachments = await verifyScratchLaunchManifest(
      db,
      args.run.id,
      intent.messageId,
      intent.turnInputManifestDigest,
      {
        assignment: {
          id: args.assignment.id,
          epoch: args.assignment.epoch,
          executionHostId: args.assignment.executionHostId,
        },
        workspace: {
          id: workspace.id,
          workspaceGeneration: workspace.workspaceGeneration,
        },
        actorUserId: intent.createdByUserId,
      },
    );

    return { intent, attachments };
  }
  const [extra] = await db
    .select({ id: scratchAttachments.id })
    .from(scratchAttachments)
    .where(
      and(
        eq(scratchAttachments.runId, args.run.id),
        intent.messageId === null
          ? isNull(scratchAttachments.messageId)
          : eq(scratchAttachments.messageId, intent.messageId),
      ),
    )
    .limit(1);

  if (extra) intentMismatch("unexpected_launch_attachment");
  const [unexpectedCapture] = await db
    .select({ id: scratchTurnInputCaptures.id })
    .from(scratchTurnInputCaptures)
    .where(
      and(
        eq(scratchTurnInputCaptures.runId, args.run.id),
        eq(scratchTurnInputCaptures.turnScopeKey, "launch"),
      ),
    )
    .limit(1);

  if (unexpectedCapture) intentMismatch("unexpected_launch_capture");

  return { intent, attachments: [] };
}

/** Bind the retained launch to the current placement for both admission and recovery. */
export async function verifyCurrentScratchSetup(
  db: Db,
  runId: string,
  assignmentId: string,
): Promise<ScratchPreCreateIntentV1> {
  const [owner] = await db.select({
    run: runs,
    scratch: scratchRuns,
    session: runSessions,
    assignment: executionAssignments,
  }).from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(runSessions, and(eq(runSessions.runId, runs.id), eq(runSessions.sessionName, "default")))
    .innerJoin(executionAssignments, and(
      eq(executionAssignments.id, runs.executionAssignmentId),
      eq(executionAssignments.runId, runs.id),
    ))
    .where(and(
      eq(runs.id, runId),
      eq(runs.runKind, "scratch"),
      eq(executionAssignments.id, assignmentId),
      eq(executionAssignments.state, "active"),
      isNull(executionAssignments.addressedStopRequestedAt),
    ))
    .limit(1);
  if (!owner) intentMismatch("assignment_owner_mismatch");
  return (await verifyScratchSetup(db, owner)).intent;
}

export type PersistedScratchTurnInputCapture = Readonly<{
  captureId: string | null;
  manifestDigest: string | null;
  hasUploads: boolean;
  uploadedItemIds: ReadonlyArray<{ itemId: string; ordinal: number }>;
}>;

/**
 * Atomically persist the durable turn input capture, ordered descriptors, and
 * transient `bytea` staging rows inside the caller's admission transaction.
 */
export async function persistScratchTurnInputCaptureInTx(
  tx: Db,
  args: Readonly<{
    runId: string;
    messageId: string | null;
    turnScopeKey: string;
    requestId?: string | null;
    requestDigest?: string | null;
    actorUserId: string;
    executionAssignmentId: string | null;
    assignmentEpoch: number | null;
    workspaceId: string | null;
    workspaceHandle?: string | null;
    workspaceGeneration?: number | null;
    items: readonly CanonicalTurnInputItem[];
    now?: Date;
    deadlineMs?: number;
  }>,
): Promise<PersistedScratchTurnInputCapture> {
  if (args.items.length === 0) {
    return {
      captureId: null,
      manifestDigest: null,
      hasUploads: false,
      uploadedItemIds: [],
    };
  }

  const now = args.now ?? new Date();
  const captureId = randomUUID();
  const manifestDigest = computeScratchTurnManifestDigest(args.items);
  const hasUploads = args.items.some((item) => item.kind === "uploaded_file");
  const deadlineAt = new Date(
    now.getTime() + (args.deadlineMs ?? SCRATCH_PRE_CREATE_DEADLINE_MS),
  );

  await tx.insert(scratchTurnInputCaptures).values({
    id: captureId,
    runId: args.runId,
    messageId: args.messageId,
    turnScopeKey: args.turnScopeKey,
    requestId: args.requestId ?? null,
    requestDigest: args.requestDigest ?? null,
    actorUserId: args.actorUserId,
    captureVersion: 1,
    executionAssignmentId: args.executionAssignmentId,
    assignmentEpoch: args.assignmentEpoch,
    workspaceId: args.workspaceId,
    workspaceHandle: args.workspaceHandle ?? null,
    workspaceGeneration: args.workspaceGeneration ?? null,
    manifestDigest,
    state: hasUploads ? "staged" : "published",
    nextAttemptAt: hasUploads ? now : null,
    deadlineAt,
    createdAt: now,
    updatedAt: now,
  });

  const itemValues: Array<typeof scratchTurnInputItems.$inferInsert> = [];
  const byteValues: Array<typeof scratchTurnInputBytes.$inferInsert> = [];
  const uploadedItemIds: Array<{ itemId: string; ordinal: number }> = [];

  for (const item of args.items) {
    const itemId = randomUUID();

    if (item.kind === "uploaded_file") {
      itemValues.push({
        id: itemId,
        captureId,
        runId: args.runId,
        ordinal: item.ordinal,
        kind: "uploaded_file",
        label: item.originalFileName,
        value: item.fileName,
        fileName: item.fileName,
        mimeType: item.mimeType,
        byteSize: item.byteSize,
        sha256: item.sha256,
        sourceProvenance: item.sourceProvenance,
        runtimeObjectId: null,
        runtimeObjectGeneration: null,
        publicationState: "pending",
        createdAt: now,
        updatedAt: now,
      });
      byteValues.push({
        itemId,
        runId: args.runId,
        bytes: Buffer.from(
          item.bytes.buffer,
          item.bytes.byteOffset,
          item.bytes.byteLength,
        ),
        sha256: item.sha256,
        createdAt: now,
      });
      uploadedItemIds.push({ itemId, ordinal: item.ordinal });
    } else {
      itemValues.push({
        id: itemId,
        captureId,
        runId: args.runId,
        ordinal: item.ordinal,
        kind: item.kind,
        label: item.label,
        value: item.value,
        fileName: null,
        mimeType: null,
        byteSize: null,
        sha256: null,
        sourceProvenance: null,
        runtimeObjectId: null,
        runtimeObjectGeneration: null,
        publicationState: "verified",
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  await tx.insert(scratchTurnInputItems).values(itemValues);
  if (byteValues.length > 0) {
    await tx.insert(scratchTurnInputBytes).values(byteValues);
  }

  return {
    captureId,
    manifestDigest,
    hasUploads,
    uploadedItemIds,
  };
}
