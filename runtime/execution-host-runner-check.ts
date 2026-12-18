import type { ProjectDefaultRunnerReadiness } from "./execution-host-project-binding.ts";

import { workloadVariants } from "./execution-host-profile.ts";
import { PROJECT_DEFAULT_RUNNER_READINESS } from "./execution-host-project-binding.ts";
import { exactRecord } from "./execution-host-reads.ts";

export const PROJECT_RUNNER_CHECK_CAPABILITY = workloadVariants.checkProjectRunner.token;
export const PROJECT_RUNNER_CHECK_TIMEOUT_MS = 75_000;
const digest = /^[a-f0-9]{64}$/u;
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value);

export type ProjectRunnerCheckInput = Readonly<{
  hostId: string;
  runnerId: string;
  runnerRevision: string;
  acknowledgeProviderCheck: true;
}>;

export function readProjectRunnerCheckInput(value: unknown): ProjectRunnerCheckInput | null {
  const input = exactRecord(value, ["hostId", "runnerId", "runnerRevision", "acknowledgeProviderCheck"]);
  if (!input || !id(input.hostId) || !id(input.runnerId) || typeof input.runnerRevision !== "string" ||
      !digest.test(input.runnerRevision) || input.acknowledgeProviderCheck !== true) return null;
  return { hostId: input.hostId, runnerId: input.runnerId, runnerRevision: input.runnerRevision, acknowledgeProviderCheck: true };
}

export type ProjectRunnerCheckRelay = Readonly<{
  operation: "checkProjectRunner";
  arguments: [Readonly<{
    actorId: string; projectId: string; runnerId: string; grantRevision: string;
    runnerRevision: string; profileDigest: string; claimId: string;
  }>];
}>;

type WorkloadInput = Readonly<{
  repositoryId: string;
  grantRevision: string;
  runner: Readonly<Record<string, unknown>>;
  profileDigest: string;
}>;
export type ProjectRunnerCheckControl = Readonly<{
  operation: "checkProjectRunner";
  arguments: [WorkloadInput];
}>;

export function readProjectRunnerCheckWorkloadInput(value: unknown): WorkloadInput | null {
  const input = exactRecord(value, ["repositoryId", "grantRevision", "runner", "profileDigest"]);
  if (!input || !id(input.repositoryId) || typeof input.grantRevision !== "string" ||
      !/^[1-9][0-9]{0,18}$/u.test(input.grantRevision) ||
      typeof input.profileDigest !== "string" || !digest.test(input.profileDigest) ||
      !input.runner || typeof input.runner !== "object" || Array.isArray(input.runner)) return null;
  const runner = { ...input.runner };
  return { repositoryId: input.repositoryId, grantRevision: input.grantRevision, runner, profileDigest: input.profileDigest };
}

export type ProjectRunnerCheckEvidence = Readonly<{
  runnerId: string;
  readiness: ProjectDefaultRunnerReadiness;
  runnerSmokeProfileDigest: string | null;
  checkedAt: string;
}>;

export function readProjectRunnerCheckEvidence(value: unknown): ProjectRunnerCheckEvidence | null {
  const input = exactRecord(value, ["runnerId", "readiness", "runnerSmokeProfileDigest", "checkedAt"]);
  if (!input || !id(input.runnerId) || typeof input.checkedAt !== "string" ||
      input.checkedAt.length !== 24 || !Number.isFinite(Date.parse(input.checkedAt)) ||
      new Date(input.checkedAt).toISOString() !== input.checkedAt ||
      (input.runnerSmokeProfileDigest !== null &&
        (typeof input.runnerSmokeProfileDigest !== "string" || !digest.test(input.runnerSmokeProfileDigest)))) return null;
  const readiness = PROJECT_DEFAULT_RUNNER_READINESS.find((state) => state === input.readiness);
  if (!readiness) return null;
  return { runnerId: input.runnerId, readiness, runnerSmokeProfileDigest: input.runnerSmokeProfileDigest, checkedAt: input.checkedAt };
}
