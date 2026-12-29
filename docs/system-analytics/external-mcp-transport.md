# External MCP transport

**Status:** Implemented. C1 in the [external operations contract](external-operations.md).

## Purpose

Expose a predictable tool catalog and carry each authenticated operation across the packaged HTTP and stdio boundaries.

## Domain entities

A transport owns one request or stdio process. A profile selects dispatchable tools. Web owns [token and operation records](../db/integrations-domain.md).

HTTP and stdio publish `tools/list` in [catalog registration order](../../mcp/src/specs/index.ts).
Filtering by profile and grants preserves the relative order of the remaining tools.

## State machine

The state diagram below tracks a single stateless MCP HTTP request or stdio invocation from arrival to completion or refusal.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Authenticated
    Authenticated --> Dispatched
    Dispatched --> Closed
    Idle --> Refused
    Closed --> [*]
    Refused --> [*]
```

## Process flows

The request flow below shows authentication, profile allowlist filtering, upstream Web authorization, and bounded result emission.

```mermaid
flowchart LR
    A["Receive request"] --> B["Check bearer or stdio identity"] --> C["Select allowed tool"] --> D["Authorize in Web"] --> E["Emit bounded result"]
```

A disconnect cancels downstream I/O. After a possible write, reconcile its original identity. Session IDs and process credentials never cross HTTP requests.

### Task and activity reads by profile

HTTP and stdio use the selected [toolset](../../mcp/src/toolsets.ts) for both
`tools/list` and direct calls. The facade rejects unsupported arguments in
the Run and Librarian profiles before contacting Web.

| MCP profile | `task_list` | `activity_feed` |
| --- | --- | --- |
| `project-run`, `product-flow` | Only `slug`, all task statuses | Unavailable |
| `librarian` | Only `slug`, all task statuses | Optional `projectId`, `kind` and `limit` |
| `company` on local and remote hosts | Unavailable | Unavailable |
| `installation` with `tasks:read` | Compact summaries by `slug` with optional `cursor` and `limit` (1–50) | Unavailable |
| `personal-assistant` | `slug` with optional snapshot pagination | Global personal token only, with optional snapshot pagination |
| `project-integration` | `slug` with optional snapshot pagination | Unavailable |

Web checks the credential on every call, including calls through the legacy
catalog. [Snapshot recovery](external-signals-and-subscriptions.md#snapshot-recovery)
requires a public credential.

## Error codes and reasons

| HTTP / Transport | Code | `details.reason` | When |
| --- | --- | --- | --- |
| 401 (HTTP) | — (bodyless, `WWW-Authenticate: Bearer`) | — | Missing or duplicate `Authorization: Bearer` header before SDK dispatch. |
| 401 (REST proxy) | `UNAUTHENTICATED` | — | Invalid, expired, or revoked bearer credential rejected by `/api/v1/ext`. |
| 403 (HTTP) | `UNAUTHORIZED` | — | Disallowed or malformed `Host`/`Origin` header refused by `/mcp` DNS-rebinding guard (`Forbidden host or origin`). |
| 403 (REST proxy) | `UNAUTHORIZED` | `public_credential_required` | Runtime or unauthorized credential rejected by Web `/api/v1/ext`. |
| 200 (MCP JSON-RPC) | `isError: true` | — | Unknown or profile-disallowed tool name (`Tool <name> not found`) rejected before REST dispatch. |
| 405 (HTTP) | — | — | Unsupported HTTP method (`GET` / `DELETE`) on stateless `/mcp`. |
| 422 (MCP tool) | `CONFIG` | `task_launch_arguments_invalid`, `delegation_launch_arguments_invalid`, `knowledge_tool_input_invalid` | Invalid tool arguments, invalid `operationKey`, or rejected path segment traversal before upstream REST dispatch. |
| `status: 0` / `503` | `NETWORK` / `UPSTREAM` / `EXECUTOR_UNAVAILABLE` | `request_interrupted`, `invalid_upstream_response`, `external_write_paused` | Transport interrupted (`NETWORK`), truncated/invalid upstream response (`UPSTREAM`), or write family drained (`503 EXECUTOR_UNAVAILABLE`); reconcile write receipts before retrying. |

## Expectations

- **EXTM-01:** Each HTTP POST accepts a single bearer and completes the stateless SDK lifecycle without a session identifier.
- **EXTM-02:** Every stdio output line parses as JSON-RPC under production and development logging.
- **EXTM-03:** Both transports preserve authorized status, allowed reason, delivery outcome and bodyless 204 success.
- **EXTM-04:** Each active method, path and variant has an enforced profile binding or an explicit exclusion.

## Edge cases

- **EDGE-EXTM-01:** Missing or duplicate credentials yield 401 before dispatch. Disconnects release pending I/O without affecting another caller.
- **EDGE-EXTM-02:** Reject unknown profiles before startup and hidden direct calls before sending a request.
- **EDGE-EXTM-03:** A truncated mandatory receipt leaves a write outcome unknown. Do not surface upstream diagnostics.
- **EDGE-EXTM-04:** A revoked or runtime-bound credential cannot acquire public access by calling the packaged service directly.

## Linked artifacts

- [Primary tests and delivery tasks](external-api-mcp-traceability.md)
- [HTTP contract](../api/external/operations.openapi.yaml)
- [Native owner](../../mcp/src/main.ts)
- [Tool catalog & specs](../../mcp/src/specs/index.ts)
- [Domain routing & dispatch policy](../../mcp/src/routing/index.ts)
- [Related contract](../decisions/adr-247.md)
