# Clipboard image paste traceability

All rows stay `Planned` until their named primary test passes in the owning lane. Each requirement is defined in [Clipboard image paste](clipboard-image-paste.md).

| ID | Owner | Enforcing tasks | Primary test and lane | Status |
| --- | --- | --- | --- | --- |
| CLIP-01 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T01 | UT-CLIP-01 · unit clipboard extraction, dedup, WebP normalization & bounds | Implemented |
| CLIP-02 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T02 | UT-CLIP-02 · jsdom preview strip, URL revocation, lightbox & StructuredAskUploadField items fallback | Implemented |
| CLIP-03 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T03 | UT-CLIP-03 · jsdom CapabilityComposer image paste/drop & text/chip preservation | Implemented |
| CLIP-04 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T04 | IT-CLIP-04 · Scratch Launcher/Composer paste, busy-state attach & image-only follow-up | Implemented |
| CLIP-05 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T05 | IT-CLIP-05 · Scratch attachment preview authz, CSP headers & inline thumbnails | Implemented |
| CLIP-06 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T06 | IT-CLIP-06 · Flow Studio AI Assistant launch/follow-up multipart uploads & contentBlocks | Implemented |
| CLIP-07 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T07 | IT-CLIP-07 · dialogue_attachments XOR/bounds/cascade schema & migration integrity | Implemented |
| CLIP-08 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T08 | IT-CLIP-08 · dialogue-attachments sequential validation, zero-redecode preview & host materialization | Implemented |
| CLIP-09 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T09, T10 | IT-CLIP-09 · Personal Librarian Pending/queued/retry materialization, owner-only preview & panel paste | Implemented |
| CLIP-10 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T11 | IT-CLIP-10 · Space Discussions initial/follow-up/retry materialization & drawer/page paste | Implemented |
| CLIP-11 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T12 | IT-CLIP-11 · Specialist Assignments 3-path ACP delivery, form paste & detail Input section | Implemented |
| CLIP-12 | [Clipboard image paste](clipboard-image-paste.md#expectations) | T13, T14, T15 | IT-CLIP-12, E2E-CLIP-12 · Gate Chat live/idle/recovery, EN/RU CLIENT_NAMESPACES & Playwright E2E paste | Implemented |
| EDGE-CLIP-01 | [Clipboard image paste](clipboard-image-paste.md#edge-cases) | T04, T06, T08 | IT-EDGE-CLIP-01 · cross-site multipart 403 CSRF, capable addressed upload consumption & unsupported-host 409 refusal | Implemented |
| EDGE-CLIP-02 | [Clipboard image paste](clipboard-image-paste.md#edge-cases) | T05, T08 | IT-EDGE-CLIP-02 · 6-image sequential decode, 4-way concurrent Scratch preview & 422 invalid_media | Implemented |
| EDGE-CLIP-03 | [Clipboard image paste](clipboard-image-paste.md#edge-cases) | T09, T11, T12 | IT-EDGE-CLIP-03 · 409 idempotency attachment-digest mismatch across Librarian, Spaces (>7d) & Specialists | Implemented |
| EDGE-CLIP-04 | [Clipboard image paste](clipboard-image-paste.md#edge-cases) | T09, T11, T12, T13 | IT-EDGE-CLIP-04 · Librarian withdraw/reset/cascade hygiene, non-owner/admin 404 & Space dual restriction 404 | Implemented |
