import type * as acp from "@agentclientprotocol/sdk/unstable";

import { SupervisorError } from "./types";

// ADR-179: the execution host is the ONLY place an `env:NAME` reference becomes
// a value. A value is whole-value — `literal | env:NAME` — with no
// interpolation, so a literal containing `${X}` reaches the MCP server
// unchanged. Nothing here logs: a resolved value must not reach a log line, an
// event, or a response.
//
// Pure at import (no module-scope work) so a partially mocked consumer cannot
// fail a whole test file at collection time.

const ENV_REF_PREFIX = "env:";
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

// Mirrors the reserved startup/plumbing blocklist in workspace-adapter-environment.ts
// plus sensitive control-plane database credentials.
const RESERVED_MCP_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "NODE_ENV",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SSH_AUTH_SOCK",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "MAISTER_TEST_WORKTREE_INVOCATION_ID",
  "BASH_ENV",
  "BASHOPTS",
  "CDPATH",
  "ENV",
  "EXECUTION_HOST_KEY",
  "IFS",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "SHELLOPTS",
  "SQLITE_TMPDIR",
  "ZDOTDIR",
  "DATABASE_URL",
  "__PROTO__",
  "CONSTRUCTOR",
  "PROTOTYPE",
]);
const RESERVED_MCP_ENV_PREFIX_RE =
  /^(?:LC_|XDG_|SSH_|LD_|DYLD_|GIT_|MAISTER_|CODEX_|EXECUTION_HOST_|CONNECTOR_|SUPERVISOR_)/u;
const RESERVED_MCP_ENV_SUFFIX_RE = /(?:^|_)PROXY$/u;

export type McpValueMap = Readonly<Record<string, string>>;

export function isReservedMcpEnvName(name: string): boolean {
  if (!ENV_NAME_RE.test(name)) return true;
  const key = name.toUpperCase();

  return (
    RESERVED_MCP_ENV_NAMES.has(key) ||
    RESERVED_MCP_ENV_PREFIX_RE.test(key) ||
    RESERVED_MCP_ENV_SUFFIX_RE.test(key)
  );
}

export function operatorApprovedMcpEnvAllowlist(
  raw: string | undefined = process.env.MAISTER_MCP_PROBE_ALLOWED_ENV,
): ReadonlySet<string> {
  if (!raw) return new Set();

  return new Set(
    raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && !isReservedMcpEnvName(entry)),
  );
}

function protectedMcpEnvError(message: string, field: string): SupervisorError {
  return new SupervisorError("PRECONDITION", message, {
    details: { reason: "isolation_unavailable", field },
  });
}

export function validateProtectedMcpEnv(
  map: McpValueMap | undefined,
  allowedEnvNames: ReadonlySet<string> = operatorApprovedMcpEnvAllowlist(),
): void {
  if (!map) return;

  for (const [name, value] of Object.entries(map)) {
    if (isReservedMcpEnvName(name)) {
      throw protectedMcpEnvError(
        "Protected MCP environment variable name is reserved or invalid",
        name,
      );
    }
    if (
      typeof value !== "string" ||
      value.includes("\0") ||
      value.startsWith("()")
    ) {
      throw protectedMcpEnvError(
        "Protected MCP environment variable value is invalid",
        name,
      );
    }
    if (value.startsWith(ENV_REF_PREFIX)) {
      const refName = value.slice(ENV_REF_PREFIX.length);

      if (isReservedMcpEnvName(refName) || !allowedEnvNames.has(refName)) {
        throw protectedMcpEnvError(
          "Protected MCP environment reference is not operator-approved",
          name,
        );
      }
    }
  }
}

export function resolveProtectedMcpEnv(
  map: McpValueMap | undefined,
  allowedEnvNames: ReadonlySet<string> = operatorApprovedMcpEnvAllowlist(),
): Record<string, string> {
  validateProtectedMcpEnv(map, allowedEnvNames);

  return resolveMcpMap(map);
}

export function resolveMcpValue(value: string): string {
  if (!value.startsWith(ENV_REF_PREFIX)) return value;

  return process.env[value.slice(ENV_REF_PREFIX.length)] ?? "";
}

export function resolveMcpMap(
  map: McpValueMap | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [name, value] of Object.entries(map ?? {})) {
    out[name] = resolveMcpValue(value);
  }

  return out;
}

// stdio: the ACP `EnvVariable[]` shape, in map order.
export function resolveMcpEnvVariables(
  map: McpValueMap | undefined,
): acp.EnvVariable[] {
  return Object.entries(map ?? {}).map(([name, value]) => ({
    name,
    value: resolveMcpValue(value),
  }));
}

function composedAuthorization(bearerTokenEnv: string): string {
  return `Bearer ${resolveMcpValue(bearerTokenEnv)}`;
}

// The MCP authorization spec fixes the header name and the scheme, so
// `bearerTokenEnv` is composed here rather than typed by an operator. It is
// appended LAST; the schema already refuses it beside a declared
// `Authorization` row, and dropping any such row here is defence in depth
// against emitting two conflicting values.
function withoutAuthorization(
  map: McpValueMap | undefined,
): [string, string][] {
  return Object.entries(map ?? {}).filter(
    ([name]) => name.toLowerCase() !== "authorization",
  );
}

// sse/http over ACP: `HttpHeader[]`.
export function resolveMcpHeaders(
  headers: McpValueMap | undefined,
  bearerTokenEnv: string | undefined,
): acp.HttpHeader[] {
  const declared = bearerTokenEnv
    ? withoutAuthorization(headers)
    : Object.entries(headers ?? {});
  const out: acp.HttpHeader[] = declared.map(([name, value]) => ({
    name,
    value: resolveMcpValue(value),
  }));

  if (bearerTokenEnv) {
    out.push({
      name: "Authorization",
      value: composedAuthorization(bearerTokenEnv),
    });
  }

  return out;
}

// sse/http over the MCP SDK probe transports: a plain `Record`.
export function resolveMcpHeaderRecord(
  headers: McpValueMap | undefined,
  bearerTokenEnv: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [name, value] of bearerTokenEnv
    ? withoutAuthorization(headers)
    : Object.entries(headers ?? {})) {
    out[name] = resolveMcpValue(value);
  }

  if (bearerTokenEnv) {
    out.Authorization = composedAuthorization(bearerTokenEnv);
  }

  return out;
}
