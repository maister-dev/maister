import { MaisterError } from "@/lib/errors-core";

export type LiveRemoteHostCandidate = Readonly<{
  id: string;
  hostKey: string;
  kind: string;
  readiness: string;
  operationalWorkspaceVersion: number | null;
}>;

export type LiveRemoteOperationalConfig = Readonly<{
  remoteHostId: string;
  projectSlug: string;
  adapter: "claude" | "codex";
  maxCostUsd: number;
  timeoutMs: number;
  enableGithubIntake: boolean;
  enableStandOps: boolean;
}>;

/**
 * Fail-closed configuration parser & target host validator for T44 live-adapter
 * remote operational qualification. Never falls back to an ambient local supervisor.
 */
export function resolveLiveRemoteOperationalConfig(
  env: Readonly<Record<string, string | undefined>>,
): LiveRemoteOperationalConfig {
  const remoteHostId = env.E2E_LIVE_REMOTE_HOST_ID?.trim();
  if (!remoteHostId) {
    throw new MaisterError(
      "PRECONDITION",
      "E2E_LIVE_REMOTE_HOST_ID must explicitly name an enrolled or additional remote supervisor; ambient local fallback is forbidden",
      { details: { reason: "live_remote_host_required" } },
    );
  }
  const projectSlug = env.E2E_LIVE_REMOTE_PROJECT_SLUG?.trim();
  if (!projectSlug) {
    throw new MaisterError(
      "PRECONDITION",
      "E2E_LIVE_REMOTE_PROJECT_SLUG must name the approved disposable remote project",
      { details: { reason: "live_remote_project_required" } },
    );
  }
  const adapterRaw = (env.E2E_LIVE_ADAPTER ?? "claude").trim();
  if (adapterRaw !== "claude" && adapterRaw !== "codex") {
    throw new MaisterError(
      "PRECONDITION",
      `Unsupported live remote operational adapter: ${adapterRaw}`,
      { details: { reason: "live_adapter_unsupported" } },
    );
  }
  const maxCostUsd = Number(env.E2E_LIVE_MAX_COST_USD ?? "2.0");
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0 || maxCostUsd > 25) {
    throw new MaisterError(
      "PRECONDITION",
      "E2E_LIVE_MAX_COST_USD must be a positive number <= 25",
      { details: { reason: "live_budget_invalid" } },
    );
  }
  const timeoutMs = Number(env.E2E_LIVE_TIMEOUT_MS ?? "300000");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 30_000 || timeoutMs > 900_000) {
    throw new MaisterError(
      "PRECONDITION",
      "E2E_LIVE_TIMEOUT_MS must be between 30000 and 900000",
      { details: { reason: "live_timeout_invalid" } },
    );
  }

  return {
    remoteHostId,
    projectSlug,
    adapter: adapterRaw,
    maxCostUsd,
    timeoutMs,
    enableGithubIntake: env.E2E_LIVE_GITHUB_INTAKE === "1",
    enableStandOps: env.E2E_LIVE_STAND_OPS === "1",
  };
}

/**
 * Verify that the pinned host is genuinely remote (never the ambient local
 * primary host) and advertises `operationalWorkspace.version === 1`.
 */
export function assertLiveRemoteHostNotAmbientLocal(
  candidate: LiveRemoteHostCandidate | null,
  ambientLocalHostKey: string | null,
  options: Readonly<{ allowAdditionalDirect?: boolean }> = {},
): LiveRemoteHostCandidate {
  if (!candidate) {
    throw new MaisterError(
      "PRECONDITION",
      "Configured live remote execution host was not found; refusing local fallback",
      { details: { reason: "live_remote_host_missing" } },
    );
  }
  if (
    ambientLocalHostKey &&
    candidate.hostKey === ambientLocalHostKey
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Pinned live target resolves to the ambient local primary supervisor; refusing local fallback",
      { details: { reason: "live_ambient_local_fallback_forbidden" } },
    );
  }
  if (candidate.kind === "local_direct" && !options.allowAdditionalDirect) {
    throw new MaisterError(
      "PRECONDITION",
      "Live remote qualification requires an enrolled outbound supervisor (or explicit non-primary additional direct host)",
      { details: { reason: "live_ambient_local_fallback_forbidden" } },
    );
  }
  if (candidate.readiness !== "ready") {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `Pinned live remote host is not ready (${candidate.readiness})`,
      { details: { reason: "execution_host_unavailable" } },
    );
  }
  if (candidate.operationalWorkspaceVersion !== 1) {
    throw new MaisterError(
      "PRECONDITION",
      "Pinned live remote host does not advertise operationalWorkspace v1",
      { details: { reason: "operational_integrity_unsupported" } },
    );
  }
  return candidate;
}
