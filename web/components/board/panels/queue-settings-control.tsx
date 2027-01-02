"use client";

import type { TaskQueueSettings } from "@/lib/tasks/queue-settings";
import type { Key, ReactElement } from "react";

import { CheckIcon } from "@heroicons/react/24/outline";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";

type Props = {
  projectSlug: string;
  taskQueueSettings: TaskQueueSettings | null;
  // The env-resolved default (resolveEdgeDrain with no project override), shown on
  // the "Inherit" option so an admin sees what inheriting actually yields — the env
  // default can be OFF (Codex-3).
  envEdgeDrainDefault: boolean;
};

type EdgeDrainChoice = "inherit" | "on" | "off";
type AllowAgentAutoChoice = "off" | "on";

function initialEdgeDrainChoice(
  settings: TaskQueueSettings | null,
): EdgeDrainChoice {
  if (settings?.edgeDrain === undefined) return "inherit";

  return settings.edgeDrain ? "on" : "off";
}

function initialAllowAgentAutoChoice(
  settings: TaskQueueSettings | null,
): AllowAgentAutoChoice {
  return settings?.allowAgentAutoLaunch === true ? "on" : "off";
}

// Canonical comparison key for the dirty-state gate: two settings that resolve to
// the same effective override compare equal regardless of object identity / key order.
function settingsKey(settings: TaskQueueSettings | null): string {
  if (!settings || Object.keys(settings).length === 0) {
    return "e:-|m:-|a:false";
  }

  return `e:${settings.edgeDrain ?? "-"}|m:${settings.maxInFlightAuto ?? "-"}|a:${settings.allowAgentAutoLaunch === true ? "true" : "false"}`;
}

// PostgreSQL JSONB disregards key order but distinguishes null, omitted keys
// and explicit false. Preserve those distinctions when comparing saved props.
function storedKey(settings: TaskQueueSettings | null): string {
  return settings === null
    ? "null"
    : JSON.stringify([settings.edgeDrain, settings.maxInFlightAuto, settings.allowAgentAutoLaunch]);
}

// Build the override from ONLY explicitly-set inputs. An absent key inherits the
// env default (resolveEdgeDrain: `override?.edgeDrain ?? env`), so "Inherit" omits
// edgeDrain — never write `{edgeDrain:true}` on an env-off deployment (Codex-3).
// `allowAgentAutoLaunch` defaults false (DAR-06) and is only stored when explicitly on.
// Returns "invalid" when maxInFlightAuto is present but not a positive integer.
function buildSettings(
  edgeDrain: EdgeDrainChoice,
  maxInFlightAuto: string,
  allowAgentAutoLaunch: AllowAgentAutoChoice,
): TaskQueueSettings | null | "invalid" {
  const settings: TaskQueueSettings = {};

  if (edgeDrain !== "inherit") settings.edgeDrain = edgeDrain === "on";

  const trimmed = maxInFlightAuto.trim();

  if (trimmed !== "") {
    const parsed = Number(trimmed);

    if (!Number.isSafeInteger(parsed) || parsed < 1) return "invalid";

    settings.maxInFlightAuto = parsed;
  }

  if (allowAgentAutoLaunch === "on") {
    settings.allowAgentAutoLaunch = true;
  }

  return Object.keys(settings).length === 0 ? null : settings;
}

function selectedValue<T extends string>(key: Key | null, fallback: T): T {
  if (key === null) return fallback;

  return String(key) as T;
}

