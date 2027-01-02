"use client";

import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
} from "@/lib/agents/capability-controls-schema";

import { useState } from "react";

export type AttachedAgentSkillDriftView = Readonly<{
  kind: string;
  packageName: string;
  bundleId: string;
  slug: string;
}>;

export function skillPinIdentity(
  pin: Pick<AgentSelectedSkillPin, "packageName" | "bundleId" | "slug">,
): string {
  return `${pin.packageName}:${pin.bundleId}:${pin.slug}`;
}

export function parseCsvList(raw: string): string[] | undefined {
  const items = [
    ...new Set(
      raw
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ];

  return items.length > 0 ? items : undefined;
}

// Preserve separators while editing, but replace the local text when the
// parent resets or replaces the parsed list. Track `prevExternal` so duplicate
// or untrimmed parent entries never trigger a render loop.
export function useListDraft(
  value: readonly string[] | undefined,
): [string, (raw: string) => void] {
  const external = (value ?? []).join(", ");
  const [raw, setRaw] = useState(external);
  const [prevExternal, setPrevExternal] = useState(external);

  if (external !== prevExternal) {
    setPrevExternal(external);
    if ((parseCsvList(raw) ?? []).join(", ") !== external) {
      setRaw(external);
    }
  }

  return [raw, setRaw];
}

export function missingStrictAllowlist(
  override: AgentToolAuthorityOverride | null,
): boolean {
  return (
    override?.strictEnforcement === true &&
    override.allowedTools === undefined &&
    override.allowedMcpServers === undefined
  );
}

export function normalizeToolAuthorityOverride(
  next: AgentToolAuthorityOverride,
): AgentToolAuthorityOverride | null {
  const cleaned: AgentToolAuthorityOverride = {
    ...(next.withheldOptionalMcps && next.withheldOptionalMcps.length > 0
      ? { withheldOptionalMcps: next.withheldOptionalMcps }
      : {}),
    ...(next.allowedTools !== undefined
      ? { allowedTools: next.allowedTools }
      : {}),
    ...(next.allowedMcpServers !== undefined
      ? { allowedMcpServers: next.allowedMcpServers }
      : {}),
    ...(next.strictEnforcement === true ? { strictEnforcement: true } : {}),
  };

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}
