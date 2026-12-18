import { exactRecord, isRuntimeEventWatermark } from "./execution-host-reads.ts";
import { isWorkspaceSourceRef } from "./workspace-prepare.ts";

function validGitHost(host: string): boolean {
  return /^\[[0-9a-f:]+\]$/iu.test(host) ||
    (host.length <= 253 && host.split(".").every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label)));
}

export function approvedGitLocator(value: string | null): string | null {
  if (!value || value.length > 4096 || /[\s\\\u0000-\u001f\u007f?#]/u.test(value)) return null;
  if (/^[a-z_][a-z0-9_-]{0,63}@[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?:[a-z0-9_~./][a-z0-9_~./-]+$/iu.test(value))
    return validGitHost(value.slice(value.indexOf("@") + 1, value.indexOf(":"))) ? value : null;
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "ssh:") ||
    !validGitHost(url.hostname) ||
    url.port === "0" ||
    url.pathname.length < 2 ||
    url.password ||
    url.search ||
    url.hash ||
    (url.username &&
      (url.protocol !== "ssh:" ||
        !/^[a-z_][a-z0-9_-]{0,63}$/iu.test(url.username)))
  )
    return null;
  if (url.protocol === "ssh:") url.hostname = url.hostname.toLowerCase();
  if (url.href.length > 4096) return null;
  return url.href;
}

const id = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const scope = ["kind", "projectId", "repositoryId", "revision", "digest"];

export type ProjectBindingUpdate = Readonly<{
  projectId: string;
  repositoryId: string;
  revision: string;
  digest: string;
}> & (
  | Readonly<{ kind: "remove" }>
  | Readonly<{
      kind: "install";
      sourceRevision: string;
      locator: string;
      ref: string;
    }>
);
export type ProjectBindingOutcome = "applied" | "replayed" | "stale" | "conflict";

export const PROJECT_DEFAULT_RUNNER_READINESS = [
  "ready", "host_disconnected", "binding_pending", "runner_unselected",
  "probe_pending", "runner_check_unsupported", "host_transport_operations_unavailable", "runner_disabled",
  "runner_diagnostics_unavailable", "runner_adapter_unavailable",
  "runner_configuration_unavailable", "runner_smoke_required", "git_source_unavailable",
  "facade_toolset_unavailable", "facade_https_proof_required", "facade_web_unreachable", "host_readiness_probe_unavailable",
] as const;
export type ProjectDefaultRunnerReadiness = typeof PROJECT_DEFAULT_RUNNER_READINESS[number];

export const TASK_LAUNCH_HOST_READINESS_DETAILS = [
  ...PROJECT_DEFAULT_RUNNER_READINESS, "waiting_for_source_verification", "project_binding_required",
] as const;

export function readProjectBindingUpdate(value: unknown): ProjectBindingUpdate {
  const removal = exactRecord(value, scope);
  const record = removal ?? exactRecord(value, [
    ...scope, "sourceRevision", "locator", "ref",
  ]);
  if (
    !record ||
    typeof record.projectId !== "string" ||
    !id.test(record.projectId) ||
    typeof record.repositoryId !== "string" ||
    !id.test(record.repositoryId) ||
    !isRuntimeEventWatermark(record.revision) ||
    record.revision === "0" ||
    typeof record.digest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(record.digest)
  )
    throw new Error("Invalid execution-host project binding revision");
  const binding = {
    projectId: record.projectId,
    repositoryId: record.repositoryId,
    revision: record.revision,
    digest: record.digest,
  };
  if (removal && record.kind === "remove") return { kind: "remove", ...binding };
  if (
    record.kind !== "install" ||
    !isRuntimeEventWatermark(record.sourceRevision) ||
    typeof record.locator !== "string" ||
    approvedGitLocator(record.locator) !== record.locator ||
    typeof record.ref !== "string" ||
    record.ref.length > 512 ||
    !isWorkspaceSourceRef(record.ref)
  )
    throw new Error("Invalid execution-host project binding source");
  return {
    kind: "install",
    ...binding,
    sourceRevision: record.sourceRevision,
    locator: record.locator,
    ref: record.ref,
  };
}
