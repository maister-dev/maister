import "server-only";

import { MaisterError } from "@/lib/errors";

export type SourceInspectionFailure =
  "verified_absent" | "unavailable" | "access_denied" | "incomplete";

export class SourceInspectionError extends MaisterError {
  constructor(
    readonly category: SourceInspectionFailure,
    message: string,
    cause?: unknown,
  ) {
    super(
      category === "verified_absent"
        ? "PRECONDITION"
        : category === "access_denied"
          ? "UNAUTHORIZED"
          : "EXECUTOR_UNAVAILABLE",
      message,
      {
        cause,
        details: {
          reason:
            category === "verified_absent"
              ? "source_absent"
              : "source_unavailable",
          category,
          complete: category === "verified_absent",
        },
      },
    );
  }
}

export function inspectionFailure(cause: unknown): SourceInspectionError {
  if (cause instanceof SourceInspectionError) return cause;
  const denied =
    cause instanceof Error &&
    (("code" in cause &&
      ["EACCES", "EPERM", "UNAUTHORIZED"].includes(String(cause.code))) ||
      ("stderr" in cause &&
        /permission denied|access denied/i.test(String(cause.stderr))));

  return new SourceInspectionError(
    denied ? "access_denied" : "unavailable",
    denied ? "Repository access denied" : "Repository inspection failed",
    cause,
  );
}

type InspectGit = (
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

// Without its own metadata a checkout can silently resolve to a parent repository.
export async function verifyCheckoutRoot(git: InspectGit): Promise<void> {
  const prefix = await git(["rev-parse", "--show-prefix"]);
  if (prefix.stdout.trim() || prefix.stderr) {
    throw new SourceInspectionError(
      "incomplete",
      "Unable to verify repository root",
    );
  }
  // Git may report an empty remote list when the config file is inaccessible.
  const config = await git(["config", "--local", "--name-only", "--list"]);
  if (config.stderr || !config.stdout.trim()) {
    throw new SourceInspectionError(
      "incomplete",
      "Unable to verify repository configuration",
    );
  }
}

export async function inspectRemoteUrl(
  git: InspectGit,
  name: string,
): Promise<string | null> {
  try {
    await verifyCheckoutRoot(git);
    const names = await git(["remote"]);
    if (names.stderr)
      throw new SourceInspectionError("incomplete", "Incomplete remote list");
    if (!names.stdout.split(/\r?\n/).includes(name)) return null;
    const { stdout, stderr } = await git(["remote", "get-url", name]);
    const url = stdout.trim();

    if (!url || stderr || url === name) {
      throw new SourceInspectionError("incomplete", "Incomplete remote URL");
    }
    return url;
  } catch (cause) {
    throw inspectionFailure(cause);
  }
}
