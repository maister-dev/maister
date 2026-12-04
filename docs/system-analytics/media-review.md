# Visual file review

**Status:** Implemented for the qualified profiles in [R3 traceability](r3-files-media-traceability.md).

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

### Recording publication and range reads

For the first recording profile a Flow's named output declares the
`recording` evidence role. A Playwright producer awaits browser-context
closure, copies the resulting complete recording to the declared path and
publishes it while its current attempt still has producer authority. The same
finalization runs when the demonstration fails. The producer preserves the
failure verdict and treats missing or partial recording data as a publication
failure independent of that verdict.

The pilot accepts complete WebM VP8/VP9 and MP4 AVC recordings up to 8 MiB.
Validate the closed container and matching track metadata before making the
video representation available. Browser decoding and codec support remain
local to the viewer. The authorized route serves the original video as a
distinct inline representation with a strong validator, correct byte
intervals, no caching and no content before opening the card. Unknown
codecs use the original forced download.

Large WebM uses an immutable manifest with an ordered list of sealed named
outputs and the SHA-256 of the complete recording. Ingestion verifies each
4 MiB member, stream-hashes the whole recording and validates the container
structure across members. It checks element and block boundaries and verifies
that terminal cues refer to actual clusters. Encoded frame payloads remain
opaque. After verification, ingestion commits the manifest in one transaction.
Each single-range response
verifies only its touched members and emits verified bytes under backpressure.
Storage migration preserves the logical member identity and uses the
current verified provider version. The manager verifies the first requested
member before returning success. A later lost member fails the stream at the
first unverified slice. Web admits three recording responses and returns
`503` with `Retry-After` if a fourth arrives or the first member cannot reserve
verification capacity. Each chunk waits up to 35 seconds for one of two shared
verification slots before opening its backend request. A verified ordinary
download releases its verification slot while it holds its separate delivery
spool. Cancellation interrupts the wait or pending read and releases the
transfer slot.

The local profile qualified a 153,225,818-byte VP9 recording on addressed
filesystem and versioned S3-compatible storage. Five fresh browser visits
on each backend measured first playback at p50/p95 of 277/302 ms and
293/311 ms, respectively. Fifteen in-session seeks measured 670/1,713 ms
and 754/2,508 ms. On each backend, an 11-byte seek crossing a chunk boundary
read 8 MiB, and two concurrent 64 KiB seeks read 8 MiB total. Three stalled
readers transferred one chunk each before cancellation, including when the
first two S3 reads were held for 1.25 seconds. The follow-up measured sampled
peak Web buffer growth of 40 MiB on filesystem and 72 MiB on S3 against a
96 MiB local qualification bound. A fourth stream was refused at capacity, and a
pre-cancelled request did not claim a slot. The S3 read ran after the producing
supervisor stopped. The installed cap defaults to 25 MiB and the qualified
configurable ceiling is 147 MiB. Audio-only assets, posters and timecode
annotations remain optional viewer increments.

## Expectations

- **MRV-01:** Preview authorizes and validates a passive representation before exposing bytes. Invalid raster data or excessive dimensions fail explicitly. Original 200/206 downloads retain the existing safe headers.
- **MRV-02:** Selecting a field/file opens its specific representation on demand. Paste/drop/picker lead to the same scoped draft; returning focus or changing the view preserves unsent input.
- **MRV-03:** JSON/CSV/PDF viewers enforce parse, row/page and decoded resource bounds. Malformed, partial and opaque cases produce the declared state or authorized download.
- **MRV-04:** The gallery admits only authorized immutable revisions; side-by-side comparison keeps the chosen baseline/actual pair and their orientation while navigating.
- **MRV-05:** Native feedback pins a validated HTML element or oriented-image region to one revision. Retrying converges on one feedback receipt. Reopening a successor leaves the original target intact.
- **MRV-06:** An explicitly produced visual role can supply its declared Flow evidence. Uploading an answer or opening a playable clip cannot change artifact validity or a failed verdict.
- **MRV-07:** Requested successful and failed Playwright runs publish finalized named clips. An incomplete output cannot publish; the verdict retains its separate receipt.
- **MRV-08:** A supported bounded clip opens and seeks locally. The UI indicates an unsupported codec and provides original download. Advertise audio/poster/timecode controls only for qualified profiles.
- **MRV-09:** Large media can be admitted and sealed under its own cap. Each delivered browser range verifies its chunks and scales I/O with bytes requested, including open-ended and suffix seeks.

