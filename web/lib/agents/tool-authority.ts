import "server-only";

import type { AgentToolAuthorityOverride, NativeSubagentPolicy } from "./capability-controls-schema";
import type { RunnerSnapshot } from "@/lib/db/schema";
import type { CapabilityAgent } from "@/lib/config.schema";
import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";
import type { SessionEnforcementProfile } from "@/lib/flows/enforcement-profile";

import pino from "pino";

import { assertNativeSubagentPolicySupported } from "./execution-policy";
import { retryDigest } from "./retry-digest";
import { capabilityAgentSchema } from "@/lib/config.schema";
import { assertCapabilityGuardEvidence } from "@/lib/flows/enforcement-evidence";
import {
  admitFacadeServer,
  resolveEscalationThreshold,
} from "@/lib/flows/enforcement-profile";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "agent-tool-authority",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AgentMcpAuthorityView = Readonly<{
  declaredRequired: string[];
  shared: string[];
  additional: string[];
  withheldOptional: string[];
  missingRequired: string[];
  effectiveExternalMcps: string[];
  platformFacade: Readonly<{
    enabled: boolean;
    serverName: "maister";
    scopes: string[];
  }>;
}>;

/** Both standalone agents and Flow session personas require fresh evidence for their exact host and policy. */
export async function resolveAgentSessionGuard(input: {
  projectId: string;
  agentId: string;
  runner: RunnerSnapshot;
  hostId: string;
  mode: "native" | "isolated";
  isResume: boolean;
  nativeSubagentPolicy: NativeSubagentPolicy;
  toolAuthorityOverride: AgentToolAuthorityOverride | null;
  effectiveExternalMcps: readonly string[];
  platformFacadeEnabled: boolean;
  checkDiagnostics: () => Promise<SupervisorDiagnosticsStatus>;
}): Promise<SessionEnforcementProfile | undefined> {
  const { runner, nativeSubagentPolicy, toolAuthorityOverride } = input;
  if (nativeSubagentPolicy !== "forbidden" && !toolAuthorityOverride) return undefined;

  let diagnostics: Promise<SupervisorDiagnosticsStatus> | undefined;
  const checkDiagnostics = () => diagnostics ??= input.checkDiagnostics();
  const native = await assertNativeSubagentPolicySupported({
    policy: nativeSubagentPolicy,
    hostId: input.hostId,
    adapter: runner.adapter,
    permissionPolicy: runner.permissionPolicy,
    mode: input.mode,
    policyDigest: retryDigest({ toolAuthorityOverride, nativeSubagentPolicy }),
    isResume: input.isResume,
    checkDiagnostics,
  });
  const authority = await resolveAgentToolEnforcementProfile({
    projectId: input.projectId,
    agentId: input.agentId,
    adapter: capabilityAgentSchema.parse(runner.capabilityAgent),
    permissionPolicy: runner.permissionPolicy,
    effectiveExternalMcps: input.effectiveExternalMcps,
    platformFacadeEnabled: input.platformFacadeEnabled,
    toolAuthorityOverride,
    forbidNativeSubagents: native.forbidNativeSubagents,
    checkDiagnostics,
  });
  return authority.enforcementProfile;
}

/** Validate the saved authority against the current package, including after an upgrade. */
export function assertAgentToolAuthority(
  required: readonly string[],
  override: AgentToolAuthorityOverride | null,
): void {
  if (!override) return;
  if (override.allowedTools?.length === 0)
    throw new MaisterError(
      "CONFIG",
      "Tool enforcement requires a non-empty allowedTools set",
      { details: { reason: "empty_tools_allowlist" } },
    );
  if (
    override.strictEnforcement &&
    !override.allowedTools &&
    !override.allowedMcpServers
  )
    throw new MaisterError(
      "CONFIG",
      "Strict enforcement requires a tool or MCP allowlist",
      { details: { reason: "missing_authority_allowlist" } },
    );

  const withheld = new Set(override.withheldOptionalMcps);
  const allowed =
    override.allowedMcpServers && new Set(override.allowedMcpServers);
  const excluded = required.find(
    (ref) => withheld.has(ref) || (allowed && !allowed.has(ref)),
  );

  if (excluded)
    throw new MaisterError(
      "CONFIG",
      `Cannot withhold required declared MCP "${excluded}"`,
      { details: { reason: "cannot_withhold_required_mcp", refId: excluded } },
    );
}

