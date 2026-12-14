import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";

import { z } from "zod";

import { invokeWindowsSupervisorNative } from "./windows-process-job";

import { SupervisorError } from "./types";

export type HostProcessContext = Readonly<{
  osBootIdentity: string;
  pidNamespace: string;
}>;

const windowsBoot = z.string().regex(/^(?!0{32}$)[a-f0-9]{32}$/u);
const posixBoot = z.guid();
const linuxNamespace = z.string().regex(/^pid:\[[1-9][0-9]{0,19}\]$/u);
const workspaceGroup = {
  group: z.int().positive(),
  physicalKey: z.string().regex(/^[a-f0-9]{64}$/u),
};
const windowsWitness = z.strictObject({
  ...workspaceGroup, osBootIdentity: windowsBoot, pidNamespace: z.literal("win32"),
  processOwnerToken: z.string().regex(/^[a-f0-9]{32}$/u),
});
const posixWitness = z.strictObject({
  ...workspaceGroup, osBootIdentity: posixBoot, pidNamespace: z.union([linuxNamespace, z.literal("darwin")]),
  processOwnerToken: z.undefined().optional(),
});

export function workspaceProcessSchema(context: HostProcessContext) {
  return context.pidNamespace === "win32" ? windowsWitness : posixWitness;
}

/** Positive OS identity, independent of a Supervisor restart or its in-memory registry. */
export function readHostProcessContext(): HostProcessContext {
  try {
    if (process.platform === "win32") {
      const id = invokeWindowsSupervisorNative(["boot-id"]);
      if (!windowsBoot.safeParse(id).success)
        throw new Error("Windows returned an invalid boot identity");
      return { osBootIdentity: id, pidNamespace: "win32" };
    }
    const boot =
      process.platform === "linux"
        ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
        : process.platform === "darwin"
          ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
              encoding: "utf8",
              timeout: 5_000,
              maxBuffer: 4096,
            }).trim()
          : null;

    if (!boot || !posixBoot.safeParse(boot).success) {
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "Host OS boot identity is unavailable; physical process retirement cannot be verified",
        {
          details: { reason: "process_identity_unavailable" },
        },
      );
    }
    const namespace =
      process.platform === "linux"
        ? readlinkSync("/proc/self/ns/pid")
        : "darwin";

    if (
      process.platform === "linux" &&
      !linuxNamespace.safeParse(namespace).success
    ) {
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "Host PID namespace is unavailable; physical process retirement cannot be verified",
        {
          details: { reason: "process_identity_unavailable" },
        },
      );
    }

    return { osBootIdentity: boot.toLowerCase(), pidNamespace: namespace };
  } catch (cause) {
    if (cause instanceof SupervisorError) throw cause;
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "Host process identity cannot be read; restore OS identity access before recovering execution",
      {
        cause,
        details: { reason: "process_identity_unavailable" },
      },
    );
  }
}
