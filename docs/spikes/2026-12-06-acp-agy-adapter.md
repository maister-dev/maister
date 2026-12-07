# ACP Antigravity CLI (`agy`) Adapter Spike

**Date:** 2026-12-06
**Status:** Verified (live host handshake + model selection + MCP transport probes on `agy 1.5.20`)

## Summary

Antigravity CLI (`agy`) ships a first-party ACP stdio server at `agy acp`. Live probes against `agy 1.5.20` using MAIster's `@agentclientprotocol/sdk@2.0.2` client confirmed:

- `agy --version` exits `0` (`1.5.20`) without touching `~/.gemini/`.
- `agy acp` completes ACP `initialize` (`protocolVersion: 1`, `agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" }`) with MAIster's explicit no-FS client capabilities (`readTextFile: false`, `writeTextFile: false`).
- `newSession` returns ACP 1.x `configOptions` with a `category: "model"` select (`id: "model"`) AND `session/set_config_option` succeeds live (`{ configOptions }`), qualifying **`modelChannel: "set_session_model"`** (same channel as `codex` and `mimo`).
- `newSession` accepts all three MCP transports (`stdio` untagged, `http`, and `sse`).
- `agy acp` advertises `sessionCapabilities.resume: {}`, `loadSession: true`, and `promptCapabilities: { image: true, audio: false, embeddedContext: true }`. It does **not** advertise `_meta.steering.supported`.
- `agy acp --dangerously-skip-permissions` is accepted; MAIster defaults to `permissionPolicy: "default"` (`["acp"]`) and supports `"dangerously_skip_permissions"` as an explicit opt-in with deduplicated flag injection (`["acp", "--dangerously-skip-permissions"]`).

## Observed Evidence (`agy 1.5.20`)

### CLI surface

- `agy --version` → `1.5.20` (exit 0).
- `agy acp --help` flags verified: `--stdio` (default), `--dangerously-skip-permissions`, `--sandbox`, `--log-file`, `--login`, `--agent`, `--add-dir`, `--gemini-dir`, `--app-data-dir`, `--process-per-session`, `--include-default-customizations`.
- Local CLI state & auth live under `~/.gemini/antigravity-cli/`; global customizations live under `~/.gemini/config/`; workspace skills are discovered hierarchically from `<cwd>/.agents/skills/<name>/SKILL.md`.
- Running `agy acp` inside a filesystem sandbox that blocks `~/.gemini/antigravity-cli/installation_id` fails with `EPERM`, confirming that host-run supervisor execution needs normal user access to `~/.gemini/antigravity-cli`.

### Live ACP SDK (`@agentclientprotocol/sdk@2.0.2`) probe results

| Probe | Command | Observed outcome |
| --- | --- | --- |
| Initialize + `newSession` | `agy acp` | `protocolVersion: 1`, `agentInfo: Antigravity ACP Server 1.5.20`, `sessionCapabilities.resume: {}`, `loadSession: true`, `_meta.steering`: absent. Cold boot took >20 s once; warm `initialize` + `newSession` completed cleanly. |
| Model discovery & selection | `session/new` + `session/set_config_option` (`configId: "model"`) | `configOptions` exposed `id: "model"`, `category: "model"`, `type: "select"` with 8 model options (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, orchestrators, `claude-opus-5-5`, `claude-sonnet-5-5`). `setConfigOption` succeeded (`ok: true`, returned `configOptions`). |
| MCP transports | `session/new` with `mcpServers` | `stdio` (untagged): `ok: true`; `http`: `ok: true`; `sse`: `ok: true`. |
| Permission bypass flag | `agy acp --dangerously-skip-permissions` (single & duplicate) | Both initialized (`protocolVersion: 1`). MAIster deduplicates the flag so argv stays `["acp", "--dangerously-skip-permissions"]`. |
| `--gemini-dir` relocation | `agy acp --gemini-dir <tmp>` | Failed with `Authentication required` inside restricted sandbox; succeeded (`protocolVersion: 1`, `hasSessionId: true`) on host using OS keychain auth. Because `supervisor/src/package-skill-home.ts` only injects env vars (not CLI flags) and `agy` exposes no verified env-only skill-home redirect, Stage C/D addressed `package-skill-home` stays explicitly refused with `PRECONDITION` until a verified mechanism lands. |

