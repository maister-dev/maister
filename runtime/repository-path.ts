/** Maximum UTF-16 length of a negotiated `workspace_file_ref` relative path. */
export const WORKSPACE_FILE_REF_MAX_LENGTH = 1024;

/** A local adopted worktree may also reference its registered repository. */
export type WorkspaceFileValidation =
  | string
  | Readonly<{ root: "repo"; relativePath: string }>;

/** A literal, relative Git path without boundary-changing segments or controls. */
export function isLiteralRepositoryPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 4096 &&
    !/[\\:\u0000-\u001f\u007f\ufffd]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

/**
 * Validate and return a strict workspace-relative file path suitable for
 * negotiated `workspace_file_ref` prompt blocks.
 *
 * Rejects empty/oversized paths, absolute paths, UNC/drive/ADS (`:` or `\`),
 * control/NUL/replacement characters, empty/`..`/`.` segments, trailing
 * slashes, and `.git` internal segments (case-insensitively).
 */
export function normalizeWorkspaceRelativeFilePath(raw: string): string | null {
  if (raw.length === 0 || raw.length > WORKSPACE_FILE_REF_MAX_LENGTH) {
    return null;
  }
  if (!isLiteralRepositoryPath(raw)) {
    return null;
  }
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment.toLowerCase() === ".git") {
      return null;
    }
  }
  return raw;
}

export function isSafeWorkspaceRelativeFilePath(raw: string): boolean {
  return normalizeWorkspaceRelativeFilePath(raw) !== null;
}
