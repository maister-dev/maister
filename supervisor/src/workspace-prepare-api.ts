import type { sealWorkspaceAttachmentCapture } from "./workspace-attachment-capture";
import type { verifyWorkspaceOutputs } from "./workspace-output-verification";
import type { WorkspacePrepareOptions } from "./workspace-prepare-schemas";

import { registerWorkspaceCommandRoutes } from "./workspace-prepare-commands";
import { registerWorkspaceReadRoutes } from "./workspace-prepare-reads";
import { createWorkspaceReceiptCoordinator } from "./workspace-prepare-receipts";

export function registerWorkspacePreparation(
  args: WorkspacePrepareOptions,
): void {
  const { app } = args;
  const captures = new Map<
    string,
    {
      digest: string;
      work: ReturnType<typeof sealWorkspaceAttachmentCapture>;
    }
  >();
  const verifications = new Map<
    string,
    { digest: string; work: ReturnType<typeof verifyWorkspaceOutputs> }
  >();
  const workloads = new Map<string, AbortController>();
  const coordinator = createWorkspaceReceiptCoordinator(args);

  app.addHook("preClose", async () => {
    for (const controller of workloads.values()) controller.abort();
  });
  app.addHook("onClose", async () => {
    await Promise.allSettled(coordinator.inflight.values());
    await Promise.allSettled(Array.from(captures.values(), ({ work }) => work));
    await Promise.allSettled(
      Array.from(verifications.values(), ({ work }) => work),
    );
  });

  registerWorkspaceReadRoutes(args, {
    inflight: coordinator.inflight,
    captures,
    verifications,
  });
  registerWorkspaceCommandRoutes(args, coordinator, workloads);
}
