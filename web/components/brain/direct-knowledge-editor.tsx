"use client";

import type { FormEvent, MutableRefObject, ReactElement } from "react";
import type { DirectKnowledgeOwnerChoice } from "@/lib/brain/knowledge-owner-selection";
import type { KnowledgeRecordDto } from "@/lib/brain/knowledge-read-types";
import type { KnowledgeBasis, KnowledgeKind } from "@/lib/brain/record-types";
import type { Owner } from "@/lib/company/types";
import type { KnowledgeSourceSelection } from "@/lib/brain/knowledge-workspace-sources";
import type { WorkspaceSourceSelection } from "./workspace-source-picker";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { KnowledgeBodyField } from "./knowledge-body-field";
import { WorkspaceSourcePicker } from "./workspace-source-picker";
import {
  WorkspacePageFields,
  workspaceMetadataPatch,
  workspacePageMetadata,
} from "./workspace-page-fields";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { knowledgeOwnerValue } from "@/lib/brain/knowledge-owner-selection";
import { pageAuthoringFrontmatter } from "@/lib/knowledge-markdown/page-fields";
import { knowledgeRecordSchema } from "@/lib/brain/knowledge-read-types";
import { errorCodeFromUnknown } from "@/lib/error-presentation";
import { isMaisterErrorCode, MaisterError } from "@/lib/errors-core";

export interface DirectKnowledgeEditorProps {
  owners?: readonly DirectKnowledgeOwnerChoice[];
  fixedOwner?: Owner;
  record?: KnowledgeRecordDto;
  onSuccess?: (record: KnowledgeRecordDto) => void;
  onCancel?: () => void;
  onPendingChange?: (pending: boolean) => void;
  className?: string;
  initialTitle?: string;
  initialPath?: string;
  sourceSelections?: readonly KnowledgeSourceSelection[];
}

type DirectDelivery = Readonly<{ input: string; key: string }>;

const KNOWLEDGE_BASES: readonly KnowledgeBasis[] = [
  "observed",
  "inferred",
  "unknown",
];

function nextDeliveryKey(
  reference: MutableRefObject<DirectDelivery | null>,
  input: unknown,
): string {
  const canonical = JSON.stringify(input);

  if (reference.current?.input !== canonical) {
    reference.current = { input: canonical, key: crypto.randomUUID() };
  }

  return reference.current.key;
}

async function sendDirectKnowledgeRequest(
  url: string,
  method: "POST" | "PATCH",
  body: unknown,
): Promise<KnowledgeRecordDto> {
  const response = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json();

  if (!response.ok) {
    const code =
      typeof payload === "object" && payload !== null && "code" in payload
        ? payload.code
        : null;
    const reason =
      typeof payload === "object" &&
      payload !== null &&
      "details" in payload &&
      typeof payload.details === "object" &&
      payload.details !== null &&
      "reason" in payload.details &&
      typeof payload.details.reason === "string"
        ? payload.details.reason
        : undefined;

    throw new MaisterError(
      isMaisterErrorCode(code) ? code : "CRASH",
      "The direct knowledge request was refused",
      reason ? { details: { reason } } : undefined,
    );
  }

  const parsed = knowledgeRecordSchema.safeParse(payload);

  if (!parsed.success) {
    throw new MaisterError(
      "CRASH",
      "The direct knowledge response does not match its contract",
    );
  }

  return parsed.data;
}

function directErrorMessageKey(error: unknown): string {
  const code = errorCodeFromUnknown(error);
  const reason =
    error instanceof MaisterError ? error.details?.reason : undefined;

  if (code === "CONFLICT" && reason === "stale_record_revision") {
    return "directEditor.errorStaleRevision";
  }
  if (code === "CONFLICT" && reason === "idempotency_payload_mismatch") {
    return "directEditor.errorIdempotencyMismatch";
  }
  if (code === "CONFLICT" && reason === "knowledge_path_conflict") {
    return "workspace.pathConflict";
  }
  if (code === "CONFLICT" && reason === "knowledge_source_changed") {
    return "workspace.sourceSelectionChanged";
  }
  if (code === "CONFLICT") {
    return "directEditor.errorDuplicateContent";
  }
  if (code === "UNAUTHORIZED" && reason === "human_only_direct_authoring") {
    return "directEditor.errorHumanOnly";
  }
  if (
    code === "UNAUTHORIZED" ||
    code === "UNAUTHENTICATED" ||
    code === "ACCOUNT_INACTIVE" ||
    code === "PASSWORD_CHANGE_REQUIRED"
  ) {
    return "errorAccess";
  }
  if (code === "CONFIG" || code === "PRECONDITION") {
    return "errorInput";
  }

  return "errorUnknown";
}