/**
 * ADR-255 (P6/DAD-06): separates declared required, shared, additional, and
 * withheld external MCP grants from the platform `maister` facade and its
 * operation scopes. Missing required bindings block in enforce mode; required
 * declared MCPs cannot be withheld; allowlists never mint broader MCP access.
 */
export function resolveAgentMcpAuthorityView(input: {
  declaredRequired: readonly string[];
  sharedWithAgents: readonly string[];
  additionalRefs: readonly string[];
  toolAuthorityOverride: AgentToolAuthorityOverride | null;
  platformFacade: Readonly<{
    enabled: boolean;
    scopes: readonly string[];
  }>;
  connectedRefs: ReadonlySet<string>;
  // Configuration can precede binding setup, but may never remove required grants.
  mode: "inspect" | "configure" | "enforce";
}): AgentMcpAuthorityView {
  const declaredRequired = [...new Set(input.declaredRequired)].sort((a, b) =>
    a.localeCompare(b),
  );
  const requiredSet = new Set(declaredRequired);
  const rawWithheld = [
    ...new Set(input.toolAuthorityOverride?.withheldOptionalMcps ?? []),
  ].sort((a, b) => a.localeCompare(b));

  if (input.mode !== "inspect")
    assertAgentToolAuthority(declaredRequired, input.toolAuthorityOverride);

  const withheldSet = new Set(
    rawWithheld.filter((ref) => !requiredSet.has(ref)),
  );
  const shared = [...new Set(input.sharedWithAgents)]
    .filter((ref) => input.connectedRefs.has(ref) && !requiredSet.has(ref) && !withheldSet.has(ref))
    .sort((a, b) => a.localeCompare(b));
  const sharedSet = new Set(shared);
  const additional = [...new Set(input.additionalRefs)]
    .filter(
      (ref) =>
        input.connectedRefs.has(ref) && !requiredSet.has(ref) &&
        !sharedSet.has(ref) && !withheldSet.has(ref),
    )
    .sort((a, b) => a.localeCompare(b));

  const missingRequired = declaredRequired.filter(
    (ref) => !input.connectedRefs.has(ref),
  );

  if (missingRequired.length > 0 && input.mode === "enforce") {
    throw new MaisterError(
      "PRECONDITION",
      `Required agent MCP binding(s) missing or not connected: ${missingRequired.join(", ")}`,
      {
        details: {
          reason: "required_mcp_binding_missing",
          missingRequired,
        },
      },
    );
  }

  const candidateExternal = [
    ...new Set([...declaredRequired, ...shared, ...additional]),
  ].sort((a, b) => a.localeCompare(b));
  const candidateSet = new Set(candidateExternal);

  let effectiveExternalMcps = candidateExternal;

  if (input.toolAuthorityOverride?.allowedMcpServers !== undefined) {
    const requested = [
      ...new Set(input.toolAuthorityOverride.allowedMcpServers),
    ].sort((a, b) => a.localeCompare(b));
    const unauthorized = requested.find(
      (ref) => ref !== "maister" && !candidateSet.has(ref),
    );

    if (unauthorized && input.mode !== "inspect") {
      throw new MaisterError(
        "CONFIG",
        `MCP allowlist exceeds authorized project grants: "${unauthorized}" is not granted to this agent`,
        {
          details: {
            reason: "tool_authority_exceeds_ceiling",
            refId: unauthorized,
          },
        },
      );
    }
    const allowedSet = new Set(requested);
    effectiveExternalMcps = candidateExternal.filter((ref) =>
      allowedSet.has(ref),
    );
  }

  return {
    declaredRequired,
    shared,
    additional,
    withheldOptional: [...withheldSet].sort((a, b) => a.localeCompare(b)),
    missingRequired,
    effectiveExternalMcps,
    platformFacade: {
      enabled: input.platformFacade.enabled,
      serverName: "maister",
      scopes: [...new Set(input.platformFacade.scopes)].sort((a, b) =>
        a.localeCompare(b),
      ),
    },
  };
}

