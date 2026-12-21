import type { McpDistribution } from "../../runtime/mcp-distribution";
import type { McpServerInput } from "./types";

import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import { prepareMcpDistribution } from "./mcp-distribution";

const execFileAsync = promisify(execFile);
const SHA256_HEX = /^[a-f0-9]{64}$/u;

export type WorkloadGhCliReadiness = Readonly<{
  available: boolean;
  authenticated: boolean;
  reason: "gh_cli_missing" | "gh_auth_missing" | "gh_probe_timeout" | null;
  checkedAt: string;
}>;

/** Return reviewed sha256 MCP distribution digests approved on this supervisor host. */
export function allowedMcpDigests(): string[] {
  return [
    ...new Set(
      (process.env.MAISTER_MCP_ALLOWED_DIGESTS ?? "")
        .split(",")
        .map((d) => d.trim().toLowerCase())
        .filter((d) => SHA256_HEX.test(d)),
    ),
  ].sort();
}

/**
 * Bounded, fixed, read-only host probe for GitHub CLI authentication.
 * Never executes arbitrary commands, never runs interactive login, and never
 * inspects or exposes tokens, stdout, or stderr.
 */
export async function probeHostGhCliReadiness(
  timeoutMs = 2_000,
): Promise<WorkloadGhCliReadiness> {
  const checkedAt = new Date().toISOString();
  const binary = process.env.MAISTER_GH_BIN?.trim() || "gh";
  try {
    await execFileAsync(
      binary,
      ["auth", "status", "--active", "--hostname", "github.com"],
      {
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        env: { ...process.env },
      },
    );
    return {
      available: true,
      authenticated: true,
      reason: null,
      checkedAt,
    };
  } catch (err) {
    const errObj = err as { code?: unknown; killed?: boolean; signal?: unknown };
    if (errObj?.code === "ENOENT") {
      return {
        available: false,
        authenticated: false,
        reason: "gh_cli_missing",
        checkedAt,
      };
    }
    if (errObj?.killed || errObj?.signal === "SIGTERM") {
      return {
        available: true,
        authenticated: false,
        reason: "gh_probe_timeout",
        checkedAt,
      };
    }
    return {
      available: true,
      authenticated: false,
      reason: "gh_auth_missing",
      checkedAt,
    };
  }
}

export async function prepareWorkloadMcp(
  distribution: McpDistribution,
  runtimeRoot: string,
  assertCurrent: () => void,
): Promise<{ entry: string; cacheHit: boolean }> {
  return prepareMcpDistribution(distribution, {
    allowedDigests: allowedMcpDigests(),
    cacheRoot:
      process.env.MAISTER_MCP_CACHE_DIR ?? join(runtimeRoot, "mcp-cache"),
    assertCurrent,
  });
}

export async function workloadMcpServer(
  server: McpServerInput,
  runtimeRoot: string,
  assertCurrent: () => void,
): Promise<McpServerInput> {
  if (server.distribution) {
    const { entry } = await prepareWorkloadMcp(
      server.distribution,
      runtimeRoot,
      assertCurrent,
    );

    return {
      ...server,
      command: process.execPath,
      args: [entry, ...(server.args ?? [])],
    };
  }

  return server;
}
