import { branchNameViolation } from "./git-branch.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";

/** Git push --porcelain reports each ref separately, including incidental tags. */
export function readPublicationPushResult(
  stdout: string,
  sourceRef: string,
  targetRef: string,
): "created" | "unchanged" | "rejected" | "unknown" {
  const expected = `${sourceRef}:${targetRef}`;

  for (const line of stdout.split("\n")) {
    const [flag, refs, summary] = line.split("\t");

    if (refs !== expected) continue;
    if (flag === "*") return "created";
    if (flag === "=") return "unchanged";
    if (flag === "!" && /^\[(?:remote )?rejected\] /u.test(summary ?? "")) return "rejected";
  }

  return "unknown";
}

export type WorkspacePublicationTarget = {
  remote: string;
  headRef: string;
};

export type WorkspacePublicationRequest = WorkspacePublicationTarget &
  (
    | { action: "inspect" }
    | { action: "evidence" }
    | {
        action: "push";
        expectedHead: string;
        expectedRemoteHead: string | null;
        repoIdentity: string;
      }
    | {
        action: "open_pr";
        expectedHead: string;
        repoIdentity: string;
        baseRef: string;
        title: string;
        body: string;
        draft: boolean;
        credential?: string;
      }
  );

const headPrefix = "refs/heads/";
const hostLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const port = "(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])";
export const PUBLICATION_REPO_IDENTITY = new RegExp(
  "^" + hostLabel + "(?:\\." + hostLabel + ")*(?::" + port + ")?(?:/[a-zA-Z0-9_][a-zA-Z0-9_.-]*){2,}$", "u",
);

function validRef(ref: unknown): boolean {
  return (
    typeof ref === "string" &&
    /^refs\/heads\/[A-Za-z0-9_][A-Za-z0-9._/-]{0,250}$/u.test(ref) &&
    !branchNameViolation(ref.slice(headPrefix.length))
  );
}

/** Enrolled hosts resolve their own credentials. Reject unrecognized keys before journaling or dispatch. */
export function isOutboundPublication(
  value: unknown,
): value is WorkspacePublicationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  const keys = Object.keys(body);
  if (body.remote !== "origin" || !validRef(body.headRef)) return false;
  if (body.action === "inspect" || body.action === "evidence")
    return keys.length === 3;
  if (
    typeof body.expectedHead !== "string" ||
    !GIT_OBJECT_ID.test(body.expectedHead) ||
    typeof body.repoIdentity !== "string" ||
    body.repoIdentity.length > 512 ||
    !PUBLICATION_REPO_IDENTITY.test(body.repoIdentity)
  )
    return false;
  if (body.action === "push")
    return (
      keys.length === 6 &&
      (body.expectedRemoteHead === null ||
        (typeof body.expectedRemoteHead === "string" &&
          GIT_OBJECT_ID.test(body.expectedRemoteHead)))
    );
  return (
    body.action === "open_pr" &&
    keys.length === 9 &&
    validRef(body.baseRef) &&
    body.headRef !== body.baseRef &&
    typeof body.title === "string" &&
    body.title.length > 0 &&
    body.title.length <= 512 &&
    typeof body.body === "string" &&
    body.body.length <= 65_536 &&
    typeof body.draft === "boolean"
  );
}

export type WorkspaceEvidenceFile = {
  path: string;
  oldPath?: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
};

export type WorkspacePublicationSnapshot = {
  headSha: string;
  remoteHeadSha: string | null;
  repoIdentity: string;
  pullRequest?: { url: string; number: number; reused: boolean };
  evidence?: {
    baseSha: string;
    clean: boolean;
    files: WorkspaceEvidenceFile[];
  };
};

export function matchesPublicationPullRequest(
  repoIdentity: string,
  url: string,
  number: number,
): boolean {
  if (
    repoIdentity.length > 512 || !PUBLICATION_REPO_IDENTITY.test(repoIdentity) ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    url.length > 2048
  )
    return false;
  const pr = URL.parse(url);
  return (
    !!pr &&
    pr.protocol === "https:" &&
    !pr.username &&
    !pr.password &&
    !pr.search &&
    !pr.hash &&
    pr.origin + pr.pathname === url &&
    ["/pull/", "/pulls/", "/-/merge_requests/"].some(
      (path) => url.endsWith(path + number) &&
        url.slice(0, -(path + number).length).toLowerCase() === `https://${repoIdentity.toLowerCase()}`,
    )
  );
}

/** A provider number belongs to the repository named by the recorded PR URL. */
export function matchesRecordedPullRequest(
  remoteUrl: string,
  url: string | null,
  number: number,
): boolean {
  const identity = normalizePublicationOrigin(remoteUrl);

  return !!identity && !!url && matchesPublicationPullRequest(identity, url, number);
}

/** Repository identity without credentials, for comparing an observed origin to its configured source. */
export function normalizePublicationOrigin(remote: string): string | null {
  // Local paths have no optional provider suffix. Use a distinct namespace
  // for both spellings so an old, suffix-stripped receipt cannot match either.
  if (remote.startsWith("/"))
    return `file://${remote.split("/").map(encodeURIComponent).join("/")}`;
  const scp = remote.includes("://")
    ? null
    : /^(?:[^@/:]+@)?([A-Za-z0-9.-]+):([^\s]+)$/.exec(remote);

  if (scp) return `${scp[1].toLowerCase()}/${scp[2].replace(/\.git$/, "")}`;
  let parsed: URL;

  try {
    parsed = new URL(remote);
  } catch {
    return null;
  }
  if (
    !["https:", "http:", "ssh:", "git:", "file:"].includes(parsed.protocol) ||
    parsed.search ||
    parsed.hash
  )
    return null;

  if (parsed.protocol === "file:") return remote;

  return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\.git$/, "")}`;
}
