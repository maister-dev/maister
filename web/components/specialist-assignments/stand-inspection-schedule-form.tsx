"use client";

import type { FormEvent, ReactElement } from "react";
import type { KnowledgeDelivery } from "@/components/brain/knowledge-client";
import type { StandInspectionSelector } from "@/lib/stand-operations/scheduled-inspection-types";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField, TextareaField } from "@/components/ui/text-field";
import {
  createStandInspectionSchedule,
  disableStandInspectionSchedule,
} from "@/app/(app)/settings/specialists/actions";
import {
  knowledgeClientErrorKey,
  knowledgeDeliveryKey,
} from "@/components/brain/knowledge-client";
import { MaisterError } from "@/lib/errors-core";

export function StandInspectionScheduleForm({
  companyId,
  inspectors,
  components,
}: {
  companyId: string;
  inspectors: readonly Readonly<{ id: string; name: string }>[];
  components: readonly StandInspectionSelector[];
}): ReactElement {
  const t = useTranslations("specialistAssignments");
  const knowledge = useTranslations("knowledge");
  const [selectionErrors, setSelectionErrors] = useState({
    inspector: false,
    component: false,
  });
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const delivery = useRef<KnowledgeDelivery | null>(null);
  const [state, setState] = useState<"idle" | "pending" | "saved" | "refused">(
    "idle",
  );

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (state === "pending") return;
    const form = new FormData(event.currentTarget);
    const inspector = inspectors.find(({ id }) => id === form.get("inspector"));
    const appointment = components.find(
      ({ targetId, componentId }) =>
        form.get("component") === `${targetId}/${componentId}`,
    );

    setSelectionErrors({ inspector: !inspector, component: !appointment });
    if (!inspector || !appointment) {
      setErrorCode(null);
      setState("idle");

      return;
    }
    const body = {
      owner: { kind: "company" as const, companyId },
      specialistBindingId: inspector.id,
      cronExpr: String(form.get("cron") ?? ""),
      timezone: String(form.get("timezone") ?? ""),
      requestAtLaunch: String(form.get("request") ?? ""),
      standInspection: appointment,
      enabled: true,
    };

    setState("pending");
    try {
      const result = await createStandInspectionSchedule({
        ...body,
        idempotencyKey: knowledgeDeliveryKey(delivery, body),
      });

      if (!result.ok) throw new MaisterError(result.code, "Schedule refused");
      setState("saved");
    } catch (error) {
      setErrorCode(knowledge(knowledgeClientErrorKey(error)));
      setState("refused");
    }
  }

  return (
    <form
      className="space-y-4 rounded-xl border border-line bg-paper p-5"
      onSubmit={submit}
    >
      <h2 className="font-semibold">{t("scheduleInspection")}</h2>
      <SelectField
        required
        defaultValue={inspectors[0]?.id ?? ""}
        disabled={state === "pending"}
        errorMessage={
          selectionErrors.inspector ? t("selectSpecialist") : undefined
        }
        label={t("specialist")}
        name="inspector"
        options={inspectors.map(({ id, name }) => ({ value: id, label: name }))}
        size="sm"
        onChange={() =>
          setSelectionErrors((current) => ({ ...current, inspector: false }))
        }
      />
      <SelectField
        required
        defaultValue={
          components[0]
            ? `${components[0].targetId}/${components[0].componentId}`
            : ""
        }
        disabled={state === "pending"}
        errorMessage={
          selectionErrors.component ? t("selectInspectionComponent") : undefined
        }
        label={t("target")}
        name="component"
        options={components.map(({ targetId, componentId }) => ({
          value: `${targetId}/${componentId}`,
          label: `${componentId} · ${targetId}`,
        }))}
        size="sm"
        onChange={() =>
          setSelectionErrors((current) => ({ ...current, component: false }))
        }
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField
          required
          label={t("inspectionCron")}
          maxLength={128}
          name="cron"
          size="sm"
        />
        <TextField
          required
          defaultValue="UTC"
          label={t("inspectionTimezone")}
          maxLength={64}
          name="timezone"
          size="sm"
        />
      </div>
      <TextareaField
        required
        label={t("inspectionRequest")}
        maxLength={8000}
        name="request"
        rows={3}
        size="sm"
      />
      <Button isPending={state === "pending"} type="submit" variant="primary">
        {t("enableInspection")}
      </Button>
      {state === "saved" ? (
        <p className="text-sm" role="status">
          {t("inspectionSaved")}
        </p>
      ) : null}
      {state === "refused" ? (
        <p className="text-sm text-danger" role="alert">
          {errorCode ?? t("inspectionRefused")}
        </p>
      ) : null}
    </form>
  );
}

export function DisableStandInspection({
  companyId,
  scheduleId,
  revision,
}: {
  companyId: string;
  scheduleId: string;
  revision: number;
}): ReactElement {
  const t = useTranslations("specialistAssignments");
  const knowledge = useTranslations("knowledge");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function disable(): Promise<void> {
    setError(null);
    setPending(true);
    try {
      const outcome = await disableStandInspectionSchedule({
        companyId,
        scheduleId,
        revision,
      });

      if (!outcome.ok)
        throw new MaisterError(outcome.code, "Unable to disable this schedule");
    } catch (error) {
      setError(knowledge(knowledgeClientErrorKey(error)));
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Button
        isPending={pending}
        size="sm"
        variant="secondary"
        onPress={disable}
      >
        {t("disableInspection")}
      </Button>
      {error ? (
        <span className="text-danger" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}
