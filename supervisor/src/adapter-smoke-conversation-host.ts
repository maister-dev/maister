import type { Readable, Writable } from "node:stream";
import type { ConversationSession } from "../../runtime/conversation-session";
import type { EffectiveIsolationPolicy } from "../../runtime/isolation-access-policy";
import type { IsolationReservation } from "./isolation-store";

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { isConversationIsolation } from "../../runtime/conversation-session";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../runtime/isolation-access-policy";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import {
  HOST_KEY_PATTERN,
  HOST_STATE_FILE,
  hostStateDirFromEnv,
  openHostState,
} from "./host-state";
import { createDurableDarwinScopeOwner } from "./isolation-darwin-bridge";
import { workspaceIsolationKey } from "./isolation-store";
import { readInstalledSupervisorRelease } from "./release-manifest";
import { runtimeRoot } from "./runtime-root";
import {
  captureWorkspaceFileRoot,
  verifyWorkspaceFileRoot,
} from "./workspace-file-root";

export type ConversationProbeTransport = Readonly<{
  input: Writable;
  output: Readable;
  cwd: string;
  retire: () => Promise<void>;
}>;

type ConversationProbeHost = Readonly<{
  hostKey: string;
  signal: AbortSignal;
  adapterVersion: string;
  policy: EffectiveIsolationPolicy;
  request: ConversationSession;
}>;

/** Never initialize or mutate the service database from a standalone probe. */
export function installedConversationHostKey(): string {
  const path = join(hostStateDirFromEnv(runtimeRoot()), HOST_STATE_FILE);
  const database = new DatabaseSync(path, { readOnly: true });

  try {
    const key = database
      .prepare("SELECT host_key FROM host_identity WHERE id = 1")
      .get()?.host_key;
    if (
      typeof key !== "string" ||
      !HOST_KEY_PATTERN.test(key) ||
      (process.env.MAISTER_EXECUTION_HOST_KEY &&
        key !== process.env.MAISTER_EXECUTION_HOST_KEY)
    ) {
      throw new Error("Conversation probe host identity unavailable");
    }
    return key;
  } finally {
    database.close();
  }
}

/** The CLI owns its create receipt, workspace and process journal in a
 * dedicated store. No task, capacity slot or existing session is adopted. */
export async function launchConversationProbe(
  input: ConversationProbeHost,
): Promise<ConversationProbeTransport> {
  const { conversationIsolationCapability, startConversationScope } =
    await import("./conversation-scope");
  const { hostKey, signal, policy, request, adapterVersion } = input;
  const release = readInstalledSupervisorRelease();
  if (!release || hostKey !== installedConversationHostKey())
    throw new Error("Installed conversation host unavailable");
  const root = await mkdtemp(join(tmpdir(), "maister-conversation-smoke-"));
  const state = openHostState({
    stateDir: join(root, "state"),
    pinnedKey: hostKey,
  });
  const executionId = randomUUID();
  const close = async () => {
    const phase = state.isolation.get(executionId)?.phase;
    state.close();
    // Retain the private journal when physical retirement is uncertain.
    if (!phase || phase === "retired")
      await rm(root, { recursive: true, force: true });
    else throw new Error("Conversation smoke retirement unverified");
  };

  try {
    const directory = join(root, "workspace");
    await mkdir(directory, { mode: 0o700 });
    const workspace = await captureWorkspaceFileRoot(directory);
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const commandId = randomUUID();
    const at = new Date().toISOString();
    const id = request.executionWorkspaceId;
    const capability = conversationIsolationCapability(state, release.buildId);
    const capabilityDigest = isolationCapabilityDigest(capability);
    const authorityDigest = workspaceEvidenceDigest({
      request,
      adapterVersion,
      capabilityDigest,
    });
    const intent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId,
        runId,
        assignmentId,
        assignmentEpoch: 1,
        slot: "default",
      },
      target: {
        hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest,
        workspace: { id, generation: 1 },
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest,
      expiresAt: new Date(
        Date.now() + Math.min(60000, policy.limits.timeoutMs),
      ).toISOString(),
    });
    if (!isConversationIsolation(intent))
      throw new Error("Unexpected conversation isolation policy");
    const requestDigest = workspaceEvidenceDigest({ request, intent });
    const reservation: IsolationReservation = {
      owner: {
        kind: "acp_session",
        commandId,
        runId,
        assignmentId,
        epoch: 1,
        slot: "default",
      },
      executionId,
      capabilityDigest,
      requestDigest,
      policyDigest: intent.policyDigest,
      authorityDigest,
      driver: "linux_bwrap",
      workspace: { handle: id, generation: 1 },
      physical: {
        key: workspaceIsolationKey(workspace.realPath),
        generation: 1,
      },
      nextRetryAt: at,
    };
    state.setFence(runId, assignmentId, 1);
    state.insertWorkspace({
      id,
      runId,
      projectSlug: "conversation-probe",
      kind: "directory",
      path: workspace.path,
      realPath: workspace.realPath,
      repoPath: null,
      runDir: root,
      adoptedAt: at,
      releasedAt: null,
      contextMounts: null,
    });
    state.putReceipt(
      {
        commandId,
        runId,
        assignmentId,
        epoch: 1,
        kind: "session.create",
        hostKey,
        hostSessionId: null,
        requestDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: { commandId, state: "accepted" },
        receivedAt: at,
        completedAt: null,
      },
      { kind: "producer", outputBindingCount: 0 },
      reservation,
    );

    const assertCurrent = async () => {
      signal.throwIfAborted();
      await verifyWorkspaceFileRoot(workspace);
      if (
        hostKey !== installedConversationHostKey() ||
        (await readdir(workspace.realPath)).length
      )
        throw new Error("Conversation smoke scope changed");
    };
    const owner = createDurableDarwinScopeOwner(state, {
      reservation,
      hostSessionId: randomUUID(),
      workspace,
      assertCurrent,
    });
    const transport = await startConversationScope({
      request,
      intent,
      owner,
      signal,
      isCurrent: () => state.isolation.get(executionId)?.phase === "registered" && !signal.aborted,
    });
    transport.stderr.resume();
    return {
      input: transport.io,
      output: transport.io,
      cwd: "/workspace",
      async retire() {
        try {
          transport.stop();
          await transport.waitForRetirement();
          await transport.dispose();
          await assertCurrent();
        } finally {
          await close();
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
