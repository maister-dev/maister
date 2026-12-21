import type { OperationalOutcome } from "@/lib/run-results/operational-types";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { expect, it, vi } from "vitest";

import { OperationalRunResult } from "@/components/runs/operational-run-result";
import { TaskQualificationSourceFailureNotice } from "@/components/agents/task-qualification-source-failure-notice";
import { operationalSuccessFixture } from "@/test-support/operational-agent";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ error: vi.fn(), success: vi.fn() }),
}));

const invalid: OperationalOutcome = {
  version: 1,
  state: "terminal",
  reportedOutcome: null,
  effectiveOutcome: "failed",
  successful: false,
  validation: "invalid",
  integrity: "clean",
  resultRevision: 1,
  reportedResult: null,
  referenceLinks: [],
  reasonCodes: ["schema_mismatch"],
  cleanup: null,
};

it.each([
  [
    "en",
    en,
    "Execution ended before a result could be verified",
    "The diagnostic archive exceeded its size or history limit",
  ],
  [
    "ru",
    ru,
    "Исполнение завершилось ошибкой до проверки результата",
    "Диагностический архив превысил лимит размера или истории Git",
  ],
] as const)(
  "explains execution and evidence failures independently in %s",
  (locale, messages, execution, cleanup) => {
    const html = renderToStaticMarkup(
      createElement(NextIntlClientProvider, {
        locale,
        messages,
        timeZone: "UTC",
        // eslint-disable-next-line react-jsx/no-children-prop -- Provider props require children in the non-JSX renderer.
        children: createElement(OperationalRunResult, {
          runId: "run",
          canAct: false,
          outcome: {
            ...invalid,
            validation: "unchecked",
            resultRevision: null,
            reasonCodes: ["operational_execution_failed"],
            cleanup: {
              state: "retry",
              errorCode: "operational_evidence_limit",
              revision: 1,
              dueAt: null,
              attempts: 1,
              evidenceIds: [],
            },
          },
        }),
      }),
    );

    expect(html).toContain(execution);
    expect(html).toContain(cleanup);
    expect(html).not.toContain(messages.operationalAgents.invalidResult);
  },
);

it.each([
  ["en", en, "Continuation needs attention", "Recheck execution"],
  ["ru", ru, "Продолжение требует внимания", "Проверить исполнение"],
] as const)(
  "renders the settlement diagnosis and gates the action in %s",
  (locale, messages, heading, action) => {
    const render = (canAct: boolean): string =>
      renderToStaticMarkup(
        createElement(NextIntlClientProvider, {
          locale,
          messages,
          timeZone: "UTC",
          // eslint-disable-next-line react-jsx/no-children-prop -- Provider props require children in the non-JSX renderer.
          children: createElement(OperationalRunResult, {
            runId: "run",
            canAct,
            outcome: {
              ...invalid,
              state: "pending",
              effectiveOutcome: null,
              validation: "pending",
              resultRevision: null,
              reasonCodes: [],
              continuationAttention: {
                assignmentEpoch: 2,
                reason: "operational_integrity_refused",
                blockedReason: "session_process_owner_unconfirmed",
                observation: "a".repeat(32),
              },
            },
          }),
        }),
      );
    const member = render(true);
    const viewer = render(false);
    for (const html of [member, viewer]) {
      expect(html).toContain(heading);
      expect(html).toContain("session_process_owner_unconfirmed");
      expect(html).not.toContain(messages.operationalAgents.awaitingResult);
    }
    expect(member).toContain(action);
    expect(viewer).not.toContain(action);
  },
);

