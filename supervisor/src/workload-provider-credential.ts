import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

import { SupervisorError } from "./types";

const maxKeyBytes = 1024;

function invalidKey(): SupervisorError {
  return new SupervisorError(
    "EXECUTOR_UNAVAILABLE",
    "Use one Anthropic API key in the workload's private anthropic-api-key file",
  );
}

/** Only the managed workload reads this file, and only when building a Claude child environment. */
export function workloadAnthropicCredential(
  directory: string,
): string | undefined {
  const path = join(directory, "anthropic-api-key");
  let metadata;

  try {
    metadata = lstatSync(path);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return undefined;
    throw invalidKey();
  }
  if (
    !metadata.isFile() ||
    metadata.nlink !== 1 ||
    (process.platform !== "win32" &&
      ((metadata.mode & 0o077) !== 0 || metadata.uid !== process.getuid?.()))
  )
    throw invalidKey();
  let descriptor;

  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY |
        (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
    );
    const opened = fstatSync(descriptor);

    if (
      !opened.isFile() ||
      opened.dev !== metadata.dev ||
      opened.ino !== metadata.ino ||
      opened.size === 0 ||
      opened.size > maxKeyBytes
    )
      throw invalidKey();
    const bytes = Buffer.alloc(maxKeyBytes + 1);
    const count = readSync(descriptor, bytes, 0, bytes.length, 0);
    const value = bytes
      .subarray(0, count)
      .toString("utf8")
      .replace(/\r?\n$/u, "");

    if (count > maxKeyBytes || !/^[A-Za-z0-9_-]+$/u.test(value))
      throw invalidKey();

    return value;
  } catch {
    throw invalidKey();
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