export type AgentToolEnforcementResolution = Readonly<{
  decisionClass: "inherited" | "enforced" | "advisory";
  enforcementProfile: SessionEnforcementProfile | undefined;
  permittedClasses: readonly ("tools" | "mcps")[];
  coverageGaps: readonly string[];
}>;

/**
 * ADR-255 (P6/DAD-06): compiles sparse attachment `toolAuthorityOverride` into
 * a validated `SessionEnforcementProfile` within existing isolation ceilings,
 * never minting broader scopes, verifying `capability_guard` smoke evidence
 * when strict enforcement is requested, and admitting `maister` facade only
 * when `platformFacadeEnabled` is true and allowed by ceiling.
 */
export async function resolveAgentToolEnforcementProfile(input: {
  projectId: string;
  agentId: string;
  adapter: CapabilityAgent;
  permissionPolicy: string;
  effectiveExternalMcps: readonly string[];
  platformFacadeEnabled: boolean;
  toolAuthorityOverride: AgentToolAuthorityOverride | null;
  forbidNativeSubagents?: boolean;
  isolationPolicyCeiling?: Readonly<{
    toolIds?: readonly string[];
    mcpIds?: readonly string[];
  }> | null;
  checkDiagnostics?: () => Promise<SupervisorDiagnosticsStatus>;
  escalationThreshold?: number;
}): Promise<AgentToolEnforcementResolution> {
  const override = input.toolAuthorityOverride;

  assertAgentToolAuthority([], override);
  const forbidNative = input.forbidNativeSubagents === true;
  const hasToolsAllow = override?.allowedTools !== undefined;
  const hasMcpAllow = override?.allowedMcpServers !== undefined;
  const strictRequested = override?.strictEnforcement === true || forbidNative;

  if (!hasToolsAllow && !hasMcpAllow && !strictRequested) {
    return {
      decisionClass: "inherited",
      enforcementProfile: undefined,
      permittedClasses: [],
      coverageGaps: [],
    };
  }

  const ceilingTools =
    input.isolationPolicyCeiling?.toolIds &&
    input.isolationPolicyCeiling.toolIds.length > 0
      ? new Set(input.isolationPolicyCeiling.toolIds)
      : null;
  const ceilingMcps =
    input.isolationPolicyCeiling?.mcpIds &&
    input.isolationPolicyCeiling.mcpIds.length > 0
      ? new Set(input.isolationPolicyCeiling.mcpIds)
      : null;

  let toolsAllow: string[] | undefined;

  if (hasToolsAllow) {
    const requested = [...new Set(override.allowedTools!)].sort((a, b) =>
      a.localeCompare(b),
    );

    if (ceilingTools) {
      const exceeded = requested.find((tool) => !ceilingTools.has(tool));

      if (exceeded) {
        throw new MaisterError(
          "PRECONDITION",
          `Allowed tool "${exceeded}" exceeds the current isolation tool ceiling`,
          {
            details: {
              reason: "tool_authority_exceeds_ceiling",
              field: "allowedTools",
              tool: exceeded,
            },
          },
        );
      }
    }
    toolsAllow = requested;
  }

  let mcpAllowServers: string[] | undefined;

  if (hasMcpAllow) {
    const authorizedExternal = new Set(input.effectiveExternalMcps);
    const requested = [...new Set(override.allowedMcpServers!)].sort((a, b) =>
      a.localeCompare(b),
    );
    const unauthorized = requested.find(
      (server) => server !== "maister" && !authorizedExternal.has(server),
    );

    if (unauthorized) {
      throw new MaisterError(
        "PRECONDITION",
        `Allowed MCP server "${unauthorized}" exceeds authorized external MCP grants`,
        {
          details: {
            reason: "tool_authority_exceeds_ceiling",
            field: "allowedMcpServers",
            server: unauthorized,
          },
        },
      );
    }
    if (ceilingMcps) {
      const exceeded = requested.find((server) => !ceilingMcps.has(server));

      if (exceeded) {
        throw new MaisterError(
          "PRECONDITION",
          `Allowed MCP server "${exceeded}" exceeds the current isolation MCP ceiling`,
          {
            details: {
              reason: "tool_authority_exceeds_ceiling",
              field: "allowedMcpServers",
              server: exceeded,
            },
          },
        );
      }
    }
    mcpAllowServers = requested.filter((server) => server !== "maister");
  }

  const enforcedClasses: Array<"tools" | "mcps"> = [];

  if (toolsAllow !== undefined || forbidNative) enforcedClasses.push("tools");
  if (mcpAllowServers !== undefined) enforcedClasses.push("mcps");

  let profile: SessionEnforcementProfile | undefined =
    enforcedClasses.length > 0
      ? {
          ...(toolsAllow ? { tools: { allow: toolsAllow } } : {}),
          ...(mcpAllowServers
            ? { mcps: { allowServers: mcpAllowServers } }
            : {}),
          ...(forbidNative ? { forbidNativeSubagents: true } : {}),
          enforcedClasses,
          allowedToolApproval: "execution_policy",
          escalationThreshold:
            input.escalationThreshold ?? resolveEscalationThreshold(),
        }
      : undefined;

  if (
    profile &&
    input.platformFacadeEnabled &&
    (!ceilingMcps || ceilingMcps.has("maister"))
  ) {
    profile = admitFacadeServer(profile, "maister");
  }

  const coverageGaps: string[] = [];

  if (strictRequested || profile) {
    if (input.checkDiagnostics) {
      try {
        await assertCapabilityGuardEvidence({
          agent: input.adapter,
          permissionPolicy: input.permissionPolicy,
          checkDiagnostics: input.checkDiagnostics,
        });
      } catch (error) {
        log.warn(
          {
            projectId: input.projectId,
            agentId: input.agentId,
            adapter: input.adapter,
            permissionPolicy: input.permissionPolicy,
            enforcedClasses,
            reason:
              error instanceof MaisterError ? error.message : "unsupported",
          },
          "unsupported-strict-tool-policy",
        );
        throw error;
      }
    } else if (input.permissionPolicy === "dangerously_skip_permissions") {
      log.warn(
        {
          projectId: input.projectId,
          agentId: input.agentId,
          adapter: input.adapter,
          permissionPolicy: input.permissionPolicy,
          reason: "dangerously_skip_permissions",
        },
        "unsupported-strict-tool-policy",
      );
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `Strict tool/MCP enforcement is incompatible with dangerously_skip_permissions on adapter "${input.adapter}"`,
      );
    } else {
      coverageGaps.push("host_capability_enforcement_unverified_in_preview");
    }
  }

  const decisionClass: "enforced" | "advisory" =
    profile && coverageGaps.length === 0 ? "enforced" : "advisory";

  log.info(
    {
      projectId: input.projectId,
      agentId: input.agentId,
      adapter: input.adapter,
      decisionClass,
      enforcedClasses,
      coverageGaps,
    },
    "agent-tool-authority-resolved",
  );

  return {
    decisionClass,
    enforcementProfile: profile,
    permittedClasses: enforcedClasses,
    coverageGaps,
  };
}