export function QueueSettingsControl({
  projectSlug,
  taskQueueSettings,
  envEdgeDrainDefault,
}: Props): ReactElement {
  const t = useTranslations("settings");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const propsKey = storedKey(taskQueueSettings);
  const [syncedPropsKey, setSyncedPropsKey] = useState(propsKey);
  const [edgeDrain, setEdgeDrain] = useState<EdgeDrainChoice>(
    initialEdgeDrainChoice(taskQueueSettings),
  );
  const [allowAgentAutoLaunch, setAllowAgentAutoLaunch] =
    useState<AllowAgentAutoChoice>(
      initialAllowAgentAutoChoice(taskQueueSettings),
    );
  const [maxInFlightAuto, setMaxInFlightAuto] = useState(
    taskQueueSettings?.maxInFlightAuto != null
      ? String(taskQueueSettings.maxInFlightAuto)
      : "",
  );
  const [saved, setSaved] = useState(taskQueueSettings);
  const [refreshing, startRefresh] = useTransition();
  const [conflict, setConflict] = useState(false);
  const savedKey = settingsKey(saved);
  const [pending, setPending] = useState(false);
  const [showSaved, setShowSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function loadCurrentSettings(): void {
    setSaved(taskQueueSettings);
    setEdgeDrain(initialEdgeDrainChoice(taskQueueSettings));
    setAllowAgentAutoLaunch(initialAllowAgentAutoChoice(taskQueueSettings));
    setMaxInFlightAuto(taskQueueSettings?.maxInFlightAuto?.toString() ?? "");
    setError(null);
    setConflict(false);
    setShowSaved(false);
  }

  const current = buildSettings(
    edgeDrain,
    maxInFlightAuto,
    allowAgentAutoLaunch,
  );
  const currentKey = current === "invalid" ? "invalid" : settingsKey(current);
  const changed = currentKey !== savedKey;

  if (propsKey !== syncedPropsKey) {
    setSyncedPropsKey(propsKey);
    if (propsKey === storedKey(saved)) setConflict(false);
    else if (changed) setConflict(true);
    else loadCurrentSettings();
  }

  const edgeDrainOptions: Array<{ id: EdgeDrainChoice; label: string }> = [
    {
      id: "inherit",
      label: t("queueEdgeDrainInherit", {
        value: envEdgeDrainDefault
          ? t("queueEdgeDrainOn")
          : t("queueEdgeDrainOff"),
      }),
    },
    { id: "on", label: t("queueEdgeDrainOn") },
    { id: "off", label: t("queueEdgeDrainOff") },
  ];

  const allowAgentAutoOptions: Array<{
    id: AllowAgentAutoChoice;
    label: string;
  }> = [
    { id: "off", label: t("queueAllowAgentAutoLaunchOff") },
    { id: "on", label: t("queueAllowAgentAutoLaunchOn") },
  ];

  function onEdit(next: () => void): void {
    setShowSaved(false);
    next();
  }

  async function save(): Promise<void> {
    if (conflict) return;
    if (current === "invalid") {
      setError(t("queueMaxInFlightInvalid"));

      return;
    }

    setPending(true);
    setError(null);

    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectSlug)}/settings`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ taskQueueSettings: current, expectedTaskQueueSettings: saved }),
        },
      );

      if (
        response.status === 409 &&
        ((await response.clone().json().catch(() => null)) as {
          details?: { reason?: string };
        } | null)?.details?.reason === "task_queue_settings_changed"
      ) {
        setConflict(true);
        startRefresh(() => router.refresh());

        return;
      }
      if (!response.ok) {
        setError(await readApiError(response, tApiErrors));

        return;
      }
      setConflict(false);
      setSaved(current);
      setShowSaved(true);
      router.refresh();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-label={t("queueSettingsTitle")} className="mb-4 rounded-[8px] border border-line bg-paper px-[18px] py-[15px]">
      <div className="mb-1 text-[13px] font-semibold tracking-[-0.005em] text-ink">
        {t("queueSettingsTitle")}
      </div>
      <p className="m-0 mb-3 font-mono text-[10.5px] leading-[1.5] tracking-[0.02em] text-mute">
        {t("queueSettingsHint")}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[200px]">
          <SelectField
            label={t("queueEdgeDrain")}
            options={edgeDrainOptions.map((option) => ({
              value: String(option.id),
              label: option.label,
            }))}
            size="sm"
            value={edgeDrain}
            onChange={(key) =>
              onEdit(() =>
                setEdgeDrain(selectedValue<EdgeDrainChoice>(key, edgeDrain)),
              )
            }
          />
        </div>
        <div className="min-w-[200px]">
          <SelectField
            label={t("queueAllowAgentAutoLaunch")}
            options={allowAgentAutoOptions.map((option) => ({
              value: String(option.id),
              label: option.label,
            }))}
            size="sm"
            value={allowAgentAutoLaunch}
            onChange={(key) =>
              onEdit(() =>
                setAllowAgentAutoLaunch(
                  selectedValue<AllowAgentAutoChoice>(
                    key,
                    allowAgentAutoLaunch,
                  ),
                ),
              )
            }
          />
        </div>
        <div className="min-w-[200px]">
          <TextField
            inputMode="numeric"
            label={t("queueMaxInFlightAuto")}
            min={1}
            placeholder={t("queueMaxInFlightUnbounded")}
            size="sm"
            type="number"
            value={maxInFlightAuto}
            onChange={(nextValue) =>
              onEdit(() => setMaxInFlightAuto(nextValue))
            }
          />
        </div>
        <Button
          isDisabled={pending || !changed || conflict}
          size="sm"
          type="button"
          variant="primary"
          onClick={() => void save()}
        >
          {pending ? t("saving") : t("save")}
        </Button>
        {showSaved && !changed ? (
          <span
            aria-label={t("queueSaved")}
            className="flex items-center text-good"
            role="status"
            title={t("queueSaved")}
          >
            <CheckIcon className="h-5 w-5" />
          </span>
        ) : null}
      </div>
      <p className="m-0 mt-2 font-mono text-[10px] leading-[1.5] text-mute">
        {t("queueEdgeDrainHelp")} · {t("queueAllowAgentAutoLaunchHelp")} ·{" "}
        {t("queueMaxInFlightAutoHelp")}
      </p>
      {conflict ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-attention" role="alert">
          {t("queueSettingsChanged")}
          <Button isDisabled={refreshing || pending} size="sm" type="button" variant="secondary" onClick={loadCurrentSettings}>
            {t("queueLoadLatest")}
          </Button>
        </div>
      ) : null}
      {error ? (
        <p
          className="m-0 mt-2 text-[12px] leading-[1.45] text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}