it.each([
  {
    locale: "en",
    messages: en,
    invariant: "Partial completion requires confirmed progress.",
    remediation:
      "If nothing completed and no effect was confirmed, report blocked or failed with an actionable error diagnostic.",
    preparation:
      "Workspace preparation failed. This is an infrastructure failure, not a task assessment.",
    preparationAction:
      "Inspect the preparation details and resolve the reported problem before starting a new attempt.",
    modelClaim: "The model did not start",
  },
  {
    locale: "ru",
    messages: ru,
    invariant: "Частичное выполнение требует подтверждённого прогресса.",
    remediation:
      "Если ничего не выполнено и ни один эффект не подтверждён, укажите blocked или failed с описанием ошибки и способом её устранения.",
    preparation:
      "Подготовка рабочего пространства завершилась ошибкой. Это сбой инфраструктуры, а не оценка задачи.",
    preparationAction:
      "Изучите детали подготовки и устраните указанную проблему перед новой попыткой.",
    modelClaim: "Модель не была запущена",
  },
])(
  "shows the exact rejected invariant, field and remediation in $locale while retaining old receipt compatibility",
  ({
    locale,
    messages,
    invariant,
    remediation,
    preparation,
    preparationAction,
    modelClaim,
  }) => {
    const render = (outcome: OperationalOutcome): string =>
      renderToStaticMarkup(
        // The provider's props require children in this non-JSX renderer.
        createElement(NextIntlClientProvider, {
          locale,
          messages,
          timeZone: "UTC",
          // eslint-disable-next-line react-jsx/no-children-prop -- Provider props require children in the non-JSX renderer.
          children: createElement(OperationalRunResult, {
            runId: "run",
            outcome,
            canAct: false,
          }),
        }),
      );
    const html = render({
      ...invalid,
      validationDiagnostics: [
        { code: "partial_requires_progress", path: "outcome" },
      ],
    });

    expect(html).toContain(invariant);
    expect(html).toContain(remediation);
    expect(html).toContain("<code>outcome</code>");
    expect(html).not.toContain(messages.operationalAgents.counts.scanned);
    expect(render(invalid)).toContain(messages.operationalAgents.invalidResult);
    const preparationHtml = render({
      ...invalid,
      resultRevision: null,
      infrastructureFailure: {
        runId: "run",
        // A later epoch carries no evidence that earlier model execution was absent.
        assignmentEpoch: 3,
        stage: "baseline",
        probeOperation: "lstat",
        causeChain: [{ name: "Error", code: "ENOENT", syscall: "lstat" }],
      },
    });

    expect(preparationHtml).toContain(
      messages.operationalAgents.preparationFailed,
    );
    expect(preparationHtml).toContain(preparation);
    expect(preparationHtml).toContain(preparationAction);
    expect(preparationHtml).not.toContain(modelClaim);
    expect(preparationHtml).toContain(
      messages.operationalAgents.preparationRemediation,
    );
    expect(preparationHtml).toContain("ENOENT");
    expect(preparationHtml).not.toContain(
      messages.operationalAgents.invalidResult,
    );
    const provenTaskFailure = renderToStaticMarkup(
      createElement(NextIntlClientProvider, {
        locale,
        messages,
        timeZone: "UTC",
        // eslint-disable-next-line react-jsx/no-children-prop -- Provider props require children in the non-JSX renderer.
        children: createElement(TaskQualificationSourceFailureNotice, {
          failure: {
            runId: "run",
            stage: "baseline",
            causeCode: "ENOENT",
            modelStarted: false,
          },
        }),
      }),
    );

    expect(provenTaskFailure).toContain(
      messages.launch.admission.beforeModelFailure,
    );
    expect(provenTaskFailure).toContain('href="/runs/run"');
  },
);

it.each([
  {
    axis: "bytes",
    unit: "B",
    anchor: "workspace-integrity-size",
    stage: "final_verification",
    resource: "context",
  },
  {
    axis: "time",
    unit: "ms",
    anchor: "workspace-integrity-duration",
    stage: "cleanup",
    resource: "primary",
  },
  {
    axis: "entries",
    unit: "entries",
    anchor: "workspace-integrity-entries",
    stage: "dispatch",
    resource: "primary",
  },
  {
    axis: "worktree_config_bytes",
    unit: "B",
    anchor: null,
    stage: "baseline",
    resource: "primary",
  },
] as const)(
  "WI-06 identifies $axis and renders the authorized corrective action",
  ({ axis, unit, anchor, stage, resource }) => {
    const reported =
      stage === "final_verification" ? operationalSuccessFixture() : null;
    const limit = {
      reason: "operational_integrity_limit",
      limitAxis: axis,
      unit,
      stage,
      resource,
      maximum: 1048576,
      observed: 1048577,
      elapsedMs: 17,
      observedEntries: 4,
      observedBytes: 1048577,
    } as const;
    const render = (
      isGlobalAdmin: boolean,
      locale: "en" | "ru" = "en",
    ): string =>
      renderToStaticMarkup(
        createElement(NextIntlClientProvider, {
          locale,
          messages: locale === "ru" ? ru : en,
          timeZone: "UTC",
          // eslint-disable-next-line react-jsx/no-children-prop -- Non-JSX render.
          children: createElement(OperationalRunResult, {
            runId: "failed-run-66",
            canAct: true,
            isGlobalAdmin,
            outcome: {
              ...invalid,
              ...(reported
                ? {
                    reportedResult: reported,
                    reportedOutcome: reported.outcome,
                    validation: "valid",
                    integrity: "indeterminate",
                  }
                : {}),
              ...(stage === "cleanup"
                ? { cleanupIntegrityLimit: limit }
                : { integrityLimit: limit }),
            },
          }),
        }),
      );

    const admin = render(true);
    const member = render(false);
    for (const html of [admin, member]) {
      expect(html).toContain(en.workspaceIntegrity.stages[stage]);
      expect(html).toContain(en.workspaceIntegrity.resources[resource]);
      expect(html).toContain(en.workspaceIntegrity.remediation[axis]);
      expect(html).toContain("operational_integrity_limit");
      if (reported) {
        expect(html).toContain(reported.summary);
        expect(html).toContain(en.workspaceIntegrity.indeterminate);
      }
    }
    if (anchor) {
      expect(admin).toContain(`href="/settings#${anchor}"`);
      expect(member).toContain("Ask a global administrator");
      expect(member).toContain("failed-run-66");
    } else {
      expect(admin).not.toContain("/settings#workspace-integrity");
      expect(member).not.toContain("Ask a global administrator");
    }
    expect(member).not.toContain("/settings#workspace-integrity");
    if (reported) {
      const localized = render(false, "ru");

      expect(localized).toContain(reported.summary);
      expect(localized).toContain(ru.workspaceIntegrity.indeterminate);
      expect(localized).toContain("failed-run-66");
    }
  },
);

