# Files and media in questions and Run review

**Status:** Proposed for [R3](../../.ai-factory/ROADMAP.md). Baseline reviewed at `df84ba13c`.

## First release

A designer opens a question in Inbox, sees the proposed checkout screen next to the decision and replies with a corrected screenshot. The originating agent can read that attachment. A reviewer can open the same proposed screen in Changes or Artifacts without downloading it or locating the supervisor.

| Order | What the user gets | Relative effort and reason |
| --- | --- | --- |
| 1. Show the evidence | A field in a project Run question can point to a worktree file, hunk, task or Brain revision and show a screenshot or static HTML revision. Workbench opens eligible PNG, JPEG and standalone HTML from Changes and Artifacts. | Small for field placement and existing Product HTML. Medium for reading exact workspace files on the selected host, capturing binary content and serving a verified image. |
| 2. Reply with a file | The agent can request an optional screenshot, design file or sample JSON. Start with one file per upload field and browser replies in project Scratch. A choice and an optional upload can occupy the same form. | Medium. Scratch has upload and agent transport. Binding the file to the winning answer and recovering delivery are the new work. Extend to Flow questions once their native continuation can consume a file. |
| 3. Review a recording | A named Playwright clip opens alongside the other evidence. Start with a short, browser-playable WebM or MP4 and native playback controls. | Small for a bounded whole clip once publication works. Network seeking and large recordings need a more efficient byte reader. |
| 4. Try the running app | Open a temporary application in a browser pane or new tab. Keep a screenshot or recording with the decision. | Large. An authenticated gateway and a supervised process have their own lifecycle. |

Ship steps 1 and 2 on the existing filesystem backend. The Workbench viewer is useful independently of a question, for example when reviewing a changed logo or a standalone HTML report.

## Existing building blocks

- Structured Ask v1 has form-level `contextRefs` for a changed `file`, a new-side `hunk`, a project-scoped task key and an exact Brain revision. A file reference opens its patch. The request pins the workspace and a witness of the Git state. A later edit can make the reference stale. [Structured Ask](../system-analytics/structured-ask.md) · [Reference resolver](../../web/lib/services/structured-ask-references.ts)
- Scratch uploads become sealed, host-owned objects. At prompt delivery the selected supervisor resolves an opaque ID to a file resource for the bound Run, assignment and epoch. The Structured Ask answer path currently queues JSON text. [Scratch attachments](../../web/lib/scratch-runs/attachments.ts) · [Answer queue](../../web/lib/scratch-runs/structured-question.ts) · [Supervisor resolver](../../supervisor/src/prompt-runtime-objects.ts)
- Product already publishes immutable revisions with a digest and renders complete static HTML up to 64 KiB in isolation. Workbench shows a placeholder for binary changes and a bounded text/JSON/diff viewer for artifacts. The personal REST/MCP evidence surface checks its own grants and advertises text representations. [Product revisions](../decisions/adr-227.md) · [Static HTML](../../web/lib/product-workspace/static-preview.ts) · [Changes](../../web/components/workbench/code-view.tsx) · [Artifact viewer](../../web/components/workbench/artifact-result-preview.tsx) · [External evidence](../../web/lib/runs/external-artifacts.ts)
- The supervisor already has a private runtime object directory. Web catalogs identity and availability in Postgres. Today the limit is 25 MiB per native object and 8 MiB per verified response. A ranged read checks the full sealed file on the host. [Registry](../../supervisor/src/runtime-objects.ts) · [Response bounds](../../runtime/object-integrity.ts) · [Host verification](../../supervisor/src/runtime-object-files.ts)

## Question and answer contract

Keep v1 readable and writable. Introduce a strict v2 for capable producers, clients and native owners. Keep form-level `contextRefs` for shared context. Each field can also have `contextRefs` using the existing resolvers. Add `{kind:"workspace_file",path:"docs/style-guide.md"}` to open the file itself, including an unchanged tracked file. Resolve it against the question's pinned workspace and source witness, with the same repository and excluded-path checks. Existing `file` links continue to open a change patch.

