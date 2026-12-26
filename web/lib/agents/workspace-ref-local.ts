import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { WorkspaceRefInput } from "./workspace-ref";

import { resolveWorkspaceRefCommittish as resolveRef } from "./workspace-ref";

import { requireLocalProjectPath } from "@/lib/project-source";
import { resolveVisibleProjectBase } from "@/lib/scratch-runs/project-git-visibility";

// Only the launch facade needs a default local Git reader. Task admission
// supplies its own visibility scope and must not import the scheduler via Git.
export function resolveWorkspaceRefCommittish(
  db: ExecutionDb | NodePgDatabase,
  args: WorkspaceRefInput & {
    repoPath: string | null;
    observeRevision?: (ref: string) => Promise<string>;
    resolveLocalBase?: (ref: string) => Promise<string>;
  },
): Promise<string> {
  const { observeRevision, resolveLocalBase, repoPath, ...input } = args;

  if (observeRevision) return resolveRef(db, { ...input, observeRevision });

  return resolveRef(db, {
    ...input,
    resolveLocalBase:
      resolveLocalBase ??
      ((ref) =>
        resolveVisibleProjectBase(
          {
            db: db as ExecutionDb,
            projectId: args.projectId,
            repoPath: requireLocalProjectPath(
              repoPath,
              "agents/resolve-workspace-ref",
            ),
            viewerUserId: null,
          },
          ref,
        )),
  });
}
