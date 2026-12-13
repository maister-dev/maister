import { accessSync, constants } from "node:fs";
import { isAbsolute, join } from "node:path";

import { SupervisorError } from "./types";

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);

    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "EACCES")
    )
      return false;
    throw error;
  }
}

export function supportsProtectedWorkspaceInputs(): boolean {
  if (process.platform === "darwin") return executable("/usr/bin/sandbox-exec");

  return process.platform === "linux" && executable("/usr/bin/bwrap");
}

// Flow commands use Bash syntax, including on native Git for Windows.
export function workspaceShell(): string | undefined {
  if (process.platform !== "win32") return "bash";
  const programs = process.env.ProgramFiles;

  if (!programs || !isAbsolute(programs)) return undefined;
  const bash = join(programs, "Git", "bin", "bash.exe");

  return executable(bash) ? bash : undefined;
}

export function workspaceShellLaunch(command: string): {
  binary: string;
  arguments: string[];
} {
  const binary = workspaceShell();

  if (!binary)
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "Install Git for Windows with Bash under Program Files and restart the supervisor",
    );

  return { binary, arguments: ["-c", command] };
}
