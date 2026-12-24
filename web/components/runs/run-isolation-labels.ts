import type { getTranslations } from "next-intl/server";
import type { RunIsolationInspectorLabels } from "@/components/runs/run-isolation-inspector";

type RunTranslations = Awaited<ReturnType<typeof getTranslations<"run">>>;

export function buildRunIsolationInspectorLabels(
  t: RunTranslations,
): RunIsolationInspectorLabels {
  return {
    heading: t("isolation.heading"),
    unavailable: t("isolation.unavailable"),
    checking: t("isolation.checking"),
    retryVerification: t("isolation.retryVerification"),
    retryingVerification: t("isolation.retryingVerification"),
    retryVerificationSuccess: t("isolation.retryVerificationSuccess"),
    retryVerificationPending: t("isolation.retryVerificationPending"),
    retryVerificationError: t("isolation.retryVerificationError"),
    retryVerificationReadOnly: t("isolation.retryVerificationReadOnly"),
    class: {
      isolated: t("isolation.class.isolated"),
      legacy: t("isolation.class.legacy"),
    },
    status: {
      requested: t("isolation.status.requested"),
      verified: t("isolation.status.verified"),
      unavailable: t("isolation.status.unavailable"),
      unverified: t("isolation.status.unverified"),
    },
    os: {
      darwin: t("isolation.os.darwin"),
      linux: t("isolation.os.linux"),
    },
    workspace: {
      none: t("isolation.workspace.none"),
      repo_read: t("isolation.workspace.repo_read"),
      worktree: t("isolation.workspace.worktree"),
    },
    retirement: {
      not_started: t("isolation.retirement.not_started"),
      active: t("isolation.retirement.active"),
      pending: t("isolation.retirement.pending"),
      verified: t("isolation.retirement.verified"),
      held: t("isolation.retirement.held"),
      unknown: t("isolation.retirement.unknown"),
    },
    limitingLayer: {
      host: t("isolation.limitingLayer.host"),
    },
    action: {
      choose_host: t("isolation.action.choose_host"),
      retry_verification: t("isolation.action.retry_verification"),
      wait_for_host: t("isolation.action.wait_for_host"),
    },
  };
}
