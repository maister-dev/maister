import type {
  ProjectMutation,
  ProjectFetch,
} from "../../runtime/execution-host-project-operation";

import { createHash } from "node:crypto";
import { approvedGitLocator } from "../../runtime/execution-host-project-binding";
import { validRemoteName } from "../../runtime/managed-remote";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  readProjectEffect,
  recordProjectEffect,
  type CheckoutState,
} from "./managed-project-effect";
import { SupervisorError } from "./types";
import { executeWorkspaceGitBytes } from "./workspace-source";

type Git = (args: string[]) => Promise<string>;
type ManagedChange = Exclude<ProjectMutation, ProjectFetch>;

function stale(): never {
  throw new SupervisorError("CONFLICT", "The reviewed Git state has changed");
}
async function remoteAddress(git: Git, name: string) {
  if (!validRemoteName(name)) stale();
  const raw = await git([
    "config",
    "--local",
    "--get-all",
    "remote." + name + ".url",
  ]);
  if (
    approvedGitLocator(raw) !== raw ||
    (await git(["remote", "get-url", "--all", name])) !== raw ||
    (await git(["remote", "get-url", "--push", "--all", name])) !== raw
  )
    stale();
  return raw;
}

export async function observe(
  git: Git,
  locator: string,
  ref: string,
): Promise<string | null> {
  const info = await git(["ls-remote", "--refs", "--", locator, ref]);
  if (!info) return null;
  const [head, name, ...extra] = info.split("\t");
  if (name !== ref || extra.length || !GIT_OBJECT_ID.test(head)) stale();
  return head;
}
export async function managedIndexDigest(path: string): Promise<string> {
  const bytes = await executeWorkspaceGitBytes(
    ["-C", path, "ls-files", "--stage", "-z"],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  return createHash("sha256")
    .update("managed-index.v2\0")
    .update(bytes)
    .digest("hex");
}

export async function checkoutSnapshot(
  path: string,
  git: Git,
  origin: string,
  branch: string,
) {
  if ((await git(["symbolic-ref", "HEAD"])) !== branch) stale();
  const head = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!GIT_OBJECT_ID.test(head)) stale();
  const upstream =
    (await git(["for-each-ref", "--format=%(upstream)", branch])) || null;
  const clean = !(await git([
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]));
  const indexDigest = await managedIndexDigest(path);
  const names = (await git(["remote"])).split("\n").sort();
  if (!names.includes("origin") || names.length > 32) stale();
  const remotes = [];
  for (const name of names) {
    const address = await remoteAddress(git, name);
    if (name === "origin" && origin !== address) stale();
    const locatorDigest = createHash("sha256").update(address).digest("hex");
    const host =
      URL.parse(address)?.hostname ??
      address.slice(address.indexOf("@") + 1, address.indexOf(":"));
    remotes.push({ name, host, locatorDigest });
  }
  const data = { head, branch, upstream, clean, indexDigest, remotes };
  return {
    ...data,
    snapshot: workspaceEvidenceDigest(["managed-checkout.v1", data]),
  };
}
async function refresh(
  git: Git,
  locator: string,
  name: string,
  ref: string,
  expectedHead: string,
) {
  const tracking =
    "refs/remotes/" + name + "/" + ref.slice("refs/heads/".length);
  await git([
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    "--",
    locator,
    ref + ":" + tracking,
  ]);
  if (
    (await git(["rev-parse", "--verify", tracking + "^{commit}"])) !==
    expectedHead
  )
    stale();
  return tracking;
}

async function pushObservedHead(
  git: Git,
  locator: string,
  remoteId: string,
  target: string,
  before: { head: string; clean: boolean },
  expectedHead: string | null,
  observed: string | null,
): Promise<string> {
  if (observed === before.head) return observed;
  if (observed !== expectedHead) stale();
  if (!before.clean) stale();
  if (observed) {
    await refresh(git, locator, remoteId, target, observed);
    if ((await git(["merge-base", observed, before.head])) !== observed)
      stale();
  }
  // A lease closes the race after the fast-forward check, including observed absence.
  await git([
    "push",
    "--no-follow-tags",
    "--recurse-submodules=no",
    "--force-with-lease=" + target + ":" + (observed ?? ""),
    "--",
    locator,
    before.head + ":" + target,
  ]);
  const published = await observe(git, locator, target);
  if (published !== before.head)
    throw new SupervisorError(
      "PRECONDITION",
      "Remote publication is unconfirmed",
    );
  return published;
}
export async function pushConfigHead(
  git: Git,
  origin: string,
  branch: string,
  head: string,
  expectedRemote: string | null,
): Promise<string> {
  if ((await remoteAddress(git, "origin")) !== origin) stale();
  const observed = await observe(git, origin, branch);
  return pushObservedHead(
    git,
    origin,
    "origin",
    branch,
    { head, clean: true },
    expectedRemote,
    observed,
  );
}

