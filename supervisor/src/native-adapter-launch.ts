import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const requireDependency = createRequire(import.meta.url);

export function bundledWindowsAdapter(binary: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    return resolveBundledAdapter(binary);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
}

function resolveBundledAdapter(binary: string): string | undefined {
  if (binary === "codex-acp")
    return join(dirname(requireDependency.resolve("@agentclientprotocol/codex-acp/package.json")), "dist", "index.js");
  if (binary === "claude-agent-acp")
    return join(dirname(requireDependency.resolve("@agentclientprotocol/claude-agent-acp/package.json")), "dist", "index.js");
  return undefined;
}

export function nativeAdapterLaunch(binary: string, args: readonly string[]): { binary: string; arguments: string[] } {
  const bundled = bundledWindowsAdapter(binary);
  return bundled
    ? { binary: process.execPath, arguments: [bundled, ...args] }
    : { binary, arguments: [...args] };
}

export function windowsExecutableCandidates(path: string): string[] {
  if (process.platform !== "win32") return [path];
  const extensions = (process.env.PATHEXT?.trim() || ".EXE;.COM").toUpperCase().split(";")
    .filter((extension) => extension === ".EXE" || extension === ".COM");
  return /\.(?:exe|com)$/iu.test(path) ? [path] : extensions.map((extension) => path + extension.toLowerCase());
}
