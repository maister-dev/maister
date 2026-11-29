"use client";

import type { ProjectRunner } from "@/lib/queries/project";
import type { ReactElement } from "react";

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";

type Props = {
  projectSlug: string;
  runners: ProjectRunner[];
  defaultRunnerId: string | null;
  effectiveDefaultRunnerId: string | null;
  defaultRunnerSource: "project" | "platform" | null;
};

async function patchJson(url: string, body: unknown): Promise<void> {
  const response = await fetch(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error("request failed");
  }
}

function readinessClass(status: ProjectRunner["readinessStatus"]): string {
  if (status === "Ready") return "text-emerald-700";
  if (status === "NotReady") return "text-red-700";

  return "text-mute";
}

export function ProjectRunnerSettingsControl({
  projectSlug,
  runners,
  defaultRunnerId,
  effectiveDefaultRunnerId,
  defaultRunnerSource,
}: Props): ReactElement {
  const t = useTranslations("settings");
  const [selectedRunnerId, setSelectedRunnerId] = useState(
    defaultRunnerId ?? "inherit",
  );
  const [savedRunnerId, setSavedRunnerId] = useState(defaultRunnerId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectedEffectiveRunnerId =
    selectedRunnerId === "inherit"
      ? effectiveDefaultRunnerId
      : selectedRunnerId;
  const selectedRunner = useMemo(
    () => runners.find((runner) => runner.id === selectedEffectiveRunnerId),
    [runners, selectedEffectiveRunnerId],
  );
  const savedSelectValue = savedRunnerId ?? "inherit";

  async function save(): Promise<void> {
    setPending(true);
    setError(null);
    const nextRunnerId =
      selectedRunnerId === "inherit" ? null : selectedRunnerId;

    try {
      await patchJson(
        `/api/projects/${encodeURIComponent(projectSlug)}/settings`,
        { runnerId: nextRunnerId },
      );
      setSavedRunnerId(nextRunnerId);
    } catch {
      setError(t("requestFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mb-4 rounded-[8px] border border-line bg-paper px-[18px] py-[15px]">
      <div className="flex flex-wrap items-end gap-3">
        <SelectField
          label={t("projectDefaultRunner")}
          options={[
            { value: "inherit", label: t("inheritPlatformDefault") },
            ...runners.map((runner) => ({
              value: String(runner.id),
              label: runner.label,
              disabled: !runner.enabled || runner.readinessStatus !== "Ready",
            })),
          ]}
          size="sm"
          value={selectedRunnerId}
          onChange={(nextValue) => setSelectedRunnerId(nextValue)}
        />
        <Button
          disabled={pending || selectedRunnerId === savedSelectValue}
          size="sm"
          type="button"
          variant="primary"
          onClick={() => void save()}
        >
          {t("save")}
        </Button>
      </div>
      <div className="mt-2 flex flex-wrap gap-2 font-mono text-[10.5px] tracking-[0.02em] text-mute">
        <span>
          {t("effectiveRunner")}: {selectedRunner?.id ?? "-"}
        </span>
        <span>{defaultRunnerSource ?? "-"}</span>
        {selectedRunner ? (
          <span className={readinessClass(selectedRunner.readinessStatus)}>
            {selectedRunner.readinessStatus}
          </span>
        ) : null}
      </div>
      {error ? (
        <p className="m-0 mt-2 text-[12px] leading-[1.45] text-red-700">
          {error}
        </p>
      ) : null}
    </div>
  );
}
