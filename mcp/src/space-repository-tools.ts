import type { ToolSpec } from "./specs/types";

import { z } from "zod";

import {
  SPACE_REPOSITORY_PATH_LIMIT,
  SPACE_REPOSITORY_TOOLS,
  SPACE_REPOSITORY_TREE_CURSOR_LIMIT,
} from "../../runtime/space-repository-tools";

type RepositoryTool = keyof typeof SPACE_REPOSITORY_TOOLS;

const path = z.string().max(SPACE_REPOSITORY_PATH_LIMIT);
const repositoryInput = z.strictObject({
  projectId: z.uuid(),
  path: path.min(1),
});

export const spaceRepositoryInputs = {
  space_repository_tree: repositoryInput.extend({
    path: path.optional(),
    cursor: z.int().min(0).max(SPACE_REPOSITORY_TREE_CURSOR_LIMIT).optional(),
  }),
  space_repository_file: repositoryInput,
} as const;

export const spaceRepositoryToolSpecs = {
  space_repository_tree: {
    description:
      "List one page of tracked directory entries within a selected Space project. Omit path for the root and follow nextCursor for more entries. The first source read pins the project's default branch commit for this turn.",
    inputSchema: z.toJSONSchema(
      spaceRepositoryInputs.space_repository_tree,
    ) as ToolSpec["inputSchema"],
    annotations: { readOnlyHint: true },
  },
  space_repository_file: {
    description:
      "Read a tracked UTF-8 text file, up to 32 KiB, from the exact pinned commit of a selected Space project. Cite the returned commit and path when using its contents.",
    inputSchema: z.toJSONSchema(
      spaceRepositoryInputs.space_repository_file,
    ) as ToolSpec["inputSchema"],
    annotations: { readOnlyHint: true },
  },
} satisfies Record<RepositoryTool, ToolSpec>;

export function routeSpaceRepositoryTool(
  name: RepositoryTool,
  input: z.infer<(typeof spaceRepositoryInputs)[RepositoryTool]>,
): { method: "GET"; path: string; body?: never } {
  const params = new URLSearchParams({ projectId: input.projectId });

  if (input.path !== undefined) params.set("path", input.path);
  if ("cursor" in input && input.cursor !== undefined)
    params.set("cursor", String(input.cursor));

  return { method: "GET", path: `${SPACE_REPOSITORY_TOOLS[name]}?${params}` };
}
