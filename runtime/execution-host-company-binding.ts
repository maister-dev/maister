import { exactRecord } from "./execution-host-reads.ts";

export const COMPANY_EXECUTION_CAPABILITY = "company.execution.v1";
export const WORKSPACE_PREPARE_COMPANY_CAPABILITY = "workspace.prepare.company.v1";
export const COMPANY_RUNNER_CHECK_TIMEOUT_MS = 75_000;

const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const SHA256_DIGEST = /^[a-f0-9]{64}$/u;

function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ID.test(value);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && SHA256_DIGEST.test(value);
}

function isPositiveInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 2_147_483_647
  );
}

function isIsoTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 10 &&
    value.length <= 40 &&
    Number.isFinite(Date.parse(value))
  );
}

export type CompanyBindingAction = "install" | "remove";

export type CompanyBindingRequest = Readonly<{
  companyId: string;
  grantRevision: number;
  bindingDigest: string;
  action: CompanyBindingAction;
}>;

export type CompanyBindingResponse = Readonly<{
  applied: true;
  revision: number;
  digest: string;
  action: CompanyBindingAction;
}>;

export type CompanyBindingOutcome = "applied" | "replayed" | "stale" | "conflict";

export type CompanyFacadeProbeRequest = Readonly<{
  companyId: string;
  grantRevision: number;
  toolset: "company";
}>;

export type CompanyFacadeProbeResponse = Readonly<{
  ok: boolean;
  toolset: "company";
  observedAt: string;
  reason?: string;
}>;

export type CompanyRunnerCheckRequest = Readonly<{
  companyId: string;
  grantRevision: number;
  runnerId: string;
  profileDigest: string;
  runner?: Readonly<Record<string, unknown>>;
}>;

export type CompanyRunnerCheckResponse = Readonly<{
  ready: boolean;
  runnerId: string;
  effectiveProfileDigest: string;
  reason: string | null;
  observedAt: string;
}>;

export type CompanyBindingControl = Readonly<{
  operation: "applyCompanyBinding";
  arguments: [CompanyBindingRequest];
}>;

export type CompanyBindingRelay = Readonly<{
  operation: "applyCompanyBinding";
  arguments: [companyId: string, grantRevision: number];
}>;

export type CompanyFacadeProbeControl = Readonly<{
  operation: "probeCompanyFacade";
  arguments: [CompanyFacadeProbeRequest];
}>;

export type CompanyFacadeProbeRelay = Readonly<{
  operation: "probeCompanyFacade";
  arguments: [CompanyFacadeProbeRequest];
}>;

export type CompanyRunnerCheckControl = Readonly<{
  operation: "checkCompanyRunner";
  arguments: [CompanyRunnerCheckRequest];
}>;

export type CompanyRunnerCheckRelay = Readonly<{
  operation: "checkCompanyRunner";
  arguments: [CompanyRunnerCheckRequest];
}>;

export function readCompanyBindingRequest(value: unknown): CompanyBindingRequest {
  const input = exactRecord(value, [
    "companyId",
    "grantRevision",
    "bindingDigest",
    "action",
  ]);
  if (
    !input ||
    !isOpaqueId(input.companyId) ||
    !isPositiveInt(input.grantRevision) ||
    !isDigest(input.bindingDigest) ||
    (input.action !== "install" && input.action !== "remove")
  ) {
    throw new Error("Invalid execution-host company binding request");
  }
  return {
    companyId: input.companyId,
    grantRevision: input.grantRevision,
    bindingDigest: input.bindingDigest,
    action: input.action,
  };
}

export function readCompanyBindingResponse(value: unknown): CompanyBindingResponse | null {
  const input = exactRecord(value, ["applied", "revision", "digest", "action"]);
  if (
    !input ||
    input.applied !== true ||
    !isPositiveInt(input.revision) ||
    !isDigest(input.digest) ||
    (input.action !== "install" && input.action !== "remove")
  ) {
    return null;
  }
  return {
    applied: true,
    revision: input.revision,
    digest: input.digest,
    action: input.action,
  };
}

