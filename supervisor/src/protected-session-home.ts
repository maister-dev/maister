import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { HostState } from "./host-state";
import type {
  ProtectedHomeOriginalOwner,
  ProtectedHomeRequest,
} from "./protected-session-home-store";
import type { ProtectedCodexSessionLaunch } from "./spawn";
import type { StartSessionRequest } from "./types";
import type {
  PreparedProtectedCodexEnvironment,
  ProtectedCodexEnvironmentOwner,
} from "./workspace-adapter-environment";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { protectedHomeUnavailable } from "./protected-session-home-store";
import {
  protectedCodexHomeEvidence,
  reopenProtectedCodexEnvironment,
  validateProtectedCodexEnvironment,
} from "./workspace-adapter-environment";

export type ProtectedSessionHome = Readonly<
  | { kind: "fresh"; owner: ProtectedCodexEnvironmentOwner }
  | {
      kind: "resume";
      acpSessionId: string;
      checkpointCommandId: string;
      original: ProtectedHomeOriginalOwner;
      prepared: PreparedProtectedCodexEnvironment;
    }
>;

export function sessionHomeRequest(
  intent: IsolationIntent,
  request: StartSessionRequest,
): ProtectedHomeRequest {
  const { owner, target, policyDigest, authorityDigest } = intent;
  const { runner, executor } = request;
  const workspace = target.workspace;

  if (
    owner.kind !== "acp_session" ||
    !workspace ||
    owner.slot !== (request.sessionName ?? "default") ||
    workspace.id !== request.executionWorkspaceId ||
    executor.agent !== "codex" ||
    !runner ||
    runner.adapter !== "codex" ||
    runner.model !== executor.model ||
    Date.parse(intent.expiresAt) <= Date.now()
  )
    return protectedHomeUnavailable(
      "Protected HOME request does not match its admitted runner and workspace",
    );

  // Environment equality is checked separately against the actual HOME
  // manifest. The runner fingerprint never retains raw provider settings.
  const runnerDigest = workspaceEvidenceDigest({
    version: runner.version,
    runnerId: runner.runnerId,
    adapter: runner.adapter,
    capabilityAgent: runner.capabilityAgent,
    model: runner.model,
    provider: runner.provider.kind,
    permissionPolicy: runner.permissionPolicy,
  });

  return {
    owner,
    target: { ...target, workspace },
    policyDigest,
    authorityDigest,
    runnerDigest,
  };
}

/** Resolve only an admitted continuation or the current command's fresh owner. */
export async function resolveProtectedSessionHome(
  state: HostState,
  input: Readonly<{
    intent: IsolationIntent;
    request: StartSessionRequest;
    homeParent: WorkspaceFileRoot;
    approvedAdapterEnvironment: Readonly<Record<string, string>>;
  }>,
): Promise<ProtectedSessionHome> {
  const request = sessionHomeRequest(input.intent, input.request);
  const acpSessionId = input.request.resumeSessionId;

  if (acpSessionId === undefined)
    return {
      kind: "fresh",
      owner: {
        originCommandId: request.owner.commandId,
        parent: input.homeParent,
      },
    };
  const retained = state.protectedSessionHomes.findResume(
    request,
    acpSessionId,
  );

  if (!retained || retained.original.owner.kind !== "acp_session")
    return protectedHomeUnavailable(
      "The requested ACP handle has no matching confirmed checkpoint",
    );
  const prepared = await reopenProtectedCodexEnvironment(
    {
      originCommandId: retained.original.owner.commandId,
      parent: input.homeParent,
    },
    input.approvedAdapterEnvironment,
    retained.homeDigest,
  );

  return {
    kind: "resume",
    acpSessionId: retained.acpSessionId,
    checkpointCommandId: retained.checkpointCommandId,
    original: retained.original,
    prepared,
  };
}

/** Commit the exact HOME witness before enabling the native launch barrier. */
export async function retainProtectedSessionHome(
  state: HostState,
  input: Readonly<{
    intent: IsolationIntent;
    launch: ProtectedCodexSessionLaunch;
    selection: ProtectedSessionHome;
  }>,
): Promise<void> {
  const { launch, selection } = input;
  const request = sessionHomeRequest(input.intent, launch.request);
  const originCommandId = launch.home.owner.originCommandId;
  const acpSessionId = launch.request.resumeSessionId ?? null;
  const checkpointCommandId =
    selection.kind === "resume" ? selection.checkpointCommandId : null;

  if (
    selection.kind === "fresh"
      ? originCommandId !== request.owner.commandId || acpSessionId !== null
      : launch.home !== selection.prepared ||
        acpSessionId !== selection.acpSessionId
  )
    return protectedHomeUnavailable(
      "The prepared HOME differs from its approved session owner",
    );
  await validateProtectedCodexEnvironment(
    launch.home,
    launch.childEnv,
    launch.companions,
  );
  state.protectedSessionHomes.retain(request, {
    originCommandId,
    acpSessionId,
    checkpointCommandId,
    homeDigest: protectedCodexHomeEvidence(launch.home),
  });
}
