"use client";

import type { FormEvent, ReactElement } from "react";
import type { SpecialistChoice } from "@/lib/specialist-assignments/workspace-view";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField, TextareaField } from "@/components/ui/text-field";
import {
  knowledgeClientErrorKey,
  knowledgeDeliveryKey,
  sendKnowledgeRequest,
  type KnowledgeDelivery,
} from "@/components/brain/knowledge-client";
import { specialistAssignmentSchema } from "@/lib/specialist-assignments/types";

export function SpecialistAssignmentForm({
  choices,
  targets,
}: {
  choices: readonly SpecialistChoice[];
  targets: readonly Readonly<{ id: string; componentIds: readonly string[] }>[];
}): ReactElement {
  const t = useTranslations("specialistAssignments");
  const knowledge = useTranslations("knowledge");
  const router = useRouter();
  const delivery = useRef<KnowledgeDelivery | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [selection, setSelection] = useState("");
  const selectedSpecialist = choices.find(({ id }) => id === selection);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending) return;
    const form = new FormData(event.currentTarget);
    const choice = choices.find(({ id }) => id === form.get("specialist"));
    const selected = String(form.get("component") ?? "");
    const target = targets.find(({ id }) => selected.startsWith(id + "/"));
    const component = target ? selected.slice(target.id.length + 1) : null;

    if (
      !choice ||
      (target &&
        (!choice.supportsStand ||
          !component ||
          !target.componentIds.includes(component)))
    ) {
      setError(knowledge("errorInput"));

      return;
    }
    const request = {
      owner: choice.owner,
      specialistBindingId: choice.id,
      objective: String(form.get("objective") ?? ""),
      expectedOutcome: String(form.get("outcome") ?? ""),
      input: [component ? `Component ID: ${component}` : "", form.get("input")]
        .filter(Boolean)
        .join("\n"),
      targetIds: target ? [target.id] : [],
      inputRefs: [],
      constraints: [],
      verification: target
        ? ["effect", "health"].map((kind) => ({
            kind,
            referenceId: target.id,
            required: true,
          }))
        : [],
    };

    setSending(true);
    setError(null);
    try {
      const assignment = await sendKnowledgeRequest(
        "/api/specialist-assignments",
        "POST",
        {
          ...request,
          idempotencyKey: knowledgeDeliveryKey(delivery, request),
        },
        specialistAssignmentSchema,
      );

      router.push(
        `/specialist-assignments/${encodeURIComponent(assignment.id)}`,
      );
    } catch (error) {
      setError(knowledge(knowledgeClientErrorKey(error)));
      setSending(false);
    }
  }

  return (
    <form
      className="grid gap-4 rounded-xl border border-line bg-paper p-5 sm:grid-cols-2"
      onSubmit={submit}
    >
      <SelectField
        required
        label={t("specialist")}
        name="specialist"
        options={[
          { value: "", label: t("selectSpecialist"), disabled: true },
          ...choices.map(({ id, name }) => ({
            value: String(id),
            label: name,
          })),
        ]}
        size="sm"
        value={selection}
        onChange={(nextValue) => setSelection(nextValue)}
      />
      {selectedSpecialist?.supportsStand && targets.length ? (
        <SelectField
          defaultValue=""
          label={t("target")}
          name="component"
          options={[
            { value: "", label: t("noTarget") },
            ...targets.flatMap(({ id, componentIds }) =>
              componentIds.map((component) => ({
                value: `${id}/${component}`,
                label: `${component} · ${id}`,
              })),
            ),
          ]}
          size="sm"
        />
      ) : null}
      <TextField
        required
        label={t("objective")}
        maxLength={8000}
        name="objective"
        size="sm"
      />
      <TextField
        required
        label={t("expectedOutcome")}
        maxLength={4000}
        name="outcome"
        size="sm"
      />
      <TextareaField
        label={t("input")}
        maxLength={7700}
        name="input"
        rows={3}
        size="sm"
      />
      {error ? (
        <p className="text-sm text-danger sm:col-span-2" role="alert">
          {error}
        </p>
      ) : null}
      <Button
        className="w-fit"
        isPending={sending}
        type="submit"
        variant="primary"
      >
        {t("submit")}
      </Button>
    </form>
  );
}
