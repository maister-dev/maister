"use client";

import type { ReactElement } from "react";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { LinkIcon, LockClosedIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { searchHandoffTasks } from "@/app/(app)/product/task-handoff-actions";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import {
  PRODUCT_PROJECT_CONVERSATIONS_CHANGED,
  SCRATCH_SHARE_CONFIRMATION_REQUIRED,
} from "@/lib/scratch-runs/visibility-contract";

type TaskMatch = { id: string; number: number; title: string };

export function ScratchLinkTaskDialog({
  projectSlug,
  runId,
  visibility,
}: {
  projectSlug: string;
  runId: string;
  visibility: ScratchVisibility;
}): ReactElement {
  const t = useTranslations("scratch");
  const tWorkspace = useTranslations("productWorkspace");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const feedback = useFeedback();
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchError, setSearchError] = useState(false);
  const [searching, startSearch] = useTransition();
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<readonly TaskMatch[]>([]);
  const [taskId, setTaskId] = useState("");
  const [confirmationRequired, setConfirmationRequired] = useState(false);
  const sharing = visibility === "private" || confirmationRequired;

  function search(term: string): void {
    setSearchError(false);
    setTaskId("");
    startSearch(async () => {
      try {
        const result = await searchHandoffTasks(projectSlug, term);

        if (result.ok) {
          setMatches(result.tasks);

          return;
        }
      } catch {
        setMatches([]);
        setSearchError(true);

        return;
      }
      setMatches([]);
      setSearchError(true);
    });
  }

  async function confirm(): Promise<void> {
    if (!taskId || busy || searching) return;
    setBusy(true);
    setError(null);

    try {
      const response = await fetch(
        `/api/scratch-runs/${encodeURIComponent(runId)}/link-task`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            taskId,
            ...(sharing ? { confirmShare: true } : {}),
          }),
        },
      );

      if (!response.ok) {
        const failure = await readApiErrorBody(response);

        if (
          response.status === 409 &&
          failure?.details?.reason === SCRATCH_SHARE_CONFIRMATION_REQUIRED
        )
          setConfirmationRequired(true);
        else setError(apiErrorText(failure, tApiErrors));

        return;
      }
      setOpen(false);
      feedback.success({
        message: t("linkTask.linked"),
        mutationId: crypto.randomUUID(),
      });
      window.dispatchEvent(new Event(PRODUCT_PROJECT_CONVERSATIONS_CHANGED));
      router.refresh();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        aria-expanded={open}
        aria-haspopup="dialog"
        size="sm"
        variant="secondary"
        onPress={() => {
          setOpen(true);
          setError(null);
          setQuery("");
          search("");
        }}
      >
        <LinkIcon aria-hidden="true" className="size-4" />
        {t("linkTask.button")}
      </Button>
      {open ? (
        <ConfirmDialog
          body={t("linkTask.searchPlaceholder")}
          busy={busy}
          cancelLabel={t("cancel")}
          testId="scratch-link-task-confirm"
          title={t("linkTask.dialogTitle")}
          titleId={titleId}
          onClose={() => setOpen(false)}
        >
          {sharing ? (
            <p
              className="flex gap-2 rounded-md bg-amber-soft p-2 text-sm text-ink"
              role={confirmationRequired ? "alert" : undefined}
            >
              <LockClosedIcon aria-hidden="true" className="size-4 shrink-0" />
              {t("linkTask.privatePromoteNotice")}
            </p>
          ) : null}
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!searching && !busy) search(query);
            }}
          >
            <TextField
              className="min-w-0 flex-1"
              isDisabled={busy}
              label={tWorkspace("findDestination")}
              maxLength={200}
              size="sm"
              value={query}
              onChange={setQuery}
            />
            <Button isDisabled={busy || searching} size="sm" type="submit">
              {tWorkspace(searching ? "findingDestinations" : "findTasks")}
            </Button>
          </form>
          {searchError ? (
            <p className="text-sm text-danger" role="alert">
              {tWorkspace("taskSearchFailed")}
            </p>
          ) : null}
          {!searchError && !searching && matches.length === 0 ? (
            <p className="text-sm text-mute" role="status">
              {tWorkspace("noMatchingTasks")}
            </p>
          ) : null}
          {matches.length > 0 ? (
            <SelectField
              aria-label={tWorkspace("destination")}
              isDisabled={busy || searching}
              options={matches.map(({ id, number, title }) => ({
                value: id,
                label: `#${number} · ${title}`,
              }))}
              size="sm"
              value={taskId}
              onChange={setTaskId}
            />
          ) : null}
          {error ? (
            <p className="text-sm text-danger" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button isDisabled={busy} size="sm" onPress={() => setOpen(false)}>
              {t("cancel")}
            </Button>
            <Button
              isDisabled={!taskId || busy || searching}
              size="sm"
              variant="primary"
              onPress={confirm}
            >
              {t(sharing ? "linkTask.shareAction" : "linkTask.confirmAction")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
