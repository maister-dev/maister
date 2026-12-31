import "server-only";

import type { AgentToolAuthorityOverride } from "./capability-controls-schema";
import type { EffectiveAgentDefinition } from "./effective";
import type { agentProjectLinks } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { z } from "zod";

import {
  agentSelectedSkillPinsSchema,
  agentToolAuthorityOverrideSchema,
  nativeSubagentPolicySchema,
} from "./capability-controls-schema";
import { resolveEffectiveAgentDefinition } from "./effective";
import { connectedAgentMcpRefs } from "./project-instance-profile";
import { assertQualifierSkillSelection } from "./qualification-policy";
import { resolveAgentMcpAuthorityView } from "./tool-authority";

import { resolveAgentSelectedSkills } from "@/lib/capabilities/selected-skills";
import { MaisterError } from "@/lib/errors";
import { readPackageMcpScopes } from "@/lib/packages/mcp-scope";
import { loadTaskAgentAttachmentAdditionalMcpRefs } from "@/lib/tasks/agent-attachment-digest";

// Select only the capability fields from the larger attach or edit request.
// Explicit null clears an override. An omitted field must stay untouched.
export const linkCapabilitiesSchema = z.object({
  selectedSkillPins: agentSelectedSkillPinsSchema.nullable().optional(),
  toolAuthorityOverride: agentToolAuthorityOverrideSchema.nullable().optional(),
  nativeSubagentPolicy: nativeSubagentPolicySchema.optional(),
});

type CapabilityEdits = z.infer<typeof linkCapabilitiesSchema>;
type Link = typeof agentProjectLinks.$inferSelect;
type Target = Pick<Link, "projectId" | "agentId">;

const errors = {
  selectedSkillPins: ["selected skill pins", "invalid_selected_skill_pins"],
  toolAuthorityOverride: ["tool authority override", "invalid_tool_authority_override"],
  nativeSubagentPolicy: ["native subagent policy", "invalid_native_subagent_policy"],
} as const;

export function parseLinkCapabilityEdits(patch: CapabilityEdits): CapabilityEdits {
  const result = linkCapabilitiesSchema.safeParse(patch);

  if (result.success) return result.data;
  const field = result.error.issues[0].path[0];

  if (field !== "selectedSkillPins" && field !== "toolAuthorityOverride" && field !== "nativeSubagentPolicy")
    throw result.error;
  const [label, reason] = errors[field];
  const message = result.error.issues
    .filter((issue) => issue.path[0] === field)
    .map((issue) => issue.message)
    .join("; ");

  throw new MaisterError("CONFIG", `Invalid ${label}: ${message}`, { details: { reason } });
}

export async function validateAgentMcpGrants(
  db: Db,
  projectId: string,
  effective: EffectiveAgentDefinition,
  override: AgentToolAuthorityOverride,
  additionalRefs: readonly string[],
): Promise<void> {
  const scopes = await readPackageMcpScopes(
    db,
    projectId,
    effective.packageInstallId,
  );
  const connected = new Set(await connectedAgentMcpRefs(db, projectId));

  resolveAgentMcpAuthorityView({
    declaredRequired: effective.parsed.capabilityProfile?.mcps ?? [],
    sharedWithAgents: scopes
      .filter((entry) => entry.sharedWithAgents)
      .map((entry) => entry.refId),
    additionalRefs,
    toolAuthorityOverride: override,
    platformFacade: { enabled: effective.parsed.platformMcp, scopes: [] },
    connectedRefs: connected,
    mode: "configure",
  });
}

function changesStandaloneControls(edits: CapabilityEdits): boolean {
  return edits.toolAuthorityOverride != null || edits.nativeSubagentPolicy === "forbidden";
}

async function validateDefinitionControls(
  db: Db,
  target: Target,
  effective: EffectiveAgentDefinition,
  edits: CapabilityEdits,
): Promise<void> {
  const pins = edits.selectedSkillPins;

  if (pins != null) {
    assertQualifierSkillSelection(effective, pins);
    if (pins.length > 0)
      await resolveAgentSelectedSkills(db, {
        projectId: target.projectId,
        agentId: target.agentId,
        providerPackageName: effective.packageName,
        providerPackageInstallId: effective.packageInstallId,
        declaredSkills: effective.parsed.capabilityProfile?.skills,
        selectedSkillPins: pins,
        mode: "enforce",
      });
  }

  if (effective.parsed.flow !== null && changesStandaloneControls(edits))
    throw new MaisterError(
      "CONFIG",
      "Flow-backed project agents do not support attachment toolAuthorityOverride or nativeSubagentPolicy=forbidden overrides",
      { details: { reason: "flow_agent_capability_override_unsupported" } },
    );
}

export async function validateAttachedCapabilities(
  db: Db,
  target: Target,
  effective: EffectiveAgentDefinition,
  controls: CapabilityEdits,
): Promise<void> {
  await validateDefinitionControls(db, target, effective, controls);
  if (controls.toolAuthorityOverride)
    await validateAgentMcpGrants(db, target.projectId, effective, controls.toolAuthorityOverride, []);
}

export async function validateLinkCapabilityEdits(
  db: Db,
  link: Pick<Link, "id" | "projectId" | "agentId" | "toolAuthorityOverride">,
  edits: CapabilityEdits,
  additionalRefs: readonly string[] | undefined,
): Promise<void> {
  const authority = edits.toolAuthorityOverride === undefined
    ? link.toolAuthorityOverride
    : edits.toolAuthorityOverride;
  const checkGrants = edits.toolAuthorityOverride !== undefined || additionalRefs !== undefined;

  if (edits.selectedSkillPins == null && !changesStandaloneControls(edits) && !(authority && checkGrants))
    return;

  // Resolve once under the binding lock so skills and MCP grants use the same pinned release.
  const target = { agentId: link.agentId, projectId: link.projectId };
  const effective = await resolveEffectiveAgentDefinition(target, db);

  await validateDefinitionControls(db, target, effective, edits);
  if (authority && checkGrants) {
    const refs = additionalRefs ?? await loadTaskAgentAttachmentAdditionalMcpRefs(db, link.id);

    await validateAgentMcpGrants(db, target.projectId, effective, authority, refs);
  }
}
