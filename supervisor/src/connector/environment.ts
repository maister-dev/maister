import type { ExecutionHostEnvironment } from "../../../runtime/execution-host-descriptor";

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import { promisify } from "node:util";

const exec = promisify(execFile);

function summary(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim()
    .slice(0, 128);
}

export async function observeProcessEnvironment(): Promise<ExecutionHostEnvironment> {
  const os = platform();
  let version = "kernel " + release();
  if (os === "linux") {
    try {
      const data = await readFile("/etc/os-release", "utf8");
      const declared = /^VERSION_ID=(?:"([^"]+)"|([^\s]+))$/mu.exec(data);
      if (declared) version = declared[1] ?? declared[2];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (os === "darwin") {
    const result = await exec("/usr/bin/sw_vers", ["-productVersion"], {
      maxBuffer: 512,
      timeout: 2000,
    });
    version = result.stdout.trim();
  }
  const substrate = summary(process.env.MAISTER_EXECUTION_SUBSTRATE ?? "");
  return {
    os,
    version: summary(version) || summary(release()),
    arch: arch(),
    ...(substrate ? { substrate } : {}),
  };
}
