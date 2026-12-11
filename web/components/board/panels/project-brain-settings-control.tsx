"use client";

import type { Key, ReactElement } from "react";

import { CheckIcon } from "@heroicons/react/24/outline";
import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";

type Props = {
  projectSlug: string;
  brainEnabled: boolean;
  indexingProfile: BrainIndexingProfile;
  homeResolution: BrainHomeResolution;
  projectionFlowId: string | null;
  autonomyDefaults: BrainAutonomyPolicy;
  flows: Array<{ id: string; ref: string }>;
  ambientMemoryEnabled?: boolean | null;
  knowledgeLanguage?: "en" | "ru" | null;
  suggestLessonsFromTaskRuns?: boolean;
};

type AutonomyDecision = "manual" | "auto_draft";
type AutonomyPolicyKey = "rule.low" | "skill.low" | "flow.low";
type BrainAutonomyPolicy = Partial<Record<AutonomyPolicyKey, AutonomyDecision>>;
type BrainHomeKind = "decision" | "direction";
type BrainHomeValue = "owned" | "indexed";
type BrainHomeSelection = BrainHomeValue | "default";
type BrainHomeResolution = Partial<Record<BrainHomeKind, BrainHomeValue>>;
type BrainHomeState = Record<BrainHomeKind, BrainHomeSelection>;
type BrainIndexingProfile = "docs" | "docs_source" | "all";

const AUTONOMY_CONTROLS: Array<{ key: AutonomyPolicyKey; labelKey: string }> = [
  { key: "rule.low", labelKey: "brainAutonomyRuleLow" },
  { key: "skill.low", labelKey: "brainAutonomySkillLow" },
  { key: "flow.low", labelKey: "brainAutonomyFlowLow" },
];
const HOME_CONTROLS: Array<{ key: BrainHomeKind; labelKey: string }> = [
  { key: "decision", labelKey: "brainHomeDecision" },
  { key: "direction", labelKey: "brainHomeDirection" },
];
const NO_PROJECTION_FLOW = "__none__";

function normalizePolicy(policy: BrainAutonomyPolicy): BrainAutonomyPolicy {
  return AUTONOMY_CONTROLS.reduce<BrainAutonomyPolicy>((acc, control) => {
    acc[control.key] = policy[control.key] ?? "manual";

    return acc;
  }, {});
}

function policyKey(policy: BrainAutonomyPolicy): string {
  return AUTONOMY_CONTROLS.map((control) => {
    const decision = policy[control.key] ?? "manual";

    return `${control.key}:${decision}`;
  }).join("|");
}

function normalizeHomeState(
  homeResolution: BrainHomeResolution,
): BrainHomeState {
  return HOME_CONTROLS.reduce<BrainHomeState>(
    (acc, control) => {
      acc[control.key] = homeResolution[control.key] ?? "default";

      return acc;
    },
    { decision: "default", direction: "default" },
  );
}

function homeResolutionFromState(state: BrainHomeState): BrainHomeResolution {
  return HOME_CONTROLS.reduce<BrainHomeResolution>((acc, control) => {
    const value = state[control.key];

    if (value !== "default") acc[control.key] = value;

    return acc;
  }, {});
}

function homeKey(homeResolution: BrainHomeResolution): string {
  return HOME_CONTROLS.map((control) => {
    const value = homeResolution[control.key] ?? "default";

    return `${control.key}:${value}`;
  }).join("|");
}

async function patchJson(url: string, body: unknown): Promise<void> {
  const response = await fetch(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      message?: string;
    } | null;

    throw new Error(payload?.message ?? `request failed: ${response.status}`);
  }
}