The field's `attachments` show material the author wants the respondent to inspect. The server derives the viewer from the sealed content. A `file` or `image` field requests input from the respondent. Both allow omission when `required: false`. An image field accepts supported raster formats. A generic file can be delivered even if its only viewing action is Download. Cap each pilot upload at 8 MiB so it can be retrieved in one verified read. Keep the 64 KiB limit for rendering complete HTML.

This proposed declaration lets the agent show its design and ask for both a decision and an optional correction.

```yaml
kind: structured_ask
version: 2
sections:
  - title: Checkout
    questions:
      - id: approve
        type: boolean
        label: Can we ship this layout?
        required: true
        contextRefs:
          - {kind: task, key: SHOP-42}
          - {kind: hunk, path: src/checkout.tsx, startLine: 41, endLine: 56}
        attachments:
          - {kind: run_attachment, attachmentId: att_checkout_png}
      - id: correction
        type: image
        label: Attach a corrected layout if useful
        required: false
```

A possible answer is `{"answers":{"approve":false,"correction":{"attachmentId":"att_reply_png"}}}`. A Run attachment ID names one immutable publication. It can address a file, image or recording. A second author-side selector, `{kind:"product_artifact_revision",revisionId:"…"}`, reuses the existing Product publication receipt. Keep bytes, host paths, object-store keys and signed URLs out of questions, answers, SSE and Flow variables.

Bound the total number of references and attachments across the declaration and retain the native JSON envelope ceilings. Version the shared validator and REST/MCP schemas. Gate package declarations by engine version, and advertise read, upload and delivery support per owner and transport. When a client cannot represent a question, link to the supported UI or refuse before acceptance. Expand to external personal tokens, Space and Librarian under their own source checks and delivery tests.

## Ownership and storage

The native question owns the answer, an artifact owns its evidence role, and a Product revision keeps its publication history. Web resolves each attachment against its owner and source. The diagram shows where the same logical publication can store its bytes.

```mermaid
flowchart LR
    Reader["Question, Changes or Artifacts"] --> Web["Web authorization and viewer"]
    Web --> DB[("Postgres owners, references and seals")]
    Web --> Host["Selected supervisor"]
    Host --> FS[("Private runtime object directory")]
    Host -. "Publish verified generation" .-> Bucket[("Private S3-compatible store")]
    Web -. "Read published generation" .-> Bucket
    Host --> Agent["Assigned agent"]
```

**Postgres.** Add a Run attachment association only where an existing revision cannot express the source. Pin the opaque object ID, generation, size and SHA-256. Record the producer Run/attempt or turn, workspace witness and side for a capture, and request/field/responder for an answer upload. Store the display name and verified media type. A question can reference a published artifact. Answering with a file satisfies a Flow evidence gate only if an authorized evidence producer separately records the required artifact.

**Filesystem profile, first.** Use the selected supervisor's existing private object directory on a persistent volume outside the worktree. The supervisor owns reserve, temporary write, verification, seal and delete. Web always uses the addressed host API. Web and remote hosts need no shared mount. Check the Git witness when capturing. Later reads authorize the retained capture against its recorded Run/project and source grants, independently of worktree cleanup. If the host is offline, Web can display authorized metadata and offer to retry the byte read.

**S3-compatible profile, target.** Configure a named profile for new media publications with endpoint, region, bucket, prefix and service credential references. Persist the chosen profile and immutable storage generation per publication. The assigned supervisor seals the source and writes a private, write-once object. Web can read it after verifying a receipt that binds storage identity, size and SHA-256. Until then the shared publication stays pending. After verification Web can serve it while the producer is offline, subject to current authorization. An authorized receiving supervisor can materialize and verify a private local copy for its assigned agent.

Use scoped writer, reader and cleanup roles. Keep browser reads behind Web where access must remain revocable. A presigned URL is reusable until expiry, so direct transfers would need an explicit access window and unique write destinations. Verify the chosen provider's integrity, immutable creation and range semantics. Changing the profile selects storage for future publications. Moving an existing generation requires copy, verification, catalog switch and only then release of the old copy. [S3 presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) · [S3 integrity checks](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity.html)

## Three paths through the first release

