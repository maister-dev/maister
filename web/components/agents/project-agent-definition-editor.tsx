"use client";

import type { AgentDefinitionView } from "@/lib/agents/activity-access";

import { ExclamationCircleIcon } from "@heroicons/react/24/outline";
import { Tooltip } from "@heroui/react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextareaField } from "@/components/ui/text-field";
import { RawDiff } from "@/components/runs/raw-diff";
import { useOptionalFeedback } from "@/components/feedback/feedback-provider";
import { readApiErrorBody } from "@/lib/api-error";
import { unifiedLineDiff } from "@/lib/flows/editor/text-diff";

type Settings = NonNullable<AgentDefinitionView["instance"]>;

function promptDiff(before: string, after: string): string {
  // Bound the quadratic line matcher for large prompts; a full replacement is still byte-complete.
  if (before.split("\n").length * after.split("\n").length > 1_000_000)
    return [unifiedLineDiff(before, ""), unifiedLineDiff("", after)].join("\n");

  return unifiedLineDiff(before, after);
}

export function ProjectAgentDefinitionEditor({
  endpoint,
  canEdit,
  initialDiffOpen,
  instance,
  prompt,
}: {
  endpoint: string;
  canEdit: boolean;
  initialDiffOpen: boolean;
  instance: Settings;
  prompt: string;
}) {
  const t = useTranslations("agentActivity");
  const router = useRouter();
  const feedback = useOptionalFeedback();
  const [editing, setEditing] = useState(false);
  const [showDiff, setShowDiff] = useState(initialDiffOpen);
  const [draft, setDraft] = useState(prompt);
  const [additions, setAdditions] = useState(instance.additionalMcpRefs);
  const [nativeSubagentPolicy, setNativeSubagentPolicy] = useState<
    "inherited" | "allowed" | "forbidden"
  >(instance.nativeSubagentPolicy ?? "inherited");
  const [restore, setRestore] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"instanceStale" | "instanceError" | null>(
    null,
  );

  const inherited = new Set(instance.inheritedMcpRefs);
  const refs = [
    ...new Set([
      ...instance.additionalMcpRefs,
      ...(editing
        ? instance.connectedMcpRefs.filter((ref) => !inherited.has(ref))
        : []),
    ]),
  ].sort();

  async function save(): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const body = {
        review: instance.review,
        expectedInstallId: instance.expectedInstallId,
        schedulesRevision: instance.revision,
        ...(restore
          ? { promptOverride: null }
          : draft !== prompt
            ? { promptOverride: draft }
            : {}),
        ...(JSON.stringify(additions) !==
        JSON.stringify(instance.additionalMcpRefs)
          ? { additionalMcpRefs: additions }
          : {}),
        ...(nativeSubagentPolicy !==
        (instance.nativeSubagentPolicy ?? "inherited")
          ? { nativeSubagentPolicy }
          : {}),
      };
      const result = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!result.ok) {
        const failure = await readApiErrorBody(result);

        setError(
          failure?.code === "CONFLICT" ? "instanceStale" : "instanceError",
        );

        return;
      }
      setEditing(false);
      feedback?.success({
        mutationId: `${endpoint}:${instance.expectedInstallId}:${instance.revision}`,
        message: t("instanceSaved"),
      });
      router.refresh();
    } catch {
      setError("instanceError");
    } finally {
      setSaving(false);
    }
  }

  function begin(): void {
    setDraft(prompt);
    setAdditions(instance.additionalMcpRefs);
    setNativeSubagentPolicy(instance.nativeSubagentPolicy ?? "inherited");
    setRestore(false);
    setError(null);
    setEditing(true);
  }

  return (
    <section aria-label={t("instancePrompt")} className="space-y-3">
      <div className="flex items-center gap-2">
        <strong>{t("instancePrompt")}</strong>
        {instance.diverged ? (
          <Tooltip>
            <Button
              isIconOnly
              aria-expanded={showDiff}
              aria-label={t("instanceDiverged")}
              size="sm"
              variant="ghost"
              onPress={() => setShowDiff(!showDiff)}
            >
              <ExclamationCircleIcon
                aria-hidden="true"
                className="size-4 text-attention"
              />
            </Button>
            <Tooltip.Content>{t("instanceDiverged")}</Tooltip.Content>
          </Tooltip>
        ) : null}
        {canEdit && !editing ? (
          <Button size="sm" variant="secondary" onPress={begin}>
            {t("instanceEdit")}
          </Button>
        ) : null}
      </div>
      {showDiff && instance.diverged ? (
        <RawDiff diff={promptDiff(instance.packagePrompt, prompt)} />
      ) : null}
      {editing ? (
        <TextareaField
          aria-label={t("instancePrompt")}
          disabled={saving}
          inputClassName="min-h-48"
          maxLength={65536}
          value={draft}
          onChange={(value) => {
            setRestore(false);
            setDraft(value);
          }}
        />
      ) : (
        <pre className="max-h-[65vh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-line bg-paper p-4 text-sm">
          {prompt}
        </pre>
      )}
      {inherited.size > 0 ? (
        <div className="space-y-1">
          <span>{t("instanceInheritedMcps")}</span>
          <ul>
            {[...inherited].map((ref) => (
              <li key={ref} className="font-mono text-sm">
                {ref}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {refs.length > 0 ? (
        <fieldset className="flex flex-wrap gap-3">
          <legend>{t("instanceMcps")}</legend>
          {refs.map((ref) => (
            <CheckboxField
              key={ref}
              isDisabled={!editing || saving}
              isSelected={(editing
                ? additions
                : instance.additionalMcpRefs
              ).includes(ref)}
              onChange={(selected) =>
                setAdditions((current) =>
                  selected
                    ? [...current, ref].sort()
                    : current.filter((value) => value !== ref),
                )
              }
            >
              {instance.inactiveAdditionalMcpRefs.includes(ref)
                ? t("instanceInactiveMcp", { ref })
                : ref}
            </CheckboxField>
          ))}
        </fieldset>
      ) : null}
      {instance.nativeSubagentPolicy !== undefined ? (
        <div className="space-y-1.5 rounded-xl border border-line bg-paper p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink">
              {t("nativeSubagentPolicyLabel")}
            </span>
            {editing ? (
              <div
                aria-label={t("nativeSubagentPolicyLabel")}
                className="flex flex-wrap items-center gap-2"
                role="group"
              >
                {(["inherited", "allowed", "forbidden"] as const).map(
                  (option) => {
                    const forbiddenBlocked =
                      option === "forbidden" &&
                      instance.nativeSubagentProhibitionAvailable !== true;

                    return (
                      <Button
                        key={option}
                        aria-pressed={nativeSubagentPolicy === option}
                        isDisabled={saving || forbiddenBlocked}
                        size="sm"
                        variant={
                          nativeSubagentPolicy === option
                            ? "primary"
                            : "secondary"
                        }
                        onPress={() => setNativeSubagentPolicy(option)}
                      >
                        {t(`nativeSubagentPolicy.${option}`)}
                      </Button>
                    );
                  },
                )}
              </div>
            ) : (
              <span className="font-mono text-mute">
                {t(
                  `nativeSubagentPolicy.${instance.nativeSubagentPolicy ?? "inherited"}`,
                )}
              </span>
            )}
          </div>
          {instance.nativeSubagentProhibitionAvailable !== true ? (
            <p className="m-0 text-mute">
              {t("nativeSubagentProhibitionUnavailable")}
            </p>
          ) : null}
        </div>
      ) : null}
      {editing ? (
        <div className="flex gap-2">
          {instance.promptOverridden ? (
            <Button
              isDisabled={saving}
              size="sm"
              variant="secondary"
              onPress={() => {
                setDraft(instance.packagePrompt);
                setRestore(true);
              }}
            >
              {t("instanceRestore")}
            </Button>
          ) : null}
          <Button
            isDisabled={
              !draft.trim() ||
              (!restore &&
                draft === prompt &&
                JSON.stringify(additions) ===
                  JSON.stringify(instance.additionalMcpRefs) &&
                nativeSubagentPolicy ===
                  (instance.nativeSubagentPolicy ?? "inherited"))
            }
            isPending={saving}
            size="sm"
            onPress={() => void save()}
          >
            {t("instanceSave")}
          </Button>
          <Button
            isDisabled={saving}
            size="sm"
            variant="ghost"
            onPress={() => {
              setEditing(false);
              setError(null);
            }}
          >
            {t("instanceCancel")}
          </Button>
        </div>
      ) : null}
      {error ? (
        <p className="m-0 text-xs text-danger" role="alert">
          {t(error)}
        </p>
      ) : null}
    </section>
  );
}
