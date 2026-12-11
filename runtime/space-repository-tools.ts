export const SPACE_REPOSITORY_TOOLS = {
  space_repository_tree: "/api/v1/ext/spaces/repository/tree",
  space_repository_file: "/api/v1/ext/spaces/repository/file",
} as const;

export const SPACE_REPOSITORY_PATH_LIMIT = 256;
export const SPACE_REPOSITORY_TREE_PAGE_SIZE = 200;
export const SPACE_REPOSITORY_TREE_CURSOR_LIMIT = 100_000;
export const SPACE_REPOSITORY_FILE_MAX_BYTES = 32_768;

export const SPACE_LIBRARIAN_TOOLSET = [
  "knowledge_search",
  "knowledge_get",
  "knowledge_folders",
  "knowledge_connections",
  "knowledge_result_get",
  "knowledge_witness_get",
  "space_repository_tree",
  "space_repository_file",
] as const;

export function isSpaceRepositoryTool(
  name: string,
): name is keyof typeof SPACE_REPOSITORY_TOOLS {
  return Object.hasOwn(SPACE_REPOSITORY_TOOLS, name);
}
