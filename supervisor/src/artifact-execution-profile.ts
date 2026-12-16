import { workloadTokens, type OperationProfile } from "../../runtime/execution-host-profile";
import { executionHostWssOperations } from "../../runtime/execution-host-control";
import { SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS } from "../../runtime/execution-host-hello";

// Only qualification packaging defines this constant. A running service cannot change the artifact profile.
declare const __MAISTER_QUALIFICATION_PROFILE__: "without-checkpoint" | "unsupported-wire" | undefined;

const profile = typeof __MAISTER_QUALIFICATION_PROFILE__ === "undefined" ? undefined : __MAISTER_QUALIFICATION_PROFILE__;

export const artifactExecutionOperations = profile === "without-checkpoint"
  ? executionHostWssOperations.filter((operation) => operation !== "checkpointSession")
  : executionHostWssOperations;

export const artifactWireVersions: readonly number[] = profile === "unsupported-wire"
  ? [65_534] : SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS;

export const artifactExecutionProfile: OperationProfile = {
  supportedWireVersions: artifactWireVersions,
  operations: [...artifactExecutionOperations, ...workloadTokens],
};
