"use client";

import type {
  WaitConditionKind,
  WaitJson,
  WaitSource,
} from "@/lib/waits/contracts";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";

import { TextField, TextareaField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { useWorkbenchStream } from "@/components/runs/run-workbench-stream-provider";
import { WaitCountdown } from "@/components/runs/wait-countdown";
import { requestUuid } from "@/lib/scratch-runs/dialog";

type Action = "deliver_signal" | "resolve_now" | "extend" | "cancel";
type ActionRequest = { body: string; key: string; action: Action };
const waitErrorLabels = {
  wait_version_changed: "changed",
  wait_key_conflict: "changed",
  wait_closed: "closed",
  wait_deadline_elapsed: "closed",
  wait_deadline_cap: "invalidDeadline",
  wait_wrong_head: "wrongHead",
  wait_invalid_payload: "invalidAction",
} as const;

async function waitActionErrorKey(response: Response) {
  if (response.status === 401 || response.status === 403) return "forbidden";

  const refusal: { details?: { reason?: string } } = await response.json();
  const reason = refusal.details?.reason;

  if (reason && Object.hasOwn(waitErrorLabels, reason))
    return waitErrorLabels[reason as keyof typeof waitErrorLabels];

  return "actionFailed";
}

type Inspection = {
  id: string;
  status: "reserved" | "parking" | "open" | "resolved" | "closed";
  version: number;
  deadline: string | null;
  condition: { kind: WaitConditionKind; label?: string };
  allowedActions: Action[];
  allowedOutcomes: string[];
  allowedSignalOutcomes: string[];
  result?: {
    outcome: string;
    source: WaitSource;
    redacted: boolean;
    data?: WaitJson;
  };
  deliveries: Array<{
    id: string;
    status: "accepted" | "stale" | "rejected";
    receivedAt: string;
  }>;
  nextCursor: string | null;
};

export function RunWaitCard({
  runId,
  waitId,
}: {
  runId: string;
  waitId: string;
}) {
  const t = useTranslations("flowWait");
  const common = useTranslations("common");
  const feedback = useFeedback();
  const stream = useWorkbenchStream();
  const [view, setView] = useState<Inspection | null>(null);
  const [revision, refresh] = useState(0);
  const [loadedRevision, setLoadedRevision] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [fetchState, setFetchState] = useState<{
    key: string;
    failed: boolean;
  } | null>(null);
  const [loadingDeliveries, setLoadingDeliveries] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomeError, setOutcomeError] = useState(false);
  const [action, setAction] = useState<Action | "">("");
  const [cancelRequest, setCancelRequest] = useState<ActionRequest | null>(
    null,
  );
  const confirmTitleId = useId();
  const pending = useRef<ActionRequest | null>(null);
  const sending = useRef(false);
  const url = `/api/runs/${encodeURIComponent(runId)}/waits/${encodeURIComponent(waitId)}`;
  const snapshotKey = `${url}:${revision}:${stream?.mainSummaryTick ?? 0}:${stream?.main.liveness ?? ""}`;
  const loadingSnapshot = fetchState?.key !== snapshotKey;
  const refreshFailed = fetchState?.key === snapshotKey && fetchState.failed;
  const busy =
    submitting ||
    loadingSnapshot ||
    loadedRevision !== revision ||
    refreshFailed;

  useEffect(() => {
    const controller = new AbortController();

    void fetch(url, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(t("unavailable"));
        const next: Inspection = await response.json();

        if (!controller.signal.aborted) {
          setView(next);
          setLoadedRevision(revision);
          setFetchState({ key: snapshotKey, failed: false });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFetchState({ key: snapshotKey, failed: true });
        }
      });

    return () => controller.abort();
  }, [url, revision, snapshotKey, t]);

  const currentAction =
    view?.allowedActions.find((value) => value === action) ?? "";

  async function loadDeliveries(): Promise<void> {
    if (!view?.nextCursor || loadingDeliveries) return;
    const query = new URLSearchParams({ cursor: view.nextCursor });

    setLoadingDeliveries(true);
    setError(null);
    try {
      const response = await fetch(`${url}?${query}`, { cache: "no-store" });

      if (!response.ok) throw new Error(t("unavailable"));
      const page: Inspection = await response.json();

      setView((current) =>
        current === view
          ? {
              ...current,
              deliveries: [...current.deliveries, ...page.deliveries],
              nextCursor: page.nextCursor,
            }
          : current,
      );
    } catch {
      setError(t("unavailable"));
    } finally {
      setLoadingDeliveries(false);
    }
  }

  async function operate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!view || !currentAction || busy || sending.current || cancelRequest)
      return;

    const fields = new FormData(event.currentTarget);
    const reason = String(fields.get("reason") ?? "").trim();
    const outcome = String(fields.get("outcome") ?? "");
    const detail: Record<string, unknown> = {};

    if (
      (currentAction === "resolve_now" || currentAction === "deliver_signal") &&
      (outcome === "" || !options.includes(outcome))
    ) {
      setOutcomeError(true);

      return;
    }
    setOutcomeError(false);
    if (currentAction === "resolve_now") detail.outcome = outcome;
    if (currentAction === "extend") {
      const deadline = Date.parse(String(fields.get("deadline")));

      if (!Number.isFinite(deadline)) {
        setError(t("invalidDeadline"));

        return;
      }
      detail.deadline = new Date(deadline).toISOString();
    }
    if (currentAction === "deliver_signal") {
      const payload = String(fields.get("payload") ?? "").trim();
      const headSha = String(fields.get("headSha") ?? "").trim();

      try {
        detail.signal = {
          name: view.condition.label,
          outcome,
          ...(headSha ? { headSha } : {}),
          ...(payload ? { payload: JSON.parse(payload) } : {}),
        };
      } catch (parseError: unknown) {
        if (!(parseError instanceof SyntaxError)) throw parseError;
        setError(t("invalidPayload"));

        return;
      }
    }
    const body = JSON.stringify({
      action: currentAction,
      expectedVersion: view.version,
      reason,
      ...detail,
    });

    const request =
      pending.current?.body === body
        ? pending.current
        : { body, key: requestUuid(), action: currentAction };

    pending.current = request;
    if (currentAction === "cancel") {
      setError(null);
      setCancelRequest(request);

      return;
    }
    await sendAction(request);
  }

  async function sendAction(request: ActionRequest): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setSubmitting(true);
    setError(null);

    function reportError(message: string): void {
      setError(message);
      feedback.error({ message, mutationId: request.key });
    }

    try {
      const response = await fetch(`${url}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": request.key,
        },
        body: request.body,
      });

      if (!response.ok) {
        reportError(t(await waitActionErrorKey(response)));

        return;
      }
      pending.current = null;
      setAction("");
      feedback.success({
        message: t(
          request.action === "deliver_signal"
            ? "signalAccepted"
            : "actionSaved",
        ),
        mutationId: request.key,
      });
    } catch {
      reportError(t("actionFailed"));
    } finally {
      sending.current = false;
      setSubmitting(false);
      setCancelRequest(null);
      refresh((value) => value + 1);
    }
  }

  if (!view && !error && !refreshFailed && revision === 0) return null;
  const deadline = view?.deadline ? new Date(view.deadline) : null;
  const options =
    (currentAction === "deliver_signal"
      ? view?.allowedSignalOutcomes
      : view?.allowedOutcomes) ?? [];

  return (
    <section
      aria-label={t("waitTitle")}
      className="flex flex-col gap-3 rounded-lg border border-line bg-paper p-3 text-sm"
      data-testid="run-wait-card"
    >
      <h3 className="font-semibold">
        {view?.status === "open"
          ? t("waitingFor", {
              condition:
                view.condition.label ?? t(`kind.${view.condition.kind}`),
            })
          : t("waitTitle")}
      </h3>
      {view?.status === "open" && deadline && (
        <p>
          <WaitCountdown deadline={deadline.toISOString()} /> ·{" "}
          <time dateTime={deadline.toISOString()}>
            {deadline.toLocaleString()}
          </time>
        </p>
      )}
      {view?.result && <p>{t("outcome", { outcome: view.result.outcome })}</p>}
      {view?.result?.data !== undefined && (
        <details>
          <summary>{t("resultData")}</summary>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">
            {JSON.stringify(view.result.data, null, 2)}
          </pre>
        </details>
      )}
      {view?.deliveries.length ? (
        <ul aria-label={t("deliveries")}>
          {view.deliveries.map((delivery) => (
            <li key={delivery.id}>
              {t(`delivery.${delivery.status}`)} ·{" "}
              <time dateTime={delivery.receivedAt}>
                {new Date(delivery.receivedAt).toLocaleString()}
              </time>
            </li>
          ))}
        </ul>
      ) : null}
      {view?.nextCursor && (
        <Button
          className="self-start"
          disabled={loadingDeliveries}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void loadDeliveries()}
        >
          {t("moreDeliveries")}
        </Button>
      )}
      {view?.allowedActions.length ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => void operate(event)}
        >
          <SelectField
            disabled={busy}
            label={t("action")}
            options={[
              { value: "", label: t("chooseAction") },
              ...view.allowedActions.map((option) => ({
                value: String(option),
                label: t(`actions.${option}`),
              })),
            ]}
            size="sm"
            value={currentAction}
            onChange={(nextValue) => {
              if (
                nextValue === "" ||
                view.allowedActions.some((option) => option === nextValue)
              ) {
                setOutcomeError(false);
                setAction(nextValue as Action | "");
              }
            }}
          />
          {(currentAction === "resolve_now" ||
            currentAction === "deliver_signal") && (
            <SelectField
              key={currentAction}
              required
              defaultValue={options[0] ?? ""}
              disabled={busy}
              errorMessage={outcomeError ? t("invalidOutcome") : undefined}
              label={t("chooseOutcome")}
              name="outcome"
              options={options.map((outcome) => ({
                value: outcome,
                label: outcome,
              }))}
              onChange={() => setOutcomeError(false)}
            />
          )}
          {currentAction === "extend" && (
            <TextField
              required
              label={`${t("newDeadline")}${" "}`}
              name="deadline"
              size="sm"
              type="datetime-local"
            />
          )}
          {currentAction === "deliver_signal" && (
            <>
              <TextField
                label={t("headSha")}
                maxLength={64}
                name="headSha"
                size="sm"
              />
              <TextareaField
                label={t("payload")}
                name="payload"
                rows={3}
                size="sm"
              />
            </>
          )}
          {currentAction && (
            <>
              <TextField
                required
                label={t("reason")}
                maxLength={1024}
                name="reason"
                size="sm"
              />
              <Button
                className="self-start"
                disabled={busy}
                size="sm"
                type="submit"
                variant="secondary"
              >
                {t("applyAction")}
              </Button>
            </>
          )}
        </form>
      ) : null}
      {error && <p role="alert">{error}</p>}
      {(refreshFailed || (!view && revision > 0 && loadingSnapshot)) && (
        <div aria-busy={loadingSnapshot} role="alert">
          {t("unavailable")}{" "}
          <Button
            disabled={loadingSnapshot}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => {
              if (loadingSnapshot) return;
              refresh((value) => value + 1);
            }}
          >
            {common("retry")}
          </Button>
        </div>
      )}
      {cancelRequest ? (
        <ConfirmDialog
          body={t("cancelBody")}
          busy={busy}
          cancelLabel={t("keepWaiting")}
          testId="wait-cancel-confirm"
          title={t("cancelTitle")}
          titleId={confirmTitleId}
          onClose={() => setCancelRequest(null)}
        >
          <div className="flex justify-end gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setCancelRequest(null)}
            >
              {t("keepWaiting")}
            </Button>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => void sendAction(cancelRequest)}
            >
              {t("actions.cancel")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
