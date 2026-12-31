import type { Logger } from "pino";
import type { HostState } from "./host-state";
import type { OfflineIsolationDriver } from "./offline-session-launch";
import type { VerifiedIsolationSource } from "./workload-profile";

import { ConversationSessionSchema } from "../../runtime/conversation-session";
import {
  conversationPolicyDigest,
  freshConversationSmoke,
} from "../../runtime/conversation-smoke";
import { isolationCapabilityDigest } from "../../runtime/execution-isolation";
import { runnerSmokeProfileDigest } from "../../runtime/runner-smoke-profile";

import {
  adapterSmokeCachePath,
  readConversationSmokeCacheSync,
} from "./adapter-smoke-cache";
import {
  conversationAdapterPackageVersion,
  conversationIsolationCapability,
  conversationRuntime,
  startConversationScope,
} from "./conversation-scope";
import { isolationUnavailable } from "./protected-isolation-pipeline";
import { captureWorkspaceFileRoot } from "./workspace-file-root";

/** Called exclusively at installed, direct-service composition. A probe never enables ordinary sessions. */
export async function conversationDriver(
  state: HostState,
  runtimeRoot: string,
  buildId: string,
  logger: Logger,
): Promise<
  Readonly<{
    verifiedIsolation: VerifiedIsolationSource;
    offlineIsolation: OfflineIsolationDriver;
  }>
> {
  const cachePath = adapterSmokeCachePath(runtimeRoot);
  const installation = {
    hostKey: state.hostKey,
    storeId: state.storeId,
    buildId,
  };
  const capability = conversationIsolationCapability(state, buildId);
  const readVerifiedReceipt = () => {
    try {
      const receipt = readConversationSmokeCacheSync(cachePath, installation);

      if (
        !receipt ||
        receipt.status !== "ok" ||
        !freshConversationSmoke(receipt, new Date()) ||
        receipt.adapterVersion !== conversationAdapterPackageVersion()
      )
        return null;
      conversationRuntime();

      return receipt;
    } catch (cause) {
      logger.error(
        {
          purpose: "project_agent_conversation",
          reason: "isolation_unavailable",
          error: cause instanceof Error ? cause.name : "unknown",
        },
        "conversation-capability-withdrawn",
      );

      return null;
    }
  };
  const verifiedIsolation: VerifiedIsolationSource = () =>
    readVerifiedReceipt() ? capability : null;

  logger.debug(
    {
      driver: capability.driver,
      purpose: "project_agent_conversation",
      available: !!verifiedIsolation(),
    },
    "conversation-isolation-checked",
  );

  return {
    verifiedIsolation,
    offlineIsolation: {
      homeParent: await captureWorkspaceFileRoot(runtimeRoot),
      conversation: startConversationScope,
      assertRunnerReady(request, intent) {
        const receipt = readVerifiedReceipt();
        const runner = ConversationSessionSchema.shape.runner.safeParse(
          request.runner,
        );

        if (
          !receipt ||
          !runner.success ||
          request.purpose !== "project_agent_conversation" ||
          isolationCapabilityDigest(capability) !==
            intent.target.capabilityDigest ||
          receipt.runnerProfileDigest !==
            runnerSmokeProfileDigest(runner.data) ||
          receipt.policyDigest !== conversationPolicyDigest(intent.policyDigest)
        )
          isolationUnavailable();
      },
      async start() {
        return isolationUnavailable();
      },
    },
  };
}
