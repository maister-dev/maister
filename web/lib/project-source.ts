import "server-only";

import type { projects } from "@/lib/db/schema";

import { createHash } from "node:crypto";

import pino from "pino";

import { approvedGitLocator } from "../../runtime/execution-host-project-binding";

import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "project-source",
  level: process.env.LOG_LEVEL ?? "info",
});

type ProjectSourceRow = Pick<
  typeof projects.$inferSelect,
  | "id"
  | "sourceKind"
  | "repoPath"
  | "repoUrl"
  | "sourceLocatorDigest"
  | "maisterYamlPath"
  | "mainBranch"
  | "executionHostSourceRevision"
>;

export type ProjectSource = Readonly<
  {
    projectId: string;
    sourceRevision: string;
    mainBranch: string;
  } & (
    | { kind: "local"; repoPath: string; maisterYamlPath: string | null }
    | { kind: "remote"; locator: string; locatorDigest: string }
  )
>;

export function requireLocalProjectPath(
  repoPath: string | null,
  reader: string,
): string {
  if (repoPath?.trim()) return repoPath;
  log.warn(
    {
      reader,
      sourceKind: repoPath === null ? "remote" : "invalid",
      owner: "web",
    },
    "local project checkout required",
  );
  throw new MaisterError(
    "PRECONDITION",
    "This operation requires a local project checkout",
    {
      details: { reason: "project_binding_required" },
    },
  );
}

export function sourceLocatorDigest(locator: string): string {
  return createHash("sha256").update(locator).digest("hex");
}

export function projectSourceFromRow(row: ProjectSourceRow): ProjectSource {
  const common = {
    projectId: row.id,
    mainBranch: row.mainBranch,
    sourceRevision: row.executionHostSourceRevision.toString(),
  };

  if (row.sourceKind === "local" && row.sourceLocatorDigest === null) {
    const repoPath = requireLocalProjectPath(
      row.repoPath,
      "projectSourceFromRow",
    );

    return {
      ...common,
      kind: "local",
      repoPath,
      maisterYamlPath: row.maisterYamlPath,
    };
  }
  const locator = approvedGitLocator(row.repoUrl);

  if (
    row.sourceKind === "remote" &&
    row.repoPath === null &&
    row.maisterYamlPath === null &&
    locator &&
    locator === row.repoUrl &&
    sourceLocatorDigest(locator) === row.sourceLocatorDigest
  )
    return {
      ...common,
      kind: "remote",
      locator,
      locatorDigest: row.sourceLocatorDigest,
    };

  log.warn(
    {
      projectId: row.id,
      sourceKind: row.sourceKind,
      reader: "projectSourceFromRow",
    },
    "project source identity mismatch",
  );
  throw new MaisterError("PRECONDITION", "Project source identity changed", {
    details: { reason: "project_binding_changed" },
  });
}
