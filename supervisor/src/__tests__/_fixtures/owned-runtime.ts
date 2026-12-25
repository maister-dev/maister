import type { BootedHost, BootHostOptions } from "./boot-host";

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onTestFinished } from "vitest";

import { bootHost, cleanupRuntimeRoot } from "./boot-host";

export async function createRuntimeRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));

  onTestFinished(() => cleanupRuntimeRoot(root));

  return root;
}

/** An explicit restart and the test finalizer share the same shutdown. */
export async function bootTestHost(
  options: BootHostOptions = {},
): Promise<BootedHost> {
  const runtimeRoot = options.runtimeRoot ?? (await createRuntimeRoot("eh-rt-"));
  const host = await bootHost({ ...options, runtimeRoot });
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => (stopping ??= host.stop());

  onTestFinished(stop);

  return { ...host, stop };
}
