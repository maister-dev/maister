import type { IsolationCapability } from "../../../runtime/execution-isolation";
import type { WorkspaceAssignmentOwner } from "../../../runtime/workspace-prepare";

/** Only this test boundary crosses between the Node supervisor and Next Web type environments. */
export type NativeHost = Readonly<{
  url: string;
  capability: IsolationCapability;
  offlineEdit: string;
  offlineEditPath: string;
  outsideFile: string;
  launches: () => number;
  nextRuntimeEventPosition: () => { streamId: string; sequence: string };
  checkoutPath: (handle: string) => string;
  outputVerification: (commandId: string) => unknown;
  registerCheckout: (
    input: Readonly<{
      owner: WorkspaceAssignmentOwner;
      handle: string;
      project: { projectId: string; runnerId: string; repo: string };
      checkout: string;
      inputDigest: string;
    }>,
  ) => Promise<void>;
  phase: (executionId: string) => string | undefined;
  retirementKind: (executionId: string) => string | null | undefined;
  facadeScope: (parentExecutionId: string) => Readonly<{
    executionId: string;
    phase: string;
    retirementKind: string | null;
  }> | undefined;
  processPhases: (runId: string) => readonly string[];
  stop: () => Promise<void>;
}>;

export type NativeHostObservation = Readonly<{
  loopbackPort: number;
  workerStarted: (pid: number) => Promise<void>;
}> | Readonly<{
  beforeAuthorize: () => Promise<void>;
  workerStarted: (pid: number) => Promise<void>;
}>;

export type NativeProjectMcp = Readonly<{
  projectId: string;
  webOrigin: string;
  certificate: string;
  gitLocator: string;
}>;

export declare function bootNativeHost(
  root: string,
  runnerId?: string,
  observation?: NativeHostObservation,
  projectMcp?: NativeProjectMcp,
  repoRead?: true,
  producerPauseMaxMs?: number,
): Promise<NativeHost>;

export type NativeReceiptHost = Pick<
  NativeHost,
  "url" | "capability" | "phase" | "retirementKind" | "processPhases" | "stop"
> & Readonly<{
  isScopeCompacted: (executionId: string) => boolean;
}>;

export declare function reopenNativeReceiptHost(
  root: string,
): Promise<NativeReceiptHost>;
