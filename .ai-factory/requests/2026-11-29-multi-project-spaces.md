# Multi-project Spaces in MAIster

## Request for aif-plan

```text
$aif-plan full Plan multi-project Spaces and cross-repository Initiatives on top of the implemented MAIster Product workspace. Use .ai-factory/requests/2026-11-29-multi-project-spaces.md as the functional brief and .ai-factory/references/final-product-workspace/index.html as the schematic interaction reference. Both are available in the local Git ref codex/product-space-design-reference. Inspect the target implementation, with feature/product-workspace as the completed baseline. Cover the whole journey from a question about two repositories through Librarian refinement, project-local tasks, coordinated delivery and acceptance of one demonstrated outcome. Produce a phased implementation plan in English, with traceable acceptance evidence, and stop for review.
```

## Starting point

The owner opens the familiar work page for `maister`. One level up, **MAIster Platform** gives them a place to ask about both `maister` and `maister-plugins`, agree what should change, follow each team's contribution and decide once whether the combined result meets the agreement. A single Librarian can take the question all the way through preparing the backlog entry, breaking it into project tasks and proposing their dependencies.

Use the [final clickable Gemini schematic](../references/final-product-workspace/index.html#product/project/maister). Open **В пространство**, start a space conversation, refine the proposal in that conversation and follow it into review. The schematic settles navigation, information hierarchy and the decisions available at each step. Production copy, exact layout, route names and component choices follow MAIster. Browser storage, rule-based replies, sample versions, simulated team actions and release buttons in the demo are fixtures. Production readiness requires evidence from the systems that own the work.

**Baseline assumption.** The Product/Engineering switch, account preference, existing project work page, native conversation and result preview are delivered. The completed baseline is recorded on `feature/product-workspace` at `c4e5d5887`. Consult its [Product workspace contract](../../docs/system-analytics/product-workspace.md) and [delivery plan](../plans/feature-product-workspace.md) at that revision or a later integrated revision. This design checkout is an earlier snapshot. Scope the work to the additions below and regression coverage for the existing experience.

## Functional requirements

### S1. Space, project and conversation scope

- A Space provides a stable name, purpose, conversations, shared references or decisions, and an initiative backlog. It can exist with zero projects. An authorized owner can create and rename it, add or remove existing projects and retire it while retaining the history people may still read. Put these infrequent operations in contextual management.
- A project continues to represent one repository. It may belong to several spaces or stand alone. A space may contain many projects. Each initiative selects its participating projects. Adding another project to a space does not silently add work to a confirmed initiative. When a project belongs to several spaces, use the originating space on return or offer a choice on direct entry.
- A conversation has a stable identity and an explicit scope: space, project or unbound. A person can start an unbound conversation and later attach it to an authorized space or project while preserving its messages, links and origin. Show who will gain visibility before a change of audience. Personal Librarian history and memory keep their existing privacy. Personal archive and restore affect discoverability for that person.
- Space membership groups work. Repository reads, task creation, engineering actions and acceptance have explicit authority. Before exposing a name, count, snippet, dependency, preview or live event, enforce the current reader's access to its sources. On membership removal or grant revocation, invalidate affected reads and recheck pending actions. Preserve history with an access-safe unavailable state. Shared background material retains its source, revision and access policy.

### S2. Product navigation and overview

- Use one left rail headed **Conversations**. Expand a space to reveal its projects, conversations and active initiatives. Show standalone projects and unbound conversations in the same rail. Selecting the project name opens its existing project work page. Selecting the space name opens the combined overview. Disclosure controls only expand or collapse a group. Retain existing Inbox, Activity, archive and project-board behavior where applicable.
- The project remains a useful starting point on its own. A contextual **Go to space** opens the parent overview. From there, return to the originating project or open either participant. Show the member projects, the common outcomes in progress and a **Needs your decision** section only when the viewer has a real decision. Group work by initiative by default, with an alternative grouping by project that also exposes ordinary active project work. Avoid double-counting a shared initiative.
- Keep the next decision or blocker visible and the normal reading order short. Put prior accepted work, discussion history, shared references, task lists and board detail behind disclosure as appropriate. Use contextual conversation creation. Keep the Librarian in the upper right across views. The Product rail gains no backlog, release or compatibility destination and no extra mode switch or add button in the tab bar.

### S3. Question, proposal and revision

- A space conversation can answer a question using the selected projects' accessible code, documentation and decisions. Attribute material findings to the source project and revision. If context is missing, ask in the same conversation. An informational question can end with an answer. When work is warranted, the Librarian offers an inline proposal.
- The proposal names the desired user outcome, observable acceptance criteria, participating projects, the suggested tasks in each and the direction and reason for each dependency. Include a joint verification task or step where the result depends on the combination. The owner can narrow scope, correct a mistaken assumption or ask what a criterion means by sending an ordinary message in the **same composer**. A clarification question can receive an answer without changing the proposal.
- For a requested change, update one current proposal card, show what changed and retain earlier versions and their source messages. The upper-right Librarian opened from this discussion reads and writes the same thread. Opening it from the space overview can start a space conversation. Keep drafts, return links and the addressed message intact across reload, narrow-screen navigation and a view switch.
- The Librarian proposes on the owner's behalf. Only explicit confirmation of the **currently displayed revision** materializes the initiative and its work. A second conversation gets its own proposal and origin, including when the topics sound similar.

### S4. Space backlog and native tasks

- A confirmed initiative is an addressable item in the space backlog with an owner, agreed revision, participating projects and a link to its exact originating message. The backlog can hold agreed work awaiting a slot. The initiative follows the outcome across project boards. Each task retains its native owner project, key, execution policy and history.
- Confirmation must recheck current write authority for all affected projects and relations. Persist the initiative, task mappings and directed links exactly once for this confirmation. A timeout, concurrent click or worker restart must converge to the same receipt. If one write is refused, show an actionable failure and retain the draft. Keep any interrupted materialization recoverable before presenting it as complete.
- Reuse native blocking and nonblocking relations and their cycle checks. Link the initiative to its project tasks, each task back to the initiative and each dependency to its counterpart when the reader is authorized. A relation across repositories conveys sequencing. Existing admission and launch rules still decide which project work may run.
- Derive progress from real tasks, Runs, human waits, blockers and evidence. Distinguish queued, active, partially delivered, held, ready for review, returned and accepted outcomes. Show whose action is needed. A project finishing its contribution can unblock another project while the initiative remains open. Later changes to agreed scope remain attributable to an explicit revision and preserve completed work and prior decisions.
- On the initiative page, lead with the shared outcome and its next step. Let the owner expand each project's contribution into native tasks with status, blockers and links to the project board. Carry relevant decisions into the existing Inbox and Activity surfaces under their current visibility rules. Keep source task identity when a task is shown in more than one projection.

### S5. Engineering and coordinated delivery

Engineers reach the same space and initiative from the existing desk, project or initiative. Keep the engineering left navigation intact. The engineering view connects each contribution to its native task, Run, candidate revision and check results. Allow inspection of the exact target environment, rollout order, blockers and recovery. Use the product view to summarize the consequence and the next decision.

For a release-coupled initiative, record the installed baseline, proposed release set, repository commit or immutable package identifier, target environment and checks for this initiative revision. For the example, qualify four combinations:

| maister | maister-plugins | What the observation establishes |
| --- | --- | --- |
| Current | Current | The known working baseline and a recovery reference. |
| Candidate | Current | Whether installing the platform first preserves the deployed package's behavior. |
| Current | Candidate | Whether publishing or activating the package first is safe for existing consumers. |
| Candidate | Candidate | Whether the combined result satisfies the agreed contract. |

- Record expected behavior, actual outcome, evidence source and freshness for each relevant combination. Distinguish outstanding, failed, passed and outdated checks. Missing or obsolete evidence holds the dependent release action. A new package correctly refusing to launch on an old engine can satisfy a UX criterion while that order is still unsafe for a rollout promising uninterrupted service.
- A failed target pair holds release. A passing target with two unsafe intermediate states also holds release. Surface a concrete next step such as preparing a backward-compatible candidate, then recheck it. If a valid order exists, expose only allowed next operations. Platform first is the example's safe order. For larger initiatives, derive required combinations and order from declared dependencies and supported versions.
- Coordinate existing repository release mechanisms. Distinguish building, tagging/publishing, deploying or activating, and observing the installed combination. Persist the actual receipt of each step. If one repository is already updated and the next step fails or has an unknown outcome, show the installed state, reconcile it, then permit an authorized retry or a verified recovery to a supported combination. A new SHA, artifact, target or agreed criterion invalidates the dependent evidence. Unrelated completed work remains inspectable.
- Scale engineering work to the initiative. Documentation-only or otherwise uncoupled work can use its agreed evidence without fabricating a deployment. The plan should identify which release targets the first implementation can actually operate and which require an external receipt.

### S6. Acceptance of the shared result

- The PO opens one review from the space, the conversation or the initiative. Show the agreed criteria, status for each, and a concrete example of what an end user will see. Link to source discussion, participating tasks and the precise preview, check report or deployed revision used as evidence. Keep engineering detail available on demand.
- Enable acceptance only when the agreed criteria and all required checks for the same initiative revision, candidate set and target are satisfied. Task completion or a successful individual CI job alone is insufficient. Acceptance records the authorized reviewer, time, revision and evidence. Reopening the link after refresh must resolve that decision and its reviewed material.
- **Return for rework** collects the owner's comment, records it against the reviewed result and makes it visible in the same discussion. Route it to the affected work, preserve its history and require fresh evidence before acceptance becomes available again. A stale tab cannot accept a superseded revision. The PO can follow the entire journey while engineers or automation perform the rollout.

## Acceptance journeys the plan must cover

| Journey | Observable result |
| --- | --- |
| Fresh question from `maister` | Open project → space → new conversation. Ask “How can a user see before launch that a package needs a newer MAIster engine?” Refine in the same conversation: “For atlas the minimum is 4.2. Old runs remain available read-only.” The current proposal shows the correction. No tasks exist until confirmation. |
| Confirm and trace the work | One confirmation produces an initiative, a platform check, a package declaration and a joint verification step with the right prerequisites. Repeating confirmation creates no duplicate. From either repository's task, recover the same initiative and the original question after reload. |
| Partial delivery and release failure | Finish only the platform contribution. The PO sees what remains. Exercise a failing target pair, a green target with no safe intermediate, and a permitted staged rollout. Simulate a lost response after the first external effect. Resume from the observed installation without applying it twice. |
| Review and return | On an old engine the example shows the named package, the required version and the agreed history behavior. On a supported engine it can launch. Return the result with a comment, replace a candidate and try to accept from the old tab. Only the freshly verified result can be accepted. |
| Independent second outcome | Open an unrelated discussion about export wording. Carry the owner's words and its own evidence into review. Neither conversation reuses the other's tasks, preview, version number as identity, or acceptance. |
| Navigation and authority | Cover a standalone project, an empty space, a project in two spaces, and binding an unbound chat. Use a second account with access to only one repo and revoke a grant mid-review. Verify rail, counts, deep links, transcript, stream and mutations respect current grants. Check keyboard, both locales and themes, and desktop and narrow layouts. |

## Implementation anchors and requested planning output

| Existing capability | Inspect in the implementation checkout |
| --- | --- |
| Shell, rail, project work, deferred board, deep links and artifact history | [Product workspace](../../docs/system-analytics/product-workspace.md), [presentation ADR](../../docs/decisions/adr-226.md), [delivery ADR](../../docs/decisions/adr-227.md), `web/components/product-workspace/`, `web/lib/product-workspace/`. |
| Personal Librarian, confirmations, source disclosure and live turns | [Conversation](../../docs/system-analytics/librarian-conversation.md), [authority](../../docs/system-analytics/librarian-authority.md), `web/lib/librarian/`. Identify the additional shared conversation owner and guarded confirmation operation required by this feature. |
| Repository-local work and dependencies | [Cross-project relations](../../docs/decisions/adr-155.md), [agent reach](../../docs/decisions/adr-156.md), [sibling context](../../docs/decisions/adr-157.md), `web/lib/social/relations.ts`. Preserve cycle protection and endpoint authority. Human-approved materialization needs a separately authorized operation where the agent facade cannot create a cross-project edge. |
| Package contracts and observed releases | [Package analytics](../../docs/system-analytics/packages.md), `web/lib/packages/attach.ts`, `web/lib/local-packages/cut-compatibility.ts`, `web/lib/auto-promotion/`. In the companion repo inspect `packages/core/maister-package.yaml` and `scripts/release-package.sh`. The existing manifest uses `compat.engine_min`. Atlas and its example versions are fixtures. |

Deliver independently testable phases. For each, name the user-visible increment, contracts and files to reuse or extend, data ownership and additive migration, authority for reads and writes, failure/recovery behavior and acceptance tests. Map S1–S6 and the journeys above to phases. Show the first useful Product increment and the dependencies for real coordinated release. Identify who may confirm, release and accept under existing permissions, and call out any genuinely new policy decision. Use native live updates and retained evidence. Include focused integration and browser verification, EN/RU copy and affected screen, analytics and API documentation. End with the plan ready for owner review.
