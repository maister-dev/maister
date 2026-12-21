"use client";

import type { TokenScope } from "@/types/token-scopes";
import type { ReactElement } from "react";

import { useMemo, useState } from "react";

import { CheckboxField } from "@/components/ui/checkbox-field";
import { StatusChip } from "@/components/ui/status-chip";
import { fieldRecipe } from "@/components/ui/primitives";
import { EXACT_ONLY_TOKEN_SCOPES } from "@/types/token-scopes";

export type ScopeGroupId =
  | "broad"
  | "tasks"
  | "runs"
  | "decisions"
  | "agents"
  | "scratch"
  | "spaces"
  | "knowledge";

export const SCOPE_GROUP_ORDER: readonly ScopeGroupId[] = [
  "broad",
  "tasks",
  "runs",
  "decisions",
  "agents",
  "scratch",
  "spaces",
  "knowledge",
];

// Scopes whose misuse carries elevated blast radius (full project access,
// destructive/host recovery, authority mutation, or human-signed answers).
export const HIGH_PRIVILEGE_TOKEN_SCOPES: ReadonlySet<string> = new Set([
  "*",
  "targets:restart",
  "targets:recover",
  "spaces:manage",
  "knowledge:manage",
  "runs:recover",
  "hitl:respond:human",
]);

export function scopeGroupFor(scope: TokenScope): ScopeGroupId {
  if (scope === "*") return "broad";
  if (
    scope.startsWith("tasks:") ||
    scope.startsWith("comments:") ||
    scope.startsWith("relations:") ||
    scope === "projects:read" ||
    scope === "work:read" ||
    scope === "activity:read" ||
    scope === "flows:read" ||
    scope === "runners:read"
  ) {
    return "tasks";
  }
  if (
    scope.startsWith("runs:") ||
    scope === "readiness:read" ||
    scope === "gates:report" ||
    scope === "waits:signal"
  ) {
    return "runs";
  }
  if (
    scope.startsWith("hitl:") ||
    scope.startsWith("decisions:") ||
    scope.startsWith("notifications:")
  ) {
    return "decisions";
  }
  if (
    scope.startsWith("agents:") ||
    scope.startsWith("schedules:") ||
    scope.startsWith("assignments:") ||
    scope.startsWith("specialists:") ||
    scope.startsWith("targets:")
  ) {
    return "agents";
  }
  if (scope.startsWith("scratch:")) return "scratch";
  if (scope.startsWith("spaces:") || scope.startsWith("initiatives:")) {
    return "spaces";
  }

  return "knowledge";
}

export interface ScopePickerLabels {
  legend: string;
  searchPlaceholder: string;
  noMatches: string;
  exactOnlyBadge: string;
  highPrivilegeBadge: string;
  groups: Readonly<Record<ScopeGroupId, string>>;
  scopeLabel: (scope: TokenScope) => string;
}

export interface ScopePickerProps {
  options: readonly TokenScope[];
  selected: readonly TokenScope[];
  disabled?: boolean;
  labels: ScopePickerLabels;
  onToggle: (scope: TokenScope) => void;
}

export function ScopePicker({
  options,
  selected,
  disabled = false,
  labels,
  onToggle,
}: ScopePickerProps): ReactElement {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();

  const grouped = useMemo(() => {
    const byGroup = new Map<ScopeGroupId, TokenScope[]>();

    for (const groupId of SCOPE_GROUP_ORDER) byGroup.set(groupId, []);

    for (const scope of options) {
      const text = labels.scopeLabel(scope);

      if (
        needle.length > 0 &&
        !text.toLowerCase().includes(needle) &&
        !scope.toLowerCase().includes(needle)
      ) {
        continue;
      }
      byGroup.get(scopeGroupFor(scope))!.push(scope);
    }

    return SCOPE_GROUP_ORDER.map((groupId) => ({
      groupId,
      scopes: byGroup.get(groupId)!,
    })).filter((entry) => entry.scopes.length > 0);
  }, [labels, needle, options]);

  return (
    <fieldset className="flex flex-col gap-2.5 border-0 p-0">
      <legend className="mb-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
        {labels.legend}
      </legend>
      <input
        aria-label={labels.searchPlaceholder}
        className={fieldRecipe({ font: "sans", size: "sm", surface: "paper" })}
        data-testid="scope-picker-search"
        disabled={disabled}
        placeholder={labels.searchPlaceholder}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div
        className="flex max-h-[280px] flex-col gap-3 overflow-y-auto pr-1"
        data-testid="scope-picker-groups"
      >
        {grouped.length === 0 ? (
          <p className="m-0 py-3 text-center text-[12px] text-mute">
            {labels.noMatches}
          </p>
        ) : (
          grouped.map(({ groupId, scopes }) => {
            const selectedCount = scopes.filter((scope) =>
              selected.includes(scope),
            ).length;

            return (
              <div
                key={groupId}
                className="flex flex-col gap-1.5"
                data-scope-group={groupId}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
                    {labels.groups[groupId]}
                  </span>
                  {selectedCount > 0 ? (
                    <span className="font-mono text-[10px] text-mute">
                      {selectedCount}/{scopes.length}
                    </span>
                  ) : null}
                </div>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {scopes.map((scope) => {
                    const isExactOnly = EXACT_ONLY_TOKEN_SCOPES.has(scope);
                    const isHighPrivilege =
                      HIGH_PRIVILEGE_TOKEN_SCOPES.has(scope);
                    const isSelected = selected.includes(scope);

                    return (
                      <div
                        key={scope}
                        className={`flex min-h-9 items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                          isHighPrivilege && isSelected
                            ? "border-[color-mix(in_oklab,var(--danger)_35%,var(--line))] bg-danger-soft"
                            : isHighPrivilege
                              ? "border-[color-mix(in_oklab,var(--attention)_38%,var(--line))] bg-paper"
                              : "border-line bg-paper"
                        }`}
                        data-scope-item={scope}
                      >
                        <CheckboxField
                          className="min-w-0 flex-1 text-[12px] text-ink-2"
                          disabled={disabled}
                          isSelected={isSelected}
                          onChange={() => onToggle(scope)}
                        >
                          {labels.scopeLabel(scope)}
                        </CheckboxField>
                        {isHighPrivilege || isExactOnly ? (
                          <span className="flex shrink-0 items-center gap-1">
                            {isHighPrivilege ? (
                              <span data-scope-badge="high-privilege">
                                <StatusChip shape="tag" size="sm" tone="danger">
                                  {labels.highPrivilegeBadge}
                                </StatusChip>
                              </span>
                            ) : null}
                            {isExactOnly ? (
                              <span data-scope-badge="exact-only">
                                <StatusChip
                                  shape="tag"
                                  size="sm"
                                  tone="attention"
                                >
                                  {labels.exactOnlyBadge}
                                </StatusChip>
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    </fieldset>
  );
}
