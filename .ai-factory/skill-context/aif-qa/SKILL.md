# Project rules for aif-qa

> Last updated: 2026-12-02
> Based on: the 223-patch evolution batch and the current MAIster test infrastructure.

Choose scenarios for the behavior that changed. Give the tester a starting state, an action they can take and an observable result. Name an automated proof separately when a race or process failure needs controlled timing.

### Navigation during pending work

For a filtered or paginated list, give two authorized rows distinguishable by name. Change the filter, navigate Back while the request is pending, and check the displayed rows, selection, focus, URL and next cursor after it settles. For a dialog, exercise Escape with focus inside it and repeat confirmation while the mutation is pending. Include stale or malformed continuation recovery when the reader accepts a browser cursor. [List filters and continuations](../../patches/2026-12-01-11.27.md) · [Dialog interaction](../../patches/2026-11-30-12.21.md)

For a shared HeroUI control or overlay, check the compiled page in both themes and a short viewport. Verify computed focus styling, that the intended action is reachable, and that Escape from a focused child closes the topmost surface. [Shared controls and browser checks](../../patches/2026-11-30-11.32.md)

### Replay and recovery

Identify the owner of the handoff and the durable evidence on each side of acceptance. Exercise the operator's retry after a lost response or interrupted delivery. Verify the resulting Run, assignment or external effect by identity and count. For process or database races, identify the supporting integration case that stops at the actual claim, commit or delivery boundary. [Event reconciliation](../../patches/2026-09-22-15.06.md) · [Recovery cases](../../patches/2026-11-24-14.51.md)

### Current authority

Use the actual reader or credential class. Change one grant between request and execution, or between an initial read and the next page, event or tool response. Check both the content that becomes inaccessible and an authorized sibling that remains visible. When a Flow sends content to an adapter, check what that session received. [Source disclosure](../../patches/2026-11-29-13.37.md) · [Acceptance and source revisions](../../patches/2026-11-30-12.58.md)

### Upgrade and environment evidence

Start an upgrade scenario with populated data in the predecessor schema. Verify original identities and recovery receipts after migration. A case that needs an installed package, a live provider, a specific execution host or an image should identify that prerequisite and the observation that proves it ran there. Report unavailable prerequisites with the case. [Historical migration and qualification scenarios](../../patches/2026-11-30-12.58.md) · [Test infrastructure](../../../docs/system-analytics/test-infrastructure.md)
