"use client";

import type { Key, ReactElement } from "react";
import type {
  DeliveryPolicyPush,
  DeliveryPolicyStrategy,
  DeliveryPolicyTrigger,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";

type Props = {
  projectSlug: string;
  projectMainBranch: string;
  defaultPolicy: StoredDeliveryPolicy | null;
};

type SelectOption<T extends string> = {
  id: T;
  label: string;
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

function selectedValue<T extends string>(key: Key | null, fallback: T): T {
  if (key === null) return fallback;

  return String(key) as T;
}

function PolicySelect<T extends string>(props: {
  label: string;
  value: T;
  options: Array<SelectOption<T>>;
  onChange: (value: T) => void;
}): ReactElement {
  const labelId = useId();

  return (
    <>
      <span className="sr-only" id={labelId}>
        {props.label}
      </span>
      <SelectField
        aria-label={props.label}
        options={props.options.map((option) => ({
          value: String(option.id),
          label: option.label,
        }))}
        size="sm"
        value={props.value}
        onChange={(key) => props.onChange(selectedValue(key, props.value))}
      />
    </>
  );
}

export function DeliveryPolicySettingsControl({
  projectSlug,
  projectMainBranch,
  defaultPolicy,
}: Props): ReactElement {
  const t = useTranslations("settings");
  const headingId = useId();
  const [strategy, setStrategy] = useState<DeliveryPolicyStrategy>(
    defaultPolicy?.strategy ?? "merge",
  );
  const [push, setPush] = useState<DeliveryPolicyPush>(
    defaultPolicy?.push ?? "never",
  );
  const [trigger, setTrigger] = useState<DeliveryPolicyTrigger>(
    defaultPolicy?.trigger ?? "manual",
  );
  const [targetBranch, setTargetBranch] = useState(
    defaultPolicy?.targetBranch ?? "",
  );
  const [savedPolicy, setSavedPolicy] = useState(defaultPolicy);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextPolicy = {
    strategy,
    push,
    trigger,
    targetBranch: targetBranch.trim().length > 0 ? targetBranch.trim() : null,
  };
  const saved = JSON.stringify(savedPolicy ?? null);
  const current = JSON.stringify(nextPolicy);
  const changed = current !== saved;

  const strategyOptions: Array<SelectOption<DeliveryPolicyStrategy>> = [
    { id: "merge", label: t("deliveryStrategyMerge") },
    { id: "rebase_merge", label: t("deliveryStrategyRebaseMerge") },
    { id: "pull_request", label: t("deliveryStrategyPullRequest") },
    { id: "ai_rebase_merge", label: t("deliveryStrategyAiRebaseMerge") },
    ...(strategy === "publish_branch"
      ? [
          {
            id: "publish_branch" as const,
            label: t("deliveryStrategyPublishBranch"),
          },
        ]
      : []),
  ];
  const pushOptions: Array<SelectOption<DeliveryPolicyPush>> = [
    { id: "never", label: t("deliveryPushNever") },
    { id: "on_success", label: t("deliveryPushOnSuccess") },
  ];
  const triggerOptions: Array<SelectOption<DeliveryPolicyTrigger>> = [
    { id: "manual", label: t("deliveryTriggerManual") },
    { id: "auto_on_ready", label: t("deliveryTriggerAutoOnReady") },
  ];

  async function save(): Promise<void> {
    setPending(true);
    setError(null);

    try {
      await patchJson(
        `/api/projects/${encodeURIComponent(projectSlug)}/settings`,
        {
          deliveryPolicyDefault: nextPolicy,
        },
      );
      setSavedPolicy(nextPolicy);
    } catch {
      setError(t("requestFailed"));
    } finally {
      setPending(false);
    }
  }

  async function clear(): Promise<void> {
    setPending(true);
    setError(null);

    try {
      await patchJson(
        `/api/projects/${encodeURIComponent(projectSlug)}/settings`,
        {
          deliveryPolicyDefault: null,
        },
      );
      setSavedPolicy(null);
      setStrategy("merge");
      setPush("never");
      setTrigger("manual");
      setTargetBranch("");
    } catch {
      setError(t("requestFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      aria-labelledby={headingId}
      className="mb-4 rounded-[8px] border border-line bg-paper px-[18px] py-[15px]"
    >
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3
            className="m-0 text-[13px] font-semibold tracking-[-0.005em] text-ink"
            id={headingId}
          >
            {t("deliveryPolicyTitle")}
          </h3>
          <p className="m-0 mt-1 font-mono text-[10.5px] text-mute">
            {t("deliveryPolicyHint", { branch: projectMainBranch })}
          </p>
        </div>
        <span className="rounded-full border border-line bg-ivory px-2 py-[2px] font-mono text-[10px] font-bold tracking-[0.04em] text-mute">
          {savedPolicy ? t("projectOverride") : t("inheritPlatformDefault")}
        </span>
      </div>
      <div className="grid gap-3 md:grid-cols-4">
        <label className="flex flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS}>{t("deliveryStrategy")}</span>
          <PolicySelect
            label={t("deliveryStrategy")}
            options={strategyOptions}
            value={strategy}
            onChange={setStrategy}
          />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS}>{t("deliveryPush")}</span>
          <PolicySelect
            label={t("deliveryPush")}
            options={pushOptions}
            value={push}
            onChange={setPush}
          />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS}>{t("deliveryTrigger")}</span>
          <PolicySelect
            label={t("deliveryTrigger")}
            options={triggerOptions}
            value={trigger}
            onChange={setTrigger}
          />
        </label>
        <div className="flex flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS}>{t("deliveryTarget")}</span>
          <TextField
            aria-label={t("deliveryTarget")}
            placeholder={projectMainBranch}
            size="sm"
            value={targetBranch}
            onChange={(nextValue) => setTargetBranch(nextValue)}
          />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button
          className="border-line bg-ivory text-[12px] font-semibold text-ink"
          isDisabled={pending || savedPolicy === null}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void clear()}
        >
          {t("clearDefault")}
        </Button>
        <Button
          className="border-line bg-ink text-[12px] font-semibold text-paper"
          isDisabled={pending || !changed}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void save()}
        >
          {pending ? t("saving") : t("save")}
        </Button>
      </div>
      {error ? (
        <p className="m-0 mt-2 text-[12px] leading-[1.45] text-red-700">
          {error}
        </p>
      ) : null}
    </section>
  );
}
