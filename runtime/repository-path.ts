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

// Web and the selected host can have different filesystem semantics. Keep
// workspace checks consistent with the native Windows reader at admission.
const windowsDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu;
const gitDirectory = /^(?:\.git|git~[0-9]{1,4})$/iu;

/**
 * Validate and return a strict workspace-relative file path suitable for
 * negotiated `workspace_file_ref` prompt blocks.
 *
 * Rejects empty/oversized paths, absolute paths, UNC/drive/ADS (`:` or `\`),
 * control/NUL/replacement characters, empty/`..`/`.` segments, trailing
 * slashes, Windows device names, trailing dots/spaces and Git metadata aliases.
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
    if (
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      windowsDevice.test(segment) ||
      gitDirectory.test(segment)
    ) {
      return null;
    }
  }
  return raw;
}

export function isSafeWorkspaceRelativeFilePath(raw: string): boolean {
  return normalizeWorkspaceRelativeFilePath(raw) !== null;
}