/** Reconstruct the reviewed pre-image from the current tree and the exact requested change. */
export async function completedRemoteChange(
  git: Git,
  claim: ManagedChange,
  prior: CheckoutState,
  current: CheckoutState,
) {
  if (claim.action === "inspect" || prior.snapshot !== claim.snapshot)
    return null;
  const { action, remoteId, expectedHead, branch } = claim;
  const old = prior.remotes.find((r) => r.name === remoteId);
  const destination = current.remotes.find((r) => r.name === remoteId);
  const { snapshot, ...expected } = prior;
  let observed: string | null = expectedHead;
  if (action === "add" || action === "replace" || action === "remove") {
    if (remoteId === "origin" || Boolean(old) !== (action !== "add"))
      return null;
    expected.remotes = expected.remotes.filter((r) => r.name !== remoteId);
    if ("locator" in claim) {
      if (
        !destination ||
        (await remoteAddress(git, remoteId)) !== claim.locator
      )
        return null;
      expected.remotes = [...expected.remotes, destination].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    }
    observed = prior.head;
  } else if (action === "push") {
    if (
      snapshot !== current.snapshot ||
      (await observe(git, await remoteAddress(git, remoteId), branch)) !==
        prior.head
    )
      return null;
    observed = prior.head;
  } else {
    const target = action === "upstream" ? claim.upstream : branch;
    const ref =
      "refs/remotes/" + remoteId + "/" + target.slice("refs/heads/".length);
    if (
      (await git(["for-each-ref", "--format=%(objectname)", ref])) !==
      expectedHead
    )
      return null;
    if (action === "upstream") expected.upstream = ref;
    if (action === "pull") {
      if (
        !prior.clean ||
        !current.clean ||
        (await git(["merge-base", prior.head, current.head])) !== prior.head
      )
        return null;
      expected.head = expectedHead;
      expected.indexDigest = current.indexDigest;
    }
  }
  if (
    workspaceEvidenceDigest(["managed-checkout.v1", expected]) !==
    current.snapshot
  )
    return null;
  return { ...current, observed, action };
}

export async function runRemoteChange(
  root: string,
  path: string,
  git: Git,
  origin: string,
  claim: ManagedChange,
) {
  const { remoteId, expectedHead, branch } = claim;
  const before = await checkoutSnapshot(path, git, origin, branch);
  const found = before.remotes.find((remote) => remote.name === remoteId);
  const changed = async (observed: string | null) => ({
    ...(await checkoutSnapshot(path, git, origin, branch)),
    observed,
    action: claim.action,
  });
  if (claim.action === "inspect") {
    if (!found || expectedHead !== before.head) stale();
    const observed = await observe(
      git,
      await remoteAddress(git, remoteId),
      branch,
    );
    return changed(observed);
  }
  if (claim.snapshot !== before.snapshot) {
    const effect = await readProjectEffect(root, claim);
    if (effect?.kind !== "remote_mutation" || !effect.before) stale();
    const done = await completedRemoteChange(git, claim, effect.before, before);
    if (done) return done;
    throw new SupervisorError(
      "PRECONDITION",
      "Interrupted change has an unverified checkout",
    );
  }
  await recordProjectEffect(root, { kind: "remote_mutation", claim, before });
  switch (claim.action) {
    case "add":
    case "replace": {
      if (
        (claim.action !== "add" && expectedHead !== before.head) ||
        !!found !== (claim.action === "replace") ||
        remoteId === "origin" ||
        (!found && before.remotes.length === 32)
      )
        stale();
      if (
        (await git(["ls-remote", "--get-url", "--", claim.locator])) !==
        claim.locator
      )
        stale();
      await git([
        "remote",
        claim.action === "add" ? "add" : "set-url",
        remoteId,
        claim.locator,
      ]);
      if ((await remoteAddress(git, remoteId)) !== claim.locator) stale();
      return changed(before.head);
    }
    case "remove":
      if (
        !found ||
        remoteId === "origin" ||
        expectedHead !== before.head ||
        before.upstream?.startsWith("refs/remotes/" + remoteId + "/")
      )
        stale();
      await git(["remote", "remove", remoteId]);
      if ((await git(["remote"])).split("\n").includes(remoteId)) stale();
      return changed(before.head);
  }
  if (!found) stale();
  const locator = await remoteAddress(git, remoteId);
  const target = claim.action === "upstream" ? claim.upstream : branch;
  const observed = await observe(git, locator, target);
  if (claim.action === "push")
    return changed(
      await pushObservedHead(
        git,
        locator,
        remoteId,
        target,
        before,
        expectedHead,
        observed,
      ),
    );
  if (observed !== expectedHead) stale();
  if (!observed) stale();
  const tracking = await refresh(git, locator, remoteId, target, observed);
  if (claim.action === "upstream") {
    await git([
      "branch",
      "--set-upstream-to=" + tracking,
      branch.slice("refs/heads/".length),
    ]);
    const result = await changed(observed);
    if (result.upstream !== tracking) stale();
    return result;
  }
  if (claim.action === "pull") {
    if (
      !before.clean ||
      (await git(["merge-base", before.head, observed])) !== before.head
    )
      stale();
    await git(["merge", "--ff-only", "--no-edit", observed]);
    if ((await git(["rev-parse", "HEAD"])) !== observed) stale();
  }
  return changed(observed);
}
