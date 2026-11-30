"use client";

import type { CreateFlowInput } from "@/lib/local-packages/create-flow-contract";
import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { ModalSurface } from "@/components/ui/modal";
import { TextareaField } from "@/components/ui/text-field";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import {
  createFlowInputSchema,
  localPackageNameSchema,
} from "@/lib/local-packages/create-flow-contract";

type CreateFlowDialogMode = "new-package" | "add-flow";

type CreateFlowDialogSubmit =
  | { mode: "new-package"; name: string; flow: CreateFlowInput }
  | { mode: "add-flow"; flow: CreateFlowInput };

function parseOptionalArray(value: string): unknown[] | undefined {
  const trimmed = value.trim();

  if (trimmed === "") return undefined;
  const parsed: unknown = JSON.parse(trimmed);

  if (!Array.isArray(parsed)) {
    throw new Error("Expected a JSON array");
  }

  return parsed;
}

export function createFlowValidationErrorKey(
  path: readonly (string | number)[],
):
  | "invalidFlowId"
  | "invalidDisplayTitle"
  | "invalidSummary"
  | "invalidRouteWhen"
  | "invalidFields" {
  const field = path.join(".");

  if (field === "id") return "invalidFlowId";
  if (field === "metadata.title") return "invalidDisplayTitle";
  if (field === "metadata.summary") return "invalidSummary";
  if (field === "metadata.route_when") return "invalidRouteWhen";

  return "invalidFields";
}

// Shared canonical wizard for both package creation and the existing package
// composition screen. It deliberately maps form labels to `metadata` in
// flow.yaml; it never calls that metadata Markdown frontmatter.
export function CreateFlowDialog({
  mode,
  busy,
  requestError,
  onClose,
  onSubmit,
}: {
  mode: CreateFlowDialogMode;
  busy: boolean;
  requestError: string | null;
  onClose: () => void;
  onSubmit: (value: CreateFlowDialogSubmit) => Promise<void>;
}): ReactElement {
  const t = useTranslations("studio.local.createFlow");
  const tLocal = useTranslations("studio.local");
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [routeWhen, setRouteWhen] = useState("");
  const [labels, setLabels] = useState("");
  const [links, setLinks] = useState("");
  const [sources, setSources] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  async function submit(): Promise<void> {
    let parsedLinks: unknown[] | undefined;
    let parsedSources: unknown[] | undefined;

    try {
      parsedLinks = parseOptionalArray(links);
      parsedSources = parseOptionalArray(sources);
    } catch {
      setValidationError(t("invalidJson"));

      return;
    }

    const flow = createFlowInputSchema.safeParse({
      id,
      metadata: {
        title,
        summary,
        route_when: routeWhen,
        ...(labels.trim()
          ? {
              labels: labels
                .split(",")
                .map((label) => label.trim())
                .filter((label) => label.length > 0),
            }
          : {}),
        ...(parsedLinks ? { links: parsedLinks } : {}),
        ...(parsedSources ? { sources: parsedSources } : {}),
      },
    });

    if (!flow.success) {
      setValidationError(
        t(
          createFlowValidationErrorKey(
            (flow.error.issues[0]?.path ?? []).map(String),
          ),
        ),
      );

      return;
    }

    if (mode === "new-package") {
      const packageName = localPackageNameSchema.safeParse(name);

      if (!packageName.success) {
        setValidationError(t("invalidPackageName"));

        return;
      }

      setValidationError(null);
      await onSubmit({ mode, name: packageName.data, flow: flow.data });

      return;
    }

    setValidationError(null);
    await onSubmit({ mode, flow: flow.data });
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={tLocal("cancel")}
      size="lg"
      testId="create-flow-dialog"
      title={mode === "new-package" ? t("newTitle") : t("addTitle")}
      onClose={onClose}
    >
      <div className="grid gap-3 md:grid-cols-2">
        {mode === "new-package" ? (
          <TextField
            label={t("packageName")}
            size="sm"
            testId="create-flow-package-name"
            value={name}
            onChange={(nextValue) => setName(nextValue)}
          />
        ) : null}
        <TextField
          label={t("flowId")}
          size="sm"
          testId="create-flow-id"
          value={id}
          onChange={(nextValue) => setId(nextValue)}
        />
        <TextField
          label={t("displayTitle")}
          size="sm"
          testId="create-flow-title"
          value={title}
          onChange={(nextValue) => setTitle(nextValue)}
        />
        <TextareaField
          label={t("summary")}
          size="sm"
          testId="create-flow-summary"
          value={summary}
          onChange={(nextValue) => setSummary(nextValue)}
        />
        <TextareaField
          label={t("routeWhen")}
          size="sm"
          testId="create-flow-route-when"
          value={routeWhen}
          onChange={(nextValue) => setRouteWhen(nextValue)}
        />
      </div>
      <details className="mt-3 rounded-[8px] border border-line bg-paper p-3">
        <summary className="cursor-pointer text-[12px] font-medium text-ink-2">
          {t("optionalMetadata")}
        </summary>
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          <TextField
            label={t("labels")}
            placeholder={t("labelsHint")}
            size="sm"
            value={labels}
            onChange={(nextValue) => setLabels(nextValue)}
          />
          <TextareaField
            label={t("links")}
            placeholder={t.raw("linksHint")}
            size="sm"
            value={links}
            onChange={(nextValue) => setLinks(nextValue)}
          />
          <TextareaField
            label={t("sources")}
            placeholder={t.raw("sourcesHint")}
            size="sm"
            value={sources}
            onChange={(nextValue) => setSources(nextValue)}
          />
        </div>
      </details>
      {validationError || requestError ? (
        <p className="mt-3 text-[12px] text-danger" role="alert">
          {validationError ?? requestError}
        </p>
      ) : null}
      <div className="mt-3 flex justify-end">
        <Button
          data-testid="create-flow-submit"
          disabled={busy}
          size="sm"
          type="button"
          variant="primary"
          onClick={() => void submit()}
        >
          {busy
            ? t("creating")
            : mode === "new-package"
              ? t("createPackage")
              : t("createFlow")}
        </Button>
      </div>
    </ModalSurface>
  );
}
