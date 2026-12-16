import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { WorkspaceInputFile } from "@/lib/execution-host/workspace-inputs";
import type { CapabilityBundleContent } from "@/lib/execution-host/capability-profile";
import type {
  ScratchPlanMode,
  ScratchReasoningEffort,
  ScratchWorkMode,
} from "@/lib/db/schema";

import { prepareAddressedCapabilityProfile } from "@/lib/capabilities/materialize";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  captureWorkspaceBundles,
  encodeWorkspaceInputCapture,
} from "@/lib/execution-host/workspace-input-capture";

type AddressedCapabilityInput = Parameters<
  typeof prepareAddressedCapabilityProfile
>[0];
type AddressedCapabilityResult = ReturnType<
  typeof prepareAddressedCapabilityProfile
>;
type AddressedMcpServers = AddressedCapabilityResult["mcpServers"];
type AddressedClaudePermissions = AddressedCapabilityResult["claudePermissions"];

export const SCRATCH_PRE_CREATE_DEADLINE_MS = 15 * 60_000;
export const SCRATCH_PRE_CREATE_LEASE_MS = 2 * 60_000;

export type SupportedMcpDescriptor = Readonly<{
  capabilityRefId: string;
  source: string;
}>;

export type ScratchPreCreateIntentV1 = {
  version: 1;
  hasInitialPrompt: boolean;
  messageId: string | null;
  rawPrompt: string;
  prompt: string;
  policy: {
    workMode: ScratchWorkMode;
    reasoningEffort: ScratchReasoningEffort;
    planMode: ScratchPlanMode;
  };
  profileDigest: string;
  setupDigest: string;
  addressedCapability: {
    capabilityContent: CapabilityBundleContent;
    mcpServers: AddressedMcpServers;
    claudePermissions?: AddressedClaudePermissions;
    supportedMcps: SupportedMcpDescriptor[];
  };
};

export type PreparedHostOwnedScratchSetup = Readonly<{
  bundleFiles: readonly WorkspaceInputFile[];
  setupDigest: string;
  capabilityContent: CapabilityBundleContent;
  mcpServers: AddressedMcpServers;
  claudePermissions?: AddressedClaudePermissions;
  supportedMcps: readonly SupportedMcpDescriptor[];
}>;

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
  const bundleFiles = await captureWorkspaceBundles(db, {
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
  const setupDigest = contentDigest({
    profileDigest: args.profile.profileDigest,
    bundleContentDigest: encodedBundles.contentDigest,
    capabilityContent: addressed.capabilityContent,
    mcpServerNames: addressed.mcpServers.map((s) => s.name),
  });

  return {
    bundleFiles,
    setupDigest,
    capabilityContent: addressed.capabilityContent,
    mcpServers: addressed.mcpServers,
    ...(addressed.claudePermissions
      ? { claudePermissions: addressed.claudePermissions }
      : {}),
    supportedMcps,
  };
}

export function buildScratchPreCreateIntent(args: {
  hasInitialPrompt: boolean;
  messageId: string | null;
  rawPrompt: string;
  prompt: string;
  policy: {
    workMode: ScratchWorkMode;
    reasoningEffort: ScratchReasoningEffort;
    planMode: ScratchPlanMode;
  };
  profileDigest: string;
  setup: PreparedHostOwnedScratchSetup;
}): ScratchPreCreateIntentV1 {
  return {
    version: 1,
    hasInitialPrompt: args.hasInitialPrompt,
    messageId: args.messageId,
    rawPrompt: args.rawPrompt,
    prompt: args.prompt,
    policy: args.policy,
    profileDigest: args.profileDigest,
    setupDigest: args.setup.setupDigest,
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
}

export function parseScratchPreCreateIntent(
  raw: unknown,
): ScratchPreCreateIntentV1 | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<ScratchPreCreateIntentV1>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.hasInitialPrompt !== "boolean") return null;
  if (
    candidate.messageId !== null &&
    typeof candidate.messageId !== "string"
  ) {
    return null;
  }
  if (
    typeof candidate.rawPrompt !== "string" ||
    typeof candidate.prompt !== "string" ||
    typeof candidate.profileDigest !== "string" ||
    typeof candidate.setupDigest !== "string"
  ) {
    return null;
  }
  if (
    !candidate.addressedCapability ||
    typeof candidate.addressedCapability !== "object" ||
    !candidate.addressedCapability.capabilityContent ||
    !Array.isArray(candidate.addressedCapability.mcpServers) ||
    !Array.isArray(candidate.addressedCapability.supportedMcps)
  ) {
    return null;
  }
  const validMcps = candidate.addressedCapability.supportedMcps.every(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      typeof entry.capabilityRefId === "string" &&
      entry.capabilityRefId.length > 0 &&
      typeof entry.source === "string" &&
      entry.source.length > 0,
  );
  if (!validMcps) return null;
  return candidate as ScratchPreCreateIntentV1;
}
