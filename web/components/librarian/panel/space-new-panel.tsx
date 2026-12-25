"use client";

import type { ActiveLibrarianContext } from "@/components/librarian/panel/librarian-panel-helpers";
import type { SpaceDiscussionCreateResult } from "@/lib/spaces/types";
import type { ReactElement } from "react";

import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  PaperAirplaneIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import {
  ImageAttachButton,
  PastedImageStrip,
} from "@/components/attachments/pasted-image-strip";
import { useImagePaste } from "@/components/attachments/use-image-paste";
import { LibrarianPanelShell } from "@/components/librarian/panel/panel-shell";
import { PersonalLibrarianPanel } from "@/components/librarian/panel/personal-librarian-panel";
import { SpaceDiscussionLibrarianPanel } from "@/components/librarian/panel/space-discussion-panel";
import { usePanelPresentation } from "@/components/librarian/panel/use-panel-presentation";
import {
  readStoredSpaceDraft,
  spaceNewDiscussionDraftKey,
  writeStoredSpaceDraft,
} from "@/components/spaces/use-space-discussion";
import { Button } from "@/components/ui/button";
import { fieldRecipe } from "@/components/ui/primitives";
import { buildMultipartOrJsonInit } from "@/lib/attachments/multipart-client";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

export function SpaceNewLibrarianPanel({
  librarian,
  spaceId,
}: {
  librarian: ActiveLibrarianContext;
  spaceId: string;
}): ReactElement {
  const router = useRouter();
  const t = useTranslations("librarian");
  const tSpaces = useTranslations("spaces");
  const [, startTransition] = useTransition();
  const [personalMode, setPersonalMode] = useState(false);
  const [createdDiscussionId, setCreatedDiscussionId] = useState<string | null>(
    null,
  );
  const draftKey = spaceNewDiscussionDraftKey(librarian.ownerId, spaceId);
  const [draft, setDraftState] = useState("");
  const [sending, setSending] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const pendingKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const imagePaste = useImagePaste({ disabled: sending });
  const {
    mode,
    modal,
    expanded,
    setExpanded,
    panelClass,
    open,
    closePanel,
    panelRef,
    composerRef,
  } = usePanelPresentation({
    librarian,
    active: !personalMode && !createdDiscussionId,
  });

  useEffect(() => {
    let active = true;

    queueMicrotask(() => {
      if (active) setDraftState(readStoredSpaceDraft(draftKey));
    });

    return () => {
      active = false;
    };
  }, [draftKey]);

  function updateDraft(next: string): void {
    setDraftState(next);
    writeStoredSpaceDraft(draftKey, next);
  }

  if (personalMode) {
    return (
      <PersonalLibrarianPanel
        key={librarian.ownerId}
        librarian={librarian}
        onReturnToSpace={() => {
          imagePaste.clearError();
          setPersonalMode(false);
        }}
      />
    );
  }

  if (createdDiscussionId) {
    return (
      <SpaceDiscussionLibrarianPanel
        key={`${librarian.ownerId}:discussion:${createdDiscussionId}`}
        discussionId={createdDiscussionId}
        librarian={librarian}
      />
    );
  }

  async function handleStartDiscussion(): Promise<void> {
    const trimmed = draft.trim();
    const stagedFiles = imagePaste.files;

    if ((!trimmed && stagedFiles.length === 0) || sending) return;
    setSending(true);
    setErrorKey(null);
    const signature = JSON.stringify({
      body: trimmed,
      filesFingerprint: imagePaste.fingerprint,
    });
    const idempotencyKey =
      pendingKeyRef.current?.signature === signature
        ? pendingKeyRef.current.key
        : crypto.randomUUID();

    pendingKeyRef.current = { signature, key: idempotencyKey };

    try {
      const payload = {
        scopeKind: "space" as const,
        spaceId,
        ...(trimmed ? { initialMessage: trimmed } : {}),
      };
      const res = await fetch(
        "/api/space-discussions",
        buildMultipartOrJsonInit(payload, stagedFiles, {
          "idempotency-key": idempotencyKey,
        }),
      );

      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        if (parsed.key === "errors.idempotency_payload_mismatch") {
          pendingKeyRef.current = null;
        }
        setErrorKey(parsed.key);

        return;
      }

      const created = (await res.json()) as SpaceDiscussionCreateResult;

      pendingKeyRef.current = null;
      updateDraft("");
      imagePaste.clearFiles();
      setCreatedDiscussionId(created.discussion.id);
      startTransition(() => {
        router.push(`/product/discussions/${created.discussion.id}`);
        router.refresh();
      });
    } catch {
      setErrorKey("errors.generic");
    } finally {
      setSending(false);
    }
  }

  return (
    <LibrarianPanelShell
      closePanel={closePanel}
      dataContext="space_new"
      dataSpaceId={spaceId}
      expanded={expanded}
      modal={modal}
      mode={mode}
      open={open}
      panelClass={panelClass}
      panelRef={panelRef}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        <h2 className="m-0 mr-auto text-[14px] font-semibold">{t("title")}</h2>
        <Button
          data-testid="librarian-switch-personal"
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => setPersonalMode(true)}
        >
          {t("switchToPersonal")}
        </Button>
        {mode === "fullscreen" ? null : (
          <Button
            aria-label={expanded ? t("collapseReading") : t("expandReading")}
            aria-pressed={expanded}
            data-testid="librarian-expand"
            size="sm"
            title={expanded ? t("collapseReading") : t("expandReading")}
            type="button"
            variant="ghost"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? (
              <ArrowsPointingInIcon aria-hidden className="h-4 w-4" />
            ) : (
              <ArrowsPointingOutIcon aria-hidden className="h-4 w-4" />
            )}
          </Button>
        )}
        <Button
          aria-label={t("close")}
          data-testid="librarian-close"
          size="sm"
          title={t("close")}
          type="button"
          variant="ghost"
          onClick={closePanel}
        >
          <XMarkIcon aria-hidden className="h-4 w-4" />
        </Button>
        <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
          <span
            className="inline-flex min-w-0 items-center gap-1 truncate rounded-full border border-amber-line bg-amber-soft px-2.5 py-0.5 font-mono text-[11px] text-amber"
            data-testid="librarian-space-context-badge"
          >
            {t("spaceNewBadge")}
          </span>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <p className="m-0 text-[12.5px] leading-relaxed text-mute">
          {t("spaceNewHint")}
        </p>
      </div>

      <form
        className={clsx(
          "sticky bottom-0 border-t border-line bg-paper px-4 py-3",
          imagePaste.isDragging && "ring-2 ring-inset ring-amber-line",
        )}
        onDragLeave={imagePaste.handleDragLeave}
        onDragOver={imagePaste.handleDragOver}
        onDrop={imagePaste.handleDrop}
        onPaste={imagePaste.handlePaste}
        onSubmit={(event) => {
          event.preventDefault();
          void handleStartDiscussion();
        }}
      >
        <PastedImageStrip
          className="mb-2"
          disabled={sending}
          errorReason={imagePaste.errorReason}
          files={imagePaste.files}
          previews={imagePaste.previews}
          onDismissError={imagePaste.clearError}
          onRemove={imagePaste.removeFile}
        />
        <textarea
          ref={composerRef}
          aria-label={t("composerLabel")}
          className={fieldRecipe({
            className: "max-h-40 resize-y",
            multiline: true,
          })}
          data-testid="librarian-composer"
          placeholder={t("composerPlaceholder")}
          value={draft}
          onChange={(event) => {
            setErrorKey(null);
            imagePaste.clearError();
            updateDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              void handleStartDiscussion();
            }
          }}
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <ImageAttachButton
            disabled={sending}
            onFiles={(incoming) => void imagePaste.addFiles(incoming, "picker")}
          />
          <Button
            data-testid="librarian-send"
            disabled={
              sending ||
              (draft.trim().length === 0 && imagePaste.files.length === 0)
            }
            size="sm"
            type="submit"
            variant="primary"
          >
            <PaperAirplaneIcon aria-hidden className="h-4 w-4" />
            {t("send")}
          </Button>
        </div>
        {errorKey ? (
          <p
            className="m-0 mt-1.5 text-[12px] leading-[1.45] text-danger"
            data-testid="librarian-error"
            role="alert"
          >
            {tSpaces(errorKey)}
          </p>
        ) : null}
      </form>
    </LibrarianPanelShell>
  );
}