## Edge cases

- **EDGE-MRV-01:** On corruption or cancellation a reader releases its bounded slots and emits no bytes from an unverified chunk. An invalid range yields 416.

## Linked artifacts

[Workbench](../screens/runs/workbench.md) · [Product workspace](product-workspace.md) · [Review comments](review-comments.md) · [Artifacts](artifacts.md) · [Traceability](r3-files-media-traceability.md) · [ADR-237](../decisions/adr-237.md)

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
An added or deleted file shows the available side. A retained legacy Flow
checkout reads its pinned base and committed Run branch. A legacy Scratch
checkout snapshots its working tree through an isolated Git index. A selected-
supervisor workspace reads its working tree through its host. The manager
verifies source access and workspace identity before and after retrieving the
file.
Workspace preview reads do not create a publication. Capturing a copy for later
review uses the separate explicit publication operation.

## Richer review profiles

The original Download action remains available for any authorized generation.
Generic file answers and captured originals retain bounded bytes when their
type cannot produce a safe preview. An image-only question still requires a
valid raster image.
Open a representation only on selection. Data viewers keep a raw text tab and
render values as text. Searching or sorting applies to the bounded representation
in the current browser. On selection change, abort the obsolete read and discard
its result. Present unavailable, malformed, over-limit and unsupported states.

| Profile | Bounds | Review behavior |
| --- | --- | --- |
| JSON | 256 KiB UTF-8, 64 levels and 4,096 tree entries | Expand objects and arrays with keyboard controls and search over their labeled entries. Reveal a truncated document in Raw only. |
| CSV and TSV | 256 KiB UTF-8, 1,000 records, 32 columns and 4,096 characters per cell | Parse quoted separators, escaped quotes, newlines and CRLF. Keep the first record as text in the table, support column sorting, mark malformed or over-limit table views and retain Raw and Download. |
| PDF | 8 MiB, at most 32 pages, 1,600 pixels on the longer axis and 3 MiB per raster | Render one requested page in an isolated process. Keep executable PDF content out of the app origin. Opening a later page replaces the current raster without changing the selected revision. |
| SVG, archives and opaque files | Authorized metadata and original download | A ZIP directory listing could expose names and sizes without extraction. Defer it until its bounds cover aliases, duplicate entries and malformed directories. SVG has no active rendering profile. |

An archive inventory and an SVG interpretation are separate representations of
the original bytes. The viewer never installs, opens, or extracts archive
members. Image pairs keep the immutable baseline and actual IDs while zooming or
changing viewport. Each side has its own orientation and dimensions. Image
feedback stores normalized geometry in the oriented representation with its
digest and source generation. Reviewing, annotating, and uploading all leave a
Flow gate unchanged unless the owning gate consumes its declared valid evidence.

### Flow evidence bindings

An output declaration can assign one visual role to a named file. Use
`visual_evidence: { role: screenshot }`, `recording` or `report` for individual
outputs. A baseline and actual each name the same package-defined `pair` value.
An explicit worktree capture records its side and pairs sides from the same
workspace generation, selected path and source witness. Publication pins the
role together with the source attempt and seal. The gallery pairs files within
the authorized Run. Each role is independent of the verified media type.

The evidence graph links declared media to its producing attempt. On an
addressed Flow, finalization captures the producer's completed file under the
attempt's own intent and records the sealed supervisor object as the native
artifact. Earlier review links retain their sealed versions. A finalized
output from a failed action or blocking gate remains
visible as failed evidence. The matched artifact instance supplies validity
and the owning gate supplies the verdict.
A missing or stale artifact leaves the retained media reviewable where current
grants allow it. Only the gate's declared, valid evidence can satisfy it.
