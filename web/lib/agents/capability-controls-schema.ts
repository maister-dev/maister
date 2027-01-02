import { z } from "zod";

import {
  AGENT_AUTHORITY_MAX_MCPS,
  AGENT_AUTHORITY_MAX_TOOLS,
  AGENT_SKILL_TREE_DIGEST_PATTERN,
  AGENT_TOOL_NAME_PATTERN,
  NATIVE_SUBAGENT_POLICIES,
} from "../../../runtime/agent-tool-authority";
import { ADDRESSED_PACKAGE_SKILL_SLUG } from "../../../runtime/package-skill-tree";
import { WORKSPACE_INPUT_MAX_FILES } from "../../../runtime/workspace-input-policy";
import { capabilityRefIdSchema } from "@/lib/config.schema";

export { NATIVE_SUBAGENT_POLICIES };

export type NativeSubagentPolicy = (typeof NATIVE_SUBAGENT_POLICIES)[number];

export const nativeSubagentPolicySchema = z.enum(NATIVE_SUBAGENT_POLICIES);

export const agentSelectedSkillPinSchema = z
  .object({
    packageName: z.string().min(1).max(128),
    attachmentId: z.string().min(1).max(128),
    packageInstallId: z.string().min(1).max(128),
    resolvedRevision: z.string().min(1).max(128),
    bundleId: capabilityRefIdSchema,
    slug: z.string().min(1).max(128).regex(ADDRESSED_PACKAGE_SKILL_SLUG),
    treeDigest: z.string().regex(AGENT_SKILL_TREE_DIGEST_PATTERN),
  })
  .strict();

export type AgentSelectedSkillPin = z.infer<typeof agentSelectedSkillPinSchema>;

export const agentSelectedSkillPinsSchema = z
  .array(agentSelectedSkillPinSchema)
  .max(WORKSPACE_INPUT_MAX_FILES)
  .superRefine((pins, ctx) => {
    const seenSlugs = new Set<string>();
    const seenKeys = new Set<string>();

    for (let i = 0; i < pins.length; i++) {
      const pin = pins[i];
      const key = `${pin.packageName}:${pin.bundleId}:${pin.slug}`;

      if (seenKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "slug"],
          message: `Duplicate selected skill pin "${key}"`,
        });
      }
      seenKeys.add(key);
      if (seenSlugs.has(pin.slug)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "slug"],
          message: `Skill slug collision "${pin.slug}" across selected packages`,
        });
      }
      seenSlugs.add(pin.slug);
    }
  });

const toolNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(AGENT_TOOL_NAME_PATTERN);

export const agentToolAuthorityOverrideSchema = z
  .object({
    withheldOptionalMcps: z
      .array(capabilityRefIdSchema)
      .max(AGENT_AUTHORITY_MAX_MCPS)
      .refine(
        (refs) => new Set(refs).size === refs.length,
        "withheldOptionalMcps entries must be unique",
      )
      .optional(),
    allowedTools: z
      .array(toolNameSchema)
      .max(AGENT_AUTHORITY_MAX_TOOLS)
      .refine(
        (tools) => new Set(tools).size === tools.length,
        "allowedTools entries must be unique",
      )
      .optional(),
    allowedMcpServers: z
      .array(capabilityRefIdSchema)
      .max(AGENT_AUTHORITY_MAX_MCPS)
      .refine(
        (servers) => new Set(servers).size === servers.length,
        "allowedMcpServers entries must be unique",
      )
      .optional(),
    strictEnforcement: z.boolean().optional(),
  })
  .strict();

export type AgentToolAuthorityOverride = z.infer<
  typeof agentToolAuthorityOverrideSchema
>;
