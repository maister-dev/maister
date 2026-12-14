# Browser authorization for personal execution hosts

**Status:** Implemented under [ADR-244](../decisions/adr-244.md). The [release gates](../../.ai-factory/plans/feature-personal-host-browser-authorization.md#verification-lanes-and-release-gates) track installed-platform and stand qualification.

## Purpose

An eligible MAIster user connects a personal computer to a configured Web instance through explicit browser consent. The connector retains its Ed25519 identity across restarts. A project still requires an explicit offer, administrator approval of repository access, runner readiness and per-Run placement.

## Domain entities

An instance owns the personal registration policy and its revision. An authorization attempt owns the instance, connector public key, workload identity, display snapshot, presentation generation and deadline. A browser candidate binds one browser before interactive review. Review carries the authenticated account and security revision. The committed outcome references the existing host enrollment and credential. PostgreSQL owns these objects. The connector owns its private key and resumable attempt. See the [execution-host data model](../db/execution-hosts-domain.md).

## State machine

Browser consent reserves the account decision. A signed connector proof settles registration or recovers the committed receipt.

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Bound: Verified desktop handoff
    Pending --> Reviewing: Manual code and active session
    Bound --> Reviewing: Bound browser and active session
    Reviewing --> Approved: Connect computer
    Reviewing --> Rejected: Browser Cancel
    Approved --> Committed: Fresh connector proof
    Pending --> Closed: Cancel, expiry or policy change
    Bound --> Closed: Cancel, expiry or policy change
    Reviewing --> Closed: Cancel, expiry or policy change
    Approved --> Closed: Cancel, expiry or policy change
    Committed --> Committed: Exact credential recovery
```

## Process flows

On a fresh start, the connector saves the key and attempt before sending a signed request. The interactive browser can use the desktop handoff or enter the terminal code. Sign-in restores the review destination. The completion transaction rechecks authority before writing one enrollment.

```mermaid
sequenceDiagram
    actor User
    participant CLI as Installed supervisor
    participant Browser
    participant Web
    User->>CLI: Start against configured HTTPS origin
    CLI->>Web: Begin with signed workload and public key
    Web-->>CLI: Bounded attempt and confirmation code
    User->>Browser: Open or enter code and sign in
    Browser->>Web: Claim review under current session
    Web-->>Browser: Instance, account and computer details
    User->>Browser: Connect computer
    Browser->>Web: Submit explicit session-bound decision
    CLI->>Web: Sign completion with fresh challenge
    Web-->>CLI: Credential receipt
    CLI->>Web: Establish authenticated delivery lease
    Web-->>Browser: Connected and offer link
```

### Canonical proof example

This test vector uses a disposable Ed25519 key and fictional workload identifiers. Encode the array on one line as UTF-8 with no trailing newline. The two final strings are SHA-256 over the canonical JSON display and action payload.

```json
["maister-execution-host-browser-proof-v1","browserStatus","POST","/api/execution-host/v1/browser/status","00000000-0000-4000-8000-000000000002","https://example.test","00000000-0000-4000-8000-000000000003","synthetic-challenge-nonce","00000000-0000-4000-8000-000000000004","fixture-host","fixture-store","MCowBQYDK2VwAyEAEfLngHVHG0wiA-Kr92Xm559aRukmmUgtmWKJaZRBl8c","d508596a7f26f204a772d06b49058ddffe942b090b3ba76918c327e4d4c2436b","80da7a059ce6173d6b884aa2c71b35152dd14ad064a95d06f84a116ebe677d74"]
```

The display fields are `{"label":"Test computer","platform":"darwin","arch":"arm64","protocolVersion":1}`. The status payload is `{"authorizationId":"00000000-0000-4000-8000-000000000001"}`.

The base64url signature is `QemVCpY6XIrzX8tle1l_YnGR1fB1H-Auf3nYZEthxYVgv-vQewV0k88zrVKDyYc_SZm1geahe1Q9tggFyfugAA`.

## Expectations

- **HBA-01:** Instance switch `personal_registration_enabled` defaults `false` on new and upgraded DBs; only an active global admin can toggle it via `PUT /api/admin/execution-hosts/personal-registration` with strong `ETag`/`If-Match` (`412 policy_revision_mismatch` on stale); first enable and first invitation converge on one singleton UUID and canonical HTTPS:443 `AUTH_URL`.
- **HBA-02:** `POST /browser/options` negotiates `protocolVersions` (`200` or `426 browser_auth_protocol_unsupported`, `403 personal_registration_disabled` when off); unauthenticated `POST /challenge` and `/browser/options` enforce pre-lock PG rate limits before `lockInstance(... FOR UPDATE)` and cap browser challenges at 128 (32 reserved for recovery) inside the 1,024 total budget.
- **HBA-03:** `browserAuthorizationProofBytes` (`maister-execution-host-browser-proof-v1`) signs exact action, path, instance, origin, challenge, nonce, attempt, hostKey, storeId, publicKey, `displayDigest`, and `actionPayloadDigest`; every verified refusal burns its one-use challenge inside the outer transaction while leaving legacy `enrollmentProofBytes`/`machineCredentialProofBytes` byte-identical.
- **HBA-04:** `POST /browser/begin` persists immutable attempt/snapshot (`<= 60 s` discovery window), derives 12-char unambiguous Crockford code via HKDF-SHA256 from `AUTH_SECRET` (storing only keyed lookup digest, never plaintext), replays idempotently (`200`), rotates code cleanly on signed presentation replacement under the same deadline, and supports idempotent `POST /browser/cancel`.
- **HBA-05:** `POST /api/me/host-authorization/review` and `/decision` require an active interactive `member`/`admin` session (`!isPasswordChangeEnforced`, no PAT/Authorization header), `configuredOrigin()`, `Sec-Fetch-Site: same-origin`, rotated `__Host-` cookie, bound `account_security_revision`, and single-use `decisionNonce` over `expectedDisplayDigest`; GETs never approve or claim. Review requires the page session precondition `X-Maister-Review-Session`. Reject a changed session before lookup, derive the displayed owner under lock and recheck provider revocation after waiting for authority locks on both writes.
- **HBA-06:** `POST /browser/complete` verifies the server-issued `decisionWitness`, locked owner eligibility/revision, policy revision, and maintenance fence, invokes `declareStageDHostRegistryWriter` to insert one outbound host, enrollment, and gen-1 credential, and `status`/`complete` recover that exact active receipt past expiry and after policy disable.
- **HBA-07:** Connector persists discriminated `kind: "browser"` state (`<= 4096 B`) atomically before first proof, resumes across crashes/restarts with `Retry-After` paced polling, persists `cancelRequested` on Ctrl-C, and coordinates concurrent starts via crash-released lock without duplicate prompts or browser tabs. Retry delays increase with jitter. The deadline permits only a final reconciliation of an existing attempt. Report registration after saving the receipt and connection after authenticating a fresh lease.
- **HBA-08:** Unelevated desktop parent binds exclusive `127.0.0.1` ephemeral port, checks the accepted socket against the Linux kernel TCP tuple, UID and live inode, a unique matching same-UID process on macOS, or the owning process token and interactive session on Windows, completes single-tab `sessionStorage` nonce + `POST /api/host-authorization/candidate` + signed `browserBind` round trip, tears down listener within 30 s, and packages matched signed native helpers.
- **HBA-09:** `parseConnectComputerReturnPath` + short-lived server continuation cookie restore only `/connect-computer` or `/connect-computer?flow=<token>` across local credentials, OIDC/GitHub provider login, denied provider retry, forced password change (`post-login`, `(app)/layout.tsx`, `change-password`), and session invalidation without open redirects or code leakage. An explicit validated tab destination takes precedence. Only its matching unclaimed desktop candidate cookie may survive invalidation. A claimed review cannot transfer to another session.
- **HBA-10:** `/connect-computer` renders EN/RU identity/fingerprint/code/deadline, never auto-approves or autofocuses Connect, observes safe state/lease revisions over bounded owner-scoped SSE (`GET /api/me/host-authorization/stream`), and deep-links **Offer to project** to `/settings?host=<owned-id>#personal-execution-hosts` focusing the project select with zero auto-mutation. Both decisions wait for live evidence and stop at local expiry. On reload after Connect, a URL fragment identifies the public review ID for observation only. The same interactive session and review cookie must authorize a fresh snapshot before showing an outcome.
- **HBA-11:** Browser enrollment creates zero implicit project offers, grants, source bindings, runner evidence, or workload commands; legacy `--invitation-stdin` (unread on reuse), `--invitation`, direct conversion, active/pending rotation, unpair, and post-commit active-owner lease checks remain intact.
- **HBA-12:** ADR-244, R5 domain doc, OpenAPI/AsyncAPI contracts, error taxonomy, EN/RU screens & `site-docs`, generated `erd.dbml`, `validate:contracts`, `validate:docs:all`, `ANALYTICS_GROUPS`, `COVERAGE_GROUPS`, and CI collection gates agree and pass with nonzero collected cases.

## Edge cases

- **EDGE-HBA-01:** Disabling and re-enabling policy invalidates all earlier unfinished requests (`policy_revision` mismatch); account disable/reactivate, role demotion to `viewer`, or forced password reset atomically bumps `users.account_security_revision` via DB trigger, blocking in-flight review/decision/commit.
- **EDGE-HBA-02:** Tampering with any signed proof field, replaying a burned nonce, submitting cross-origin/CSRF/PAT/GET mutations, or sending an expired/future `discoveryAt` (`> 60 s`) fails closed with exact typed refusals and no host, enrollment, credential or permission changes. Rate charges and the consumption of a verified one-use challenge persist.
- **EDGE-HBA-03:** Dropped `201` complete reply, connector crash, double-lost recovery reply, and concurrent races (duplicate complete, complete vs cancel/revoke/invitation) across independent DB connections and Web replicas converge on one host/credential or exact typed conflict without foreign receipt leakage.
- **EDGE-HBA-04:** Pre-lock anonymous floods, manual brute-force/NAT bursts, and >3 candidates per generation return generic `429` + `Retry-After` without starving channel challenges; bounded batch-100 expiry sweep skips locked rows, purges 24 h unused tombstones, and never deletes committed recovery witnesses.
- **EDGE-HBA-05:** Elevated/root/Session-0 opener launch, copied `publicLaunchRef` from another browser, spoofed loopback peer/port, tab swap, cross-origin loopback fetch, and browser-open failure fail closed and fall back cleanly to manual code entry with zero lingering socket.
- **EDGE-HBA-06:** Revoked OIDC session arriving at `/connect-computer`, wrong-account manual/bound lookup (indistinguishable `404` with zero host/owner disclosure), wrong-account switch restart, BFCache restore, and SSE disconnect/authority loss clear sensitive UI state safely.
- **EDGE-HBA-07:** An uncertain first begin refused after a policy change uses signed cancellation by attempt to recover a committed receipt or retire unused state. Ctrl-C with uncertain network cancel retains pending attempt for next-start settlement; follower start joins without duplicate prompts; `service stop` fences active wait; the current installer requires signed reader version 2 before replacing a build, and an older strict v1 connector fails closed on browser `state.json` without deleting keys; old/new Web/CLI matrix returns actionable refusals.
- **EDGE-HBA-08:** Arriving at `/settings?host=<missing-or-revoked>` clears selection and focuses the inventory heading (never substituting host #1); viewer/former-member sees zero leaked project names; post-approval owner suspension or offer/grant withdrawal blocks lease or Run claim.
- **EDGE-HBA-09:** Upgrading a populated `0503` predecessor DB (active, pending, converted, revoked, rotated rows and existing invitation SQL compatibility) through `0504` is idempotent and preserves all rows; `hardDeleteAdminUser` refuses users referenced by browser-auth or policy FKs with `admin_user_delete_referenced`.
- **EDGE-HBA-10:** Contract validator rejects any SSE frame schema exposing `code`/`nonce`/`signature`/`cookie`/`privateKey`/`hostKey`/`storeId`/`attemptId`; server/proxy/CLI logs, process argv, browser history, and Playwright failure artifacts contain zero authorization secrets. The local test checks Chromium navigation history, observed URLs, fixture proxy targets, captured child arguments and diagnostics. Verify deployed proxy and telemetry redaction separately before enabling registration.

## Linked artifacts

- [Traceability](execution-host-browser-authorization-traceability.md) and [phased implementation plan](../../.ai-factory/plans/feature-personal-host-browser-authorization.md)
- [Native onboarding](execution-host-onboarding.md), [enrollment](execution-host-enrollment.md), [channel](execution-host-channel.md) and [placement](execution-host-placement.md)
- [Machine HTTP contract](../api/execution-host-channel.openapi.yaml) and [Web HTTP contract](../api/web.openapi.yaml)
- [Decision and threat boundary](../decisions/adr-244.md)
