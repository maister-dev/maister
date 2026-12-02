# Visual file review

**Status:** Designed. Release gates and primary evidence are tracked in [R3 traceability](r3-files-media-traceability.md).

## Purpose

Reviewers open an authorized representation of an exact file generation in Run, Inbox, Changes, Artifacts or Product. Feedback and Flow evidence have separate native write paths.

## Domain entities

- **Representation** records media type, size, digest and its original publication.
- **Feedback target** extends the owning [review thread](../db/hitl-domain.md) or Product feedback.
- **Visual evidence role** associates the immutable output with the [artifact catalog](../db/artifacts-domain.md).

## State machine

The viewer opens metadata, then fetches the chosen bytes. A failed or withdrawn representation loses access to its bytes. An authorized reader may still download the original of an unsupported type. Pinned feedback remains on its original revision.

## Process flows

Resolve both destination owner and source before rendering a label, count or preview. Decode a bounded representation and open it on demand. Submit feedback to its native owner with the selected representation digest and oriented coordinates. Record evidence roles separately from validation and the Flow verdict.

The passive representation route authorizes the source, loads the original
through the integrity-checked runtime object reader and rechecks authorization
before returning decoded bytes. PNG and JPEG render from an oriented,
metadata-free rendition. The response carries the digest of that rendition.
JSON and text are bounded UTF-8. Standalone HTML uses the Product sanitizer
under a sandboxed content policy. The existing artifact download serves the
original bytes and their original digest, with the existing 200 and 206 policy.

## Expectations

- **MRV-01:** Preview authorizes and validates a passive representation before exposing bytes. Invalid raster data or excessive dimensions fail explicitly. Original 200/206 downloads retain the existing safe headers.
- **MRV-02:** Selecting a field/file opens its specific representation on demand. Paste/drop/picker lead to the same scoped draft; returning focus or changing the view preserves unsent input.
- **MRV-03:** JSON/CSV/PDF viewers enforce parse, row/page and decoded resource bounds. Malformed, partial and opaque cases produce the declared state or authorized download.
- **MRV-04:** The gallery admits only authorized immutable revisions; side-by-side comparison keeps the chosen baseline/actual pair and their orientation while navigating.
- **MRV-05:** Native feedback pins a validated element, oriented-image region or time interval to one revision. Retrying converges on one feedback receipt. Reopening a successor leaves the original target intact.
- **MRV-06:** An explicitly produced visual role can supply its declared Flow evidence. Uploading an answer or opening a playable clip cannot change artifact validity or a failed verdict.
- **MRV-07:** Requested successful and failed Playwright runs publish finalized named clips. An incomplete output cannot publish; the verdict retains its separate receipt.
- **MRV-08:** A supported bounded clip opens and seeks locally. The UI indicates an unsupported codec and provides original download. Advertise audio/poster/timecode controls only for qualified profiles.
- **MRV-09:** Large media can be admitted and sealed under its own cap. Each delivered browser range verifies its chunks and scales I/O with bytes requested, including open-ended and suffix seeks.

## Edge cases

- **EDGE-MRV-01:** On corruption or cancellation a reader releases its bounded slots and emits no bytes from an unverified chunk. An invalid range yields 416.

## Linked artifacts

[Workbench](../screens/runs/workbench.md) · [Product workspace](product-workspace.md) · [Review comments](review-comments.md) · [Artifacts](artifacts.md) · [Traceability](r3-files-media-traceability.md) · [ADR-233](../decisions/adr-233.md)

### First release viewer and upload limits

Use the effective bound at the owning layer. A deployment may lower a limit.
A decoder also has its own process memory and cancellation bounds.

| Input or resource | Pilot maximum | Boundary outcome |
| --- | --- | --- |
| Answer field file | 8 MiB and one current stage per responder/field | `413 too_large` above the cap, including a stream without Content-Length. |
| Combined files on one answer | 32 MiB | Reject the complete answer before any claim. |
| Live staging reservations | 32 MiB per principal and 256 MiB per project | Reject new reservations at quota. Release exactly once after claim, abandonment or expiry. |
| Draft hold | 24 hours from reservation | `410 stage_expired` for the authorized responder after expiry. |
| PNG or JPEG | 8 MiB encoded, 4,096 pixels on either axis, 12,000,000 decoded pixels | `422 invalid_media` on malformed content, unsupported dimensions or profile. |
| Text or JSON view | 256 KiB displayed, bounded UTF-8 decoding | Mark truncation and allow authorized download. A complete JSON input must parse within 64 levels. |
| Standalone HTML | Existing 64 KiB strict Product profile | Offer an authorized download when it exceeds the profile or fails validation. |

The collection must cover a representative PNG with alpha, an oriented JPEG,
valid JSON with a fixture-only fact, a complete standalone HTML page, and all
relevant Git change statuses. Generate boundary inputs from the cap used by
the test, including one at the limit and one over. Include invalid UTF-8, an
image with a misleading declared type, a truncated image and a corrupt seal.
Use one set of synthetic inputs in the owning HTTP, supervisor and browser
fixtures where the same input is required. Public diagnostics record the input
class, effective bound, bytes and refusal reason. Keep content and paths private.

In the browser, select a file with the labeled button using keyboard or
pointer. Drop and paste share the same native draft adapter. Screen readers
announce progress and the terminal state through the active card. Tab reaches
replace, remove, retry and download. Escape closes the viewer and returns focus
to its opener. At narrow widths the comparison can stack without reordering
the before and after images. A metadata-only list fetches no file body. The
first open starts the selected read and a later selection cancels it. Check the
same journey in English and Russian, and distinguish refusal, retryable
availability and accepted-but-undelivered state.
## Workbench file representations

Opening a visual change reads the chosen Git sides under one worktree witness.
The Workbench compares the original base path with the current path on a rename.
An added or deleted file shows the available side. The manager verifies source
access and the workspace generation before and after retrieving the file.
Workspace preview reads do not create a publication. Capturing a copy for later
review uses the separate explicit publication operation.
