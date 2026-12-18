# External MCP transport

**Status:** Implemented. C1 in the [external operations contract](external-operations.md).

## Purpose

Expose a predictable tool catalog and carry each authenticated operation across the packaged HTTP and stdio boundaries.

## Domain entities

A transport owns one request or stdio process. A profile selects dispatchable tools. Web owns [token and operation records](../db/integrations-domain.md).

## State machine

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

```mermaid
flowchart LR
    A["Receive request"] --> B["Check bearer or stdio identity"] --> C["Select allowed tool"] --> D["Authorize in Web"] --> E["Emit bounded result"]
```

A disconnect cancels downstream I/O. After a possible write, reconcile its original identity. Session IDs and process credentials never cross HTTP requests.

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
- [Related contract](../decisions/adr-247.md)
