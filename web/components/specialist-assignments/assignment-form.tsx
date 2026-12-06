"use client";

import type { FormEvent, ReactElement } from "react";
import type { SpecialistChoice } from "@/lib/specialist-assignments/workspace-view";

import clsx from "clsx";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { useImagePaste } from "@/components/attachments/use-image-paste";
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
  const imagePaste = useImagePaste({ disabled: sending });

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
    const stagedFiles = imagePaste.files;
    const deliveryPayload =
      stagedFiles.length > 0
        ? { ...request, filesFingerprint: imagePaste.fingerprint }
        : request;
    const idempotencyKey = knowledgeDeliveryKey(delivery, deliveryPayload);
    try {
      let assignment;
      if (stagedFiles.length > 0) {
        const formData = new FormData();
        formData.set(
          "payload",
          JSON.stringify({ ...request, idempotencyKey }),
        );
        for (const file of stagedFiles) {
          formData.append("files", file);
        }
        const response = await fetch("/api/specialist-assignments", {
          method: "POST",
          body: formData,
        });
        const body = await response.json().catch(() => null);
        if (!response.ok) {
          const err = new Error(
            typeof body?.message === "string"
              ? body.message
              : "Specialist assignment request failed",
          ) as Error & { status?: number; code?: string; reason?: string };
          err.status = response.status;
          err.code = typeof body?.code === "string" ? body.code : undefined;
          err.reason =
            typeof body?.details?.reason === "string"
              ? body.details.reason
              : undefined;
          throw err;
        }
        assignment = specialistAssignmentSchema.parse(body);
        imagePaste.clearFiles();
      } else {
        assignment = await sendKnowledgeRequest(
          "/api/specialist-assignments",
          "POST",
          {
            ...request,
            idempotencyKey,
          },
          specialistAssignmentSchema,
        );
      }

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
      className={clsx(
        "grid gap-4 rounded-xl border border-line bg-paper p-5 sm:grid-cols-2",
        imagePaste.isDragging && "ring-2 ring-inset ring-amber-line",
      )}
      onDragLeave={imagePaste.handleDragLeave}
      onDragOver={imagePaste.handleDragOver}
      onDrop={imagePaste.handleDrop}
      onPaste={imagePaste.handlePaste}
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
      <div className="flex flex-col gap-2 sm:col-span-2">
        <PastedImageStrip
          disabled={sending}
          errorReason={imagePaste.errorReason}
          files={imagePaste.files}
          previews={imagePaste.previews}
          onRemove={imagePaste.removeFile}
        />
        <div className="flex flex-wrap items-center gap-2">
          <ImageAttachButton
            disabled={sending}
            onFiles={(incoming) => void imagePaste.addFiles(incoming, "picker")}
          />
          <Button
            className="w-fit"
            isPending={sending}
            type="submit"
            variant="primary"
          >
            {t("submit")}
          </Button>
        </div>
      </div>
      {error ? (
        <p className="text-sm text-danger sm:col-span-2" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