## Frozen V1 Contract

| Field | `agy` V1 value |
| --- | --- |
| Adapter ID / Capability agent | `agy` / `agy` |
| Provider kinds | `["agent_native"]` |
| Permission policies | `["default", "dangerously_skip_permissions"]` (native default preset uses `"default"`) |
| Binary / default args / override env | `agy` / `["acp"]` / `MAISTER_ADAPTER_BINARY_AGY` |
| Diagnostics version probe | `["--version"]` (1 s timeout) |
| Model channel | `"set_session_model"` (live-proven via `configOptions` + `setSessionConfigOption`) |
| Resume strategy | `"session_resume_pending_smoke"` (honors advertised `sessionCapabilities.resume`; refuses with `CHECKPOINT` when absent) |
| Context compaction | `false` |
| Client FS capabilities | `readTextFile: false`, `writeTextFile: false` (`fsPolicy: "none"`) |
| MCP transports | `["stdio", "sse", "http"]` |
| Capability surface | `{ skills: true, subagents: false, skillSigil: "/" }` |
| Local materialization | `{ mode: "cwd-dir", dir: ".agents" }` (`<worktree>/.agents/skills/<slug>/SKILL.md`) |
| Stage C/D `package-skill-home` | Explicit `SupervisorError("PRECONDITION", "Unsupported adapter skill discovery")` |
| Read-only & capability-enforcement smoke | `readOnlyCapable: true`, `readOnlySessionSmoke: "required"`, `capabilityEnforcementSmoke: "required"`, `readOnlyMaterializer: "none"` |

## Logging Contract

Runtime and smoke logs for `agy` MUST carry structured fields:

- `adapter: "agy"`
- `binary`, `binarySource` (`path | override | test_override`)
- `runnerId`, `permissionPolicy`
- `smoke.status`, `staleReason`
- `protocolVersion`, `sessionId` (on handshake)
- bounded redacted `stderrTail` on failures

Logs MUST NEVER contain resolved environment variable values, Google OAuth/keychain credentials, raw provider bodies, or full ACP JSON-RPC frames.

## Live `smoke:acp` Qualification Log

- **Date:** 2026-12-06
- **Host binary:** `agy 1.5.20` (`~/.local/bin/agy`, redacted host path)
- **Command:** `pnpm --filter @maister/supervisor smoke:acp --cache <scratch>/agy-smoke.json agy`
- **Cold-start observation:** Initial cold invocation hit the old 10 s `SMOKE_OPERATION_TIMEOUT_MS` during `newSession` (`status: "error"`, `reason: "agy newSession timed out"`) while the Antigravity CLI language server warmed up. (`smoke-acp-adapter.ts` now bounds `initialize`, `newSession`, `setSessionConfigOption`, and model-access prompts with `MAISTER_ACP_HANDSHAKE_TIMEOUT_MS`, defaulting to 30 s.)
- **Warm-start qualification result (exit 0):**
  - Output: `{"adapter":"agy","status":"ok","binary":"<redacted>/agy","protocolVersion":1,"acpSessionId":"<redacted-uuid>","steering":{"supported":false}}`
  - Persisted cache (v2): `adapters.agy.status = "ok"`, `protocolVersion = 1`, `steering.supported = false`.
- **Qualification scope note:** Basic ACP compatibility smoke (`initialize` + `newSession` + teardown) passed live on `agy 1.5.20`. `readOnlySession` and `capabilityEnforcement` probes remain `"pending"` until explicitly run with `--read-only-session` and `--capability-enforcement` against a signed-in host account.