1. **Capture and publish.** A producer explicitly publishes a named output from its attempt and receives a stable reference. For Changes, read the chosen before/after blob on demand under the workspace's existing authority, generation and source witness. Confine the read to a regular file in the selected source. An addition has an after-image, a deletion has a before-image, and a rename retains both paths. Show the available sides together for a modified image. Attaching a change seals the selected bytes before publishing the question. After another edit the navigational diff can be stale while the retained screenshot still opens. [Workspace change reader](../../runtime/workspace-change-preview.ts)
2. **Accept and deliver an upload.** The native owner stages one upload against the pending request, field and responder, applying byte/count quotas and image decode limits. An upload retry reuses its intent. Submit the ID once the catalog confirms availability. The existing first-answer transaction verifies scope and source access, claims the exact generation under the retention lock and records the native delivery intent. A competing reply cannot claim that upload. Only its responder can restore a staged draft. Abandoned uploads expire after a grace period. The Scratch continuation sends the accepted answer and file resource with the same intent on replay. Verify the recipient assignment, epoch and source access at dispatch. Reallocation requires an authorized, verified transfer. Keep accepted, awaiting delivery and delivered visible through the native owner. Qualify image understanding on a real adapter before promising it. [Structured Ask lifecycle](../system-analytics/structured-ask.md)
3. **Open a representation.** Use the same viewer for question context, accepted answers, Changes and Artifacts. Fetch bytes on explicit open. Check both owner and original source before exposing names, counts, thumbnails or bytes, and recheck on subsequent reads. Retain the existing raw download policy. Serve a bounded, decoded/validated PNG or JPEG representation, escaped text for supported JSON/text, and the existing sanitizer and isolated iframe for standalone HTML. Scripted or multi-file reports require a separate profile. Give authorized users distinct feedback for offline, expired, corrupt and unsupported content. Apply quotas and reference holds under the existing retention lock. [Content delivery and retention](../system-analytics/execution-runtime-objects.md)

## Recordings and live applications

Publish a named Playwright video after the browser context closes. Enable recording for the run whose successful behavior the reviewer needs to see. Failure-only retention discards successful recordings. The first player can fetch a complete supported clip within 8 MiB on demand and seek locally. Larger media needs browser-compatible range requests and efficient verification of each delivered range. Measure first-frame latency, bytes read per seek and concurrent playback before lifting the cap. [Playwright recording lifecycle](https://playwright.dev/docs/videos)

A running app gets an expiring preview session bound to project, Run, host assignment, process or container, and a declared port. Supervisor owns startup, readiness, expiry and teardown. Give each preview session its own browser origin. Keep control-plane cookies host-only. The gateway authenticates the reviewer for that session and forwards HTTP and, when required, WebSocket traffic only to the registered service, stripping gateway credentials. Scope network access to the environment. Show readiness, Open, Stop and expiry. Close the route and active connections on expiry, revocation, host loss or Run termination. Reconcile orphan processes on recovery. Users can still open retained screenshots after the app stops.

## Acceptance before enabling each capability

| Capability | Observable result |
| --- | --- |
| Question and Workbench | From a question, open an unchanged style guide and a changed component's hunk. On an addressed supervisor attach a changed PNG to one field. Inbox and the Run show it there. After worktree cleanup an authorized history reader still sees the sealed bytes under the recorded source's current access policy. Another project or a revoked reader receives no name, thumbnail or bytes. Existing v1 questions still round-trip. |
| Human reply | Answer without the optional file. In a separate question, reload a draft, attach a known sample, race two replies and retry after a lost response. One answer wins. After resume, the assigned agent reads the expected JSON value or identifies a detail of the image on a qualified runner. Verify that abandoned uploads expire and accepted ones survive cleanup. |
| HTML and playback | Open standalone HTML without user scripts or external requests. Refuse an invalid image. Play and seek a real Playwright clip in a supported browser. Offer Download for an unsupported codec. Check keyboard access, a narrow viewport and EN/RU. |
| Shared store | Publish on supervisor A and stop A. An authorized Web reader retrieves the same bytes. An authorized transfer to B verifies the digest. A partial upload or different bytes on retry cannot publish or replace that generation. |
| Live app | Open a ready app as an authorized reviewer. Exercise denial from another project, expiry with the tab open, host loss and cleanup on restart. The captured evidence retains its source policy. |
