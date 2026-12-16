import { createHash } from "node:crypto";

import { expect, it } from "vitest";

import {
  projectSourceFromRow,
  requireLocalProjectPath,
} from "@/lib/project-source";

const locator = "https://example.org/org/worker.git";
const sourceLocatorDigest = createHash("sha256").update(locator).digest("hex");
const remote = {
  id: "remote-project",
  sourceKind: "remote",
  mainBranch: "main",
  repoPath: null,
  repoUrl: locator,
  maisterYamlPath: null,
  executionHostSourceRevision: 3n,
  sourceLocatorDigest,
} as const;

it("UT-RPS-01 distinguishes local paths from a pinned pathless repository", () => {
  expect(projectSourceFromRow(remote)).toEqual({
    kind: "remote",
    projectId: remote.id,
    sourceRevision: "3",
    mainBranch: "main",
    locator,
    locatorDigest: sourceLocatorDigest,
  });
  const local = {
    ...remote,
    sourceKind: "local" as const,
    repoPath: "/repo",
    sourceLocatorDigest: null,
  };

  expect(projectSourceFromRow(local)).toMatchObject({
    kind: "local",
    repoPath: "/repo",
  });
  expect(requireLocalProjectPath(local.repoPath, "checkout")).toBe("/repo");
  expect(() => requireLocalProjectPath(remote.repoPath, "checkout")).toThrow(
    expect.objectContaining({ code: "PRECONDITION" }),
  );
  for (const altered of [
    { ...remote, repoPath: "/tmp" },
    { ...remote, repoUrl: locator + ".other" },
    { ...remote, maisterYamlPath: "maister.yaml" },
    { ...remote, sourceLocatorDigest: null },
    { ...local, repoPath: null },
  ])
    expect(() => projectSourceFromRow(altered)).toThrow(
      expect.objectContaining({ code: "PRECONDITION" }),
    );
});
