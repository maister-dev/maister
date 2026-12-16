import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { normalizeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";

import { MaisterError } from "@/lib/errors";
import { evaluateHostCapability } from "@/lib/execution-host/capability-decision";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { getHostById } from "@/lib/execution-host/hosts";

type Attachment = Readonly<{ kind: string; value: string }>;

export function scratchRelativePath(value: string): string {
  const path = normalizeWorkspaceRelativeFilePath(value);
  if (!path) {
    throw new MaisterError(
      "PRECONDITION",
      "Attachment file path is invalid or outside the workspace",
      { details: { reason: "invalid_file_reference" } },
    );
  }
  return path;
}

export function idleWorkspaceChecks(attachments: readonly Attachment[]): {
  workspaceFileChecks?: string[];
} {
  const paths = attachments
    .filter((item) => item.kind === "file_path")
    .map((item) => scratchRelativePath(item.value));
  return paths.length ? { workspaceFileChecks: paths } : {};
}

export async function requireScratchFileSupport(
  db: Db,
  hostId: string,
  attachments: readonly Attachment[],
): Promise<void> {
  if (!attachments.some((item) => item.kind === "file_path")) return;
  const host = await getHostById(db, hostId);
  const lease = host?.kind === "outbound" ? await readActiveDeliveryLease(db, hostId) : null;
  const decision = evaluateHostCapability(host, lease, {
    kind: "data_plane_media",
    requireWorkspaceFileRef: true,
  });
  if (!decision.allowed) {
    throw new MaisterError(
      "PRECONDITION",
      "The selected supervisor cannot verify workspace files",
      { details: { reason: "workspace_protocol_unsupported" } },
    );
  }
}
