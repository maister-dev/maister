"use client";

import type { ActiveLibrarianContext } from "@/components/librarian/panel/librarian-panel-helpers";
import type { ReactElement } from "react";

import {
  ArrowDownIcon,
  ArrowPathIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  CircleStackIcon,
  PaperAirplaneIcon,
  PaperClipIcon,
  StopIcon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";

import { MessageImageAttachments } from "@/components/attachments/message-image-attachments";
import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { useConversationMemoryDisclosure } from "@/components/brain/injected-memory-disclosure";
import { LibrarianQuestion } from "@/components/librarian/librarian-question";
import {
  LibrarianReceipt,
  LibrarianWork,
} from "@/components/librarian/librarian-work";
import { updateTaskPath } from "@/components/librarian/panel/librarian-panel-helpers";
import { LibrarianPanelShell } from "@/components/librarian/panel/panel-shell";
import { PersonalLibrarianDialogs } from "@/components/librarian/panel/personal-librarian-dialogs";
import { usePanelPresentation } from "@/components/librarian/panel/use-panel-presentation";
import { usePersonalLibrarian } from "@/components/librarian/panel/use-personal-librarian";
import { TranscriptView } from "@/components/run-transcript/transcript-view";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { fieldRecipe } from "@/components/ui/primitives";

export function PersonalLibrarianPanel({
  librarian,
  onReturnToSpace,
}: {
  librarian: ActiveLibrarianContext;
  onReturnToSpace?: () => void;
}): ReactElement {
  const t = useTranslations("librarian");
  const stageT = useTranslations("workStage");
  const runStatusT = useTranslations("run.runStatus");
  const { ownerId, changeTick, accessTick } = librarian;
  const open = librarian.open && !librarian.suspended;

  const state = usePersonalLibrarian({ librarian, open });
  const { listRef, pendingClientIdRef } = state;
  const presentation = usePanelPresentation({
    librarian,
    active: true,
    onRestoreScroll: state.restoreSavedScroll,
  });
  const { panelRef, composerRef } = presentation;
  const renderMemoryDisclosure = useConversationMemoryDisclosure(ownerId, {
    onRequestForget: state.setForgetTarget,
    onCurated: state.reconcileCuration,
  });

  return (
    <>
      <LibrarianPanelShell
        closePanel={presentation.closePanel}
        expanded={presentation.expanded}
        modal={presentation.modal}
        mode={presentation.mode}
        open={presentation.open}
        panelClass={presentation.panelClass}
        panelRef={panelRef}
      >
        <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <h2 className="m-0 mr-auto text-[14px] font-semibold">
            {t("title")}
          </h2>
          <Button
            data-testid="librarian-memory-open"
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => state.setMemoryOpen(true)}
          >
            <CircleStackIcon aria-hidden className="h-4 w-4" />
            {t("memoryTitle")}
          </Button>
          <Button
            data-testid="librarian-reset"
            disabled={
              state.resetBusy || state.view?.conversation.resetState !== "none"
            }
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => state.setResetConfirmOpen(true)}
          >
            <ArrowPathIcon aria-hidden className="h-4 w-4" />
            {state.resetBusy ||
            state.view?.conversation.resetState === "resetting"
              ? t("resetting")
              : t("resetContext")}
          </Button>
          <Button
            data-testid="librarian-clear-open"
            disabled={
              state.clearBusy || state.view?.conversation.resetState !== "none"
            }
            size="sm"
            type="button"
            variant="secondary"
            onClick={state.requestClearPreview}
          >
            <TrashIcon aria-hidden className="h-4 w-4" />
            {t("clearHistory")}
          </Button>
          {presentation.mode === "fullscreen" ? null : (
            <Button
              aria-label={
                presentation.expanded
                  ? t("collapseReading")
                  : t("expandReading")
              }
              aria-pressed={presentation.expanded}
              data-testid="librarian-expand"
              size="sm"
              title={
                presentation.expanded
                  ? t("collapseReading")
                  : t("expandReading")
              }
              type="button"
              variant="ghost"
              onClick={() => presentation.setExpanded((value) => !value)}
            >
              {presentation.expanded ? (
                <ArrowsPointingInIcon aria-hidden className="h-4 w-4" />
              ) : (
                <ArrowsPointingOutIcon aria-hidden className="h-4 w-4" />
              )}
            </Button>
          )}
          {onReturnToSpace ? (
            <Button
              size="sm"
              type="button"
              variant="ghost"
              onClick={onReturnToSpace}
            >
              {t("switchToSpace")}
            </Button>
          ) : null}
          <Button
            aria-label={t("close")}
            data-testid="librarian-close"
            size="sm"
            title={t("close")}
            type="button"
            variant="ghost"
            onClick={presentation.closePanel}
          >
            <XMarkIcon aria-hidden className="h-4 w-4" />
          </Button>
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
            <span
              className="inline-flex min-w-0 items-center gap-1 truncate rounded-full border border-line px-2.5 py-1 font-mono text-[11px] text-mute"
              data-testid="librarian-subject"
            >
              {t("subjectLabel")}:{" "}
              <b className="truncate font-semibold text-ink">
                {state.subject?.runId
                  ? t("subjectRun")
                  : state.subject?.projectSlug
                    ? t("subjectProject", { slug: state.subject.projectSlug })
                    : t("subjectGeneral")}
              </b>
              {state.subject ? (
                <Button
                  aria-label={t("subjectClear")}
                  className="ml-1"
                  size="sm"
                  title={t("subjectClear")}
                  type="button"
                  variant="ghost"
                  onClick={() => state.setSubject(null)}
                >
                  <XMarkIcon aria-hidden className="h-3 w-3" />
                </Button>
              ) : null}
            </span>
            {state.attachable && !state.subject ? (
              <Button
                data-testid="librarian-attach-page"
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => state.setSubject(state.attachable)}
              >
                <PaperClipIcon aria-hidden className="h-3 w-3" />
                {t("attachPage")}
              </Button>
            ) : null}
            <CheckboxField
              isSelected={state.includeWorkspaceKnowledge}
              labelClassName="cursor-pointer text-[11px] font-normal text-mute"
              testId="librarian-include-workspace-knowledge"
              onChange={state.setIncludeWorkspaceKnowledge}
            >
              {t("includeWorkspaceKnowledge")}
            </CheckboxField>
          </div>
        </header>
        {state.availability && state.availability !== "ready" ? (
          <p
            className="m-0 border-b border-line bg-amber-soft px-4 py-2 text-[12px] leading-[1.45] text-amber"
            data-testid="librarian-availability"
            role="status"
          >
            {t(`availability_${state.availability}`)}
          </p>
        ) : null}
        {state.loadFailed ? (
          <p className="m-0 px-4 py-2 text-[12px] text-danger" role="alert">
            {t("errorLoad")}
          </p>
        ) : null}
        <div className="relative min-h-0 flex-1">
          <div
            ref={listRef}
            aria-label={t("transcriptLabel")}
            aria-live="polite"
            className="h-full overflow-y-auto px-4 py-3"
            data-testid="librarian-transcript"
            role="log"
            onScroll={state.onListScroll}
          >
            {state.hasOlder ? (
              <Button
                className="mb-2"
                disabled={state.readingOlder}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void state.readOlderMessages()}
              >
                {t("history.olderMessages")}
              </Button>
            ) : null}
            {state.transcript.length === 0 &&
            !state.messages.some((message) => message.update) ? (
              <p className="m-0 text-[12.5px] text-mute">{t("empty")}</p>
            ) : (
              <TranscriptView
                assistantLabel={t("title")}
                labels={{
                  thinking: t("transcriptThinking"),
                  rawEvent: t("transcriptRawEvent"),
                  input: t("transcriptInput"),
                  result: t("transcriptResult"),
                  copy: t("transcriptCopy"),
                  copied: t("transcriptCopied"),
                  toolCount: (name, count) => `${name} · ${count}`,
                }}
                messages={state.transcript}
                renderAttachments={(messageId) => {
                  const msg = state.messages.find(
                    (message) => message.id === messageId,
                  );
                  const usedIds = msg?.usedMemoryItemIds ?? [];
                  const imageAttachments = msg?.attachments ?? [];
                  const receipts =
                    state.appliedAccess === accessTick
                      ? (state.attachments[messageId] ?? [])
                      : [];

                  if (
                    !usedIds.length &&
                    !receipts.length &&
                    !imageAttachments.length
                  )
                    return null;

                  return (
                    <>
                      {imageAttachments.length > 0 ? (
                        <MessageImageAttachments
                          attachments={imageAttachments}
                        />
                      ) : null}
                      {receipts.length > 0 ? (
                        <ul
                          aria-label={t("history.receipts")}
                          className="grid gap-1"
                        >
                          {receipts.map((item) => (
                            <LibrarianReceipt
                              key={`${item.sourceKind}:${item.id}`}
                              item={item}
                            />
                          ))}
                        </ul>
                      ) : null}
                      {usedIds.length > 0 ? (
                        <Button
                          data-testid="librarian-used-memory"
                          size="sm"
                          type="button"
                          variant="secondary"
                          onClick={() => state.setMemoryOpen(true)}
                        >
                          {t("memoryUsedInReply", { count: usedIds.length })}
                        </Button>
                      ) : null}
                    </>
                  );
                }}
                renderCustomMessage={(messageId) => {
                  const question = state.questions.get(messageId);

                  if (question)
                    return (
                      <LibrarianQuestion
                        card={question}
                        userId={ownerId}
                        onSubmitted={state.refresh}
                      />
                    );
                  const update = state.updatesById.get(messageId)?.update;

                  if (!update) return null;
                  const taskPath = updateTaskPath(update);

                  return (
                    <article
                      className="rounded-lg border border-line bg-canvas px-3 py-2 text-[12px]"
                      data-testid="librarian-update-card"
                    >
                      <p className="m-0 font-semibold">{t("updateTitle")}</p>
                      <p className="mt-1 text-mute">
                        {t(
                          `updateKind_${update.eventKind.replaceAll(".", "_")}`,
                        )}
                        {update.task?.title ? ` · ${update.task.title}` : ""}
                      </p>
                      {update.workStage ? (
                        <p className="mt-1 text-mute">
                          {stageT(update.workStage)}
                        </p>
                      ) : null}
                      {update.promotedKind === "merge" ? (
                        <p className="mt-1 text-mute">
                          {t("updateMergedUnknown")}
                        </p>
                      ) : null}
                      {update.runStatus ? (
                        <p className="mt-1 text-mute">
                          {t("updateRunStatus", {
                            status: runStatusT.has(update.runStatus)
                              ? runStatusT(update.runStatus)
                              : t("linkedUnavailable"),
                          })}
                        </p>
                      ) : null}
                      <div className="mt-2 flex gap-3">
                        {taskPath ? (
                          <a className="underline" href={taskPath}>
                            {t("updateOpenTask")}
                          </a>
                        ) : null}
                        <Button
                          disabled={state.busyUpdateId === update.updateId}
                          size="sm"
                          type="button"
                          variant="secondary"
                          onClick={() =>
                            void state.explainUpdate(update.updateId)
                          }
                        >
                          {t("updateExplain")}
                        </Button>
                      </div>
                    </article>
                  );
                }}
                renderMessageFooter={(message) =>
                  renderMemoryDisclosure(
                    message.injectedMemory,
                    "mt-2 max-w-[88%]",
                  )
                }
                running={state.responding}
                userLabel={t("you")}
              />
            )}
            {state.responding ? (
              <p
                className="m-0 mt-2 font-mono text-[11px] text-mute"
                data-testid="librarian-responding"
                role="status"
              >
                {t("responding")}
              </p>
            ) : state.activeTurn?.status === "admitted" ? (
              <p
                className="m-0 mt-2 font-mono text-[11px] text-mute"
                data-testid="librarian-waiting"
                role="status"
              >
                {state.activeTurn.queuePosition
                  ? t("waitingForSlot", {
                      position: state.activeTurn.queuePosition,
                    })
                  : t("starting")}
              </p>
            ) : null}
          </div>
          {state.showJump ? (
            <Button
              data-testid="librarian-jump-latest"
              size="sm"
              type="button"
              variant="secondary"
              onClick={state.jumpToLatest}
            >
              <ArrowDownIcon aria-hidden className="h-3.5 w-3.5" />
              {t("jumpToLatest")}
            </Button>
          ) : null}
        </div>
        {state.view && state.appliedAccess === accessTick ? (
          <LibrarianWork
            key={`${ownerId}:${state.view.conversation.historyGeneration}:${accessTick}`}
            attention={state.view.attention}
            busyCardId={state.busyCardId}
            changeTick={changeTick + state.reconcileTick}
            currentWork={state.view.currentWork}
            generation={state.view.conversation.historyGeneration ?? 0}
            onDecide={(card, decision) => void state.decideCard(card, decision)}
          />
        ) : null}
        {state.view && state.view.queuedMessages.length > 0 ? (
          <ul
            aria-label={t("queuedLabel")}
            className="m-0 flex list-none flex-wrap gap-2 border-t border-line px-4 py-2"
            data-testid="librarian-queued"
          >
            {state.view.queuedMessages.map((message) => (
              <li
                key={message.id}
                className="inline-flex max-w-full flex-col gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-[12px]"
              >
                <div className="flex items-center gap-1.5">
                  {message.body ? (
                    <span className="truncate">{message.body}</span>
                  ) : null}
                  <Button
                    aria-label={t("withdraw")}
                    className="shrink-0"
                    size="sm"
                    title={t("withdraw")}
                    type="button"
                    variant="ghost"
                    onClick={() => void state.withdraw(message.id)}
                  >
                    <XMarkIcon aria-hidden className="h-3.5 w-3.5" />
                    <span className="text-[11px]">{t("withdraw")}</span>
                  </Button>
                </div>
                {message.attachments && message.attachments.length > 0 ? (
                  <MessageImageAttachments attachments={message.attachments} />
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        <form
          className={clsx(
            "sticky bottom-0 border-t border-line bg-paper px-4 py-3",
            state.imagePaste.isDragging && "ring-2 ring-inset ring-amber-line",
          )}
          onDragLeave={state.imagePaste.handleDragLeave}
          onDragOver={state.imagePaste.handleDragOver}
          onDrop={state.imagePaste.handleDrop}
          onPaste={state.imagePaste.handlePaste}
          onSubmit={(event) => {
            event.preventDefault();
            void state.send();
          }}
        >
          <PastedImageStrip
            className="mb-2"
            disabled={state.pasteDisabled}
            errorReason={state.imagePaste.errorReason}
            files={state.imagePaste.files}
            previews={state.imagePaste.previews}
            onDismissError={state.imagePaste.clearError}
            onRemove={state.imagePaste.removeFile}
          />
          <textarea
            ref={composerRef}
            aria-describedby={
              state.sendBlock ? "librarian-send-reason" : undefined
            }
            aria-label={t("composerLabel")}
            className={fieldRecipe({
              multiline: true,
              font: "sans",
              className: "max-h-40 min-h-[64px] resize-y",
            })}
            data-testid="librarian-composer"
            placeholder={t("composerPlaceholder")}
            value={state.draft}
            onChange={(event) => {
              pendingClientIdRef.current = null;
              state.imagePaste.clearError();
              state.setErrorKey(null);
              state.setDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                void state.send();
              }
            }}
          />
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ImageAttachButton
              disabled={state.pasteDisabled}
              onFiles={(incoming) =>
                void state.imagePaste.addFiles(incoming, "picker")
              }
            />
            <Button
              aria-describedby={
                state.sendBlock ? "librarian-send-reason" : undefined
              }
              data-testid="librarian-send"
              disabled={state.sendBlock !== null}
              size="sm"
              type="submit"
              variant="primary"
            >
              <PaperAirplaneIcon aria-hidden className="h-4 w-4" />
              {t("send")}
            </Button>
            <Button
              aria-describedby={
                state.activeTurn ? undefined : "librarian-stop-reason"
              }
              data-testid="librarian-stop-response"
              disabled={!state.activeTurn}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => void state.stopResponse()}
            >
              <StopIcon aria-hidden className="h-4 w-4" />
              {t("stopResponse")}
            </Button>
          </div>
          {state.sendBlock ? (
            <p
              className="m-0 mt-1.5 text-[11.5px] leading-[1.4] text-mute"
              data-testid="librarian-send-reason"
              id="librarian-send-reason"
            >
              {t(`sendBlocked_${state.sendBlock}`)}
            </p>
          ) : null}
          {state.activeTurn ? null : (
            <p className="sr-only" id="librarian-stop-reason">
              {t("stopBlocked")}
            </p>
          )}
          {state.errorKey ? (
            <p
              className="m-0 mt-1.5 text-[12px] leading-[1.45] text-danger"
              data-testid="librarian-error"
              role="alert"
            >
              {t(state.errorKey)}
            </p>
          ) : null}
        </form>
      </LibrarianPanelShell>
      <PersonalLibrarianDialogs
        clearBusy={state.clearBusy}
        clearPreview={state.clearPreview}
        forgetTarget={state.forgetTarget}
        memoryOpen={state.memoryOpen}
        open={presentation.open}
        resetBusy={state.resetBusy}
        resetConfirmOpen={state.resetConfirmOpen}
        onCloseClear={() => state.setClearPreview(null)}
        onCloseForget={() => state.setForgetTarget(null)}
        onCloseMemory={() => state.setMemoryOpen(false)}
        onCloseReset={() => state.setResetConfirmOpen(false)}
        onConfirmClear={state.confirmClear}
        onConfirmReset={state.confirmReset}
        onCurated={state.reconcileCuration}
      />
    </>
  );
}
