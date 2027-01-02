"use client";

import type { ReactElement } from "react";
import type {
  HumanAssessmentDraft,
  HumanAssessmentEvidence,
  HumanAssessmentIssue,
  HumanAssessmentWrite,
} from "@/lib/tasks/human-assessment-schema";
import type {
  TaskQualificationProposedRoutingSummary,
  TaskQualificationRoutingStatus,
} from "@/lib/tasks/qualification-queries";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { QUALIFICATION_DIMENSIONS } from "@/lib/tasks/qualification-types";
import {
  humanAssessmentWriteSchema,
  humanAssessmentIssues,
} from "@/lib/tasks/human-assessment-schema";

type SelectedEvidence = Readonly<{
  selector: HumanAssessmentEvidence;
  label: string;
}>;
type FormValue = Pick<
  HumanAssessmentWrite,
  "requestType" | "decision" | "checks" | "nextActions"
>;
type Tree = Readonly<{
  path: string;
  entries: ReadonlyArray<Readonly<{ name: string; type: "file" | "dir" }>>;
}>;

function initialValue(): FormValue {
  return {
    requestType: "feature",
    decision: "needs_review",
    checks: QUALIFICATION_DIMENSIONS.map((dimension) => ({
      dimension,
      state: "unknown",
      rationale: "",
      evidenceIndexes: [],
    })),
    nextActions: [],
  };
}

