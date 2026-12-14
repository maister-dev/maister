import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";

export function windowsSupervisorNativePath(): string {
  const native = process.env.MAISTER_WINDOWS_NATIVE;

  if (process.platform !== "win32" || !native || !isAbsolute(native))
    throw new Error("Native Windows supervisor helper is unavailable");

  return native;
}

export function invokeWindowsSupervisorNative(
  args: readonly string[],
  timeout = 4_000,
): string {
  return execFileSync(windowsSupervisorNativePath(), args, {
    encoding: "utf8",
    windowsHide: true,
    stdio: "pipe",
    timeout,
    maxBuffer: 4096,
  }).trim();
}

export function windowsJobState(
  token: string | undefined,
  timeout = 4_000,
): "retired" | "active" | "unavailable" {
  if (!token || !/^[a-f0-9]{32}$/u.test(token) || timeout <= 0)
    return "unavailable";
  try {
    const result = invokeWindowsSupervisorNative(["job-state", token], timeout);

    return result === "retired" || result === "active" ? result : "unavailable";
  } catch {
    return "unavailable";
  }
}

export function signalWindowsJob(token: string): void {
  invokeWindowsSupervisorNative(["job-terminate", token]);
}
