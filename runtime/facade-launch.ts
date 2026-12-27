import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Resolve how to spawn the MAIster MCP facade stdio server, in priority order:
//   1. explicit env override (split-host / custom deploy)
//   2. the built bundle, run with the current Node binary without
//      dependency on `tsx` (a devDep that `--prod` installs drop; the original
//      cause of silent tool-less agent sessions in production)
//   3. dev fallback: `tsx` on the TS source, resolved from the mcp package or
//      the workspace root
// Returns null when nothing is runnable in this deployment; callers fail loud
// only when the agent actually requires the facade.
export function resolveFacadeLaunch(installedEntry?: URL): {
  command: string;
  args: string[];
} | null {
  const override = process.env.MAISTER_MCP_FACADE_COMMAND;

  if (override) {
    return {
      command: override,
      args: process.env.MAISTER_MCP_FACADE_ARGS
        ? process.env.MAISTER_MCP_FACADE_ARGS.split(" ").filter(Boolean)
        : ["--stdio"],
    };
  }

  if (installedEntry) {
    if (!existsSync(installedEntry)) return null;
    return {
      command: process.execPath,
      args: [fileURLToPath(installedEntry), "--stdio"],
    };
  }

  const mcpDir = path.resolve(/* turbopackIgnore: true */ process.cwd(), "../mcp");
  const distEntry = path.join(mcpDir, "dist", "main.js");

  if (existsSync(distEntry)) {
    return { command: process.execPath, args: [distEntry, "--stdio"] };
  }

  if (process.env.NODE_ENV === "production") return null;

  const srcEntry = path.join(mcpDir, "src", "main.ts");

  for (const tsxBin of [
    path.join(mcpDir, "node_modules", ".bin", "tsx"),
    path.resolve(/* turbopackIgnore: true */ process.cwd(), "..", "node_modules", ".bin", "tsx"),
  ]) {
    if (existsSync(tsxBin) && existsSync(srcEntry)) {
      return { command: tsxBin, args: [srcEntry, "--stdio"] };
    }
  }

  return null;
}