/** Optional authoring uses selectors and server provenance; it never grants execution. */
export function HumanAssessmentForm({
  endpoint,
  slug,
  initialDraft,
  open = true,
  proposedRouting = null,
  routingStatus = "none",
  onClose,
  onSaved,
}: {
  endpoint: string;
  slug: string;
  initialDraft: HumanAssessmentDraft;
  open?: boolean;
  proposedRouting?: TaskQualificationProposedRoutingSummary | null;
  routingStatus?: TaskQualificationRoutingStatus;
  onClose: () => void;
  onSaved: () => void;
}): ReactElement {
  const t = useTranslations("taskQualification");
  const [draft, setDraft] = useState(initialDraft);
  const [value, setValue] = useState<FormValue>(initialValue);
  const [selected, setSelected] = useState<SelectedEvidence[]>([]);
  const [repository, setRepository] =
    useState<HumanAssessmentDraft["repository"]>();
  const [tree, setTree] = useState<Tree | null>(null);
  const [search, setSearch] = useState("");
  const [taskChoice, setTaskChoice] = useState("");
  const [runChoice, setRunChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<HumanAssessmentWrite | null>(null);
  const [issues, setIssues] = useState<HumanAssessmentIssue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const fieldsRef = useRef<HTMLFieldSetElement>(null);
  const issuesRef = useRef<HTMLUListElement>(null);
  const readAbortRef = useRef<AbortController | null>(null);
  const frozen = busy || submitted !== null;

  useEffect(
    () => () => {
      readAbortRef.current?.abort();
      readAbortRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!open || issues.length === 0) return;
    const invalid = fieldsRef.current?.querySelector<HTMLElement>(
      'input[aria-invalid="true"],button[aria-invalid="true"],textarea[aria-invalid="true"]',
    );

    (invalid ?? issuesRef.current)?.focus();
  }, [issues, open]);

  function addEvidence(item: SelectedEvidence): void {
    if (
      selected.some(
        (entry) =>
          JSON.stringify(entry.selector) === JSON.stringify(item.selector),
      )
    )
      return;
    setSelected([...selected, item]);
  }

  function removeEvidence(index: number): void {
    setSelected(selected.filter((_, position) => position !== index));
    setValue({
      ...value,
      checks: value.checks.map((check) => ({
        ...check,
        evidenceIndexes: check.evidenceIndexes
          .filter((position) => position !== index)
          .map((position) => (position > index ? position - 1 : position)),
      })),
    });
  }

  async function loadChoices(): Promise<void> {
    readAbortRef.current?.abort();
    const controller = new AbortController();

    readAbortRef.current = controller;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `${endpoint}?${new URLSearchParams({ search })}`,
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(t("loadError"));

        return;
      }
      const next = (await response.json()) as HumanAssessmentDraft;

      if (controller.signal.aborted) return;
      if (next.contextToken !== draft.contextToken) {
        setError(t("conflict"));

        return;
      }
      setDraft(next);
    } catch {
      if (controller.signal.aborted) return;
      setError(t("loadError"));
    } finally {
      if (readAbortRef.current === controller) {
        readAbortRef.current = null;
      }
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function browse(path = ""): Promise<void> {
    readAbortRef.current?.abort();
    const controller = new AbortController();

    readAbortRef.current = controller;
    setBusy(true);
    setError(null);
    try {
      let current = repository;

      if (!current) {
        const response = await fetch(`${endpoint}?repository=1`, {
          signal: controller.signal,
        });

        if (controller.signal.aborted) return;
        if (!response.ok) {
          setError(t(response.status === 403 ? "permission" : "loadError"));

          return;
        }
        const next = (await response.json()) as HumanAssessmentDraft;

        if (controller.signal.aborted) return;
        if (next.contextToken !== draft.contextToken || !next.repository) {
          setError(t("conflict"));

          return;
        }
        current = next.repository;
        setRepository(current);
      }
      const response = await fetch(
        `/api/projects/${encodeURIComponent(slug)}/files?${new URLSearchParams(current.branch ? { ref: current.branch, commit: current.ref, path } : { ref: current.ref, path })}`,
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(t(response.status === 403 ? "permission" : "loadError"));

        return;
      }
      const nextTree = (await response.json()) as Tree;

      if (controller.signal.aborted) return;
      setTree(nextTree);
    } catch {
      if (controller.signal.aborted) return;
      setError(t("loadError"));
    } finally {
      if (readAbortRef.current === controller) {
        readAbortRef.current = null;
      }
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function refresh(): Promise<void> {
    readAbortRef.current?.abort();
    const controller = new AbortController();

    readAbortRef.current = controller;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(endpoint, { signal: controller.signal });

      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(t("loadError"));

        return;
      }
      const nextDraft = (await response.json()) as HumanAssessmentDraft;

      if (controller.signal.aborted) return;
      setDraft(nextDraft);
      setValue(initialValue());
      setSelected([]);
      setRepository(undefined);
      setTree(null);
      setIssues([]);
    } catch {
      if (controller.signal.aborted) return;
      setError(t("loadError"));
    } finally {
      if (readAbortRef.current === controller) {
        readAbortRef.current = null;
      }
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function save(): Promise<void> {
    const parsed = humanAssessmentWriteSchema.safeParse(
      submitted ?? {
        ...value,
        nextActions: value.nextActions.map((line) => line.trim()).filter(Boolean),
        requestKey: crypto.randomUUID(),
        contextToken: draft.contextToken,
        expectedInputRevision: draft.expectedInputRevision,
        expectedQualificationRevision: draft.expectedQualificationRevision,
        repositoryToken: repository?.token ?? null,
        evidence: selected.map((item) => item.selector),
      },
    );

    if (!parsed.success) {
      setIssues(humanAssessmentIssues(parsed.error));

      return;
    }
    setSubmitted(parsed.data);
    setIssues([]);
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data),
      });

      if (!response.ok) {
        const failure = (await response.json()) as {
          issues?: HumanAssessmentIssue[];
        };

        setIssues(failure.issues ?? []);
        setError(
          t(
            response.status === 409
              ? "conflict"
              : response.status === 403
                ? "permission"
                : response.status >= 500
                  ? "unknownWrite"
                  : "saveError",
          ),
        );
        if (response.status < 500) setSubmitted(null);

        return;
      }
      onSaved();
    } catch {
      setError(t("unknownWrite"));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <></>;

  return (
    <ConfirmDialog
      body={t("humanHint")}
      busy={busy}
      cancelLabel={t("close")}
      testId="task-qualification-dialog"
      title={t("humanAssessment")}
      titleId="human-assessment-title"
      onClose={onClose}
    >
      {error ? <p role="alert">{error}</p> : null}
      {issues.length ? (
        <ul
          ref={issuesRef}
          className="my-3 list-disc pl-5 text-sm text-danger"
          id="human-assessment-errors"
          role="alert"
          tabIndex={-1}
        >
          {issues.map((issue, index) => (
            <li key={`${issue.path}-${index}`}>
              {t(`authoring.validation.${issue.key}`)}{" "}
              {issue.path.startsWith("checks.")
                ? t(
                    `dimension.${value.checks[Number(issue.path.split(".")[1])]?.dimension ?? "goal_scope"}`,
                  )
                : ""}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="my-3 text-sm text-mute">{t("authoring.optional")}</p>
      {proposedRouting ? (
        <p
          className="my-2 rounded-md border border-line-soft bg-ivory p-2 text-xs text-mute"
          data-testid="human-assessment-routing-context"
        >
          {t(`routing.status.${routingStatus}`)} ·{" "}
          {t(`routing.targetKind.${proposedRouting.targetKind}`)}:{" "}
          <span className="font-mono">
            {proposedRouting.targetKind === "agent"
              ? (proposedRouting.agentLabel ??
                proposedRouting.attachmentId ??
                "—")
              : (proposedRouting.flowLabel ?? proposedRouting.flowId ?? "—")}
          </span>
        </p>
      ) : null}
      <fieldset ref={fieldsRef} className="space-y-3" disabled={frozen}>
        <SelectField
          label={t("requestType")}
          options={[
            ...["bug", "feature", "maintenance", "question"].map((type) => ({
              value: type,
              label: t(`type.${type}`),
            })),
          ]}
          size="sm"
          value={value.requestType}
          onChange={(nextValue) =>
            setValue({
              ...value,
              requestType: nextValue as FormValue["requestType"],
            })
          }
        />
        <SelectField
          aria-describedby={
            issues.some((issue) => issue.path === "decision")
              ? "human-assessment-errors"
              : undefined
          }
          invalid={issues.some((issue) => issue.path === "decision")}
          label={t("decisionLabel")}
          options={[
            ...[
              "ready",
              "needs_information",
              "needs_review",
              "not_actionable",
            ].map((decision) => ({
              value: decision,
              label: t(`decision.${decision}`),
            })),
          ]}
          size="sm"
          value={value.decision}
          onChange={(nextValue) =>
            setValue({
              ...value,
              decision: nextValue as FormValue["decision"],
            })
          }
        />
        <section
          aria-label={t("authoring.evidenceTitle")}
          className="space-y-2 rounded-lg border border-line p-3"
        >
          <h3 className="font-semibold">{t("authoring.evidenceTitle")}</h3>
          <p className="text-xs text-mute">{t("authoring.evidenceHint")}</p>
          <TextField
            label={t("authoring.search")}
            maxLength={100}
            size="sm"
            value={search}
            onChange={(nextValue) => setSearch(nextValue)}
          />
          <Button
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void loadChoices()}
          >
            {t("authoring.find")}
          </Button>
          <SelectField
            label={t("authoring.task")}
            options={[
              { value: "", label: t("authoring.choose") },
              ...draft.tasks.map((item) => ({
                value: item.id,
                label: item.label,
              })),
            ]}
            size="sm"
            value={taskChoice}
            onChange={(nextValue) => setTaskChoice(nextValue)}
          />
          <Button
            disabled={!taskChoice || selected.length >= 32}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => {
              const item = draft.tasks.find((entry) => entry.id === taskChoice);

              if (item)
                addEvidence({
                  selector: { kind: "task", taskId: item.id },
                  label: item.label,
                });
            }}
          >
            {t("authoring.addTask")}
          </Button>
          <SelectField
            label={t("authoring.run")}
            options={[
              { value: "", label: t("authoring.choose") },
              ...draft.runs.map((item) => ({
                value: item.id,
                label: item.label,
              })),
            ]}
            size="sm"
            value={runChoice}
            onChange={(nextValue) => setRunChoice(nextValue)}
          />
          <Button
            disabled={!runChoice || selected.length >= 32}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => {
              const item = draft.runs.find((entry) => entry.id === runChoice);

              if (item)
                addEvidence({
                  selector: { kind: "run", runId: item.id },
                  label: item.label,
                });
            }}
          >
            {t("authoring.addRun")}
          </Button>
          <Button
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void browse()}
          >
            {t("authoring.browseFiles")}
          </Button>
          {tree ? (
            <div aria-label={t("authoring.files")}>
              <p className="break-all text-xs">{tree.path || "/"}</p>
              {tree.path ? (
                <Button
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() =>
                    void browse(tree.path.split("/").slice(0, -1).join("/"))
                  }
                >
                  {t("authoring.parentFolder")}
                </Button>
              ) : null}
              <ul className="max-h-48 overflow-y-auto">
                {tree.entries.map((entry) => {
                  const path = tree.path
                    ? `${tree.path}/${entry.name}`
                    : entry.name;

                  return (
                    <li key={path}>
                      <Button
                        disabled={
                          entry.type === "file" &&
                          (path.length > 180 || selected.length >= 32)
                        }
                        size="sm"
                        type="button"
                        variant="secondary"
                        onClick={() =>
                          entry.type === "dir"
                            ? void browse(path)
                            : addEvidence({
                                selector: { kind: "file", path },
                                label: path,
                              })
                        }
                      >
                        {entry.type === "dir" ? "▸ " : "+ "}
                        {entry.name}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
          <ul>
            {selected.map((item, index) => (
              <li
                key={JSON.stringify(item.selector)}
                className="flex items-center gap-2 text-sm"
              >
                <span className="break-all">{item.label}</span>
                <Button
                  aria-label={t("authoring.removeEvidence", {
                    evidence: item.label,
                  })}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => removeEvidence(index)}
                >
                  ×
                </Button>
              </li>
            ))}
          </ul>
        </section>
        {value.checks.map((check, index) => (
          <fieldset
            key={check.dimension}
            aria-describedby={`human-check-${index}-help${issues.some((issue) => issue.path.startsWith(`checks.${index}.`)) ? " human-assessment-errors" : ""}`}
            className="space-y-2 rounded-lg border border-line p-3"
          >
            <legend className="px-1 text-sm font-semibold">
              {t(`dimension.${check.dimension}`)}
            </legend>
            <p className="text-xs text-mute" id={`human-check-${index}-help`}>
              {t(`authoring.explanation.${check.dimension}`)}
            </p>
            <SelectField
              invalid={issues.some(
                (issue) => issue.path === `checks.${index}.state`,
              )}
              label={t("checkLabel")}
              options={[
                ...[
                  "pass",
                  "fail",
                  "unknown",
                  ...(check.dimension === "bug_evidence" &&
                  value.requestType !== "bug"
                    ? ["not_applicable"]
                    : []),
                ].map((state) => ({
                  value: state,
                  label: t(`checkState.${state}`),
                })),
              ]}
              size="sm"
              value={check.state}
              onChange={(nextValue) =>
                setValue({
                  ...value,
                  checks: value.checks.map((item, position) =>
                    position === index
                      ? {
                          ...item,
                          state: nextValue as typeof check.state,
                        }
                      : item,
                  ),
                })
              }
            />
            <TextareaField
              invalid={issues.some(
                (issue) => issue.path === `checks.${index}.rationale`,
              )}
              label={t("rationale")}
              maxLength={2000}
              size="sm"
              value={check.rationale}
              onChange={(nextValue) =>
                setValue({
                  ...value,
                  checks: value.checks.map((item, position) =>
                    position === index
                      ? { ...item, rationale: nextValue }
                      : item,
                  ),
                })
              }
            />
            <div className="text-xs">
              {t("authoring.linkEvidence")}
              {selected.map((item, evidenceIndex) => (
                <CheckboxField
                  key={evidenceIndex}
                  isSelected={check.evidenceIndexes.includes(evidenceIndex)}
                  onChange={(nextValue) =>
                    setValue({
                      ...value,
                      checks: value.checks.map((entry, position) =>
                        position === index
                          ? {
                              ...entry,
                              evidenceIndexes: nextValue
                                ? [...entry.evidenceIndexes, evidenceIndex]
                                : entry.evidenceIndexes.filter(
                                    (value) => value !== evidenceIndex,
                                  ),
                            }
                          : entry,
                      ),
                    })
                  }
                >
                  {item.label}
                </CheckboxField>
              ))}
            </div>
          </fieldset>
        ))}
        <TextareaField
          invalid={issues.some(
            (issue) =>
              issue.path === "nextActions" ||
              issue.path.startsWith("nextActions."),
          )}
          label={t("nextActions")}
          size="sm"
          value={value.nextActions.join("\n")}
          onChange={(nextValue) =>
            setValue({
              ...value,
              nextActions: nextValue.split("\n"),
            })
          }
        />
      </fieldset>
      <div className="mt-3 flex gap-2">
        <Button
          disabled={busy}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void save()}
        >
          {t(submitted ? "sameRequest" : "save")}
        </Button>
        <Button
          disabled={frozen}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void refresh()}
        >
          {t("authoring.refresh")}
        </Button>
      </div>
    </ConfirmDialog>
  );
}