export function readCompanyFacadeProbeRequest(
  value: unknown,
): CompanyFacadeProbeRequest {
  const input = exactRecord(value, ["companyId", "grantRevision", "toolset"]);
  if (
    !input ||
    !isOpaqueId(input.companyId) ||
    !isPositiveInt(input.grantRevision) ||
    input.toolset !== "company"
  ) {
    throw new Error("Invalid execution-host company facade probe request");
  }
  return {
    companyId: input.companyId,
    grantRevision: input.grantRevision,
    toolset: "company",
  };
}

export function readCompanyFacadeProbeResponse(
  value: unknown,
): CompanyFacadeProbeResponse | null {
  const base = exactRecord(value, ["ok", "toolset", "observedAt"]);
  const withReason =
    base ?? exactRecord(value, ["ok", "toolset", "observedAt", "reason"]);
  if (
    !withReason ||
    typeof withReason.ok !== "boolean" ||
    withReason.toolset !== "company" ||
    !isIsoTime(withReason.observedAt)
  ) {
    return null;
  }
  if ("reason" in withReason && withReason.reason !== undefined) {
    if (
      typeof withReason.reason !== "string" ||
      withReason.reason.length < 1 ||
      withReason.reason.length > 64
    ) {
      return null;
    }
    return {
      ok: withReason.ok,
      toolset: "company",
      observedAt: withReason.observedAt,
      reason: withReason.reason,
    };
  }
  return {
    ok: withReason.ok,
    toolset: "company",
    observedAt: withReason.observedAt,
  };
}

export function readCompanyRunnerCheckRequest(
  value: unknown,
): CompanyRunnerCheckRequest {
  const base = exactRecord(value, [
    "companyId",
    "grantRevision",
    "runnerId",
    "profileDigest",
  ]);
  const withRunner =
    base ??
    exactRecord(value, [
      "companyId",
      "grantRevision",
      "runnerId",
      "profileDigest",
      "runner",
    ]);
  if (
    !withRunner ||
    !isOpaqueId(withRunner.companyId) ||
    !isPositiveInt(withRunner.grantRevision) ||
    !isOpaqueId(withRunner.runnerId) ||
    !isDigest(withRunner.profileDigest)
  ) {
    throw new Error("Invalid execution-host company runner check request");
  }
  if ("runner" in withRunner && withRunner.runner !== undefined) {
    if (
      !withRunner.runner ||
      typeof withRunner.runner !== "object" ||
      Array.isArray(withRunner.runner)
    ) {
      throw new Error("Invalid execution-host company runner profile");
    }
    return {
      companyId: withRunner.companyId,
      grantRevision: withRunner.grantRevision,
      runnerId: withRunner.runnerId,
      profileDigest: withRunner.profileDigest,
      runner: { ...(withRunner.runner as Record<string, unknown>) },
    };
  }
  return {
    companyId: withRunner.companyId,
    grantRevision: withRunner.grantRevision,
    runnerId: withRunner.runnerId,
    profileDigest: withRunner.profileDigest,
  };
}

export function readCompanyRunnerCheckResponse(
  value: unknown,
): CompanyRunnerCheckResponse | null {
  const input = exactRecord(value, [
    "ready",
    "runnerId",
    "effectiveProfileDigest",
    "reason",
    "observedAt",
  ]);
  if (
    !input ||
    typeof input.ready !== "boolean" ||
    !isOpaqueId(input.runnerId) ||
    !isDigest(input.effectiveProfileDigest) ||
    !isIsoTime(input.observedAt) ||
    (input.reason !== null &&
      (typeof input.reason !== "string" ||
        input.reason.length < 1 ||
        input.reason.length > 64))
  ) {
    return null;
  }
  return {
    ready: input.ready,
    runnerId: input.runnerId,
    effectiveProfileDigest: input.effectiveProfileDigest,
    reason: input.reason,
    observedAt: input.observedAt,
  };
}