export function ProjectBrainSettingsControl({
  projectSlug,
  brainEnabled,
  indexingProfile,
  homeResolution,
  projectionFlowId,
  autonomyDefaults,
  flows,
  ambientMemoryEnabled = null,
  knowledgeLanguage = null,
  suggestLessonsFromTaskRuns = false,
}: Props): ReactElement {
  const t = useTranslations("settings");
  const labelId = useId();
  const profileId = useId();
  const homeId = useId();
  const projectionId = useId();
  const autonomyId = useId();
  const [ambient, setAmbient] = useState(ambientMemoryEnabled);
  const [savedAmbient, setSavedAmbient] = useState(ambientMemoryEnabled);
  const [language, setLanguage] = useState(knowledgeLanguage);
  const [savedLanguage, setSavedLanguage] = useState(knowledgeLanguage);
  const [suggest, setSuggest] = useState(suggestLessonsFromTaskRuns);
  const [savedSuggest, setSavedSuggest] = useState(suggestLessonsFromTaskRuns);
  const [enabled, setEnabled] = useState(brainEnabled);
  const [savedEnabled, setSavedEnabled] = useState(brainEnabled);
  const [profile, setProfile] = useState<BrainIndexingProfile>(indexingProfile);
  const [savedProfile, setSavedProfile] =
    useState<BrainIndexingProfile>(indexingProfile);
  const [home, setHome] = useState<BrainHomeState>(
    normalizeHomeState(homeResolution),
  );
  const [savedHomeKey, setSavedHomeKey] = useState(homeKey(homeResolution));
  const [projection, setProjection] = useState(
    projectionFlowId ?? NO_PROJECTION_FLOW,
  );
  const [savedProjection, setSavedProjection] = useState(
    projectionFlowId ?? NO_PROJECTION_FLOW,
  );
  const [policy, setPolicy] = useState<BrainAutonomyPolicy>(
    normalizePolicy(autonomyDefaults),
  );
  const [savedPolicyKey, setSavedPolicyKey] = useState(
    policyKey(normalizePolicy(autonomyDefaults)),
  );
  const [pending, setPending] = useState(false);
  const [showSaved, setShowSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentHomeResolution = homeResolutionFromState(home);
  const currentHomeKey = homeKey(currentHomeResolution);
  const currentPolicyKey = policyKey(policy);
  const changed =
    language !== savedLanguage ||
    suggest !== savedSuggest ||
    ambient !== savedAmbient ||
    enabled !== savedEnabled ||
    profile !== savedProfile ||
    currentHomeKey !== savedHomeKey ||
    projection !== savedProjection ||
    currentPolicyKey !== savedPolicyKey;

  const options: Array<{ id: string; label: string }> = [
    { id: "on", label: t("brainEnabledOn") },
    { id: "off", label: t("brainEnabledOff") },
  ];
  const autonomyOptions: Array<{ id: AutonomyDecision; label: string }> = [
    { id: "manual", label: t("brainAutonomyManual") },
    { id: "auto_draft", label: t("brainAutonomyAutoDraft") },
  ];
  const homeOptions: Array<{ id: BrainHomeSelection; label: string }> = [
    { id: "default", label: t("brainHomeDefault") },
    { id: "owned", label: t("brainHomeOwned") },
    { id: "indexed", label: t("brainHomeIndexed") },
  ];
  const flowOptions: Array<{ id: string; label: string }> = [
    { id: NO_PROJECTION_FLOW, label: t("brainProjectionFlowNone") },
    ...flows.map((flow) => ({ id: flow.id, label: flow.ref })),
  ];
  const profileOptions: Array<{ id: BrainIndexingProfile; label: string }> = [
    { id: "docs", label: t("brainIndexingProfileDocs") },
    { id: "docs_source", label: t("brainIndexingProfileDocsSource") },
    { id: "all", label: t("brainIndexingProfileAll") },
  ];

  function setDecision(
    key: AutonomyPolicyKey,
    decision: AutonomyDecision,
  ): void {
    setShowSaved(false);
    setPolicy((prev) => ({ ...prev, [key]: decision }));
  }

  function setHomeResolution(
    key: BrainHomeKind,
    value: BrainHomeSelection,
  ): void {
    setShowSaved(false);
    setHome((prev) => ({ ...prev, [key]: value }));
  }

  async function save(): Promise<void> {
    setPending(true);
    setError(null);

    try {
      const body: Record<string, unknown> = {};

      if (language !== savedLanguage) body.knowledgeLanguage = language;
      if (suggest !== savedSuggest) body.suggestLessonsFromTaskRuns = suggest;
      if (ambient !== savedAmbient) body.ambientMemoryEnabled = ambient;
      if (enabled !== savedEnabled) body.brainEnabled = enabled;
      if (profile !== savedProfile) body.brainIndexingProfile = profile;
      if (currentHomeKey !== savedHomeKey) {
        body.homeResolution = currentHomeResolution;
      }
      if (projection !== savedProjection) {
        body.projectionFlowId =
          projection === NO_PROJECTION_FLOW ? null : projection;
      }
      if (currentPolicyKey !== savedPolicyKey) {
        body.autonomyDefaults = normalizePolicy(policy);
      }

      await patchJson(
        `/api/projects/${encodeURIComponent(projectSlug)}/settings`,
        body,
      );
      setSavedAmbient(ambient);
      setSavedLanguage(language);
      setSavedSuggest(suggest);
      setSavedEnabled(enabled);
      setSavedProfile(profile);
      setSavedHomeKey(currentHomeKey);
      setSavedProjection(projection);
      setSavedPolicyKey(currentPolicyKey);
      setShowSaved(true);
    } catch {
      setError(t("requestFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      className="mb-4 scroll-mt-4 rounded-[8px] border border-line bg-paper px-[18px] py-[15px]"
      id="project-brain-settings"
    >
      <div className="mb-1 text-[13px] font-semibold tracking-[-0.005em] text-ink">
        {t("brainProjectTitle")}
      </div>
      <p className="m-0 mb-3 font-mono text-[10.5px] leading-[1.5] tracking-[0.02em] text-mute">
        {t("brainProjectHint")}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-[200px] flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS}>{t("brainEnabledLabel")}</span>
          <span className="sr-only" id={labelId}>
            {t("brainEnabledLabel")}
          </span>
          <SelectField
            aria-label={t("brainEnabledLabel")}
            options={options.map((option) => ({
              value: String(option.id),
              label: option.label,
            }))}
            size="sm"
            value={enabled ? "on" : "off"}
            onChange={(key: Key | null) => {
              setShowSaved(false);
              setEnabled(key === null ? enabled : String(key) === "on");
            }}
          />
        </div>
        <SelectField
          label={t("brainAmbientLabel")}
          options={[
            { value: "inherit", label: t("brainAmbientInherit") },
            { value: "on", label: t("brainEnabledOn") },
            { value: "off", label: t("brainEnabledOff") },
          ]}
          size="sm"
          value={ambient === null ? "inherit" : ambient ? "on" : "off"}
          onChange={(value) => {
            setShowSaved(false);
            setAmbient(value === "inherit" ? null : value === "on");
          }}
        />
        <SelectField
          isDisabled={pending}
          label={t("projectKnowledgeLanguage")}
          options={[
            { value: "inherit", label: t("workspaceInheritLanguage") },
            { value: "en", label: t("memoryAuthoringLangEn") },
            { value: "ru", label: t("memoryAuthoringLangRu") },
          ]}
          size="sm"
          value={language ?? "inherit"}
          onChange={(value) => {
            setShowSaved(false);
            setLanguage(value === "en" || value === "ru" ? value : null);
          }}
        />
        <SelectField
          isDisabled={pending}
          label={t("suggestLessonsFromTaskRuns")}
          options={options.map(({ id, label }) => ({ value: id, label }))}
          size="sm"
          value={suggest ? "on" : "off"}
          onChange={(value) => {
            setShowSaved(false);
            setSuggest(value === "on");
          }}
        />
        <div className="flex min-w-[220px] flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS} id={profileId}>
            {t("brainIndexingProfile")}
          </span>
          <SelectField
            aria-label={t("brainIndexingProfile")}
            options={profileOptions.map((option) => ({
              value: String(option.id),
              label: option.label,
            }))}
            size="sm"
            value={profile}
            onChange={(key: Key | null) => {
              if (key === null) return;

              setShowSaved(false);
              setProfile(String(key) as BrainIndexingProfile);
            }}
          />
        </div>
        {HOME_CONTROLS.map((control, index) => {
          const labelElementId = `${homeId}-${index}`;

          return (
            <div
              key={control.key}
              className="flex min-w-[190px] flex-col gap-1.5"
            >
              <span className={FIELD_LABEL_CLASS} id={labelElementId}>
                {t(control.labelKey)}
              </span>
              <SelectField
                aria-label={t(control.labelKey)}
                options={homeOptions.map((option) => ({
                  value: String(option.id),
                  label: option.label,
                }))}
                size="sm"
                value={home[control.key]}
                onChange={(key: Key | null) => {
                  if (key === null) return;

                  setHomeResolution(
                    control.key,
                    String(key) as BrainHomeSelection,
                  );
                }}
              />
            </div>
          );
        })}
        <div className="flex min-w-[250px] flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS} id={projectionId}>
            {t("brainProjectionFlow")}
          </span>
          <SelectField
            aria-label={t("brainProjectionFlow")}
            options={flowOptions.map((option) => ({
              value: String(option.id),
              label: option.label,
            }))}
            size="sm"
            value={projection}
            onChange={(key: Key | null) => {
              if (key === null) return;

              setShowSaved(false);
              setProjection(String(key));
            }}
          />
        </div>
        {AUTONOMY_CONTROLS.map((control, index) => {
          const labelElementId = `${autonomyId}-${index}`;

          return (
            <div
              key={control.key}
              className="flex min-w-[190px] flex-col gap-1.5"
            >
              <span className={FIELD_LABEL_CLASS} id={labelElementId}>
                {t(control.labelKey)}
              </span>
              <SelectField
                aria-label={t(control.labelKey)}
                options={autonomyOptions.map((option) => ({
                  value: String(option.id),
                  label: option.label,
                }))}
                size="sm"
                value={policy[control.key] ?? "manual"}
                onChange={(key: Key | null) => {
                  if (key === null) return;

                  setDecision(control.key, String(key) as AutonomyDecision);
                }}
              />
            </div>
          );
        })}
        <Button
          className="border-line bg-ink text-[13px] font-semibold text-paper"
          isDisabled={pending || !changed}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void save()}
        >
          {pending ? t("saving") : t("save")}
        </Button>
        {showSaved && !changed ? (
          <span
            aria-label={t("brainProjectSaved")}
            className="flex items-center text-emerald-600"
            role="status"
            title={t("brainProjectSaved")}
          >
            <CheckIcon className="h-5 w-5" />
          </span>
        ) : null}
      </div>

      {error ? (
        <p
          className="m-0 mt-2 text-[12px] leading-[1.45] text-red-700"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
