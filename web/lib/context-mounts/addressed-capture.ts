import "server-only";

import type { ContextRepoDecl } from "./types";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { WorkspaceInputFile } from "@/lib/execution-host/workspace-inputs";
import type { WorkspaceContextInput } from "../../../runtime/workspace-context-input";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { WORKSPACE_CONTEXT_INPUT } from "../../../runtime/workspace-context-input";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import type { IntegrityContextMountTarget } from "../../../runtime/operational-workspace";

import { agentProjectLinks, projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { observeSelectedWorkspaceRevision } from "@/lib/execution-host/workspace-preparation";
import { contextMountEnabled } from "@/lib/instance-config";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

type ContextDeclarations = Readonly<{
  stepId: string;
  repositories: readonly ContextRepoDecl[] | undefined;
}>;

/**
 * The Flow declaration selects names only. The launching user authorizes
 * each sibling before the selected host resolves its immutable Git revision.
 */
export async function captureAddressedFlowContexts(
  db: Db,
  declarations: readonly ContextDeclarations[],
  userId: string | null | undefined,
  transport?: ExecutionHostTransport,
): Promise<readonly WorkspaceInputFile[]> {
  if (!contextMountEnabled()) return [];

  return captureAddressedContexts(
    db,
    declarations,
    async (projectId, projectSlug) => {
      if (!userId)
        throw new MaisterError(
          "UNAUTHORIZED",
          "Addressed Flow context requires a launching user's repository grant",
          {
            details: {
              reason: "workspace_context_authority_required",
              projectSlug,
            },
          },
        );
      await assertTaskLaunchUserAuthority(db, projectId, userId, [
        "readRepoFiles",
      ]);
    },
    transport,
  );
}

/** The active project attachment preserves the administrator's sibling consent. */
export async function captureAddressedAgentContexts(
  db: Db,
  projectId: string,
  agentId: string,
  transport?: ExecutionHostTransport,
): Promise<readonly WorkspaceInputFile[]> {
  if (!contextMountEnabled()) return [];
  const [link] = await db
    .select({ contextRepos: agentProjectLinks.contextRepos })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.agentId, agentId),
        eq(agentProjectLinks.projectId, projectId),
        eq(agentProjectLinks.enabled, true),
      ),
    );
  if (!link?.contextRepos?.length) return [];

  return captureAddressedContexts(
    db,
    [{ stepId: "agent", repositories: link.contextRepos }],
    async () => {},
    transport,
  );
}

async function captureAddressedContexts(
  db: Db,
  declarations: readonly ContextDeclarations[],
  authorize: (projectId: string, projectSlug: string) => Promise<void>,
  transport: ExecutionHostTransport | undefined,
): Promise<readonly WorkspaceInputFile[]> {
  const captured: WorkspaceContextInput[] = [];

  for (const { stepId, repositories } of declarations) {
    const seenSlugs = new Set<string>();
    for (const repository of repositories ?? []) {
      if (seenSlugs.has(repository.project)) {
        throw new MaisterError(
          "PRECONDITION",
          `Duplicate context repository alias "${repository.project}"`,
          {
            details: {
              reason: "workspace_context_duplicate_alias",
              projectSlug: repository.project,
            },
          },
        );
      }
      seenSlugs.add(repository.project);
      const [project] = await db
        .select({ id: projects.id, mainBranch: projects.mainBranch })
        .from(projects)
        .where(
          and(
            eq(projects.slug, repository.project),
            isNull(projects.archivedAt),
          ),
        );
      if (!project)
        throw new MaisterError(
          "PRECONDITION",
          "Addressed Flow context repository is unavailable",
          {
            details: {
              reason: "workspace_context_unavailable",
              projectSlug: repository.project,
            },
          },
        );

      await authorize(project.id, repository.project);
      const ref = repository.ref ?? project.mainBranch;
      if (!ref)
        throw new MaisterError(
          "PRECONDITION",
          "Addressed Flow context requires an approved branch",
          {
            details: {
              reason: "source_ref_unapproved",
              projectSlug: repository.project,
            },
          },
        );
      const commit = await observeSelectedWorkspaceRevision(project.id, ref, transport);
      captured.push({
        stepId,
        repositoryId: project.id,
        slug: repository.project,
        ref,
        commit,
        declaredRef: repository.ref ?? null,
      });
    }
  }
  if (captured.length === 0) return [];

  return [
    {
      path: WORKSPACE_CONTEXT_INPUT,
      bytes: Buffer.from(JSON.stringify(captured)),
    },
  ];
}

const storedWorkspaceContextSchema = z.array(
  z
    .object({
      stepId: z.string().min(1).max(128),
      repositoryId: z.string().min(1).max(128),
      slug: z.string().min(1).max(64),
      ref: z.string().min(1).max(255),
      declaredRef: z.string().min(1).max(255).nullable(),
      commit: z.string().regex(GIT_OBJECT_ID),
    })
    .strict(),
);

export function parseWorkspaceContextInputFiles(
  files: readonly WorkspaceInputFile[],
): readonly WorkspaceContextInput[] {
  const entry = files.find((file) => file.path === WORKSPACE_CONTEXT_INPUT);
  if (!entry) return [];
  return storedWorkspaceContextSchema.parse(
    JSON.parse(Buffer.from(entry.bytes).toString("utf8")),
  );
}

export function decodeWorkspaceContextInputFromCapturedFiles(
  capturedFiles: readonly { path: string; base64: string }[] | null | undefined,
): readonly WorkspaceContextInput[] {
  if (!capturedFiles?.length) return [];
  const entry = capturedFiles.find(
    (file) => file.path === WORKSPACE_CONTEXT_INPUT,
  );
  if (!entry) return [];
  return storedWorkspaceContextSchema.parse(
    JSON.parse(Buffer.from(entry.base64, "base64").toString("utf8")),
  );
}

export function buildIntegrityContextMounts(
  manifestDigest: string,
  contexts: readonly WorkspaceContextInput[],
): IntegrityContextMountTarget[] {
  return contexts.map((context, ordinal) => ({
    ordinal,
    digest: workspaceEvidenceDigest([manifestDigest, context]),
    expectedHead: context.commit,
  }));
}
