import type {
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { ProjectSetup } from "../../runtime/execution-host-project-operation";
import type { HostState } from "./host-state";
import type { IsolationRegistration } from "./isolation-store";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { parseIsolationIntent } from "../../runtime/execution-isolation";

import {
  createDarwinIsolationReservation,
  createProtectedOperationQualification,
  hasEmptyOfflinePolicyGrants,
  isolationUnavailable,
} from "./protected-isolation-pipeline";

type SetupWitness = Extract<
  IsolationRegistration["witness"],
  { driver: "darwin_seatbelt" }
>;

/** Trusted local driver composition. The request cannot select a launcher. */
export type ProtectedProjectSetupDriver = Readonly<{
  readCurrentCapability: () => IsolationCapability | null;
  run: (
    input: Readonly<{
      directory: WorkspaceFileRoot;
      timeoutMs: number;
      signal: AbortSignal;
      register: (witness: SetupWitness) => void;
      assertReleaseAuthority: () => void;
    }>,
  ) => Promise<
    Readonly<{
      /** The native driver must prove empty scope before returning. */
      scopeKey: string;
      exitCode: number;
      retirementDigest: string;
    }>
  >;
}>;

function unavailable(): never {
  return isolationUnavailable("Protected dependency setup is unavailable");
}

/** Bind a sealed setup claim to a current native capability and independent operation receipt. */
export function qualifyProtectedProjectSetup(
  input: Readonly<{
    state: HostState;
    claim: ProjectSetup;
    intent: IsolationIntent;
    driver: ProtectedProjectSetupDriver;
  }>,
) {
  const { state, claim, driver } = input;
  const intent = parseIsolationIntent(input.intent);
  const { owner, target, policy } = intent;

  if (
    owner.kind !== "project_setup" ||
    owner.operationId !== claim.operationId ||
    owner.scope.projectId !== claim.projectId ||
    target.hostKey !== state.hostKey ||
    target.storeId !== claim.storeId ||
    target.storeId !== state.storeId ||
    target.bootId !== state.bootId ||
    target.workspace !== null ||
    intent.authorityDigest !== claim.authorityDigest ||
    intent.expiresAt !== claim.deadline ||
    policy.workspace !== "none" ||
    policy.network !== "none" ||
    !hasEmptyOfflinePolicyGrants(policy)
  )
    unavailable();

  const reservation = createDarwinIsolationReservation({
    owner: { kind: "project_setup", operationId: claim.operationId },
    capabilityDigest: target.capabilityDigest,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    requestDigest: claim.requestDigest,
    physical: {
      key: claim.physicalKey,
      generation: claim.installGeneration,
    },
  });

  const pipeline = createProtectedOperationQualification({
    state,
    intent,
    reservation,
    maxTimeoutMs: 60_000,
    noStartProtocol: "project-setup-no-start.v1",
    readCurrentCapability: driver.readCurrentCapability,
    workloadClass: "project_setup",
    assertOperationAuthority(res) {
      state.projectOperations.requireProtectedSetup(claim, res);
    },
    fail: unavailable,
  });

  return Object.freeze({
    reservation: pipeline.reservation,
    assertCapability: pipeline.assertCapability,
    assertCompletionAuthority: pipeline.assertCompletionAuthority,
    async run(directory: WorkspaceFileRoot, enteringNative: () => void) {
      const outcome = await pipeline.execute(
        (ctx) => driver.run({ directory, ...ctx }),
        enteringNative,
      );

      return {
        exitCode: outcome.result.exitCode,
        timedOut: outcome.timedOut,
        completion: outcome.completion,
      };
    },
    noStart: pipeline.noStart,
    hold: pipeline.hold,
  });
}