it.each([
  {
    locale: "en" as const,
    messages: en,
    hostLabel: "Execution host",
    profileLabel: "Repository-free directory",
    stageLabel: "Capturing initial integrity baseline",
    indeterminateNote: "Agent was not quarantined",
    quarantinedNote: "Agent quarantined after unexpected workspace changes",
    reasonCopy: "supervisor does not support operational integrity",
  },
  {
    locale: "ru" as const,
    messages: ru,
    hostLabel: "Хост выполнения",
    profileLabel: "Директория без репозитория",
    stageLabel: "Снятие исходного снимка целостности",
    indeterminateNote: "Агент не помещён в карантин",
    quarantinedNote: "Агент помещён в карантин из-за неожиданных изменений",
    reasonCopy: "не поддерживает проверку операционной целостности",
  },
])(
  "renders remote operational profile, host, prep stage, quarantine vs indeterminate, localized safe reasons, and gates diagnostic evidence by permission in $locale",
  ({
    locale,
    messages,
    hostLabel,
    profileLabel,
    stageLabel,
    indeterminateNote,
    quarantinedNote,
    reasonCopy,
  }) => {
    const renderHtml = (
      outcome: OperationalOutcome,
      opts: { canAct?: boolean; canReadEvidence?: boolean } = {},
    ): string =>
      renderToStaticMarkup(
        createElement(NextIntlClientProvider, {
          locale,
          messages,
          timeZone: "UTC",
          // eslint-disable-next-line react-jsx/no-children-prop -- Non-JSX render.
          children: createElement(OperationalRunResult, {
            runId: "remote-op-run",
            canAct: opts.canAct ?? true,
            canReadEvidence: opts.canReadEvidence,
            outcome,
          }),
        }),
      );

    // 1. Pending remote operational run: selected host, profile, and preparation stage
    const pendingHtml = renderHtml({
      ...invalid,
      state: "pending",
      effectiveOutcome: null,
      validation: "pending",
      integrity: "pending",
      resultRevision: null,
      reasonCodes: [],
      workspaceProfile: "none",
      preparationStage: "capture",
      selectedHost: {
        id: "host-b",
        displayName: "Remote Host B",
        kind: "outbound",
      },
    });
    expect(pendingHtml).toContain(hostLabel);
    expect(pendingHtml).toContain("Remote Host B");
    expect(pendingHtml).toContain(profileLabel);
    expect(pendingHtml).toContain(stageLabel);

    // 2. Indeterminate vs Changed+Quarantined & localized safe reasons
    const indeterminateHtml = renderHtml({
      ...invalid,
      integrity: "indeterminate",
      quarantined: false,
      reasonCodes: ["operational_integrity_unsupported"],
    });
    expect(indeterminateHtml).toContain(indeterminateNote);
    expect(indeterminateHtml).not.toContain(quarantinedNote);
    expect(indeterminateHtml.toLowerCase()).toContain(reasonCopy.toLowerCase());

    const changedHtml = renderHtml({
      ...invalid,
      integrity: "changed",
      quarantined: true,
      reasonCodes: ["operational_source_changed"],
    });
    expect(changedHtml).toContain(quarantinedNote);
    expect(changedHtml).not.toContain(indeterminateNote);

    // 3. Diagnostic evidence links gated strictly by canReadEvidence
    const evidenceId = "11111111-2222-4333-8444-555555555555";
    const withEvidence: OperationalOutcome = {
      ...invalid,
      cleanup: {
        state: "exhausted",
        revision: 2,
        attempts: 5,
        dueAt: null,
        errorCode: "operational_evidence_race",
        evidenceIds: [evidenceId],
      },
    };
    const authorizedHtml = renderHtml(withEvidence, {
      canAct: true,
      canReadEvidence: true,
    });
    const unauthorizedHtml = renderHtml(withEvidence, {
      canAct: false,
      canReadEvidence: false,
    });
    expect(authorizedHtml).toContain(evidenceId);
    expect(unauthorizedHtml).not.toContain(evidenceId);
    expect(unauthorizedHtml).not.toContain("/runtime-objects/");
  },
);