function ownerOptionLabel(
  choice: DirectKnowledgeOwnerChoice,
  companyLabel: string,
): string {
  return choice.projectName ?? companyLabel;
}

export function DirectKnowledgeEditor({
  className,
  fixedOwner,
  initialTitle = "",
  initialPath = "",
  onCancel,
  onPendingChange,
  onSuccess,
  owners = [],
  record,
  sourceSelections,
}: DirectKnowledgeEditorProps): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const deliveryRef = useRef<DirectDelivery | null>(null);
  const isEdit = Boolean(record);

  const [selectedOwner, setSelectedOwner] = useState<string>(() =>
    fixedOwner ? knowledgeOwnerValue(fixedOwner) : "",
  );
  const [kind, setKind] = useState<KnowledgeKind>(record?.kind ?? "lesson");
  const [basis, setBasis] = useState<KnowledgeBasis>(
    record?.basis ?? "observed",
  );
  const [title, setTitle] = useState(record?.title ?? initialTitle);
  const [content, setContent] = useState(record?.assertion ?? "");
  const initialMetadata = workspacePageMetadata(
    record && {
      ...record,
      frontmatter: pageAuthoringFrontmatter(
        record.frontmatter,
        record.assertion,
      ),
    },
  );
  const [metadata, setMetadata] = useState(() => ({
    ...initialMetadata,
    path: record?.path ?? initialPath,
  }));
  const selectedChoice = owners.find(
    (choice) => choice.value === selectedOwner,
  );
  const activeOwner = record?.owner ?? fixedOwner ?? selectedChoice?.owner;
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [additionalSources, setAdditionalSources] =
    useState<WorkspaceSourceSelection>({});

  const [ownerError, setOwnerError] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [contentError, setContentError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;

    setOwnerError(null);
    setTitleError(null);
    setContentError(null);
    setReasonError(null);
    setSubmitError(null);

    const trimmedTitle = title.trim();
    const trimmedContent = content.trim();
    const trimmedReason = reason.trim();

    const resolvedOwner = record?.owner ?? fixedOwner ?? selectedChoice?.owner;

    let invalid = false;

    if (!resolvedOwner) {
      setOwnerError(t("directEditor.validationOwner"));
      invalid = true;
    }
    if (!trimmedTitle) {
      setTitleError(t("directEditor.validationTitle"));
      invalid = true;
    }
    if (!trimmedContent) {
      setContentError(t("directEditor.validationContent"));
      invalid = true;
    }
    if (isEdit && !trimmedReason) {
      setReasonError(t("directEditor.validationReason"));
      invalid = true;
    }

    if (invalid || !resolvedOwner) return;

    setBusy(true);
    onPendingChange?.(true);

    let mutationId = "direct-knowledge-editor";

    try {
      const page = workspaceMetadataPatch(
        initialMetadata,
        metadata,
        pageAuthoringFrontmatter(
          record?.frontmatter,
          record?.assertion,
          content,
        ),
      );

      if (record) {
        const sources = Object.values(additionalSources).map(
          ({ source }) => source,
        );
        const bodyBase = {
          expectedRevision: record.revision,
          title: trimmedTitle,
          ...(record.assertion !== content && { content }),
          ...page,
          reason: trimmedReason,
          ...(sources.length > 0 && { sourceSelections: sources }),
        };
        const idempotencyKey = nextDeliveryKey(deliveryRef, {
          recordId: record.id,
          ...bodyBase,
        });

        mutationId = idempotencyKey;
        const saved = await sendDirectKnowledgeRequest(
          `/api/knowledge/${encodeURIComponent(record.id)}`,
          "PATCH",
          { ...bodyBase, idempotencyKey },
        );

        feedback.success({
          message: t("directEditor.updatedToast"),
          mutationId,
        });
        if (onSuccess) {
          onSuccess(saved);
        } else {
          router.refresh();
        }
      } else {
        const bodyBase = {
          owner: resolvedOwner,
          kind,
          title: trimmedTitle,
          content,
          basis,
          ...page,
          ...(sourceSelections?.length && { sourceSelections }),
        };
        const idempotencyKey = nextDeliveryKey(deliveryRef, bodyBase);

        mutationId = idempotencyKey;
        const saved = await sendDirectKnowledgeRequest(
          "/api/knowledge/records",
          "POST",
          { ...bodyBase, idempotencyKey },
        );

        feedback.success({
          message: t("directEditor.createdToast"),
          mutationId,
        });
        if (onSuccess) {
          onSuccess(saved);
        } else {
          router.push(`/knowledge/${encodeURIComponent(saved.id)}`);
          router.refresh();
        }
      }
    } catch (error) {
      const message = t(directErrorMessageKey(error));

      setSubmitError(message);
      feedback.error({ message, mutationId });
    } finally {
      setBusy(false);
      onPendingChange?.(false);
    }
  }

  return (
    <form
      className={
        className ? `flex flex-col gap-3 ${className}` : "flex flex-col gap-3"
      }
      data-testid="direct-knowledge-editor"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <h2 className="text-sm font-semibold text-ink">
        {isEdit
          ? t("directEditor.editHeading")
          : t("directEditor.createHeading")}
      </h2>

      {!isEdit && !fixedOwner ? (
        <SelectField
          isRequired
          errorMessage={ownerError}
          isDisabled={busy}
          label={t("directEditor.ownerLabel")}
          name="owner"
          options={owners.map((choice) => ({
            value: choice.value,
            label: ownerOptionLabel(choice, t("company")),
          }))}
          placeholder={t("directEditor.ownerPlaceholder")}
          value={selectedOwner}
          onChange={(val) => {
            setSelectedOwner(val);
            const choice = owners.find((entry) => entry.value === val);

            if (choice && !choice.kinds.includes(kind)) setKind("lesson");
            setOwnerError(null);
          }}
        />
      ) : null}

      {!isEdit ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            isRequired
            isDisabled={busy || (!selectedChoice && !fixedOwner)}
            label={t("directEditor.kindLabel")}
            name="kind"
            options={(
              selectedChoice?.kinds ?? (fixedOwner ? ["lesson" as const] : [])
            ).map((k) => ({
              value: k,
              label: t(`kindValue.${k}`),
            }))}
            value={kind}
            onChange={(val) => setKind(val as KnowledgeKind)}
          />
          <SelectField
            isRequired
            isDisabled={busy}
            label={t("directEditor.basisLabel")}
            name="basis"
            options={KNOWLEDGE_BASES.map((b) => ({
              value: b,
              label: t(`state.${b}`),
            }))}
            value={basis}
            onChange={(val) => setBasis(val as KnowledgeBasis)}
          />
        </div>
      ) : null}

      <TextField
        isRequired
        errorMessage={titleError}
        font="sans"
        isDisabled={busy}
        label={t("directEditor.titleLabel")}
        maxLength={256}
        name="title"
        placeholder={t("directEditor.titlePlaceholder")}
        value={title}
        onChange={(val) => {
          setTitle(val);
          setTitleError(null);
        }}
      />

      <KnowledgeBodyField
        isRequired
        errorMessage={contentError}
        font="sans"
        isDisabled={busy}
        label={t("directEditor.contentLabel")}
        maxLength={32000}
        name="content"
        pageId={record?.id}
        placeholder={t("directEditor.contentPlaceholder")}
        rows={5}
        scope={activeOwner}
        value={content}
        onChange={(val) => {
          setContent(val);
          setContentError(null);
        }}
      />

      <WorkspacePageFields
        disabled={busy}
        value={metadata}
        workspace={
          activeOwner?.kind === "project"
            ? { projectId: activeOwner.projectId }
            : undefined
        }
        onChange={setMetadata}
      />

      {record?.owner.kind === "project" && (
        <WorkspaceSourcePicker
          isDisabled={busy}
          projectId={record.owner.projectId}
          recordId={record.id}
          selected={additionalSources}
          title={t("workspace.attachSources")}
          onSelectionChange={setAdditionalSources}
        />
      )}

      {isEdit ? (
        <TextField
          isRequired
          errorMessage={reasonError}
          font="sans"
          isDisabled={busy}
          label={t("directEditor.reasonLabel")}
          maxLength={2000}
          name="reason"
          placeholder={t("directEditor.reasonPlaceholder")}
          value={reason}
          onChange={(val) => {
            setReason(val);
            setReasonError(null);
          }}
        />
      ) : null}

      {submitError ? (
        <p className="text-xs text-danger" role="alert">
          {submitError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button isDisabled={busy} type="submit" variant="primary">
          {busy
            ? t("directEditor.saving")
            : isEdit
              ? t("directEditor.submitEdit")
              : t("directEditor.submitCreate")}
        </Button>
        {onCancel ? (
          <Button isDisabled={busy} variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
