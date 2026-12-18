import { approvedGitLocator } from "./execution-host-project-binding.ts";
import {
  isWorkspaceSourceRef,
  workspaceEvidenceDigest,
} from "./workspace-prepare.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";

type Common = Readonly<{ remoteId: string; expectedHead: string }>;
export type RemoteChange =
  | (Common & { action: "inspect" })
  | {
      action: "add";
      remoteId: string;
      expectedHead: null;
      locator: string;
      snapshot: string;
    }
  | (Common & { action: "replace"; locator: string; snapshot: string })
  | (Common & { action: "remove" | "pull" | "fetch"; snapshot: string })
  | (Common & { action: "upstream"; upstream: string; snapshot: string })
  | {
      action: "push";
      remoteId: string;
      expectedHead: string | null;
      snapshot: string;
    };

export function managedRemoteDigest(
  origin: string,
  branch: string,
  change: RemoteChange,
): string {
  return workspaceEvidenceDigest([
    "managed-remote.v1",
    origin,
    branch,
    change.action,
    change.remoteId,
    change.expectedHead,
    "snapshot" in change ? change.snapshot : null,
    "locator" in change ? change.locator : null,
    "upstream" in change ? change.upstream : null,
  ]);
}

export function validRemoteName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/u.test(name);
}

export function remoteChange(r: Record<string, unknown>): RemoteChange {
  const { action, remoteId, expectedHead, snapshot, locator, upstream } = r;
  if (
    typeof remoteId !== "string" ||
    !validRemoteName(remoteId) ||
    !(
      expectedHead === null ||
      (typeof expectedHead === "string" && GIT_OBJECT_ID.test(expectedHead))
    )
  )
    throw new Error("Invalid managed Git target");
  if (action === "inspect" && expectedHead)
    return { action, remoteId, expectedHead };
  if (typeof snapshot !== "string" || !/^[a-f0-9]{64}$/u.test(snapshot))
    throw new Error("Missing reviewed checkout snapshot");
  if (action === "push") return { action, remoteId, expectedHead, snapshot };
  if (
    action === "add" &&
    remoteId !== "origin" &&
    expectedHead === null &&
    typeof locator === "string" &&
    approvedGitLocator(locator) === locator
  )
    return { action, remoteId, expectedHead, locator, snapshot };
  if (!expectedHead) throw new Error("A present Git reference is required");
  if (
    action === "replace" &&
    remoteId !== "origin" &&
    typeof locator === "string" &&
    approvedGitLocator(locator) === locator
  )
    return { action, remoteId, expectedHead, snapshot, locator };
  if (
    action === "upstream" &&
    typeof upstream === "string" &&
    isWorkspaceSourceRef(upstream)
  )
    return { action, remoteId, expectedHead, snapshot, upstream };
  if (
    action === "fetch" ||
    action === "pull" ||
    (action === "remove" && remoteId !== "origin")
  )
    return { action, remoteId, expectedHead, snapshot };
  throw new Error("Invalid managed remote change");
}
