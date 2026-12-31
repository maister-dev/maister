"use client";

import type { ReactElement } from "react";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";

import { useTranslations } from "next-intl";
import { useCallback, useState } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField } from "@/components/ui/text-field";

import { ConversationEntry } from "./conversation-entry";

type Scope = Extract<ConversationScope, { kind: "comparison" }>;
type Selection = Scope["pairs"][number] & {
  taskRef: string;
  launchedAt: string;
};
type Comparison = {
  from: string;
  to: string;
  attempts: Selection[];
  confirmed: boolean;
};
const day = 86400000;
const minute = 60000;

function recent() {
  // UTC picker precision is one minute. Include launches in the current minute.
  const end = Math.floor(Date.now() / minute) * minute + minute;

  return {
    from: new Date(end - 14 * day).toISOString().slice(0, 16),
    to: new Date(end).toISOString().slice(0, 16),
  };
}

function inRange({ from, to }: Comparison, launchedAt: string): boolean {
  const at = Date.parse(launchedAt);

  return at >= Date.parse(from + "Z") && at < Date.parse(to + "Z");
}

function problem(selection: Comparison) {
  const duration =
    Date.parse(selection.to + "Z") - Date.parse(selection.from + "Z");

  if (!Number.isFinite(duration) || duration <= 0 || duration > 90 * day)
    return "window";
  if (
    selection.attempts.length > 20 ||
    new Set(selection.attempts.map((item) => item.taskId)).size > 10
  )
    return "limit";
  if (selection.attempts.some((item) => !inRange(selection, item.launchedAt)))
    return "outside";

  return null;
}

/** Keep the selection in this mounted Work view only; clear on scope change or authority revocation. */
export function useWorkComparison(identity: string) {
  const [draft, setDraft] = useState<{
    identity: string;
    selection: Comparison;
  } | null>(null);
  const selection = draft?.identity === identity ? draft.selection : null;
  const set = useCallback(
    (next: Comparison | null) =>
      setDraft(next ? { identity, selection: next } : null),
    [identity],
  );

  const remove = useCallback(
    (runId: string): void => {
      setDraft((previous) => {
        if (previous?.identity !== identity) return null;

        return {
          identity,
          selection: {
            ...previous.selection,
            attempts: previous.selection.attempts.filter(
              (item) => item.runId !== runId,
            ),
            confirmed: false,
          },
        };
      });
    },
    [identity],
  );

  return { selection, set, remove };
}
export type WorkComparison = ReturnType<typeof useWorkComparison>;

export function PickAttempt({
  comparison,
  attempt,
}: {
  comparison: WorkComparison;
  attempt: Selection;
}): ReactElement | null {
  const t = useTranslations("agentActivity.conversation.compare");
  const { selection, set, remove } = comparison;

  if (!selection) return null;
  const checked = selection.attempts.some(
    (item) => item.runId === attempt.runId,
  );

  if (!checked && !inRange(selection, attempt.launchedAt))
    return <span className="text-xs text-mute">{t("excluded")}</span>;
  const attempts = [...selection.attempts, attempt];
  const limit = !checked && problem({ ...selection, attempts }) === "limit";

  return (
    <CheckboxField
      isDisabled={limit}
      isSelected={checked}
      testId="comparison-pick"
      onChange={(selected) =>
        selected
          ? set({ ...selection, attempts, confirmed: false })
          : remove(attempt.runId)
      }
    >
      {t(limit ? "limit" : "include", { run: attempt.runId.slice(0, 8) })}
    </CheckboxField>
  );
}

const opener = "work-comparison-start";

export function CompareWork({
  base,
  comparison,
  beforeLeaving,
  onUnavailable,
}: {
  base: string;
  comparison: WorkComparison;
  beforeLeaving: (id: string) => void;
  onUnavailable: () => void;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation.compare");
  const { selection, set, remove } = comparison;

  if (!selection)
    return (
      <Button
        data-testid="comparison-start"
        id={opener}
        size="sm"
        onClick={() => set({ ...recent(), attempts: [], confirmed: false })}
      >
        {t("start")}
      </Button>
    );
  const { from, to, attempts, confirmed } = selection;
  const issue = problem(selection);

  return (
    <section
      className="space-y-3 rounded-xl border border-line bg-paper p-4 text-sm"
      data-testid="comparison-selection"
    >
      <h3 className="font-semibold">{t("start")}</h3>
      <p>{t("hint")}</p>
      <div className="flex flex-wrap items-end gap-2">
        {(["from", "to"] as const).map((field) => (
          <TextField
            key={field}
            label={t(field)}
            type="datetime-local"
            value={selection[field]}
            onChange={(value) =>
              set({ ...selection, [field]: value, confirmed: false })
            }
          />
        ))}
        <Button
          size="sm"
          onClick={() => set({ ...selection, ...recent(), confirmed: false })}
        >
          {t("recent")}
        </Button>
        <Button id={opener} size="sm" onClick={() => set(null)}>
          {t("close")}
        </Button>
      </div>
      <ul aria-live="polite" className="space-y-2">
        {attempts.map((item) => (
          <li key={item.runId} className="flex flex-wrap items-center gap-2">
            <span>{item.taskRef}</span>
            <code className="wrap-anywhere">{item.runId}</code>
            {!inRange(selection, item.launchedAt) ? (
              <span>{t("excluded")}</span>
            ) : null}
            <Button
              aria-label={t("removeName", { run: item.runId })}
              size="sm"
              onClick={() => remove(item.runId)}
            >
              {t("remove")}
            </Button>
          </li>
        ))}
      </ul>
      {issue ? (
        <p role="alert">{t(issue)}</p>
      ) : attempts.length ? (
        <>
          <CheckboxField
            isSelected={confirmed}
            testId="comparison-confirm"
            onChange={(value) => set({ ...selection, confirmed: value })}
          >
            {t("partial")}
          </CheckboxField>
          {confirmed ? (
            <ConversationEntry
              base={base}
              beforeLeaving={() => beforeLeaving(opener)}
              scope={{
                kind: "comparison",
                from: new Date(from + "Z").toISOString(),
                to: new Date(to + "Z").toISOString(),
                pairs: attempts.map(({ taskId, runId }) => ({ taskId, runId })),
              }}
              onUnavailable={onUnavailable}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
