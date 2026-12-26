"use client";

import type { useImagePaste } from "@/components/attachments/use-image-paste";
import type {
  AttachmentInput,
  AttachmentKind,
  LaunchOptions,
  ReasoningEffort,
  RunnerOption,
  WorkMode,
} from "@/components/scratch/launcher/scratch-launcher-types";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type { ReactElement, RefObject } from "react";

import clsx from "clsx";
import { useTranslations } from "next-intl";

import { PastedImageStrip } from "@/components/attachments/pasted-image-strip";
import { CapabilityComposer } from "@/components/capabilities/capability-composer";
import {
  AgentMark,
  ArrowUpIcon,
  PaperclipIcon,
} from "@/components/scratch/launcher/scratch-launcher-icons";
import { SCRATCH_STRIP_LIMITS } from "@/components/scratch/launcher/scratch-launcher-types";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

export function ScratchPromptComposerSection({
  projectConversation,
  embedded,
  prompt,
  onPromptChange,
  linkedIssueUrl,
  onLinkedIssueUrlChange,
  attachments,
  onAddAttachment,
  onUpdateAttachment,
  onRemoveAttachment,
  filePaste,
  fileInputRef,
  onRemoveFile,
  composerAgent,
  capabilityCatalog,
  options,
  optionsReady,
  runnerId,
  onRunnerChange,
  selectedRunner,
  workMode,
  onWorkModeChange,
  reasoningEffort,
  onReasoningEffortChange,
  canSubmit,
  pending,
  onRequestSubmit,
}: {
  projectConversation: boolean;
  embedded: boolean;
  prompt: string;
  onPromptChange: (value: string) => void;
  linkedIssueUrl: string;
  onLinkedIssueUrlChange: (value: string) => void;
  attachments: AttachmentInput[];
  onAddAttachment: (kind: AttachmentKind) => void;
  onUpdateAttachment: (index: number, patch: Partial<AttachmentInput>) => void;
  onRemoveAttachment: (index: number) => void;
  filePaste: ReturnType<typeof useImagePaste>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onRemoveFile: (index: number) => void;
  composerAgent: AdapterId;
  capabilityCatalog: ProjectCapabilityCatalogEntry[];
  options: LaunchOptions | null;
  optionsReady: boolean;
  runnerId: string;
  onRunnerChange: (id: string) => void;
  selectedRunner: RunnerOption | null;
  workMode: WorkMode;
  onWorkModeChange: (mode: WorkMode) => void;
  reasoningEffort: ReasoningEffort;
  onReasoningEffortChange: (effort: ReasoningEffort) => void;
  canSubmit: boolean;
  pending: boolean;
  onRequestSubmit: () => void;
}): ReactElement {
  const t = useTranslations("scratch");
  const workspace = useTranslations("productWorkspace");
  const { files } = filePaste;

  return (
    <>
      {projectConversation && !prompt.trim() ? (
        <div className="flex flex-wrap gap-2 px-4 pt-3">
          {[workspace("suggestReview"), workspace("suggestPlan")].map(
            (suggestion) => (
              <Button
                key={suggestion}
                isDisabled={pending}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => onPromptChange(suggestion)}
              >
                {suggestion}
              </Button>
            ),
          )}
        </div>
      ) : null}

      <div
        className={clsx(
          "m-4 flex min-h-[280px] flex-col p-3",
          !embedded && "rounded-[18px] border border-line-soft bg-paper-warm",
          filePaste.isDragging && "ring-2 ring-amber",
        )}
        onDragLeave={filePaste.handleDragLeave}
        onDragOver={filePaste.handleDragOver}
        onDrop={filePaste.handleDrop}
        onPaste={filePaste.handlePaste}
      >
        {files.length > 0 ||
        filePaste.errorReason !== null ||
        attachments.length > 0 ||
        linkedIssueUrl.trim() ? (
          <div className="mb-3 flex flex-col gap-2 overflow-y-auto pr-1">
            <PastedImageStrip
              disabled={pending}
              errorReason={filePaste.errorReason}
              files={files}
              limits={SCRATCH_STRIP_LIMITS}
              previews={filePaste.previews}
              onDismissError={filePaste.clearError}
              onRemove={onRemoveFile}
            />

            {linkedIssueUrl.trim() ? (
              <div className="grid gap-2 rounded-lg border border-line-soft bg-paper p-2 md:grid-cols-[120px_1fr_auto]">
                <span className="self-center rounded-full bg-ivory px-2 py-1 font-mono text-[10.5px] font-semibold text-mute">
                  {t("linkedIssue")}
                </span>
                <TextField
                  aria-label={t("linkedIssue")}
                  isDisabled={pending}
                  placeholder="https://github.com/org/repo/issues/123"
                  size="sm"
                  type="url"
                  value={linkedIssueUrl}
                  onChange={onLinkedIssueUrlChange}
                />
                <Button
                  disabled={pending}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => onLinkedIssueUrlChange("")}
                >
                  {t("remove")}
                </Button>
              </div>
            ) : null}

            {attachments.map((attachment, index) => (
              <div
                key={`${attachment.kind}-${index}`}
                className="grid gap-2 rounded-lg border border-line-soft bg-paper p-2 md:grid-cols-[112px_1fr_1.4fr_auto]"
              >
                <SelectField
                  aria-label={t("attachment")}
                  disabled={pending}
                  options={[
                    {
                      value: "issue_url",
                      label: t("attachmentKind.issue_url"),
                    },
                    {
                      value: "file_path",
                      label: t("attachmentKind.file_path"),
                    },
                    {
                      value: "text_note",
                      label: t("attachmentKind.text_note"),
                    },
                  ]}
                  size="sm"
                  value={attachment.kind}
                  onChange={(nextValue) =>
                    onUpdateAttachment(index, {
                      kind: nextValue as AttachmentKind,
                    })
                  }
                />
                <TextField
                  aria-label={t("attachmentLabel")}
                  isDisabled={pending}
                  placeholder={t("attachmentLabel")}
                  size="sm"
                  value={attachment.label}
                  onChange={(nextValue) =>
                    onUpdateAttachment(index, { label: nextValue })
                  }
                />
                <TextField
                  aria-label={t("attachmentValue")}
                  isDisabled={pending}
                  placeholder={t("attachmentValue")}
                  size="sm"
                  value={attachment.value}
                  onChange={(nextValue) =>
                    onUpdateAttachment(index, { value: nextValue })
                  }
                />
                <Button
                  disabled={pending}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => onRemoveAttachment(index)}
                >
                  {t("remove")}
                </Button>
              </div>
            ))}
          </div>
        ) : null}

        <CapabilityComposer
          agent={composerAgent}
          ariaLabel={t("prompt")}
          catalog={capabilityCatalog}
          className="min-h-[180px] flex-1 text-[16px] leading-[1.45] text-ink"
          disabled={pending}
          labels={{
            placeholder: t("promptPlaceholder"),
            unsupportedBadge: t("composerUnsupported"),
          }}
          testId="scratch-composer"
          value={prompt}
          onChange={(nextValue) => {
            filePaste.clearError();
            onPromptChange(nextValue);
          }}
          onDropFiles={(dropped) => void filePaste.addFiles(dropped, "drop")}
          onPasteFiles={(pasted) => void filePaste.addFiles(pasted, "paste")}
          onSubmitShortcut={() => {
            if (canSubmit) onRequestSubmit();
          }}
        />

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              {optionsReady && selectedRunner ? (
                <AgentMark agent={selectedRunner.capabilityAgent} />
              ) : null}
              <SelectField
                aria-label={t("runner")}
                className="max-w-[260px]"
                disabled={!optionsReady || pending}
                options={(optionsReady && options ? options.runners : []).map(
                  (runner) => ({
                    value: runner.id,
                    label: runner.ready
                      ? runner.displayLabel
                      : t("runnerUnavailable", {
                          label: runner.displayLabel,
                        }),
                    disabled: !runner.enabled || !runner.ready,
                  }),
                )}
                size="sm"
                value={optionsReady ? runnerId : ""}
                onChange={onRunnerChange}
              />
            </div>
            <SelectField
              aria-label={t("workMode")}
              disabled={pending}
              options={(options?.workModes ?? []).map((mode) => ({
                value: mode.id,
                label: mode.label,
              }))}
              size="sm"
              value={workMode}
              onChange={(nextValue) => onWorkModeChange(nextValue as WorkMode)}
            />
          </div>

          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              multiple
              aria-hidden="true"
              aria-label={t("files")}
              className="sr-only"
              disabled={pending}
              tabIndex={-1}
              type="file"
              onChange={(event) => {
                const picked = event.currentTarget.files;

                if (picked && picked.length > 0) {
                  void filePaste.addFiles(picked, "picker");
                }
                event.currentTarget.value = "";
              }}
            />
            <Button
              aria-label={t("attachment")}
              disabled={pending}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => fileInputRef.current?.click()}
            >
              <PaperclipIcon />
            </Button>
            <Button
              aria-label={t("linkedIssue")}
              disabled={pending}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() =>
                onLinkedIssueUrlChange(
                  linkedIssueUrl.trim() ? linkedIssueUrl : "https://",
                )
              }
            >
              #
            </Button>
            <Button
              aria-label={t("attachmentKind.text_note")}
              disabled={pending}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => onAddAttachment("text_note")}
            >
              +
            </Button>
            <SelectField
              aria-label={t("reasoningEffort")}
              disabled={pending}
              options={(options?.reasoningEfforts ?? []).map((effort) => ({
                value: effort.id,
                label: effort.label,
              }))}
              size="sm"
              value={reasoningEffort}
              onChange={(nextValue) =>
                onReasoningEffortChange(nextValue as ReasoningEffort)
              }
            />
            <Button
              isIconOnly
              aria-label={t("launch")}
              disabled={!canSubmit}
              size="sm"
              type="submit"
              variant="primary"
            >
              <ArrowUpIcon />
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
