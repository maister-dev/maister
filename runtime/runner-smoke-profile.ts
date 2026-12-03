import { workspaceEvidenceDigest } from "./workspace-prepare";

export const MAX_ATTESTED_RUNNER_PROFILES = 20;
export const runnerSmokeProfileDigestPattern = /^[a-f0-9]{64}$/u;

/** Model access is verified with default permissions and host-local credentials. */
export function runnerSmokeProfileDigest(profile: Readonly<{
  version: number; runnerId: string; adapter: string; capabilityAgent: string;
  model: string; provider: unknown; env?: Readonly<Record<string, string>>;
}>): string {
  return workspaceEvidenceDigest({ ...profile, permissionPolicy: "default", env: profile.env ?? {} });
}
