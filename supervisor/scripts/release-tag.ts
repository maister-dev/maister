import { execFileSync } from "node:child_process";

import { isReleaseVersion } from "../src/release-manifest";

type TaggedRelease = Readonly<{ release: string; revision: string }>;

export function resolveSupervisorReleaseTag(
  cwd: string,
  tag: string,
): TaggedRelease {
  const prefix = "supervisor-v";
  const release = tag.slice(prefix.length);
  if (
    !tag.startsWith(prefix) ||
    release.length > 128 ||
    !isReleaseVersion(release)
  ) {
    throw new Error("Expected a release tag in the form supervisor-v<semver>");
  }

  const git = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
  const revision = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`);
  if (revision !== git("rev-parse", "--verify", "HEAD^{commit}")) {
    throw new Error(
      "The reviewed supervisor tag must name the checked-out commit",
    );
  }
  if (git("status", "--porcelain=v1", "--untracked-files=all")) {
    throw new Error("Supervisor release packaging requires a clean checkout");
  }

  return { release, revision };
}
