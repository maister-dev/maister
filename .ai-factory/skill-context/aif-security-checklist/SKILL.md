# Project rules for aif-security-checklist

> Maintained by `aif-evolve`. Last updated: 2026-12-02.
> Based on the existing project rules and the 223 patches after the September evolution. Source IDs below are filenames in `.ai-factory/patches/`.

## Rules

### Match authority to the actual operation

- Identify the authenticated principal, server-owned resource and scope of the read or write. Form fields, hidden inputs, URL slugs and opaque IDs locate resources. Recheck row ownership in the mutation predicate. Use the active-session or role guard required by the route. Global package trust uses `authorizePackageTrust`, which checks admin authority before project lookup.
- For reads, classify everything the recipient receives, including RSC props, counts, cursor membership, labels, diagnostics and attachments. Apply source restrictions before pagination and aggregation. Test an authorized read alongside concealed foreign data through the real route. For vault-dependent knowledge, check exact `agent_memory:read` scope, wildcard behavior and parity between REST and packaged MCP.
- Bind machine credentials to their intended principal and live subject. Use cryptographically generated secrets. Inspect inherited toolsets for privileged operations and test both permitted and omitted tools at discovery and dispatch. Retain the originally admitted credential across same-session create replay, issue a distinct one for a new session, and revoke at terminal teardown. Check current authority again on use.

**Sources**: `2026-06-21-11.58.md`, `2026-07-27-21.50.md`, `2026-11-09-10.30.md`, `2026-11-22-17.21.md`, `2026-11-22-23.21.md`, `2026-11-26-15.30.md`.

### Preserve restrictions through disclosure and replay

- Trace the authorized source revision through capture, prompt, derived output and final recipient, including a replacement or resumed Run. Capture the exact sources actually disclosed and inherit their restrictions. Recheck access after staging, before first prompt, on later pages and before governed bytes or SSE frames leave the server. Exercise mid-stream enrollment, account deactivation and revocation between chunks. Use the shared classification in `web/lib/brain/knowledge-run-disclosure.ts`.
- Before action or replay, bind the current actor, destination, digest and original decision to the durable receipt. Reject a changed request under an existing key. Compare the whole proposed effect with the approved preview and recheck the destination's current audience. Claim before a destructive external effect and fence later settlement against the original assignment, attempt and intent. Preserve read restrictions when a reviewer can still read a record but has lost the grant to decide.
- Check lock ordering across issuers, readers and revokers. Exercise the actual services with independent PostgreSQL connections and a barrier between lookup and mutation. Keep the outward DTO and public error details to a per-kind allowlist. Content, source labels, raw commands, arguments and addresses can themselves disclose restricted information.

**Sources**: `2026-07-25-12.09.md`, `2026-11-09-09.10.md`, `2026-11-20-14.34.md`, `2026-11-22-14.54.md`, `2026-11-25-19.30.md`, `2026-11-30-12.58.md`.

### Check physical file and process boundaries

- Trace external path segments, manifest IDs, Git refs, positional arguments and working directories to their real sinks. Reuse the project's segment, ref and Git transport validators at every input and default. Keep display labels separate. Check both separators before normalization, absolute paths, dot segments, unsupported transports and option-like positional values. Confirm the refusal comes from the intended check. Rate findings against the actual reachable sink and its authority.
- For package import, export and restore, verify physical confinement of an existing target or the nearest existing ancestor of a new target. Check symlinks, file/directory collisions, invalid UTF-8 and reserved path segments according to the owning format. Treat checkout manifests as untrusted, validate their relative paths and ownership markers, and skip internal directories before traversal. Recheck assumptions when code starts reading a working tree as well as an installed package.
- For installed skills, use the exact path given to the agent and inspect its companions with the assigned filesystem connector. Include an escaping link, a repository-local name collision and a redirected home in the fixture. For automated dependency promotion, validate old and new version specifiers and require an eligible manifest change alongside the lockfile.

**Sources**: `2026-06-08-12.15.md`, `2026-06-29-01.03.md`, `2026-07-02-17.03.md`, `2026-07-12-11.12.md`, `2026-11-21-20.43.md`.

### Check outbound requests, resource bounds and prompt data

- For a configurable destination, determine who can set it and who can later read the response. Follow `web/lib/webhooks/destination.ts` through literal checks at write time, validation of every DNS address at send time and connection pinning. Cover mapped IPv6 and the explicit operator host allowlist. Check treatment of URL credentials in storage and errors.
- Validate declared file counts and sizes before reading bytes. Bound actual bytes during decompression or streaming, and cap inputs to paid model and embedding calls before dispatch. Check invalid, missing, nonfinite, minimum and maximum wire values separately for gates that authorize effects.
- For durable agent-authored memory, use the shared escaped delimiters and keep the prompt, snapshot and digest tied to the same bytes. Validate typed defaults and revisions at every writer. Bound distillation output and verify the scoped ambient snapshot identity. Use `BRAIN_POLICY` for retrieval thresholds and exercise a fresh eligible item and a below-floor item. Retrieval confidence conveys ranking. Confirmation requires its own basis and authority.

**Sources**: `2026-06-04-17.50.md`, `2026-06-11-11.54.md`, `2026-07-02-17.52.md`, `2026-07-27-21.50.md`, `2026-11-15-14.30.md`.
