import type { ExecutionDeliveryScope } from "./execution-host-http-proof";
import type { ProjectFacadeProbe } from "./execution-host-reads";
import { workloadVariants } from "./execution-host-profile";
import { exactRecord, executionHostCommandIdPattern, isRuntimeEventWatermark } from "./execution-host-reads";

export const facadeHttpsProbeCapability = workloadVariants.probeProjectFacade.token;
export const facadeProbeHeader = "x-maister-facade-probe";
export function readFacadeProbeScope(value: unknown): (ExecutionDeliveryScope & ProjectFacadeProbe & { repositoryId: string }) | undefined {
  const proof = exactRecord(value, ["sessionId", "generation", "repositoryId", "revision", "digest", "challenge"]);
  if (!proof || typeof proof.sessionId !== "string" || !executionHostCommandIdPattern.test(proof.sessionId) ||
      !isRuntimeEventWatermark(proof.generation) || proof.generation === "0" ||
      typeof proof.repositoryId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(proof.repositoryId) ||
      !isRuntimeEventWatermark(proof.revision) || proof.revision === "0" ||
      typeof proof.digest !== "string" || !/^[a-f0-9]{64}$/u.test(proof.digest) ||
      typeof proof.challenge !== "string" || !executionHostCommandIdPattern.test(proof.challenge)) return;

  return { sessionId: proof.sessionId, generation: proof.generation, repositoryId: proof.repositoryId,
    revision: proof.revision, digest: proof.digest, challenge: proof.challenge };
}
