# Test infrastructure

## Purpose

This domain defines ephemeral PostgreSQL ownership for database-backed tests
(Implemented). It isolates test data by process, makes Docker an explicit
integration/E2E dependency, and keeps build/unit lanes database-free. It also
owns real-process isolation, deterministic fault placement and invocation-scoped
cleanup. S5.2 close-out controls below are implemented; qualification remains open until their named evidence
is recorded; the existing denied-root and durable-worker core is Implemented.

## Local inventory and measurements

Run `pnpm --silent test:inventory` from the root after installation to reconcile
tracked tests with Vitest project discovery on the current platform. The
inventory also checks all 30 Supervisor isolation files against their
explicit Node test commands and discovers 12 Web Darwin files through the
separate Vitest configuration. Discovery records platform ownership.
Execution evidence still requires the corresponding native run. The JSON
reports file owners, primary requirement links and source line numbers
for likely setup, SQL, lifecycle and timing work. Review those candidates
in context. A line count cannot measure execution frequency.

Use `rows[].sites` to triage ordering and teardown. Compare `fixedWait`,
`deadline`, `race` and `waitPredicate` with the actual completion condition,
then trace `cancelledWait` and `ignoredRejection` through the owning scope.
Check `environment` and `sharedState` against `reset` and any imported
fixture disposers. Review `pageBoundary` with `ordering` for ambiguous
ties, missing continuation and first-row assumptions. An existence check
or a lookup by a unique key needs no tie-breaker. These line matches
include comments and omit indirect calls. Confirm each suspected defect
with a controlled order, delayed receipt or failed setup.
Use each suite's `writes` and the shared `fixtureOwners` list to review Run
and related table inserts in Web tests, support modules and browser seeds.
These entries identify SQL literals and Drizzle calls by table and line.
The scope distinguishes hooks, individual cases and shared helpers. IDs
come from enclosing literal titles or the literal prefix of a template.
A hook inherits IDs from its enclosing suite. Join each title ID to
`primaryByTestId` for matrix requirements, including IDs on local callers.
For a reverse lookup, use the same key in `primaryWitnesses`. Its `files`
list is the static title match. Its `cases` entries are zero-based pairs
`[reportIndex, caseIndex]` into `reports`. Read the case's project, title,
status and attempts there. Empty cases are normal for partial selections.
A source match alone gives no execution credit. Missing required source titles
fail inventory, while unresolved planned references remain visible.

Compare observable failures before combining tests with the same requirement.
The project follows the collecting file. A title prefix such as `QL` does
not prove a qualification profile ran.

| Shared requirement | Independent evidence to retain |
| --- | --- |
| SID-12 | Proxy cutover and mixed deployments, shared consumer asset delivery, offline launch draft and pending request deduplication |
| RPW-12 | Signed receipt validation, pathless remote restoration, refusal and creator-only inspection after browser reload |
| OPA-06 | Package eligibility and editor behavior, authenticated collect diagnostics and localized result actions |
| CLIP-12 | DOM paste handling, persisted gate attachments and browser paste, removal and deduplication |
| CPC-03 and CPC-04 | Byte-preserving YAML, repository locks, committed status and complete diffs, publication receipts and push review |
| MRV-08 | Finalized recording playback in Chromium and the separately configured AVC/MP4 input |
| PVE-08 | Confirmed PNG preserved through Scratch upload and capture from an isolated live workspace |

Each write's `evidence` lists `consumers`, `testIds` and distinct `primaryFor`
entries reached through these bindings. `unnumbered` records a case or hook
without a literal ID, even when another consumer has one. Empty consumers
require manual tracing. A file's `primaryFor` includes other scenarios. Never assign all those
requirements to every write. Absence of a primary link leaves the intent
for manual review.
For shared local functions, `callers` follows direct calls and named test
or hook registrations to their source lines. For a local Playwright `test`
created via `extend`, it also follows fixtures requested by the case's
destructured parameter. A callback returned in a shorthand property points
to the factory's consumers, even when a particular branch never invokes it.
An empty list gives no
evidence of a local caller. For shared writers, join the module path and
`exports` to a suite's `fixtureImports`. Named imports and local aliases
retain the called helper, hook or case and its own IDs. One export may
reach several writes, including conditional branches. Review re-exports,
callbacks passed through data, dynamic dispatch and indirect SQL separately. A static path does not
establish that a particular parameter row ran. Check the migration cutoff
and the intended state before converting a writer. The inventory omits statement text and values.

For indirect Run writes, trace the following boundaries. In the browser
seed, follow `selectedWriters` in `seed-selected.ts` through the listed
key to the collecting owners in `browser-fixture-profiles.ts`. A reader
can request multiple keys. A conditional writer may never run.

| Indirect writer | Consumer and state to preserve |
| --- | --- |
| `flow-run-record.ts` | Existing unpinned Flow history for Work, plan review, the consensus parent and review fixtures. Keep the caller's task, status, node and transaction. A new admission must supply a pinned revision. |
| `seed-e2e.ts` review and Git | `runSync`, `prReopen`, `workbenchGit`, `m11a`, `rework` and `m11cVisible` distinguish review entry, terminal branch state and pending review. Preserve the real repository when checking Git effects. |
| `seedLaunchableProjectFixture` | Only `board`, `productBoardDeferral` and `productArtifactReview` request the pending review with a revision, session and worktree. Other project users must not inherit it. |
| `seed-e2e.ts` other history | `humanAsk` retains a completed agent, `m19` retains crash and GC positions, `budgetFork` retains cost and age, `m27` retains both review kinds and actor. Keep `m22` execution policy, `scratchDetail` ownership and the `m23` observatory population explicit. |
| `cutover-history.ts` | `m43Cutover` depends on the same workbench as `m22` and adds a separate legacy failure. |
| Playwright extensions | `active-workspaces.ts` owns distinct Flow and Scratch rail rows. `consensus.ts` owns the participants under the parent. Both retire their projects. `plan-review.ts` creates the parent and decisions atomically, abandons the Run through the application and verifies terminal state. The invocation database retains its protected commands until teardown. |
| Browser helper and child | `memory-foundation-disclosure.ts` uses the three completed subjects in `memory-disclosure.ts` for scoped snapshot reads. `specialist-assignments.spec.ts` starts `seed-specialist-assignments.ts` for a running parent and paged history. |
| `consensus-carrier.ts` | The dynamic import in `inherited-workspace.integration.test.ts` is specific to the graph option of IT-RPW-09 / IT-EDGE-RPW-06. Other workspace cases do not exercise that carrier. |

For direct PostgreSQL helpers, `databaseSites` records the migration
lineage, journal cutoff, storage, pool cap and expected writer policy.
Literal and locally bound tags must exist in the journal. Parameter tables
and conditional branches provide candidates. A dynamic or indirect choice
requires checking the caller. Join `databaseWrappers` and `databaseChild`
to `databaseOwners` by path. The former records calls to reviewed imports,
including aliases. The latter records known child-process fixtures. A
support module can also launch from a smoke script, the E2E wrapper or a
specialized control. The Ryuk worker owns its own 128 MiB tmpfs container
and a single-connection pool. Keep it separate from template candidates.
Deduplicate source locations before reporting static totals and confirm
actual use with pool, connection and migration events.
`databaseRetention` reports why each database owner retains its current
allocation boundary. Follow `child-owned` and `wrapper-owned` to the named
allocator. Process, pool, transaction, restart and server DDL markers are
source leads. Confirm them before changing isolation. A dedicated current
schema with `no-qualified-clone-gain` stays dedicated until a matched pilot
improves elapsed time within the memory, storage and isolation limits.
Existing template owners still require independent writable clones.
The `qualification` field records each specialized command, prerequisite
markers and gate owner. Provision the selected profile first. The inventory
checks that execution-image still runs the assigned-host MCP profile.
Pass one or more `--report <path>` arguments for local Vitest, Node or Playwright
JSON to join fully qualified titles, IDs, outcomes and timings. Reports
remain separate so a diagnostic rerun cannot fill gaps in an earlier run.
For Playwright, `browserProfiles` links each JSON input index to its setup,
project/spec pairs and focused seed choices. An imported helper can declare
tests in another file. The top-level file suite owns those cases, and
`declaration` retains the source location. To inspect the whole selection
use the wrapper's planned and actual receipts. Individual seed choices cannot
prove that a mixed native execution is legal.
Pair each report in order with a `--reference <path>` to require matching
file, project, ancestor and leaf title counts. For Vitest output from
another worktree specify the original absolute `--reference-root` or
`--report-root` for the corresponding side. Each side defaults to the
current checkout. All files must still resolve to the same tracked owners.
For example, compare a Playwright JSON list to the execution JSON with
`pnpm --silent test:inventory --reference list.json --report execution.json`.
A reference may contain failed or unexecuted cases. Each candidate must pass
with no skipped cases. Browser reports must show exactly one passing attempt.
Vitest JSON supplies the file, so its project comes from the discovery join.
For Vitest, generate a reference with runtime collection. The default static
list can miss generated rows and can treat unrelated calls as tests. For
example, in a private directory named by `$evidence`, use

```sh
pnpm --filter maister-web exec vitest list --project integration --no-staticParse \
  --maxWorkers=1 app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts \
  --json="$evidence/collected.json"
pnpm --filter maister-web test:integration app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts
```

Pass the resulting `collected.json` as `--reference` and the runner's
`reportPath` as `--report`. Run discovery only for trusted suites. It loads
their modules and setup files. The list format supplies rendered names,
so the comparison rejects ambiguous ancestor and leaf combinations.
Retain structured Vitest reports to detect changes in hierarchy alone.
Use the owning lane to validate the runtime project and build identity.
Keep this output private. Use each lane's validators to verify completeness.

For Node suites, collect the native case events and TAP in one process.
Run from the checkout root and use a fresh private destination. Compare the
TAP totals for tests, passed, failed, skipped and todo with the JSON counts.
The JSON reporter keeps nested titles and suite paths without console output.

```sh
evidence=$(mktemp -d)
node --test --test-reporter=tap --test-reporter-destination="$evidence/node.tap" \
  --test-reporter=./scripts/node-case-reporter.mjs --test-reporter-destination="$evidence/node.json" \
  scripts/stage-d-qualification.test.mjs scripts/validate-external-collection.test.mjs
pnpm --silent test:inventory --report "$evidence/node.json" > "$evidence/inventory.json"
```

For local measurements use
`node scripts/observe-tests.mjs warm pnpm --filter maister-web test:integration test-support/__tests__/pg-template.integration.test.ts`.
The first argument labels the cache state you prepared. Record the commit and
dirty changes, image, host, Node, Docker VM, worker and heap limits, selected
cases and cache state. Compare three fresh and three warm runs per focused
arm under identical conditions. Retain failed runs separately. Record the
median, range, setup and teardown, and freeze the required improvement and
allowable noise before changing a cohort.

The observer prints a private directory containing resources.json with
one-second process-tree RSS and CPU observations and three-second samples of
only PostgreSQL containers labeled for this observation. Each list is limited
to 4096 entries. RSS sums may count shared pages more than once.
`treePeak` captures the time, process count and RSS by executable role at
the highest sampled tree RSS. Its `rssKiB` values sum to `peakTreeKiB`.
`peakRoleKiB` reports each role's own maximum across all samples. Compare
these independently because peaks may occur at different times. Both fields
are null without a tree sample. A generic Node executable may host workers,
so use the invocation ledger and worker events to attribute its work. Short-lived
processes and containers can escape sampling. Treat missing observations and
failed samples as incomplete evidence. Correlate with pool and migration logs,
compare against uninstrumented timings and keep raw logs local. Remove private
evidence after review. The observation label never authorizes cleanup.
The observer atomically replaces a private progress file during sampling.
Check `complete`, launch error, exit code, signal, sample failures, missed
ticks and truncation independently. A complete receipt can describe a failed
test. In schema 4, `code` and `signal` describe the child. The observer
retains the first cancellation in `cancellation` even when a draining child
exits successfully. Check `exitCode` for the wrapper result. The sampled
`peakEvidenceKiB` covers only the private evidence directory, excluding
other temporary roots and VM storage. `peakTemporaryKiB` samples live
registered roots outside that directory after checking identity and ownership.
Nested roots count once. Symlink targets are excluded. A null peak means no
successful sample with live roots. Compare `temporarySamples` and
`temporaryFailures` as well. `peakContainerBytes` is the maximum sum from
one complete Docker response. Duplicate or missing IDs invalidate the entire
sample and increment `dockerFailures`. `dockerStatsFailures` counts the
subset after a successful listing. Only on stats failure, query the same
observation label again. `dockerDeparturesOnFailure` counts failed samples
where at least one original container is no longer listed.
`dockerRecheckFailures` counts unsuccessful follow-up lists. A departure
does not prove the cause. Never reconstruct a peak from a partial sample.
Neither peak includes VM overhead. An empty Docker label query reports a null
`peakContainers`. Older checkouts and containers that stop between samples
can both produce empty results. Terminal receipts include `ledgers` with counts by
invocation and role, plus root and container counts. An empty array means
no supported ledger was discovered. A null value means inspection failed.
Registrations do not prove retirement. Use lane cleanup receipts for that.
Web workers emit V8 memory peaks and CPU deltas for each file scope.
Pair `pool-created` and `pool-retirement` by pool ID. Compare `requestedMax`
with the static policy and `effectiveMax` with observed peak clients and
checkouts. Join `ready` and `clone-ready` to the pool by `poolId`. Clones
identify the separate DDL pool with `controlPoolId`. Check remaining clients
and waiters against teardown errors. A deliberately misclosed pool can
produce a failed retirement even when zero clients remain.
Match `clone-ready` and `clone-stop` by container ID and database name.
A successful DROP sets `dropped` even when a pool error makes cleanup fail.
Inspect `errorCount` and `outcome` on clone and template retirement.
Use `durationMs` on each migration receipt. The main+Brain total already
includes both individual migration timings.

### CI attempt diagnostics

Look for `browser-case-failed` and `vitest-case-failed` in the live log
when cancellation interrupts a suite before its final summary. The browser
wrapper and CI receipt lanes using the A/B Vitest runner emit the case file,
duration and available source coordinates at failure time. These events
omit assertion values, titles and request content. They cannot establish a
successful run or replace collection and cleanup receipts.

For the first five failed browser cases, correlate the last six Playwright
steps by source line and time with up to twelve network records. The first
failure also appears as `firstBrowserFailure` in the command's CI diagnostic.
The reporter reads only network entries from local Playwright traces up to
32 MiB with up to 4 MiB of expanded network data. Writes take priority over reads, and
cancelled background prefetches come last. URLs, headers, bodies, raw errors, step
titles and trace archives stay out of the summary.

Times are milliseconds from test start. A recorded request with a null
status has no observed HTTP response. Check `failure` for a transport error.
An absent operation is inconclusive if records were omitted or the trace was
missing, oversized or unreadable. Browser observation alone cannot prove
that the server committed an operation.

The same receipt includes `server` for the owning Web process. On failure
the reporter reads at most the last 512 KiB of `e2e-web.log`. Within the
case time window it records structured errors, fatal events and warnings
with HTTP 5xx. If more than six qualify, it keeps the first and the last
five. Match `atMs` against the request window. Only known source labels,
levels, domain error codes, HTTP status and SQLSTATE are exported.
The source `other` includes unrecognized loggers. Parallel cases can overlap,
and a partial or unavailable log cannot establish that no error occurred.
Never upload the raw server log, SQL parameters or request bodies.

Isolation, the combined gate, image, native install and Stage D keep their
mandatory reports at their original paths. `observe-tests.mjs cold
--qualification <group>` leaves the evidence directory with the child.
Each measured command owns one aggregate JSON file under
`$RUNNER_TEMP/maister-qualification`. The separate `resources-<job>`
artifact names include the matrix part or target where applicable and
the attempt number. Match the checkout revision, run, attempt, group
and platform to the mandatory reports. A missing or incomplete sample
cannot prove qualification. No raw process list or command arguments
are in these uploads. Windows records elapsed time and exit only.
Use original lane reports for selection, build identity and cleanup.
Compare `replica-build`, `predecessor-install`, `predecessor-build` and
`candidate-build` separately. The observation revision identifies the
workflow checkout. Both predecessor commands target the detached worktree
at `MAISTER_BROWSER_AUTH_PREDECESSOR_REVISION`. Its invitation-only profile
and the candidate's installed smoke require distinct builds.

The runtime and Supervisor matrix separates installation, runtime tests
and lane contracts from the Supervisor A/B integration receipt. Compare
only matching Node versions. The native install job records dependencies,
platform tests and the signed install separately. It also records the
Windows service tests, macOS onboarding and POSIX browser handoff on
their respective targets. Windows observations report elapsed time only.

The [native install workflow](../../.github/workflows/supervisor-native-install.yml)
checks Linux and Windows on pull requests and all six targets on pushes to
`master`. The two macOS installs also run on `supervisor-v*` tag pushes,
on publication of GitHub Releases for other tags and on manual dispatch.
In Actions, select **Supervisor native install** and **Run workflow** to
check both Macs for a selected ref. Darwin isolation and the six A/B
isolation parts still run on pull requests, with at most two parts at once.

The Docker-free job measures its frozen install, lint, type checks,
onboarding, Supervisor, MCP and stand connector commands in separate
groups. The observer needs only Node built-ins and the checkout for the
install measurement. It never probes Docker in this job. Keep the MCP
unit and wire selection checks on their original reports.

Both Web unit jobs compare the Vitest JSON report with tracked unit files
and retain a digest of the complete title multiset. The observer skips
Docker sampling in the `webUnit` group. A null cleanup count means the
unit owner uses Vitest hooks without a separate process sweep.

The Node 26 compatibility job records its four Vitest suites under
`runtime` and the real Supervisor browser cases under `transport`. Keep
both summaries separate even when they run on the same checkout.
These commands, the External integration and browser jobs, Web remainder
and A/B Web and Supervisor integration commands run inside
`scripts/observe-tests.mjs` with a private root below `runner.temp`. Only
the outer integration runner writes `lane.json`. It records the selected files and
the first failing phase, then the number of terminal cleanup errors.
A successful collection includes a digest of the per-file title inventory.
The digest measures drift. It does not establish independent coverage.

Browser acceptance jobs write a private `browser.json` after cleanup. It
records the first failing phase, cleanup error count and planned selection.
`phaseMs` measures elapsed time from the wrapper's monotonic clock. Setup
includes database preparation, collection includes discovery and the
final selection check, and build includes the production build child.
Playwright includes server startup. Cleanup ends after the database stop.
An interrupted attempt reports only the phases it reached.
The summary rebuilds the plan digest from Playwright JSON. Require setup,
the exact collecting projects and files, a single first-attempt pass per
case and the same invocation for compilation and browser execution. The
full Chromium job checks the default owners in the fixture registry. Both
the full and External Chromium jobs also check the External requirements.
`scripts/observe-browser.sh` reads the stamp before the next build. Studio
and Structured Ask keep separate evidence directories for each command.
The remote project matrix publishes one summary per suite and attempt.
A failed attempt keeps its exit and phase without claiming any passed count.

`scripts/ci-test-receipt.mjs` joins this record to one observation. The
join requires the source SHA, job, Node, run and attempt. The shard selects
the exact expected file list. For the labelled Web remainder, compare the
runner’s filesystem selection against tracked Web integration sources after
excluding dedicated owners. For a successful browser or External command, the Web build
stamp must match the invocation ledger, revision and on-disk build ID.
Only a digest of the build ID leaves the checkout in this summary. Look for the `test-diagnostics-` artifact
with the matching matrix and attempt. It contains one JSON summary per command,
retained for seven days. Paths, test names, logs and process samples stay
out of this summary. Existing Vitest and failure artifacts remain separate.
For successful Web A/B shards, `moduleMs` contains one positive integer
per file in that revision's selected manifest order. These are Vitest
module durations rounded up to milliseconds, including test hooks and
excluding imports. The JSON reporter's first-to-last case span omits file
hooks. Keep setup, build and runner overhead separate when evaluating
shards. Failed or incomplete attempts have no usable module timings.
The Web integration remainder, full Chromium job and External browser subset
build with `cold-no-maps` and two Turbopack threads. The scheduler clock
fixture builds the full application before starting PostgreSQL and Supervisor.
The remainder logs aggregate process-tree RSS by role on the first successful
sample and every 60 samples so a runner shutdown can leave evidence even
when the final upload is skipped. The signed Stage D candidate keeps its own
build profile.
The Web timing profile records the cache declaration, OS, architecture
and worker count from the lane. From the matching clean checkout, use
`node scripts/compare-web-shards.mjs part1.json part2.json part3.json`
with one diagnostic per part. Append additional complete triplets to
compute medians. Supply only runs with comparable runner and install
conditions. The command checks the source revision, profile, selection
counts and title digests. It rejects mixed attempts, duplicate observations,
incomplete data and concurrent workers.

The local comparison keeps the six remote operational controls on their
existing parts. It assigns the remaining files by descending median cost,
breaking ties by path, lowest total and then shard number. It restores
manifest order within each part and replays every input vector. Totals,
worst part and standard deviation describe module milliseconds only.
The projection cannot establish wall time, memory headroom or a scheduling
change. Validate any proposed split against real runs before adoption.
Keep this output local because it contains file paths.
A killed job can leave only a progress sample or no upload. Check both
`complete` and `exitCode` and require a verified lane report. Never combine
attempts. Isolation and Stage D retain their own evidence protocols.

### Fixture ownership

Start Web, Supervisor and production builds through `spawnWithFixtureLog`.
The parent owns its append descriptor until the synchronous launch returns
or throws. The child keeps its own copy. Preserve earlier attempts and use
the returned offset for this launch's readiness evidence.

For a real Supervisor startup, match `fixture-loopback-listening` to the
registered child PID and requested port in the current launch's log segment.
Only then accept the host key and boot ID from `/health`. A valid response
from a competing process can otherwise satisfy the probe.

For an unlaunched Flow task use `seedFlowTask` from `durable-flow-task.ts`.
It writes the pinned fixture assets, then calls `createTask` to allocate a
project number and start with zero attempts. The launch route still owns the
first Run. Import login and platform helpers from `durable-workers-seed.ts`
so stand-alone consumers do not load server services. For existing tasks
with a fixed identity, `insertExistingTask` persists the explicit number
and attempt and advances the project counter in the same transaction.

In serial Company tests, keep the target host eligible when testing queued
admission. `occupySchedulerPool` registers a running fixture in the requested
pool and verifies that the scheduler counts it. Release it before dispatch.
Host pressure can refuse placement before allocation. Keep the refusal
assertion separate. For cron, explicitly request the dispatcher job after
setting the schedule due. A prior tick can have advanced its next run.

Web uses the same bind event with a unique preload ID and port before
probing `/login`. A Linux launcher and the isolated Node process can see
different PIDs. Keep the launcher handshake and the bind check independent.

Use the production fault fixture's `restartWeb()` and `restartSupervisor()`
when replacing its processes. Await each restart before using its handle.
If teardown starts during readiness, `close()` joins the restart, stops the
replacement and only then releases the database clone. The interrupted
caller cannot continue with a handle owned by teardown. In D1 the setup
hook launches through the real permission request and verifies the
`NeedsInput` binding. The 300 s recovery budget starts at Supervisor death.
The outer isolation job still charges setup, recovery and teardown.

Remote Company, operational, Intake and Triager suites, Scratch lifecycle,
event ingest, batch ingest, Portfolio and its Inbox clone a frozen template
for each case in a serial suite. Remote Company applies main and Brain
migrations. Company agent context uses `startSeededMainAndBrainTemplate`
to install the catalog before cloning. Keep mutable assignments, permissions
and dialogue history local to each clone.

The Darwin Web board and setup suites also use one frozen main schema per
file and one writable clone per scenario. Declare each clone's writer before
starting its native processes. Stop all consumers before dropping the clone.
The standalone owned-session suite keeps its dedicated PostgreSQL container.
The Intel job pulls the PostgreSQL and reaper images before starting either
native suite. Preparation and observation run serially so a recovery callback
cannot race the next test's cleanup. See the [native qualification rules](execution-isolation-traceability.md#acceptance-rules).

For remote Intake and Triager, `startRemoteAgentCase` owns the temporary
root, administrator, database and lifecycle reset. Defer each host pair on
its resource stack. On WSS and HTTPS polling the Gateway owns event intake
and acknowledgements. Call `pair.drainEvents(runId)` to project committed
events and check the persisted outcome for that Run. Only direct transport
needs a fixture stream reader. A second reader can replay events while the
Gateway holds the claim.

For a pending Run without a preparation worker, `driveRemotePreparation`
selects queued preparation commands by Run and host, drives the production
recovery paths and requires the persisted readiness predicate. For a parked
question, verify the accepted prompt against the session incarnation and
assignment. `withParkedPrompt` yields the driver at `NeedsInputIdle`, then
checks the terminal receipt, its projected event when present, and release
of the checkpointed slot before resume. `withTerminalQuestion` keeps the
driver through the answer and terminal outcome and joins it before returning
the prompt ID. Assert the owner application against that ID.

Use `portfolio-seed.ts` to create users, projects, installed Flow identities,
tasks and runner sessions for read projections. Call the actual query with
the intended viewer after seeding. Keep gate status, the live attempt and
the Run's links explicit in the test. Keep writable caches,
Git roots and application connections scoped to the case. Verify the default
runner or Run ledger starts clean before seeding. Never simulate cleanup by
rewriting surviving Runs, commands or grants. Dropping the clone protects
other cases, but explicit cleanup assertions inside each case still apply.

For a selected host pair, use `withSelectedHostCase` and defer each host's
disposal immediately on its resource stack. The test still owns enrolment,
fault placement and identity assertions. A restart changes which handle
must be released. In prompt-owner suites use `startPromptOwnerProjection`
after registering the database and host. Consumers and the projection
worker stop before the host and database. Keep Vitest titles and fault
windows visible in their collecting files. `forkPromptDriver` retains
the last 16 KiB of the driver output. A driver still alive after the
scenario's own teardown fails the test even if containment succeeds.

For event ingestion create current-schema Scratch ledger rows with
`scratchEventRun` and explicitly seed the stream prefix needed by the
scenario. An event on a released assignment advances the host watermark
without consuming a Run sequence. Verify the expected epoch, host and Run
positions independently. Keep old-schema inserts in their migration tests.

The Web integration and qualification scripts pair a private Vitest
collection receipt with the user's reporters. For a filtered run, compare
the projects, module paths and full title multiset selected at collection
with first-attempt passes. An empty match fails even with a custom reporter.
The `standalone-selection` event records the digest and counts. It cannot
qualify an entire lane. The nested reaper control verifies the released
invocation after its runner exits and takes over containment if that
handoff or the independent resource checks fail.

To exercise template owner death, run
`node scripts/check-template-ownership.mjs "$INSTALLED_SIBLING_WORKTREE"`
from the root with another installed worktree of the same repository.
The control creates a private database in each worktree and commits
different values at the same key. It kills one verified worker, requires
the cleanup guard to report and reclaim its leaked container, then checks
the other worker's committed value. Ryuk can be shared across worktrees.
Waiting for it alone cannot prove cleanup of an individual invocation.

### Diagnosing a failed lane

Record SHA, attempt, platform, Node, cache profile, invocation ID and the
first failing operation. Correlate the process ledger, build stamp and
database phases before attributing subsequent termination or cleanup errors.
For a Docker port timeout compare requested versus published bindings,
container state, health and OOM status at `container-start-inspection`.
A healthy container may have no host binding. Keep the failed receipt when a
focused rerun succeeds. Use `pnpm test:stage-ab-lane` and
`pnpm test:external-collection` to check the owners and rejection controls.

The Linux inventory has 102 Web A/B files, 39 External, 749 remainder,
eleven isolation and one preflight. Darwin omits the Linux driver. Recompute
these numbers with `pnpm --silent test:inventory` when adding suites.
Use `pnpm validate:requirements` for all registered groups, including groups
outside the two standalone validation scripts. In CI the documentation
structure and contract schema commands share one run of all groups. Local
`pnpm validate:docs:all` and `pnpm validate:contracts` still include their
original requirement checks.

Browser discovery with `--list` runs without PostgreSQL, seeding or a Next
build. The wrapper uses Playwright to collect projects, spec files and case
IDs before provisioning and compares the selection digest at execution.
Register each collecting project and spec in `web/e2e/browser-fixture-profiles.ts`.
An unknown pair stops the invocation before PostgreSQL starts. The Stage D
TLS journey runs under its own installed harness. The inventory's `reads`
lists every required shared fixture set. Include indirect SQL, Git and
runtime dependencies. Only unauthenticated Chromium cases can omit auth
setup. The protected Run inspector uses the authenticated
`authed-isolation-inspector` project with the base seed. Its fixture owns
the history for a single scenario. The execution-host contract uses the
board and execution-host sets. For base, Spaces and selected profiles,
`_seed/seed-selected.ts` reads the wrapper's private Playwright plan before
opening its pool. It creates
admin and platform records once and composes each requested set once.
An authenticated Spaces delivery selection adds only Spaces. The External
Chromium owner adds the schedule board, token and gate project, review
project with its reader and viewer, Scratch project and detail Run, and
member. Structured Ask uses the detail Run ID for its retained history.
Schedule previews read the exact seeded task and Flow. Register new writers
and narrow readers together. Mixed selections use the union of those sets. The orchestrator, Flow delegation and
recursive projects attach the same installation and revision by ID. The
first selected coordinator creates the worker package. Each writer owns
its project and launch task. Execution host placement has its own project.
Workbench and cutover history share the Workbench project by ID. The
cutover writer targets its default session explicitly. Task context
allocates its case number from the project counter inside the Run creation
transaction. Task context and transcript cases retire their own Runs after
closing the page, including when assertions fail.
Git publication, branch promotion, recovery, Observatory, guardrails and
decision routing use `run-fixtures.ts`. Focused and mixed selections
use the same writer and validated reader. M19 distinguishes
the recoverable Run from the Run without a checkpoint. Consensus uses
the base installation and its own project per locale. Both locales reuse
the M17 manifest without adding a card to either M17 project.

Desk, Work and Activity read validated records from `work.ts`.
The Work member can see Alpha and cannot see Beta. The Activity reader
owns the read cursor. Push exercises separate members per test and
registers two subscriptions for a second account before checking denial.
The members' browser contexts close before their accounts are removed.

The Flow editor, CodeMirror and Studio artifact specs get a draft per
test from `editor-draft.ts`. Only immutable bundle definitions are shared
with the installation used by the package viewer. The legacy steps
refusal and the graph save can run concurrently because each project
owns its capability, revision and edit lock. The artifact journey retains
its save and reload in one test.

Review projects use the validated records in `review-fixtures.ts`. The
rework decision owns a different Run from the pending review used by
child navigation. Gate Chat, comment submission and diff scopes each
target their own pending request. Sync, reopen and rework claims have
no pending request ID. Do not substitute an attempt ID for an open gate.
A focused output-repair selection receives
just admin and platform state.
Each execution creates a separate project, Git worktree, Run and review
request. A focused `admin-users.spec.ts` run uses the same base. Account
edits and deletions target case-owned users created by `insertUser`.
Use `scenarioNamespace(testInfo)` for mutable identities so different
projects, tests and repeat indices cannot overwrite each other's data.
Plan Review also starts from this base. The test owns a project, a real Git
worktree and both blocking decisions. Keep the validated questions, options
and rework comments variable on the parent. The last answer may start
rework before cleanup abandons the Run. Exercise that overlap in the
abandon route integration suite with the runtime upload admission barrier.
Create children in reverse order to check that Inbox follows the plan order.
The active workspace rail also uses the base installation. Each case owns
a project and a runner. Only the task-link case provisions a Flow and task.
Other rail cases create a private Scratch session. Delete by owned ID.
Focused scheduler, MCP catalog and runner suggestion checks use the same
admin and platform base. Give changes to company authority private principals.
The remote host policy check logs in as its own administrator and personal
host owner. Clipboard uploads use a separate administrator and a uniquely
named installation specialist. The assignment inbox owns its pagination,
revocation and project grants. Replaying that entire seed for an upload
would grant unrelated actors access and register a live binding twice.
Attaching a project to a Space removes it from the standalone
rail. Use `insertProjectRecord` for an independent project that does not need
a Git checkout and retire the Space and project by ID.
The social board owns the EAB task key and both tasks. Agent mentions use a
separate project with an installed package so startup resync reads its actual
definitions. Product artifact review archives its own project. Provision
mutable member accounts with `activeMemberForCase(test.info())`. The
invocation owns their audit history. No ordinary selection preloads the
entire fixture catalog.
Run each native specialist spec separately with its setup dependency and an
empty Run ledger. A mixed native selection fails before database startup.

The wrapper registers a private temporary root for auth, fixture records,
fake GitHub state, stub sessions and browser runtimes. Use `browserStatePath`
in readers and writers. Git worktrees use their own cleanup owner.
The default Playwright configuration rejects invalid or equal `E2E_PORT`
and `E2E_SUPERVISOR_PORT` values during collection. Assign each checkout
a free pair. Execution A/B validates its own Web and real Supervisor pair
at the same boundary. Studio and live validate their own pair. Librarian
also checks both restart control ports. See [port configuration](../../CONTRIBUTING.md).
Resolve cookies and browser requests from Playwright's
`baseURL` so they follow the selected origin. Serialize
production builds and serving in the same checkout because Next shares
one output directory.

## Domain entities

- **Test database helper** — owner of a Testcontainers lifecycle.
- **Bare lineage** — empty PostgreSQL + pgvector database for historical SQL
  replay.
- **Main lineage** — bare database with `lib/db/migrations` applied.
- **Brain lineage** — main lineage followed by `lib/db/brain-migrations`.
- **E2E wrapper** — creates one bare E2E database through the helper, invokes
  E2E preparation with its URL, then starts Playwright with that URL.
- **E2E preparation** — applies main and Brain migrations and seeds E2E
  fixtures through the test-environment command path.

- **Invocation** — one runner-minted process/root cleanup authority.
- **Resource ledger** — atomic process/root identities outside disposable roots.
- **Fault proxy** — test-only HTTP-aware TCP boundary with command-scoped faults.
- **Barrier** — reached evidence plus explicit release or owned-process death.
- **Build handle** — verified immutable production build reused by nested controls.

Disposable PostgreSQL containers default to a 512 MiB `tmpfs` for their data
directory. The installed Company Brain package qualification selects an
anonymous Docker data volume for its real recursive session transcripts and
execution events. Container teardown removes that volume.
The production fault fixture defaults to a Docker volume. Intel isolation
parts 2, 4 and 6 set `MAISTER_TEST_PRODUCTION_DB_STORAGE=tmpfs` to keep
checkpoint writes off the Colima disk during process recovery, Scratch
dispatch and P4 Flow driver renewal. The same 512 MiB cap applies locally
with this setting. PostgreSQL stays live while Web or Supervisor dies.
Each scenario owns a separate clone. Record storage mode when comparing runs.
The other fault suites in CI and volume capacity checks keep their volumes.
Each container starts a fresh PostgreSQL 16/pgvector server, uses the existing
allocation ownership and reaper lifecycle, and retains `fsync`,
`full_page_writes` and `synchronous_commit` enabled. The helper promises data
persistence for the live container's lifetime; stopping the disposable container
ends that lifetime. Web/supervisor restarts use the same live database. No test
container data is a production durability or host-reboot acceptance witness.
WAL recycling uses a 64 MiB `max_wal_size` checkpoint target and 32 MiB
`min_wal_size`. PostgreSQL's default checkpoint target exceeds the tmpfs capacity.
These are soft recycling targets. The 512 MiB filesystem is the hard cap for
the default test database.
Autovacuum checks each database every second so obsolete TOAST versions from
streamed transcript updates can be reused within this small filesystem. Its
worker count, cost limits and all durability settings retain their defaults.
The real bare-lineage owner verifies the filesystem, capacity and server settings,
and the full scheduler admission owner retains its two 24,000-row controls and
updates of accumulated history to qualify actual capacity. The volume-backed
owner checks the actual mount and verifies its removal. Container startup and
capacity errors remain explicit.

## State machine

```mermaid
stateDiagram-v2
  [*] --> ProbeDocker
  ProbeDocker --> Failed: runtime unavailable
  ProbeDocker --> ContainerStarted: runtime ready
  ContainerStarted --> Stopping: bare completes or main migration fails
  ContainerStarted --> MainMigrated: main lineage
  MainMigrated --> Stopping: main completes or Brain migration fails
  MainMigrated --> BrainMigrated: Brain lineage
  BrainMigrated --> Stopping: Brain lineage completes or E2E seed fails
  BrainMigrated --> PreparedE2E: E2E seed
  PreparedE2E --> PlaywrightRunning: wrapper passes DB_URL
  PlaywrightRunning --> Stopping: exit or SIGINT/SIGTERM
  Stopping --> [*]: pool ends before container
  Failed --> [*]
```

## Process flows

```mermaid
sequenceDiagram
  participant Test
  participant Helper
  participant Docker
  participant Postgres
  Test->>Helper: startMainAndBrainPostgresTestDb()
  Helper->>Docker: runtime probe and start pgvector container
  Docker->>Postgres: expose disposable database
  Helper->>Postgres: main migrations
  Helper->>Postgres: Brain migrations
  Test->>Helper: stop()
  Helper->>Postgres: end Pool
  Helper->>Docker: stop container
```

### E2E lifecycle

The E2E wrapper owns its complete database lifecycle, including cancellation.
Ordinary and execution A/B browsers use an invocation-owned production build and
server through `e2e/web-server.ts`. Compilation finishes before browser workers
start; Playwright sends SIGTERM and allows the wrapper to stop its owned server.
Run browser lanes sequentially because they share the `.next` build directory.

To qualify shutdown, run these local controls separately from the repository
root with Docker and the browser prerequisites available. Run the normal
workbench journey as a separate positive control.

```sh
node scripts/check-e2e-interruption.mjs allocation
node scripts/check-e2e-interruption.mjs seed
node scripts/check-e2e-interruption.mjs selected-seed
pnpm --filter maister-web test:e2e --project=authed e2e/workbench-git.spec.ts
node scripts/check-e2e-interruption.mjs browser
```

The wrapper starts the installed Playwright CLI directly under Node. On
interruption it forwards SIGINT to the controller so Playwright can shut
down workers, global fixtures and its Web server. The original wrapper
signal determines its status. Preparation children have five seconds to
exit. The controller also owns Playwright's 35-second Web shutdown
window, which contains the fixture's 30-second stop and the application's
25-second deadline. The wrapper escalates after that window plus the
five-second child grace. The final independent sweep still fails on leaks.
Browser servers opt out of built-in remote package discovery with
`MAISTER_DEFAULT_PACKAGE_SOURCES=""`. Package journeys provision their
own sources and exercise discovery and installation explicitly.

The harness sends SIGTERM to its own wrapper during allocation, immediately
after seed registration or after authenticated setup. It requires exit 143,
a clean process sweep, no live invocation members, removal of the worktree
and browser roots, one matching database stop and no container with that ID.
It never removes a resource to make an assertion pass. Keep the private
evidence path printed at startup for investigation. Missing boundary events
fail the control. A teardown failure must preserve the first child exit code.

```mermaid
sequenceDiagram
  participant Wrapper as E2E wrapper
  participant Helper
  participant Preparation as E2E preparation
  participant Postgres
  participant Playwright
  Wrapper->>Helper: start bare pgvector database
  Wrapper->>Preparation: prepare E2E database with ephemeral DB_URL
  Preparation->>Postgres: apply main migrations
  Preparation->>Postgres: apply Brain migrations
  Preparation->>Postgres: seed E2E fixtures
  Wrapper->>Playwright: start with ephemeral DB_URL
  alt Playwright exits normally
    Playwright-->>Wrapper: exit observed
  else SIGINT or SIGTERM
    Wrapper->>Playwright: request controller SIGINT, then SIGKILL the group if the shutdown deadline expires
    Playwright-->>Wrapper: process-group exit observed
  end
  Wrapper->>Wrapper: release invocation processes and containers
  Wrapper->>Wrapper: prove quiescence, clean linked worktrees while parent Git roots exist
  Wrapper->>Wrapper: recheck quiescence, then remove registered roots
  Note over Wrapper,Helper: Cleanup failure retains parent roots, database stop is still attempted
  Wrapper->>Helper: stop database in finally
  Helper->>Helper: end Pool before stopping container
```

Git cleanup belongs to the wrapper after Playwright/Web shutdown, not a
Playwright `globalTeardown`. Its `releaseInvocation` override passes
`cleanupTestWorktrees` as the `removeInvocationRoots` `beforeRootRemoval`
callback. Exact invocation process quiescence is checked before and after that
callback. A Git cleanup or quiescence failure preserves registered parent roots
and ownership markers, fails the lane, and still reaches database teardown.
The combined browser lane qualifies this cleanup order locally; hosted
qualification remains separate.

## Validation on a shared host

For a 4-vCPU host with approximately 8 GiB available to validation, set
[`MAISTER_MAX_CONCURRENT_HEAVY_CHECKS=1`](../configuration.md#concurrent-heavy-checks)
in the task environment to serialize marked commands across worktrees. Start with two
unit workers and one database/browser/process worker. Configure the optional
[worker limit](../configuration.md#test-worker-limit) on commands executed by
the MAIster task; ordinary local invocations retain their defaults.

A queued launcher writes `heavy_check_waiting` on contention and once per
minute while waiting. Match its PID with `heavy_check_acquired` for the
zero-based slot and monotonic `waitMs`. Report that interval separately
from test duration. A cancelled waiter has no acquisition receipt.
Uncontended launches stay silent.

```sh
MAISTER_TEST_MAX_WORKERS=2 pnpm --filter maister-web test:unit
MAISTER_TEST_MAX_WORKERS=2 pnpm --filter @maister/supervisor test:unit
MAISTER_TEST_MAX_WORKERS=1 pnpm --filter @maister/mcp test
NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter maister-web typecheck
MAISTER_BUILD_MAX_WORKERS=1 NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter maister-web build
```

For focused validation, select the relevant existing files with Vitest or
Playwright. For broad integration validation, run each owner once. Set the
variables below in that job so fixture builds inherit the same budget.
Leave them unset for ordinary local work.

Docker builds need an explicit build argument because the host environment is
not inherited by build stages:
`docker build --target production --build-arg MAISTER_BUILD_MAX_WORKERS=1 .`.
CI passes its worker setting through this argument as well.

```sh
export MAISTER_TEST_MAX_WORKERS=1
export MAISTER_BUILD_MAX_WORKERS=1
export NODE_OPTIONS=--max-old-space-size=4096
pnpm validate:requirements
pnpm --silent test:inventory
pnpm --filter maister-web test:integration:ab
pnpm --filter maister-web test:integration:external
pnpm --filter maister-web test:integration:remainder
node --input-type=module -e 'import {runStageAbLane} from "./scripts/run-stage-ab-tests.mjs"; import {isolationPreflightFiles} from "./scripts/isolation-ci-evidence.mjs"; await runStageAbLane({slice:"isolation",files:isolationPreflightFiles})'
pnpm --filter maister-web test:integration:isolation
pnpm --filter @maister/supervisor test:integration
pnpm --filter @maister/mcp test:integration
pnpm --filter maister-web test:e2e
pnpm --filter maister-web test:e2e:execution-ab
pnpm --filter maister-web test:e2e:librarian
```

Isolation needs the supported kernel driver described below. Its CI preflight
remains a separate prerequisite. Live-provider and load qualification remain
explicit opt-ins, with their existing credentials and environment gates.
Load, live-provider, external-package and deployment qualification lives in
`*.qualification.test.ts` files under the separate `qualification` project.
Select the relevant file with `pnpm --filter maister-web test:qualification
<file>` and provide that suite's inputs. Missing inputs fail the selected
qualification. The E2E wrapper
builds Web before Playwright starts. The server fixture verifies the build
against the invocation and checkout at startup. The web-server deadline
covers process startup and readiness. The default Playwright configuration
accepts `E2E_WEB_SERVER_TIMEOUT_MS` to override that deadline. Default E2E,
Studio catalog delivery, and the Web integration runner used by the A/B shards
and the remainder build the bundled MCP facade from the checkout before tests
start.
`test:integration` still selects the complete web integration project; do not
run it in addition to the partitioned commands above. The remainder discovers
new ordinary integration files automatically, excludes files owned by External,
A/B, isolation and preflight, and uses the existing invocation cleanup/report
validator. The partition test requires complete, disjoint ownership of all
integration files. CI uses this remainder in its label-gated job.

The 4 GiB Node heap option applies to each Node process, not the process tree or
Docker. PostgreSQL's 512 MiB tmpfs is also not a whole-container memory limit.
These settings are a starting resource budget, not a verified 8 GiB peak-RSS
guarantee. A hard host budget requires resource limits on the executing service
and its test containers; several simultaneous MAIster tasks multiply usage.
Measure peak RSS, container memory and wall time on the actual VPS before
raising concurrency.

Production Next builds use `web/tsconfig.build.json`, excluding tests, fixtures
and test tools from their initial TypeScript program. Runtime imports and
generated route validators remain checked. `typecheck` retains the full
`tsconfig.json` program, including test code; run it as the separate validation
stage. This avoids repeating test type checking in every production/test-fixture
build without disabling the ordinary production type gate.

The ordinary browser lane has no automatic test retries and retains failure
traces. Live Librarian scenarios belong only to their dedicated configuration.
An empty Vitest selection fails in all three packages.

### External clients and packaged MCP

The mandatory External command reads Web integration keys from
`scripts/external-case-inventory.json`. The same invocation owns the MCP build,
production Web build, reaper, workers and report. A fresh report must pass
the complete suite validator, External requirement and transport checks and
the reviewed title inventory in `scripts/external-integration-titles.json`.
For an intentional change, compare the complete old and new reports and
record the preserved witness before updating counts or digests. Inspect
`node scripts/vitest-case-inventory.mjs <report>` from the repository root.
Each digest covers sorted ancestor and leaf titles with repetitions. Static
discovery can retain unexpanded parameter names and cannot approve the result.

Run `pnpm --filter maister-web test:integration app/api/v1/ext/__tests__/mcp-packaged.integration.test.ts` for the external client journeys. The Web package builds the facade before Vitest starts. Each transport uses an isolated database clone, production Web, a Supervisor with a controlled ACP process, and clients with issued bearer tokens. The fixture owns setup and observer enrollment. Public clients discover resources, use HTTP for file bytes, and reconcile through the operation ledger or the owning service. The local webhook receiver checks the signature and correlates the event with its destination revision. These checks do not qualify live providers or physical remote hosts.

The separate `pnpm --filter @maister/mcp test:integration` suite checks wire behavior without Docker. Keep database-backed scenarios in the Web integration inventory. Serialize separate invocations that rebuild `web/.next`.

CI checks the primary test IDs of [implemented external requirements](external-api-mcp-traceability.md) against actual JSON results with `scripts/validate-external-collection.mjs`.

- The Docker-free `lint-typecheck-unit` job collects Web and MCP unit tests and MCP wire tests and validates both documentation locales.
- The mandatory `external-api-integration` job runs 42 suites covering the external API, packaged MCP (15 client journeys and three isolation journeys on each of `stdio` and `http`) and migrations. It checks the full title inventory and runs `validate-external-collection.mjs integration`. All four agent-question suites are mandatory. The lifecycle suite owns `IT-EXTH-02`. The assigned-checkpoint, assigned-response and writable-resume suites have explicit paths with empty External ID maps. Their full title inventories enforce coverage independently of primary IDs.
- The mandatory `external-browser-acceptance` job runs the external browser acceptance specs (`run-schedules`, `m16-external-operations`, `r1-structured-ask`, `scratch-detail`) and validates `validate-external-collection.mjs browser`.
- The `integration` PR label additionally enables the wider Web integration remainder and full Playwright suite.

Skipped, filtered and flaky primary cases fail collection. Planned rows and separate provider, host and deployment checks remain open until qualified independently.

## A/B stabilization isolation and fault injection (implemented; final S5.2 qualification open)

**As built.** `web/test-support/filesystem-ownership.ts` is the operation-scoped scanner: it parses every production source (`.ts/.tsx/.mts/.cts/.js/.mjs/.cjs` under `app`, `lib`, `components`, `scripts`, `i18n`, `config`, `types`, the top-level entrypoints and the shared `../runtime`), role-tags test sources instead of dropping them, resolves `node:fs`, `node:fs/promises`, `node:child_process` and `node:sqlite` bindings through import aliases, `require`/`createRequire`/dynamic-import forms, destructuring and `promisify`, records each callsite as `{source, enclosing function, callee, operation, literal command}`, reports value uses it cannot resolve to a call as `unresolved`, and closes "performs a filesystem effect" over each module's local calls to enumerate exported wrappers. The inventory (`web/lib/execution-host/__tests__/fixtures/runtime-data-boundary-inventory.ts`) classifies 537 callsites in 110 modules and 261 wrappers in 80 modules; wrappers flagged path-generic (`atomicWriteJson`, the config/package loaders, …) have every caller enumerated, and the guard (`runtime-data-boundary-inventory.test.ts`) fails on any unclassified callsite, stale entry, `supervisor-runtime` class, `watch` operation or unexplained unresolved use, and carries three mutation cases (a host-runtime read injected into an already classified mixed file, a new call of a path-generic wrapper, an fs-using `.tsx` page and script). RED evidence: the previous file-level guard, brought current with the tree, passed 4/4 with the same host read injected into an allow-listed file.

`web/test-support/process-isolation.ts` resolves the kernel isolation driver this host can enforce (macOS `sandbox-exec`, denial = `EPERM`; the implemented Linux Bubblewrap driver uses explicit mount/user/PID namespaces, denial = `ENOENT`, and an unsupported host fails loudly; remaining lifecycle and hosted qualification are described below) and `web/test-support/real-web.ts` starts the production web (`next build` of the checked-out tree, `server.ts`, production `instrumentation.ts` boot) in its own process group under that driver, with a credentials sign-in over the production Auth.js endpoints. `web/test-support/__tests__/execution-ab-isolation.integration.test.ts` (4/4) is AT-16's core: disjoint private roots for web and supervisor with only the worktrees root shared; the web identity is denied the host's sentinel and its live `state.sqlite` while the harness and the host keep them; a scratch launch with an upload completes through HTTP/Postgres with the real host executing the prompt; the object reads back under the AB-12 policy with the transcript; a SIGKILLed web restarts through production initialization under the same isolation, serves the same history and bytes, and completes a further turn on the still-live host session. It runs alone (`node scripts/run-stage-ab-tests.mjs isolation`, serial slice) with `MAISTER_TEST_EVIDENCE_DIR` keeping build/web/supervisor logs outside the worktree.

### S5.2 close-out protocol (as built; hosted CI qualification pending)

The real `sandbox-exec` driver runs in six independent GitHub `macos-15-intel`
jobs with Node 24.22.3 and a pinned Colima/Lima Docker runtime. Each job runs
serially. The local owner Mac is ARM64 and keeps its existing driver;
no Rosetta requirement is imposed locally. The Intel pin is for the hosted
container-runtime recipe. The Linux uid/mount-namespace driver and separate-user
Linux deployment remain S5.3. Unsupported drivers fail loudly. The negative
control expects the driver's documented errno (macOS EPERM); the host positive
control and HTTP readback must still succeed. Testcontainers uses only
`pg-container.ts`, with real runtime/port reachability proved before the lane.
Each job runs an independent real-driver/PostgreSQL preflight before its production build, then its explicit isolation part. The runner enforces the per-file required-case manifest and rejects missing, duplicate, skipped or failed controls. CI uploads the actual `vitest.json`, safe traces and timings; total cold
setup/build/tests/cleanup/upload must measure below 60 minutes. Missing runner
execution or an unavailable kernel driver is unqualified, never a local-pass
substitute. Qualification records revision, image, architecture and Node version.

The implemented invocation lifecycle preserves roots across restart and disposes
of them only after the last owned process using them is dead.
Fixture cleanup logs each failed stage with its nested error before aggregating
the failure. A refused process-group signal records the inspected identities
(PID, start identity, group and ownership flags), never argv or environment
contents; it remains a failure and grants no authority to signal that group.

```mermaid
stateDiagram-v2
  [*] --> Allocated
  Allocated --> Registered: ownership marker before content
  Registered --> Ready: identified process and health
  Registered --> Stopping: startup failure
  Ready --> Stopping: stop, worker death, or lane signal
  Stopping --> Reaped: owned processes confirmed dead
  Reaped --> Registered: restart retains roots
  Reaped --> RootsRemoved: terminal disposal
  Stopping --> CleanupFailed: surviving or unverifiable process
  Reaped --> CleanupFailed: root removal fails
  RootsRemoved --> [*]
  CleanupFailed --> [*]: nonzero lane and retained evidence
```

`web/test-support/supervisor-fault-proxy.ts` implements an HTTP-aware
TCP proxy on loopback between the production web and the real supervisor.
Production web receives `MAISTER_SUPERVISOR_URL=proxy.url`; the proxy alone
forwards to the real supervisor. Harness-only receipt/health/metadata probes
use the real supervisor URL and are separately attributed. Observe one stable
`hostKey`, with boot ID changing only on an actual supervisor restart.
Never proxy SQLite or host filesystem operations.

Its typed selector includes `{caseId, method, path, commandId, assignmentEpoch}` (or
`objectId`/`streamId` for those protocols), an explicit action type, and
explicit operations `arm`, `awaitReached`, `release`, `cut`, `ownedProcessKilled`, `assertDrained`,
`close`. Capture an auto-minted command ID from its durable row/envelope before
forwarding it; never reconstruct it from timing. Pass unselected traffic
unchanged. Keep bounded metadata/frame buffers and redact bodies/secrets.

Distinguish a single-shot hold/cut from a persistent partition. P1 consumes one
ACK-drop action and observes the downstream response socket close with no
headers sent and no completed response. A later receipt lookup alone is not
proof of ACK loss: normal reconciliation can issue that lookup after an ACK. P2 keeps dropping **every retry ACK for the selected command**
and blocking its receipt route until explicit release; each matched attempt is
counted without consuming the partition. Duplicate single-shot consumption is
an error; repeated matches on a persistent partition are expected. No boolean
multi-mode helper: use typed actions with separate handlers.

P1 follows the application claim observed at B2 through the single committed
write. Each token identifies one attempt. The disposable database records
committed token changes so a successor must prove lease expiry or a service
retry with a due retry deadline. The command ID and request digest remain
fixed, with one adapter prompt, one application and one transcript result.

D3's fault frontier holds the exact seal event while
the real upload command completes successfully. ACK evidence records seal
metadata but cannot promote the pending catalogue row; only event evidence
can do that. Assert pending state with no source event before releasing SSE
into the scoped database write barrier. Terminate that identified projector
backend, then prove effect/cursor rollback and exactly one successor projection
without a new event. Retain final POST 202. Holding HTTP ACKs throughout this
proof would exhaust the independent ten-second wire deadlines and inject an
unrelated upload failure. B4 uses the same ACK-before-event positive control,
then its original scoped catalogue-write barrier and authorized readback.
A rejected launch must surface its HTTP or launch-stream error while waiting for a barrier;
an unreached proxy cannot explain a failure that precedes all upload traffic.
Failure diagnostics retain the owned PostgreSQL container's state,
restart/OOM indicators and database name. Omit the connection URL. Read
up to 200 Docker log lines with a three-second deadline and keep at most
64 KiB. The three serialized log strings together use at most 96 KiB,
including JSON escapes, with 16 KiB each for Web and Supervisor.
Docker metadata and the compact JSON envelope bring the limit to 100 KiB.
Check `metadataTruncated` and the log truncation flags before inferring an event was absent. Keep the original
failure when diagnostics fail and close the fixture on every path.

For Scratch dispatch recovery, match the adapter's complete prompt record to
the assignment epoch, incarnation and target session before signalling a
verified process. Keep worker admission separate from completion after a
consumer lease expires. The `scratch-recovery-progress` event records state
transitions for the new command without the prompt payload. Confirm the
logical operation key, original payload, final dialog and first eligible
worker ticks in the owning scenario.

Persistent `hold-responses` remains available for actual response-partition
controls, with bounded retained bytes and observations. An upstream `ECONNRESET` from an owned
supervisor death is forwarded as a reset, not recorded as a proxy defect. A
single-shot client's early close is an error unless the test records its owned
process kill before disposal; persistent receipt/response partitions tolerate
individual request expiry without disposing the partition.

Ordinary downstream cancellation is transport evidence: an aborted upload's
`ECONNRESET` and SSE write callbacks reporting `EPIPE`, `ECONNRESET`,
`ECANCELED` or `ERR_STREAM_DESTROYED` close that response without poisoning
the proxy. Structured disconnect metadata remains visible. Forwarding errors
are classified even after downstream closure, so malformed buffered SSE,
frame limits and unresolved barriers still fail `assertDrained`/`close`.
Each proxy owns a keep-alive agent and both ends of its forwarded traffic.
Concurrent shutdown callers share one result. Stop intake, abort outstanding
waits, close idle and streaming sockets, then check forwarding and barrier
failures. A sibling proxy can keep serving the same Supervisor.
`supervisor-fault-proxy.integration.test.ts` checks hop headers, independent
shutdown, upload cancellation, SSE reconnect and parser/barrier refusal
before and after client cancellation.

D1 drives checkpointing through the existing authenticated `POST /api/cron/gc`
endpoint and its durable scheduler claim, after observing the unavailable
permission response and again after supervisor restart. The standalone legacy
30-second sweeper is not a production boot hook. The fixture only arranges the
run's past keepalive deadline and configures the normal cron credential; it does
not invoke reducers, add a timer or implement S5.3's permission deadline.

Barrier states: `armed → reached → released | owned_process_killed`.
An explicit drop/cut is a release with that recorded fault disposition, not an
untracked socket close. An unresolved barrier still fails disposal after connection cleanup.
`unreached`, `unreleased`, selector mismatch, client abort without disposition,
or invalid repeated single-shot consumption fails the test. `finally` destroys sockets,
rejects pending waits, releases DB locks and removes test triggers while retaining
the original failure. Timeout diagnoses failure; it never releases a barrier or
proves a window. Production retry deadlines and lease expiry still run normally.

The ordinary bounded-output owner must observe both real server response-spool
reservations throughout read-cap exhaustion, cancellation and the held busy
response. An unread Node HTTP response alone does not prove server occupancy:
kernel buffering can let the server finish its stream. The test transport holds
two loopback connections with bounded per-socket receive buffers, consumes only
HTTP headers, and joins its invocation-owned native child when releasing them.
The same two 8 MiB spool identities must remain until release and disappear
before the recovery read. Forced child containment fails the fixture. Failed
synthetic commands are removed by exact command/run/owner identity before the
projection worker restarts; pending assertions are joined and cleanup failures
retain the original error. These controls preserve the existing 26 cases,
production retry policy and deadlines.

The ordinary package-publish fixture supplies Git author identity per command
through the existing Git fixture helper. Its bare remotes live beneath its
registered canonical temporary home. Teardown attempts every owned resource,
then verifies every allocated bare path is absent before invocation containment.
A later root sweep cannot turn a fixture leak into passing acceptance. The
existing ten publish cases and real Git/PostgreSQL behavior remain the owners.

| ID / required window | Mechanism and owning scope | Mandatory evidence before action |
| --- | --- | --- |
| B1 host acceptance / before HTTP ACK | Hold the exact upstream command response before any downstream ACK bytes; direct receipt lookup confirms committed acceptance; explicitly drop the downstream connection. | Same command ID/request digest on host receipt; no downstream ACK; host remains healthy. |
| B2 canonical commit / before owner apply | Test-only, row-scoped trigger in the disposable PG database at the selected owner's domain write; harness holds its advisory key. Use separate observer connection. Do not hold a broad run-row lock that also blocks ingest. | Canonical terminal row visible to observer; claim belongs to intended worker; `pg_locks` waiter identified; domain result and `completion_applied_at` absent. |
| B3 consumer claim / before failing apply | Scoped projector-domain-write trigger after committed consumer claim; identify waiting backend and terminate that exact backend or the owned web PGID. | Durable consumer claim/token + `pg_stat_activity`/`pg_locks` waiter; failure rolls back effect and cursor together. |
| B4 object seal / before catalogue ACK | Hold target upload response and target seal-event delivery, or block the exact catalogue reducer with a scoped PG trigger. Define ACK as manager catalogue commit; upload response alone is not this boundary. | Direct host metadata proves sealed generation/hash; manager catalogue still pending; neither HTTP nor SSE has bypassed the barrier. |

DB barrier helper: `web/test-support/fault-barriers.ts`, extracting only needed
patterns from `web/lib/execution-host/events/__tests__/event-claim-lock.integration.test.ts:298–325,402–484`.
Each lock key is unique to invocation/case/resource; triggers match that same
resource. `projectionTransaction` has a real 5-second cumulative deadline:
after observing the waiter, release or kill within it. Hold long partitions in
the network proxy, never inside these transactions. If the deadline expires
before the chosen action, fail the control as a missed window.

Authorship is mandatory: reuse `durable-workers-ledger.ts` and existing
ADR-176/177 witnesses; record worker/boot/claim owner and exact terminal evidence
digest. Where claims are cleared on commit, a disposable-PG audit trigger records
the successful writer transaction and the null→timestamp application edge.
Do not seed expected final outcomes or invoke recovery/apply directly from the
harness in a production control. Claim count may exceed one after recovery;
committed domain result and completion application must be singular. Assert
successor/current rows as well as the source command, not just a pass log.

The runner mints a fresh `MAISTER_TEST_WORKTREE_INVOCATION_ID` **before** spawning
Vitest and propagates it unchanged to every descendant. Do not adopt a caller's
possibly shared ID as cleanup authority. Nested O-controls get their own runner
ID. Preserve `vitest.workspace.ts` standalone behavior, but its fallback minting
must not replace the runner's ID. Per-worker root suffixes do not change the
environment tag used by the sweep.

**Build ownership is separate from process ownership.** `real-web.ts`
keys its `.next` build stamp by invocation ID and returns a verified
`ProductionWebBuild` handle (revision, build ID, artifact path, invocation ID)
for nested controls. `startRealWeb` validates the handle before reuse, so a
nested O-control neither rebuilds nor mutates a running web's `.next`.
The fixture invokes the same default Next production bundler as the package
build and Docker image, including the configured Turbopack aliases. It must not
force an alternate webpack graph. The separate source typecheck gate remains
required when the fixture sets `MAISTER_TEST_WEB_BUILD=1`.
All nested cleanup invocations reuse the outer lane's one build,
but retain separate cleanup IDs and ports. No unverified skip-build flag and no
production server change. Register build subprocesses too. Build-lock ownership
uses PID/start identity: reclaim a proved dead owner rather than waiting for the
current age-only stale threshold. A published symlink whose owner identity is
missing fails immediately with the lock target and original filesystem cause;
it is preserved for explicit reconciliation. Missing identity never proves a
dead owner and must not cause an unbounded acquisition retry. The existing
O-build-lock control owns both dead-owner reclamation and this refusal, using
a real bounded child process. Never delete the worktree's `.next` as a temp
root. A startup-failure/worker-death control must prove no build descendant or
dead-owner lock obstructs the next run.

`process-invocation.ts` keeps its resource ledger outside disposable roots: atomic per-resource
records avoid shared-file lost updates. Record process PID/PGID, UID, start time,
role, expected parent identity, root ownership and boot/case identity before
reporting readiness. Root ownership records precede content. Enumerate live
processes by OS environment data, match the **exact environment entry** and
validate start identity before signaling; a command-line substring is not
environment ownership. Linux can read `/proc/<pid>/environ`; macOS needs an
environment-aware reader (e.g. `sysctl KERN_PROCARGS2`, with the argv/env split
parsed explicitly), bundled in test support and qualified on the CI image.
Failure to inspect an owned candidate is an error, not an empty process list.
Do not print collected environments. No `pgrep -f` or binary-name kill.

The macOS implementation uses the bundled `process-environment.c` reader;
its compilation is itself owned by a parent-death wrapper. The process reader
retains bounded native inspection diagnostics (PID, syscall stage, result,
expected size and errno), including successful-reader omissions; neither argv
nor environment bytes enter those diagnostics. Inspection failure still refuses
ownership and cleanup. Records use the second kernel read's current parent,
group and status after revalidating PID, UID and start identity. Full environment
scan failures retain at most 16 numeric diagnostics plus an omitted count.
A transient `KERN_PROCARGS2` read/parse `EINVAL` permits three total attempts
per environment entry, separated by 1 ms,
with bounded numeric retry diagnostics. A successful retry still needs the
exact environment tag and final kernel PID/UID/start-identity check before
publishing a row or excluding an inspector helper. Persistent `EINVAL`, access
denial and an actual foreign tag never grant signal authority. If the separate
inspector-tag read fails, a successful ownership-tag read cannot authorize a
signal: the emitted row remains uninspectable. O-identity
injects transient and persistent read errors for a real child while retaining
real kernel identities and verifies both successful owned cleanup and refusal.
The existing O-identity control schedules real child `setpgid`/`SIGSTOP` and
exit transitions around those reads; no synthetic ownership fields are used.
The real sandbox-denial control verifies actionable
diagnostics and that the inspected child survives the refusal.
An inspector command terminated by `SIGPIPE` or killed by its own
30-second per-command deadline (`killed: true`, `signal: "SIGTERM"`, `code: null`)
permits one fresh command attempt,
with the same selected PIDs, 30-second per-command deadline and 4 MiB output
bound. The failed command's bytes never establish identity or ownership. Only
the complete replacement read, including its kernel identity and exact tag
checks, can authorize a signal. A second transport or deadline failure, an
external `SIGTERM` (`killed: false`), any other command
failure, malformed output and unreadable live identities remain fatal. Structured
failure diagnostics retain attempt, elapsed time, exit code, signal and `killed`
without argv or environment bytes. O-identity controls both a recovered real
native read and exhausted `SIGPIPE`, and retains the foreign child's identity.
The fixture watchdog checks parent and runner identities immediately and every 500 ms; owned-group
termination, including a TERM-resistant adapter, is verified within five seconds.
`execution-ab-process-cleanup.integration.test.ts` runs 13 controls in the serial
isolation slice. Local ARM64 qualification passed the full 40-case/six-suite
slice in 836.089 s with zero sweep leaks. Sweep-disabled and watchdog-disabled
controls each fail their independent owning assertion. The Linux environment
reader and parent-death wrapper passed the real Linux ARM64/Node 24.19 container
smoke (`linux-helper-final.log`), including exact-tag sibling protection and
542 ms parent-death termination without a sweep. Hosted Intel CI is still
pending; the Linux isolation driver remains S5.3.

Container ownership is independent of Ryuk's shared session. The shared
`pg-container.ts` constructor records allocation before start, labels its
container with `maister.test.invocation=<minted ID>`, then records the returned
container ID. After owned client processes have exited, terminal runner cleanup
enumerates only that exact label, revalidates it and removes only those IDs.
This also covers death between Docker creation and ledger registration. Normal
pool-before-container teardown remains first; a container found by the terminal
runner cleanup is a failed lane even when removal succeeds. After runner
SIGKILL, the surviving outer control/CI finalizer performs this same recorded
cleanup after proving watchdog termination. Never prune a shared Docker daemon
or stop its shared Ryuk container. The installed Testcontainers implementation
can reuse one reaper across invocations; its liveness is not per-lane evidence.

Rejected database acquisition must reclaim its own allocation before returning
the original startup error. A per-allocation UUID label, assigned before Docker
creation, distinguishes that allocation from live sibling databases sharing the
invocation. Cleanup includes containers still in `created` state, rechecks the
label on each full container ID and verifies absence after removal. Inspection
or removal failure is retained alongside the startup error. This does not retry
startup or turn a Docker prerequisite failure into a successful test. Terminal
invocation cleanup remains the crash backstop and still fails on any survivor.

Ordinary PostgreSQL fixtures use this shared acquisition boundary. The native
`reaper-database-worker.mjs` is an independent SDK/Ryuk witness: O-reaper
deliberately leaves its first database alive after worker SIGKILL. It registers
allocation and labels ownership before start. The two throwaway database
workers use 128 MiB tmpfs mounts for their data directories. The fixture leaves
reaping and discovery of failed allocations to the owning runner instead of using the shared helper's
immediate rejected-acquisition cleanup. If it fails before publishing readiness,
strict terminal cleanup discovers any labelled survivor and fails the lane;
containment never turns that failed control green.

Before spawning disposable web/isolation Vitest workers, the A/B runner acquires the public
Testcontainers reaper through `lane-reaper.ts`. Its retained unreferenced socket
lasts until the actual runner process exits, including terminal invocation
cleanup; returning from `runStageAbLane` does not end the lease. Unavailable or
disabled reaping fails explicitly before workers start. Acquisition has the
existing lane Docker-probe deadline and is interrupted by runner SIGINT/TERM.
This bounds rejection before worker spawn. Testcontainers exposes no cancellation
API for an already started `getReaper`; every actual runner entry terminates its
process on acquisition failure. The guard prevents runtime discovery that finishes
after rejection from starting reaper acquisition.
The supervisor-only lane retains its Docker-free process/SQLite contract.
The shared reaper is never an invocation-owned deletion target. The separate web owner
`execution-ab-reaper.integration.test.ts` kills a real PostgreSQL worker, waits
beyond Ryuk's reconnect grace, verifies the same reaper survives and a second
worker queries real PostgreSQL, then removes only exact invocation-labelled
resources. It also holds an actual Docker `/info` response to prove deadline
and owner interruption, then releases that response and refuses a late reaper
lookup. These controls forward real Docker bytes through its configured Unix
endpoint. Lease-removal falsification requires a quiet daemon: another live
Testcontainers client can otherwise keep shared Ryuk alive and mask removal.
Ordinary direct Vitest execution enters the same real A/B runner
with a private invocation minted by its parent before spawn, so timeout or
early runner death still permits exact process/container cleanup. A supplied
invocation must match the runner's inherited private capability. The direct
control calls `createInvocation` for this lane, preserving the outer generic
Vitest invocation and sibling suites.

Sweep authority is exactly one minted invocation ID. Exclude the runner and its
short-lived inspection helpers explicitly. Validate registered groups and their
members before group signals; escaped tagged descendants are also caught by the
environment scan. Any mixed/unverifiable group fails closed for group signaling;
terminate only individually verified owned PIDs and report the anomaly. PID/PGID
reuse, permission errors and unexpected owners never authorize wider cleanup.

Three enforcement levels:

1. **Runner:** await cleanup in `finally` and SIGINT/SIGTERM/error paths; async
   cleanup cannot live in Node's synchronous `exit` callback. Forward signals to
   the owned Vitest group, wait bounded grace, discover tagged survivors, report
   each, TERM/KILL as needed, and recheck. Any survivor discovered by the final
   sweep makes the lane non-zero even if killed successfully. Preserve an
   original failed exit/signal and combine cleanup diagnostics, not mask it.
   Spawn errors, reporter parse errors, missing reports and discovery failures
   still sweep. Signals are handled idempotently, with bounded escalation.
2. **Fixture parent death:** preload a watchdog only through test-support spawn
   arguments (`--import` test-support module), preserving the direct production
   Node child and its detached process group. Do not interpose a pnpm/tsx shim.
   Capture expected parent and runner identities before boot, check immediately
   and then on a bounded poll; macOS reparenting to PID 1 or loss of either owner
   terminates the owned group. Runner death must also be detected while a Vitest
   worker remains alive. Linux uses the same poll for this increment. Parent-loss
   handling uses immediate group SIGKILL after identity validation: a preload
   cannot TERM itself and reliably remain alive to escalate against resistant
   adapters. Ordinary fixture SIGTERM/drain tests retain their existing behavior.
   Termination reaches adapter descendants, not only the supervisor leader. Production
   `supervisor/src/main.ts` and `web/server.ts` stay untouched. Polling here is
   test-process liveness only, not a product state-transition mechanism.
   Pass expected identities via test-only spawn metadata, not production config.
   Also preload the owned Vitest Node entrypoint from the test runner so runner
   SIGKILL does not leave its worker group alive. The outer O-control observes
   self-termination of worker and fixture groups; emergency cleanup is only
   containment after a failed assertion, never the evidence of success.
3. **Roots:** remove only invocation-owned runtime/worktree roots after groups
   are confirmed dead **and the fixture/invocation is terminal**. A kill for
   `restart()` preserves the same roots and host identity. Track multiple live
   consumers before disposal; never remove a root still used by another owned
   web instance. Caller-supplied/shared roots are never recursively deleted
   without explicit ownership registration by their creating test.
   Store logs/report/ledger outside removable roots; copy default fixture logs
   before deletion. Parent-death cleanup and runner cleanup are idempotent.
   Never delete by `eh-web-rt-*` glob. Preserve ownership markers on failure so
   an explicit same-invocation recovery can retry; root deletion failure is red.
   E2E linked-worktree cleanup follows the [wrapper lifecycle](#e2e-lifecycle)
   before registered parent Git roots are removed.

Runner SIGKILL cannot execute a finalizer. The watchdog must handle its orphaned
fixture processes; normal/failure/catchable-signal runner paths own root cleanup.
On Darwin, a process-group signal can return `EPERM` after concurrent watchdog
termination leaves only zombies. Retirement may be acknowledged only after a
fresh kernel group catalogue proves there is no live member, including other
UIDs and inspector helpers. That proof grants no signal authority. A live member,
incomplete catalogue or inspection failure retains the original signal failure;
there is no per-PID permission fallback. Recorded survivors remain leaks even
when terminal containment subsequently reaps them.
For CI cancellation, `always()` cleanup consumes the same recorded invocation
ledger; do not promise cleanup after host power loss. O-controls must prove
their claimed boundaries separately rather than one mechanism masking another.
On runner SIGKILL, the outer control/CI finalizer removes that recorded
invocation's roots only after watchdog exits are proved. An uncontrolled manual
SIGKILL without a surviving owner can leave inert roots/ledger; document this
limit rather than pretending an uncatchable signal ran a finalizer. It must
leave no live owned process. Test-run success always requires zero owned roots.

Common log record: `{invocationId, caseName, event, role, pid, pgid, parentPid,
runtime, rootRole, rootId, bootId, outcome}` plus command/epoch/claim/barrier IDs
where relevant. INFO: start/stop/kill/release and sweep result; WARN: retries,
forced shutdown and detected survivors; ERROR: failed invariant/cleanup. Raw
temporary root paths may appear only in private evidence/ownership ledger;
publish role/opaque IDs and safe traces. Every failure carries bounded
supervisor/web `logTail`, proxy transcript and relevant ledger/PG observations.

`events/__tests__/event-claim-lock.integration.test.ts` also blocks a real stream
claim row, confirms its PostgreSQL lock waiter, and aborts before releasing the
barrier. It requires a typed cancellation, no SSE open, and immediate successor
claim acquisition; it does not extend shutdown or lease timeouts.

### S5.2 hosted CI repair contract (Implemented; hosted qualification pending)

The mandatory workflow runs the Web A/B inventory on Node 24.22.3 in
three shards with a 75-minute limit each. The selector assigns files by
manifest index modulo three. Flow and Agent prompt owners run on shards
1 and 2 respectively to keep their long setups apart. Runner tests check the disjoint union against
`laneSuites.web`. Runtime and supervisor A/B checks run on Node 24.22.3 and
26.13.1. These five Linux legs run `runtime:check`, keep unique artifacts and
upload their actual JSON reporter with `if-no-files-found: error`.

Node 26.13.1 has a separate Web unit job. Its compatibility job runs four
integration owners (host registration, event ingestion, production boot and
real supervisor lifecycle), then the complete execution A/B browser lane. It has one test/build
worker and a 4 GiB Node heap. This exercises the newer LTS without repeating the
entire expensive web A/B inventory. The deployment image remains on Node 24;
local results do not constitute hosted or image qualification.

The runner passes exactly its selected file list to Vitest and
`validateLaneReport`. The validator rejects absent, duplicate, unexpected,
empty, skipped and failed suites or cases. The `--shard` selector applies to
the Web lane. macOS isolation runs `--part 1/6` through `--part 6/6` serially
on separate VMs. A full macOS `isolation` run selects all ten suites.
The hosted Intel profile sets `MAISTER_PROJECTION_CONCURRENCY=1` to reduce
background use of the shared database pool during foreground calls.

The macOS split keeps each owning suite whole. The W06/W08 wait cases share
part 3's Web build with the durable workers. The wait suite uses a dedicated
PostgreSQL container with a volume and a fresh database per case. It verifies
the parked Run after the preparation prompt is applied, before the signal or
stop scenario begins. In part 2, D2a and D2b arm the proxy before launch and
start the request deadline once the Run's first session create is durable.
The held request or ACK must match that command ID and assignment epoch.
Part 5 runs the upload,
receipt and replay partitions. Part 6 runs AT-16 kernel isolation and P4
checkpoint fencing. Every Intel part uses the `cold-no-maps` profile to
compile production Web with `TURBO_TASKS_AVAILABLE_PARALLELISM=2` while the
two-vCPU Colima guest is running. For this profile, fixture builds with
`MAISTER_TEST_WEB_ON_DEMAND_ROUTES=1` use Turbopack nested async chunking
on the server to reduce duplication across dynamically imported modules.
These short-lived fixtures skip server minification, scope hoisting, and
export-name mangling (`turbopackScopeHoisting: false`,
`turbopackMangleExportNames: false`). This trades a larger `.next/server`
directory for a shorter, lower-memory cold build. Production builds also
exclude test harnesses, TypeScript sources, and dynamic runtime host paths
from per-route NFT manifests via `outputFileTracingExcludes` and
`/* turbopackIgnore: true */`. All six Intel parts set
`MAISTER_TEST_ISOLATION_SERVER_ROUTES=1`. Their production Next build uses
`--debug-build-paths` with the login probe and the Route Handler paths in
`web/test-support/real-web.ts`. These include Studio package lock refresh,
assistant launch and assistant messages for scratch dispatch in part 4.
When an isolation case needs another endpoint, extend that list and run the
owning suite with the same setting. Linux and browser lanes retain the
complete route tree. Client assets and release
builds keep their normal minification settings.
Fixture servers load built routes on demand, finish production startup
and answer `/login` before reporting readiness. Each
nested cleanup control starts its own real PostgreSQL container, supervisor
and Web process.

| Part | Owning suites | Required cases |
| --- | --- | --- |
| 1 | Process cleanup | 15 |
| 2 | Process death | 6 |
| 3 | Condition waits, durable-worker boot, durable-worker concurrency, capability finalization | 2 + 10 + 3 + 1 = 16 |
| 4 | Scratch dispatch | 10 |
| 5 | Upload, receipt and replay partitions | 5 |
| 6 | AT-16 kernel isolation and P4 checkpoint fencing | 4 + 1 = 5 |

All matrix jobs run independently. `run-isolation-ci-stage.mjs`
executes the selected stage through `runStageAbLane`, validates its exact case
names and writes an atomic receipt only after strict invocation cleanup returns
success. The receipt binds the outer reporter hash, invocation, source SHA,
repository/run/attempt, actual platform/architecture/Node, runner image,
serial concurrency, duration and budget. Each report artifact contains fixed
`preflight/` and `part/` paths; recursive nested cleanup-control reporters are
retained only as diagnostics. Artifact names include their part number to
prevent upload collisions. A separate `raw-reports` artifact
uploads existing direct outer reporters before runtime teardown, including
failed reports that cannot receive a success receipt. It never feeds the gate.

`execution-isolation-complete` requires all six macOS jobs to succeed,
including runtime cleanup and all uploads. It downloads the six validated
report artifacts and rejects missing or duplicate stages, altered hashes, wrong source/run,
non-Intel or wrong-Node evidence, failures/skips, cleanup failure, or incomplete
case-name sets. Its `execution-isolation-combined` artifact records six separate
preflights and the exact disjoint ten-suite/57-case union. Failed aggregation
retains a failed receipt; a green part cannot substitute for a missing part.
The actual hosted duration and remaining headroom still require inspection of
all six jobs and their timing diagnostics after owner push.

The current inventory contains the 44 R9 web files plus two harness owners,
partitioned into 23/23. The proxy cancellation/refusal owner and reaper lifetime
owner are appended, preserving all original shard assignments and acceptance
cases. Their three and one required case titles respectively are explicit in
the runner manifest. The R9 mandatory
owning suites include permission-crash-boundary and reconcile-sweep, migration
0192, CLI-driver-reconcile, scratch permission-terminal and incarnation-terminal,
and system-sweep-admission. The existing prompt-owner and gate suites remain
mandatory; the production dispatch-window controls belong to the serial slice.
This inventory fixes discovery, while the final hosted reports must still prove
both Node versions fit the unchanged budget.

The Librarian browser server builds with the same default production bundler
as the package build, Docker image and isolated real-web fixture. Its clean,
build and HTTP readiness remain inside Playwright's 180-second web-server
deadline. Pipe server stdout into the job log so a preparation timeout retains
its last observed phase. All 13 browser cases remain mandatory.

Each macOS Intel isolation job verifies SHA256 pins for Colima 0.10.3,
Lima 2.3.1, Docker CLI 29.10.1 and GNU timeout from coreutils 9.11.
The job starts its Colima `vz` guest with two vCPUs (`--cpu 2`) so guest
boot and preflight stay within budget without starving the four-vCPU host.
The provisioning script installs the Darwin x86_64 Docker binary and extracts
`gtimeout` from the Sonoma Intel bottle into the job's bin directory.
The job runs `runtime:check` before provisioning.
After that check, `scripts/setup-isolation-ci-compile-cache.mjs` creates a fresh
0700 Node compile-cache directory under the canonical job temporary root,
outside the evidence directory. An actual child on the selected Node must
prove cache activation, directory containment and persisted file-module cache
before the script publishes `NODE_COMPILE_CACHE` through `GITHUB_ENV`.
Disablement or an unavailable cache fails explicitly before provisioning.
The build, preflight and production fixtures inherit that job-local cache;
source and Node-version invalidation remain Node's responsibility. A cold
module graph still compiles the checked-out source, and SIGKILL cannot be
assumed to persist new entries. No cached application state or production
build is restored from a previous job. Cache files stay outside artifact
uploads and disappear with the ephemeral runner; only the bounded capability
receipt is logged. This job does not collect V8 coverage; other jobs and the
Linux driver environment retain their existing configuration. These semantics
follow the [pinned Node module-cache contract](https://nodejs.org/download/release/v24.19.0/docs/api/module.html#module-compile-cache).

The 15-minute setup step allows 540 seconds for the first `colima start`.
Only the following conditions permit one recovery attempt.

- If the outer timer expires while Lima waits for SSH with a DHCP lease deadline and no later
  `READY`, stop the profile within 45 seconds and restart it within 240 seconds.
- If Lima itself exits with code 1 before the first `READY`, require an SSH
  warning and driver shutdown for the DHCP lease deadline followed by a fatal
  status confirming `Running:false` and `Exiting:true`. Resume that stopped
  profile without another stop. Allow up to 540 seconds for the two boots
  still needed, within the same 825-second total startup budget.
- If the guest reaches `READY`, starts Docker and restarts the same instance
  but times out before the next `READY`, preserve the provisioned disk and
  its Docker group membership. Stop the profile within 45 seconds and resume
  it within 285 seconds total, including the stop.
- A transient image-download failure before the first `READY` permits a
  240-second retry for `connection reset by peer`, `connection timed out`,
  `i/o timeout` or `TLS handshake timeout`.

Each timeout allows 10 seconds for forced termination. Any other failure,
failed stop or failed recovery fails setup. Preflight and tests never retry.

Provisioning traces the downloaded pins, resolved
profile and status JSON; `DOCKER_HOST` uses Colima's reported host socket URI,
while `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE` names the VM-side
`/var/run/docker.sock`. Create the job-private `COLIMA_HOME` before any Colima
command; the pinned version ignores a nonexistent home. Create a separate
job-owned `LIMA_HOME` at the runtime root: the nested Colima path exceeds
Lima's SSH socket limit on the hosted runner. Resolve that home and require the
full pinned socket path to contain fewer than 104 UTF-8 bytes before downloads
or VM startup; an overlong path fails explicitly. The reported socket
must resolve to `COLIMA_HOME/maister-s52/docker.sock`; a foreign socket
refuses before Docker contact or environment publication. The VM declares
`1.1.1.1` as its sole upstream resolver and records the guest kernel, resolver
and dnsmasq configuration. This replaces the implicit gateway resolver, without
changing host or production DNS. Hosted reachability remains an executed gate;
a daemon `info` response does not prove registry access. The Intel preflight
pulls pgvector and the Ryuk image resolved by Web's installed Testcontainers
on the job-owned daemon. Both transfers are timed separately within the
600-second stage budget. Either pull failing stops the stage before workers.
The runner then has 30 seconds for Docker discovery and real Ryuk acquisition
combined. Deadline errors identify which of these operations was pending.
The 360-second I-CI case still starts its own container via Testcontainers,
migrates Main and Brain, queries PostgreSQL and closes the fixture. A
missing URI/socket or failed `docker version`/`info`
fails with a recorded cause. Report uploads are mandatory after successful
runtime setup, including on preflight or suite failure. If setup fails, the
job retains diagnostics and skips uploading nonexistent test reports.
Cleanup targets only the job-owned profile and
finishes before the diagnostics artifact is uploaded. Timing records setup,
preflight, suite, cleanup and the report-upload outcome; the hosted job result
records the diagnostics upload. The suite TERM deadline is at most 2340 seconds,
with 30 seconds each for forced termination and shell/trap completion inside
the 40-minute step and final job reserve. The I-CI preflight case has a
360-second deadline within its unchanged 10-minute step so cold PostgreSQL
container startup and migrations can finish; a timeout or leaked container
still fails the job. A syntax
check or local ARM run is not hosted proof.

S5.2 acceptance requires four complete web shard reports, both runtime and
supervisor legs, and all six green macOS isolation parts plus their combined gate on the same
pushed commit. Each part must supply its separate preflight and outer suite
report. Together they must contain exactly all ten suites and 57 required
cases, including the original six suites/40 cases, ten dispatch controls,
the R18 accepted-launch worker restart, Darwin helper retirement, the W06/W08
durable Flow wait restart and queued-stop controls, AC03 dependency restart and AC11 capability finalization.
Record the run URL, source SHA, runner image/architecture, artifact identities,
measured total duration (below 60 minutes) and remaining headroom before
marking S5.2 complete.
If a web shard exceeds its budget, retain the two-shard contract and leave
S5.2 open for a measured repartition decision; local multi-worker timings do
not qualify a one-worker hosted leg.
R9 adds `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` to
this serial manifest with ten required case names: seven S1 restart cuts, a
legacy unknown-delivery refusal, a live-dispatcher race and the S3 held-exit
transport control. The prior seven-suite Darwin manifest included the original 40 cases, ten
dispatch controls, the R18 worker restart and the native helper-retirement control.
Canonical ingestion fences the late old frame as
`stale_epoch`. The already-read stale terminal is covered separately by the
transactional consumer suite in the web lane.
If new controls enlarge the suite, extend the explicit manifest and remeasure
the Intel budget; do not infer a pass from the old 40-case total.

## A/B stabilization test lanes

S0 first writes complete requirements, route/message schemas, owner/refusal/recovery-window tables, state machines, schema constraints and primary acceptance mapping in the canonical docs. Mark missing behavior Designed, preserving accepted guarantees. No production implementation begins with unresolved required owner arms, a contradictory budget or an undefined destructive recovery window.

For every behavior task: **RED** executes its named primary scenario against the defect and records the discriminating failure; **GREEN** makes the minimal correction; **REFACTOR** stays within changed ownership boundaries while all affected tests remain green. If RED already passes, produce concrete counterevidence and update the finding, or prove the guard with a focused local mutation that the test kills. Do not weaken safety assertions to match broken behavior. No future-increment intentionally failing tests are committed as active tests in an earlier deployable increment.

Test inventory and mutation intent:

| Lane | Owner / runner | Planned file or existing suite to extend | Primary responsibility |
| --- | --- | --- | --- |
| Host output/pressure | E; supervisor Vitest `integration` | Existing `supervisor/src/__tests__/{runtime-event-outbox,runtime-event-pressure,runtime-storage,runtime-file-budget,output-memory}.integration.test.ts`; fixtures under `supervisor/test/fixtures/` | AT-01/02 with real ACP child, SQLite restart, actual bounded pipe behavior. |
| Canonical worker | E; web Vitest `integration` + real PG | Existing `web/lib/execution-host/events/__tests__/ingest.integration.test.ts`; new `projection-worker.integration.test.ts` | AT-03/04 real scheduling/claim/apply, first cursor failure, two consumers/runs, restart without new event. |
| Command reducer/transport | C/Q; web Vitest `integration` + real supervisor/PG | Existing `web/lib/execution-host/__tests__/{command-recovery,deliverer,lifecycle-regression}.integration.test.ts` | AT-06/07/08/10/17. Replace V3 receipt-only failure and keep V7b as minimum-runtime regression. |
| Owner restart | C; web Vitest `integration` + real peer/PG | New `web/lib/execution-host/__tests__/prompt-owner-recovery.integration.test.ts`, split by domain only when setup/size requires; existing gate/consensus/agent/scratch/sync suites | AT-05 full variant matrix; run real owner entrypoints, not invented fixture-only dispatch functions. |
| Object reconciliation/retention | O; web Vitest `integration` + PG/real peer | `runtime-object-retention.integration.test.ts`, real-peer `runtime-object-lifecycle.integration.test.ts` and `runtime-object-declarations-migration.integration.test.ts` under `web/lib/execution-host/__tests__/` | AT-09/14, event order and more-than-page retention, reference/delete race. S3.5 crash gaps: host restart completes sealed/tombstoned receipts and discards partial spools; the manager recovers lost upload/delete acknowledgements across a real restart and redelivers an accepted-but-effectless delete. S3.6 fair GC: protected pages, durable keyset wrap, reference-versus-delete race, delivery and required-evidence holds, lost-delete retry. |
| Host object integrity | O; supervisor Vitest `integration` | Existing `supervisor/src/__tests__/runtime-objects.integration.test.ts` | AT-13: 18 real-file/HTTP/SQLite cases cover distinct producer seals, no-follow/inode/hash checks, bounded response spools, concurrent mutation, cancellation, durable failure rollback and version-12 upgrade. AT-15 also verifies actual full/range digest headers. |
| Manager object integrity | O/Q; web Vitest `integration` + PG/real HTTP/host, Chromium | `supervisor-client-binary.integration.test.ts`, `runtime-object-lifecycle.integration.test.ts`, `e2e/execution-ab-content.spec.ts` | AT-15: actual body hashes, catalogue generation/representation agreement, malformed headers, compression/full-body fallback refusal, bounded spool/cancellation and typed truncated responses. |
| Historical upgrade | M; web Vitest `integration` + real PG/peer | Existing `web/scripts/__tests__/import-legacy-execution-data-plane.integration.test.ts`, `web/lib/db/__tests__/migration-0135-canonical-data-plane-cutover.integration.test.ts`; `web/lib/db/__tests__/staged-migrate-cli.integration.test.ts` and the pure `migration-stages.test.ts` (S4.1); `web/scripts/__tests__/legacy-import-inventory.integration.test.ts` and the pure `web/scripts/legacy-import/__tests__/{sources,inventory}.test.ts` (S4.2); `web/scripts/__tests__/legacy-import-copy.integration.test.ts` against a REAL supervisor booted in import mode, `web/lib/execution-host/__tests__/import-maintenance.test.ts`, and supervisor `src/__tests__/{import-admin,import-progress,import-manifest}.test.ts` + `import-listener.integration.test.ts` (S4.3); `web/scripts/__tests__/legacy-import-associate.integration.test.ts` (S4.4); new forward migration suite | AT-11 CLI invocation/interrupt/readback, complete historical source preservation, unchanged guards and fresh/upgrade paths. S4.1 covers the three operator stages end to end on a real 0130 baseline: additive stops before the destructive cut-over, a drifted ledger and an out-of-order stage refuse, active legacy work blocks the association stage, and the importer refuses outside its staged window. S4.2 adds the inventory phase: ordinary and nested step logs, scratch uploads and duplicate artifact references are accounted for rather than refused, an unclassified or non-regular source blocks the run, a missing association payload blocks its lane, an absent lane carries an inspected-empty proof, raw paths reach only the host-private manifest, and a changed source or an already-complete lane refuses. S4.3 adds the copy phase end to end: the operator CLI drives a real supervisor's maintenance socket, every inventoried source is sealed into an ordinary runtime object that reads back byte-exact through the normal content route, a partially committed item resumes at the host's offset instead of replaying, a re-run seals nothing, and a stale generation, a changed source or a request on the supervisor's TCP port refuses without touching a byte. The manifest digest both packages derive independently is pinned by one shared vector asserted verbatim on each side. S4.4 adds the association phase: an artifact locator and a scratch attachment are repointed at the objects their bytes became with every other column intact, a row edited after the inventory refuses and is left alone, an unsealed item refuses before any write, a re-run changes nothing, a multi-assignment scratch mirror is bound to the one assignment evidence proves owned it while an unevidenced one refuses — and the UNMODIFIED `0134` SQL, executed directly rather than through the migrator, refuses before the phase and succeeds after it with both assignments still present. S4.6 replaces the default one-shot path with the `rows` phase, exercised by the rewritten `web/scripts/__tests__/import-legacy-execution-data-plane.integration.test.ts`: a step log no longer refuses the run, the phase completes nothing and only advances the events cursor, a re-run is a no-op recognised from the rows' own identities even after a re-inventory, a directory that drifted from the freeze, a run the manifest never saw, a completed lane and rows that no longer match all refuse, and an invocation that names no phase refuses; the verify suite gains the two row-evidence refusals. S4.6 also proves, in the pure classifier and inventory suites and in the inventory CLI suite, that a file an artifact row references is inventoried as evidence whatever its name, while an unreferenced unrecognised file still blocks. AT-11 itself is `web/scripts/__tests__/legacy-import-cutover.integration.test.ts`: a Stage A installation built through 0130 by drizzle (so the ledger is the one an upgrade starts from) with ordinary, empty and >25 MiB logs, nested evidence, a produced `.tar.gz` artifact, two artifact rows over one file, uploads, several sessions with checkpoint metadata and a run that crashed before any cost — migrated by the REAL `db:migrate --stage` for every stage and the REAL importer CLI for every phase against a real supervisor in import mode. It proves the positive migration with every source byte untouched, a copy killed by process group while the large log is in flight that resumes at the host's committed offset across a supervisor crash (the stale generation refuses, at most one chunk is re-sent), a changed source refused at the copy boundary before a byte lands and at the verify boundary after the seal, duplicates that change nothing, the inventory refusing after `associate` and after 0134 without touching the frozen manifest, a coordinated four-part snapshot (`pg_dump`, host runtime root, manifest directory, sources) taken with every writer stopped before 0134 that restores to disposable storage and completes the cut-over, and a fresh install on which the whole chain applies and the importer refuses `already_canonical`. S4.7 adds `web/lib/db/__tests__/migration-0169-cutover-writer-floor.integration.test.ts` (0169 refuses over unproven `complete` rows and alters nothing, installs the floor over proven ones, refuses an undeclared and a below-floor writer by class, accepts a declared writer while refusing a malformed or reopened complete record, and the web client declares the capability on every connection), the ahead-of-binary case in `check-migrations.integration.test.ts`, the boot-boundary case in the instrumentation unit suite, and AT-11's post-finalize refusal of an undeclared writer on the real chain. S4.8 adds the host-bound catalogue: the supervisor listener suite proves the progress body names the host, `legacy-import-associate` proves every sealed object is catalogued on that host under its mapped kind (six rows for a transcript, a cost file, a log as history and as artifact payload, an upload as history and as attachment) and that a manager knowing no such host refuses before any write, `legacy-import-verify` proves a missing or disagreeing catalogue row refuses the proof, the pure `catalog.test.ts` pins the kind mapping, and AT-11 reads an imported artifact and upload through the ORDINARY web path with the legacy root offline after the finalize stage. |
| Boundary inventory | Q; web Vitest `unit` | Existing `web/lib/execution-host/__tests__/runtime-data-boundary-inventory.test.ts` and fixture | AT-16 supplementary pure source classification; prohibited added operation in an already allowed mixed file kills guard. |
| Isolated processes | Q; web Vitest `integration` | New `web/test-support/__tests__/execution-ab-isolation.integration.test.ts` plus real harness | AT-16 real permissions/namespaces and process death; uses ordinary production web initialization, worker and transport. |
| Browser outcomes | Q/O; dedicated Playwright real-supervisor config/project | New `web/e2e/execution-ab-lifecycle.spec.ts` and `execution-ab-content.spec.ts`; retain existing `execution-host-contract.spec.ts` as supporting fake-peer coverage | AT-12 and user-visible history/HITL/cancel/resume/completion with unsafe artifact MIME. |
| Pure invariants only | Owning maintainer; existing unit projects | Only canonical request/identity transformation, bounded framing, range/digest parsing, pure reducer tables where stable | No mock-only replica of a real integration scenario; minimum added unit coverage. |

Current `web/vitest.workspace.ts` discovers lib/app/scripts/test-support/e2e integration tests; empty selections fail. Supervisor integration discovers `src/**/*.integration.test.ts`. Playwright default `AUTHED_SPEC` is an explicit regex; new names do not automatically join authenticated tests. S0/S5 must wire the new real project and prove discovery. `vitest list` and `playwright test --list` must show each promised file/case; an empty successful run fails acceptance.

Phase gates use the actual package scripts, as separate commands:

```bash
pnpm --filter maister-web typecheck
pnpm --filter @maister/supervisor typecheck
pnpm --filter maister-web exec eslint .
pnpm --filter @maister/supervisor exec eslint .
pnpm --filter maister-web test:unit
pnpm --filter maister-web test:integration
pnpm --filter @maister/supervisor test:unit
pnpm --filter @maister/supervisor test:integration
pnpm validate:contracts
pnpm validate:docs
pnpm --filter maister-web db:erd --check
```

Run full unit/integration suites at each completed increment, on the selected supported runtime; scoped new tests first. Build the web/qualified image when runtime/startup/transport/deployment changes; run dedicated real-browser scenarios in S3/S5. Tests introduced under new families require a runner include/config change in that same increment. Use the supported minimum/runtime matrix for AT-17 and affected binary tests. Do not rerun all tests repeatedly without intervening changes or unresolved failures.

Baseline failures are tracked by exact test names/error signatures and environment, never count deltas. Fix A/B failures in scope. A genuinely unrelated harness failure needs a narrowly scoped quarantine with explicit reason and tracked follow-up, reviewed in the phase gate; never quarantine AT-01–17 or claim the original full suite is green while quarantined failures remain. Existing notes about dirty-resolution/recursive harness/E2E failures are historical hints, not current verified exclusions. Qualify tests on disposable roots/DBs and capture stdout/stderr/reports as verifier artifacts outside the code worktree; do not use structured result transport as report storage.

### S5.2 contract and schema disposition

No permanent schema migration is required. Command identity, transport state,
receipt/canonical evidence and owner application use existing execution ledgers;
projection cursor/domain changes remain one transaction. Test-only audit
triggers and advisory-lock functions exist only in the disposable database and
are removed on disposal. No production column, historical migration, journal or
snapshot changes merely to expose a barrier. A demonstrated persistent-state
fix first amends its canonical specification and follows the migration-number,
forward-SQL/journal/snapshot/schema and fresh/populated-upgrade gates.

The HTTP meanings are owned by [supervisor OpenAPI](../api/supervisor.openapi.yaml)
and [web OpenAPI](../api/web.openapi.yaml); admission 202 is not completion,
receipt 404 is not transport unavailability, and HITL 503 retains response intent
without a delivery marker. Ordered exclusive replay is owned by
[execution events](../api/async/execution-host-events.asyncapi.yaml). Recovery
and epoch semantics live in [prompt lifecycle](execution-prompt-lifecycle.md),
[event plane](execution-event-plane.md) and [HITL](hitl.md). The
[S5.2 implementation plan](../../.ai-factory/plans/s5-2-closeout.md) maps each
requirement to its RED/GREEN/falsification and phase gate.

### S5.2 P4 concrete response window

P4 installs its scoped domain-write audit before holding the first operator
`POST /sessions/{id}/checkpoint` response after host commit. A second ordinary
node interrupt parks the observed attempt; answering with `restart_node` /
`workspacePolicy=keep` mints N+1. Release the original checkpoint ACK within
its unchanged 30-second wire deadline once N+1 is the active assignment.
A row-scoped barrier on the original command receipt then holds its settlement
without locking the Run or the successor attempt. Confirm the old prompt's
application is superseded and N+1 has a Running attempt. Clear preceding audit
entries, snapshot current authority and release the receipt settlement. Require
the original web handler's 409 CONFLICT, unchanged snapshot and zero current
run/session/attempt writes.

Hold N+1's capability reservations at `POST /runtime-objects` before
forwarding. This keeps later successor setup outside the stale-handler audit
without holding the Run row. Check that the enforcement snapshot and resolved
prompt are committed before forwarding, with no successor incarnation yet.
Release capability publication within its request budget, then witness and
release N+1's `POST /sessions`, prove the exact
successor command-target incarnation becomes active, and release its held
prompt for exactly-once completion. Session startup and projection are outside
the stale HTTP response window; the stale-handler audit does not claim to run
against an already-active successor incarnation. A response arriving after its
HTTP deadline is not a passing control.

The scratch dispatch-window permission control similarly holds the successor
prompt until the restarted web is ready and its command is durably admitted.
This keeps the fixture's short cap responsible for the initial park without
letting a second cap expire during web startup. The two-tick admission and
stored-answer assertions remain unchanged. Agent owner interruption triggers
match actual status transitions only; metadata and unchanged-status writes
must pass before the intended terminal application is interrupted.

The resumable adapter publishes its test journal with same-directory atomic
rename; parent mutations use `atomicWriteJson`. A selected permission ACK is
not proof that the adapter installed its held-turn callback. Before mutating
that live journal, require the exact ACP session's selected/held witness and
absence of a pending permission. The existing node/ordinary checkpoint control
stops the real selected publisher after opening its output and proves that
readers still see the previous complete journal. Resume and cleanup signals
must revalidate the captured process identity. Corrupt journals and publication
errors fail explicitly.

The three durable-worker boot death controls and concurrency D2 hold the real
adapter terminal after output, instead of relying on a fixed 60-second prompt
delay. An invocation-owned adapter witness binds the prompt digest, ACP session,
host command, barrier token and kernel process identity. Terminal release is
allowed only after the issuing web process dies: after worker startup on the
restarted web for the boot controls, or on the already-running second web for
D2. D2 must apply the terminal before restarting the first web. Early terminal
evidence fails the control; the original domain, exactly-once, lease and cleanup
assertions remain in force. This terminal barrier is separate from the existing
pre-output prompt barrier used by steering and dispatch controls.

S3's late-exit control lets the host admit the original prompt. The controlled
ACP adapter waits before requesting permission while canonical projection
activates the session. The test arms the terminal event barrier for that
command, then releases its verified adapter and observes permission on the
command's run. The successor also receives its prompt and holds completion
until the old exit is fenced and the successor is proved to be the current owner.

### Linux production fixture isolation (Designed)

The filesystem and lifecycle contract below covers isolated production web
fixtures and their access probes. The rationale is owned by
[ADR-193](../decisions.md#adr-193-rootless-linux-namespace-isolation-for-production-test-fixtures).
The driver, immutable policy, trusted status bridge and shared production/probe
integration are **Implemented** and Phase-1 qualified. The owning
[C2 evidence](../../.ai-factory/plans/s53a-linux-isolation.md#c2--final-source-phase-1-qualification-2026-10-05)
records native Ubuntu's then-current 52-case lane and the complete final-source
Darwin regression. Full qualification of the current 59-case Linux inventory at
both exact Node versions and Linux hosting remain **Designed**.
The existing macOS hosted acceptance contract remains in force.

LI-refusal now includes actual nested-mount refusal and frozen-policy
production-restart subcontrols. The nested-mount guard completed a reached
RED/GREEN/REFACTOR cycle. The restart subcontrol has a reached native retry
falsification and restored two-case GREEN in the
[Ubuntu continuation](../../.ai-factory/plans/s53a-linux-isolation.md#a8--ubuntu-continuation-restart-falsification-and-database-cancellation);
complete qualification remains open. The earlier
[A8 checkpoint](../../.ai-factory/plans/s53a-linux-isolation.md#a8--production-restart-checkpoint-and-environment-limit-2026-10-06)
retains the failed setup/clock-divergent attempts and build provenance.

Entities added to this test-only domain are an immutable launch policy, trusted
outer launcher, Bubblewrap monitor/reaper, namespace child bridge, application
identity, bounded status record and invocation cleanup reference. None is a
product database entity or public API.

The bridge's status socket is harness authority. Private proc alone does not
prove that a descendant cannot duplicate it or read bridge memory. The Linux
capability gate requires existing Yama `ptrace_scope` 1–3; no host-wide sysctl
change is permitted. The trusted bridge disables SIGUSR1 inspector activation.
LI-boundary attempts actual parent pidfd duplication/ptrace and status-socket
reopening, while host UID/PID/start-time/tag inspection must remain available.
Missing kernel capability fails explicitly. These guards and LI-boundary's
actual escape attempts passed in the native Phase-1 receipt; earlier LinuxKit
ARM development receipts do not qualify them. The remaining lifecycle controls
and complete local/hosted gates remain open.

The read-only application view includes the explicit `web/{app,lib,components,
config,i18n,styles,types}` trees reached by the fresh build trace, plus individual
required files and verified pnpm package trees. The optional `web/public` tree
is mounted only when present as a regular directory; required inputs stay
mandatory. Do not compact this view by binding all `web` or the repository.
Traced test sources stay individual files; their generated fixture directories
remain outside the application view. Canonical trace inputs outside approved
material refuse. Launch-policy metadata is bounded at 112KiB before spawn and
decode, below the qualifying host's 128KiB per-argument limit. Status frames
retain a separate 64KiB bound and command metadata has a 32KiB bound. The
policy codec represents a mount destination identical to its source as an
explicit JSON `null`, reconstructing the exact path before validation and use;
a missing destination remains invalid. Both launcher and namespace bridge use
this bounded encoding. This removes repeated path bytes without widening any
mount. Redundant bind elimination reads each candidate's filesystem metadata once before
comparing path coverage. These metadata limits do not change test/CI deadlines.

The launch and teardown states distinguish application outcome from containment.

```mermaid
stateDiagram-v2
    [*] --> Validating
    Validating --> Refused: capability or policy failure
    Validating --> Launching: frozen identity and mounts
    Launching --> Ready: verified namespace and app identities
    Launching --> Containing: error or parent death
    Ready --> Draining: verified TERM or INT
    Ready --> Containing: KILL or parent death
    Draining --> Exited: observed application outcome
    Draining --> Containing: existing grace expires
    Containing --> Exited: namespace closure observed
    Exited --> Released: all reclaimers attempted
    Released --> [*]
    Refused --> [*]
```

One launch path serves probes, initial web startup and restart.

```mermaid
sequenceDiagram
    participant H as Owning harness
    participant L as Trusted outer launcher
    participant B as Bubblewrap monitor and reaper
    participant C as Namespace child bridge
    participant A as Application
    H->>H: Freeze and revalidate policy, exact invocation identity
    H->>L: Spawn detached direct child with host watchdog
    H->>H: Register captured host child
    L->>B: Required namespaces and explicit binds
    B->>C: Private proc, no caps, userns disabled
    C->>A: Explicit environment, intended stdio only
    C-->>L: Bounded ready and actual code/signal records
    L->>L: Verify host ancestry, tags and NSpid mapping
    L-->>H: Readiness then application outcome
    H->>L: Verified graceful signal
    L->>A: Forward to verified application subtree
    A-->>C: Exit after drain
    L->>L: Await namespace closure, prove no descendants
    H->>H: Reclaim processes then containers then roots and fail on leaks
```

| Requirement | Normative boundary | Primary enforcer/control (Designed) |
|---|---|---|
| LNX-01 | Existing private sentinel and live supervisor SQLite main/WAL/SHM are absent to web/probes; actual supervisor reads the sentinel and commits/looks up its ordinary receipt | Immutable policy; I1/I4 supervisor preload identity/digest witness and receipt lookup |
| LNX-02 | Exact app/runtime/dependency closure is read-only; designated web runtime/repository/worktrees are writable; HTTP, Postgres and opaque-object access work | RO/RW binds; LI-boundary; I2 |
| LNX-03 | Fork/exec and setsid descendants inherit the boundary; host proc magic links, namespace re-entry, remount, private FDs and ambient loader/credential variables cannot restore private access | Private proc/PID/user namespaces, caps dropped, NoNewPrivs, disabled userns, explicit inner env/stdio; LI-boundary |
| LNX-04 | Unsupported capabilities, overlapping/aliased/replaced sources, unapproved nested mounts and exported protected inodes refuse before app launch | Policy identity/overlap/mount/protected-inode checks; LI-refusal |
| LNX-05 | UID, PID, start time, exact environment tag, inspected ancestry and group identity remain signal authority; foreign or unreadable processes refuse | Existing process-invocation helpers; O-identity; LI-kill sibling witness |
| LNX-06 | TERM/INT reach the verified app and preserve the existing drain grace; observed code 137 differs from SIGKILL; forced containment without a child record remains unobserved | Outer forwarding and child-status bridge; LI-term |
| LNX-07 | Parent death during startup, readiness or an active probe closes the namespace, including detached/TERM-resistant descendants, before exit-sweep containment | Outer watchdog and kernel parent/PID-reaper chain; LI-parent/LI-kill |
| LNX-08 | Restart cannot clear or widen its frozen isolation policy; probes use that policy, explicit invocation, registered child, bounded typed output and successful app exit | RealWeb restart and owned probe seam; I3; LI-refusal/LI-parent |
| LNX-09 | Every exit/cancellation attempts all owned reclaimers; any survivor discovered before containment fails; finalization refuses live/reused/unreadable runners or replaced authority | releaseInvocation; O1; O2-runner and Linux finalizer crash-window controls |
| LNX-10 | Discovery, mandatory files and exact titles agree on Darwin 10/57 and Linux 11/61, with a separate preflight. Pending, skipped, duplicate and extra cases fail the report. | Platform manifest and validateLaneReport; existing report-rejection controls |
| LNX-11 | Removing enforcement produces a reached private read and a failed negative assertion; restored full source passes with zero leaks | I1 falsification; complete Linux/Darwin lane reports |
| LNX-12 | Ubuntu 24.04 amd64 at both exact Nodes qualifies locally before any prospective hosting amendment; hosted evidence is exact owner-pushed SHA and independently validated artifacts within fixed budgets | Local qualification gate, owner-push checkpoint and hosted report/timing audit |

Allowed material uses exact canonical source/destination paths at the same
absolute locations. Required inputs include web/server/build material, pnpm
dependency targets, Node/tsx, needed libraries/Git and enumerated CA/DNS/NSS
files; absent required inputs fail. The entire host root, fixture base, home,
`/etc`, `/opt`, `/var`, host tmp/proc and control sockets are never convenience
binds. Web caches are writable only at a demonstrated required subdirectory.
Private tmp/HOME and minimal devices are namespace-owned. Host networking is
intentional; an accessible unauthenticated Docker TCP endpoint refuses preflight.

Policy checks cover canonical overlap in both ancestor directions, symlink and
traversal aliases, conflicting destinations and cwd membership. A cwd may be a
synthesized parent of approved application files; the fresh namespace root is
remounted read-only after verified pnpm links and binds, retaining separate
private tmp/home and owned RW mounts. Freeze device
and inode identities and revalidate before each spawn/restart and mount-ready
acknowledgement. Refuse replaced sources and unapproved nested host mounts.
Snapshot only the known sentinel and SQLite files, rejecting multiple links or
an allowed bind-file sharing a protected inode; optional absent WAL/SHM is
distinct from required absent sentinel/main state. Other private material relies
on trusted fixture setup never exporting private inodes/descriptors. These
checks do not claim to resist a concurrent privileged host remounter.

| Operation/failure | Required result and cancellation |
|---|---|
| Resolve or capability probe | Unsupported selector/platform/binary/options/namespaces throws `IsolationUnavailableError`; no ordinary-exec fallback or production app launched |
| Policy preparation or restart override | `IsolationPolicyError` before exec; no catch-all startup retry; only a proved bind-conflict may consume the existing bounded retry budget |
| Namespace ready | Required `--unshare-user`, `--unshare-pid`, `--proc /proc`, `--die-with-parent`, `--disable-userns`, `--assert-userns-disabled`, `--cap-drop ALL`; application NoNewPrivs=1 and effective/permitted/ambient caps=0; retain reaper, no `--as-pid-1` |
| Process inspection or signal | Exact tagged inspected identity required; mismatch/unreadable/mixed group throws existing `InvocationOwnershipError`; captured direct-child containment uses existing narrow authority |
| Application ready/drain/exit | Typed bounded ready/output/exit protocol; app bytes cannot impersonate status; a trusted Node preload holds main execution on one readiness acknowledgement, then closes its transient descriptor before application code; verify host child ancestry and NSpid before releasing that acknowledgement or forwarding; observe actual child exit independently of inherited output-pipe closure, so resistant descendants cannot retain the namespace or conceal that outcome; never infer exit from `subprocess.killed` |
| Access probe | Exactly one typed `AccessProbe`, bounded output, successful app exit within 20s; malformed/empty output, spawn refusal, signal or timeout is an explicit probe error, never a denial result; await closure on every path |
| Parent death/forced KILL | Kernel namespace-init death contains descendants; loss of app status is recorded separately from observed code/signal; no synthetic signal from 128+code |
| Restart | Same policy/roots/DB/port, fresh boot identity and verified build; capability/policy/ownership failure propagates immediately |
| Release | All process/container/root reclaimers execute even after a preceding failure; original and cleanup failures remain observable; foreign resources survive |
| Finalizer | Atomic versioned reference published before any child/resource; verify job-owned canonical reference/ledger markers/device/inode and original runner identity; only proved dead runner permits reused releaseInvocation; repeated verified release is idempotent |

Lifecycle fixture acquisition cancellation is **Implemented — A8 local controls**.
Full Linux/Darwin phase qualification remains pending in the owning plan. The
cleanup callback is published before the first asynchronous resource acquisition.
Cancellation closes admission to later stages; cleanup joins the pending
acquisition before reclaiming any handle it returns. A rejected acquisition
retains its original error, with cleanup failures accompanying that error.
LI-refusal owns the following reached barriers over real resources; these are
subcontrols of its existing title, with no production fault flags.

| Pending acquisition | Required cancellation observation | Enforcer/control |
|---|---|---|
| PostgreSQL | Cleanup already registered; late migrated database is stopped and removed; supervisor/build/web never start | Lifecycle acquisition join; LI-refusal/database cancellation |
| Directory/sentinel preparation | Pending real filesystem writes settle before cleanup removes roots; no supervisor or build is admitted after cancellation | Lifecycle admission check before supervisor startup; LI-refusal/directory cancellation |
| Supervisor startup | Pending real supervisor startup is joined and its handle reclaimed; no production build or web is admitted after cancellation | Lifecycle admission check before build startup; LI-refusal/supervisor cancellation |
| Production build | Captured owned build is terminated or its late completion joined; no policy/web admission follows; original build failure survives | Existing build identity checks and acquisition join; LI-refusal/build cancellation |
| Mount policy | Pending preparation settles before roots disappear; no web launch follows a late policy; an actual policy refusal remains the original failure | Lifecycle admission check and acquisition join; LI-refusal/policy cancellation |
| Web readiness | An already admitted real web startup is joined and its late handle reclaimed; no successful fixture is returned after cancellation | Lifecycle admission check and acquisition join; LI-refusal/web-readiness cancellation |

Finalizer crash windows are: before reference publication (launch forbidden),
after publication before spawn (inert ledger reclaimable), after spawn (proved
runner death permits exact owned release), and after release (verified repeat
is a no-op). Worker death while the runner lives is handled by normal runner
release; it never grants finalizer authority. Missing report remains failure.
Logs use structured role/identity/capability fields with bounded buffers; they
never contain secrets, environment dumps, sentinel/SQLite/object bytes.

### Platform case inventory and RED ownership (Implemented; current required inventory)

The historical qualified baseline has seven full suites/50 cases plus one
separately invoked preflight. The current manifest additionally requires the
R18 accepted-launch restart, W06/W08 Flow wait restart and queued stop, AC03 dependency
worker restart and AC11 capability finalization controls on both platforms. Darwin requires the native helper-retirement case. Linux adds the
five controls below. The
runner uses Vitest project `integration`; no placeholder/todo cases are active.
All five Linux controls are implemented and pass their native owning suite,
including nested mounts, invalid restart, acquisition cancellation and process
lifecycle cuts. The full selector requires 61 Linux cases and 57 Darwin cases,
each with a separate preflight. Darwin CI runs parts of 15, 6, 16, 10, 5 and 5 cases. Linux parts
and unknown platforms refuse selection. The
[final native qualification](../../.ai-factory/plans/s53a-linux-isolation.md#final-native-qualification)
binds the corrective code to its whole-code SHA256 and exact reports. Native
Ubuntu 24.04 amd64 and Darwin Apple Silicon with Docker Desktop passed their
recorded historical 55/50 inventories and independent preflight on Node 24.15.0 and 24.19.0,
with one fresh production build per isolation invocation and zero leaks.
Bounded-output26, publish10 and complete applicable regressions pass with
explicit source attribution. R20 retains its original source-labelled receipts:
later changes affect the fault proxy and three owning integration tests. R20
uses unchanged direct transport and identical runtime/harness files. Fresh
supervisor, proxy and scratch idle-resume groups cover those owning-test
changes on both Nodes and platforms; the complete audit maps every report
to its original source. The plan retains earlier compiler,
PostgreSQL storage, throughput and invalidated test attempts as corrective
evidence.
At the A13 checkpoint, hosting used three serial macOS parts. Local Linux qualification
does not qualify hosted execution. A13 explicitly selects retention in the
[qualified driver audit and hosting disposition](../../.ai-factory/plans/s53a-linux-isolation.md#qualified-driver-audit-and-hosting-disposition).
A14 is not applicable, and the existing workflow is unchanged.

| Owning file | Exact case title | Disposition |
|---|---|---|
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-build-lock: a proved dead owner is reclaimed and the verified artifact is reused | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-exit: 'success' retains the exact outcome and finishes cleanup | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-exit: 'assertion failure' retains the exact outcome and finishes cleanup | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-exit: 'missing reporter' retains the exact outcome and finishes cleanup | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-exit: 'invalid reporter' retains the exact outcome and finishes cleanup | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-roots: live users, foreign markers and replaced roots refuse deletion; terminal cleanup preserves the sibling | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O2-runner: runner SIGKILL makes the live Vitest worker and real fixture groups terminate themselves | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-signal: runner SIGINT preserves failure and completes real-stack cleanup | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-signal: runner SIGTERM preserves failure and completes real-stack cleanup | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O1: worker SIGKILL makes the real lane reap un-watched supervisor/web groups, remove roots and fail | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O1-default: worker SIGKILL remains a failed lane with both cleanup guards enabled | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O2: parent death kills the real supervisor and its TERM-resistant adapter without an exit sweep | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-cleanup.integration.test.ts` | O-identity: exact environment tags exclude argv decoys and sibling invocations, and PID reuse refuses ownership | Existing; both platforms |
| `test-support/__tests__/execution-ab-partitions.integration.test.ts` | B4: sealed host object remains pending until the scoped catalogue barrier releases | Existing; both platforms |
| `test-support/__tests__/execution-ab-partitions.integration.test.ts` | P1: ACK dropped after host commit → web SIGKILL + restart → exactly one result, no duplicate session.prompt | Existing; both platforms |
| `test-support/__tests__/execution-ab-partitions.integration.test.ts` | P2: receipt partition exhausts real budgets as recoverable unknown; evidence release applies once | Existing; both platforms |
| `test-support/__tests__/execution-ab-partitions.integration.test.ts` | P3-live: cut a partial live frame; reconnect from the exclusive cursor without a gap or duplicated effect | Existing; both platforms |
| `test-support/__tests__/execution-ab-partitions.integration.test.ts` | P3-replay: cut replay of a durably completed command; replay resumes without a gap or duplicated effect | Existing; both platforms |
| `test-support/__tests__/execution-ab-checkpoint-fencing.integration.test.ts` | P4: delayed checkpoint ACK reaches its original handler after successor epoch without a current-owner write | Existing; both platforms |
| `test-support/__tests__/execution-ab-condition-wait.integration.test.ts` | W06/W08 keeps a parked Flow across web and supervisor death and replays its external signal once | Existing; both platforms |
| `test-support/__tests__/execution-ab-condition-wait.integration.test.ts` | W06/W08 stops a queued condition wait continuation before its next node runs | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-death.integration.test.ts` | D2a: supervisor restart before create effect reissues the original durable intent once | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-death.integration.test.ts` | D2b: supervisor restart after create commit folds its receipt without another create | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-death.integration.test.ts` | D4: web dies after durable create ACK and before first host prompt; restart sends one prompt | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-death.integration.test.ts` | L1: active scratch cancellation settles once and the same session accepts a later turn | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-death.integration.test.ts` | D3: connection loss after projection claim rolls back effect and cursor; a successor projects once without a new event | Existing; both platforms |
| `test-support/__tests__/execution-ab-process-death.integration.test.ts` | D1: supervisor death during NeedsInput preserves the 503 response intent and resumes through checkpoint idle | Existing; both platforms |
| `test-support/__tests__/execution-ab-isolation.integration.test.ts` | I1: the web identity is denied the host's private root while the harness and the host keep it | Existing; both platforms |
| `test-support/__tests__/execution-ab-isolation.integration.test.ts` | I2: a launch with an upload completes through HTTP and Postgres, and the object and history read back | Existing; both platforms |
| `test-support/__tests__/execution-ab-isolation.integration.test.ts` | I3: a SIGKILLed web restarts through production initialization under the same isolation and continues the run | Existing; both platforms |
| `test-support/__tests__/execution-ab-isolation.integration.test.ts` | I4: the supervisor and its private root are untouched by the web's death and restart | Existing; both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | applies the flow_node_attempt owner after the production web restarts | Existing; both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | applies the agent_turn owner after the production web restarts | Existing; both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | applies the scratch_message owner after the production web restarts | Existing; both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | R18: a deferred accepted launch survives web death and binds once through the restarted production worker without another request | Local native and combined browser passed; hosted qualification pending |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | AC03: the restarted production worker reclaims a pre-effect dependency lease and realizes its pending sibling without another request | Required on both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | R1: a registry missing a schema kind refuses to compose with CONFIG and starts nothing | Existing; both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | R2: composing the agent registry beside the consensus-draft one is a CONFIG failure by design | Existing; both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | R4: stopping with nothing started resolves | Existing; both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | R5: a double start returns the same worker handles | Required on both platforms |
| `test-support/__tests__/durable-workers-boot.integration.test.ts` | R3: start refuses while the application is stopping | Existing; both platforms |
| `test-support/__tests__/durable-workers-concurrency.integration.test.ts` | D1: a live waiter and the durable worker on one command apply it exactly once | Existing; both platforms |
| `test-support/__tests__/durable-workers-concurrency.integration.test.ts` | D2: two production web instances on one database apply a dead instance's command exactly once | Existing; both platforms |
| `test-support/__tests__/durable-workers-concurrency.integration.test.ts` | E: SIGTERM while a claim is held either releases it in the drain or fails shutdown loudly | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 launch: a web death after Running commits and before prompt admission re-drives the original turn once | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 direct message: a later turn on the same incarnation is recovered after an earlier completed prompt | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 queue: death after FIFO queued-to-prompted commit re-drives that message | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 Recover: death after the recovery generation's Running commit preserves its recovery key | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 D-A8: death after a parked permission respawns preserves the generation turn and stored answer | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 legacy: a Running dialog without frozen intent exposes unknown delivery and sends nothing | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 race: a live dispatcher paused at admission and the worker share one immutable command | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 package launch: restart retains request context, edit-lock generation and exactly one postprocess action | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S1 package message: restart retains request-only follow-up context and its original action ID | Existing; both platforms |
| `lib/scratch-runs/__tests__/dispatch-window.integration.test.ts` | S3 transport: a held parked exit is fenced before the canonical scratch consumer | Existing; both platforms |
| `test-support/__tests__/capability-finalize.integration.test.ts` | persists both capability digests through production registration | Required on both platforms |
| `test-support/__tests__/execution-ab-preflight.integration.test.ts` | I-CI: the real driver denies the host root and the real PostgreSQL container is reachable | Separate I-CI; both platforms |

All five additions belong to
`test-support/__tests__/linux-isolation-driver.integration.test.ts`.

| Exact Linux title | Primary RED trigger and falsification |
|---|---|
| LI-boundary: exact mounts deny private reads and escape paths while descendants retain authorized access | LNX-01–03; ordinary unwrapped read violates denial; remove mount enforcement and observe private bytes |
| LI-refusal: unavailable capabilities and invalid policies refuse launch and probes release on every failure | LNX-04/08; real namespace syscall denial, overlap/alias/replacement/nested mount/hardlink; app witness absent; malformed/timeout probe fails explicitly |
| LI-term: verified graceful forwarding preserves production drain and exact application code or signal | LNX-05/06; group broadcast prematurely kills reaper; code137 versus SIGKILL through actual child status |
| LI-kill: namespace and outer death terminate detached resistant descendants without touching siblings | LNX-05/07/09; detached resistant descendant survives without kernel chain; sibling stays live |
| LI-parent: startup ready and active-probe parent death close the namespace before exit-sweep containment | LNX-07/08; host watchdog inside private proc fails startup; disabled parent chain leaves a reached child |

I1/I4 own the missing actual-supervisor sentinel and live SQLite positive
witness; I2 owns HTTP/Postgres/object access; I3 owns production restart and
continued operation. LI-boundary covers inherited environment/FD and RO/RW
escapes; LI-refusal owns source replacement, capability refusal, immutable
restart overrides and probe failure cleanup; LI-term owns app exit ambiguity;
LI-parent owns the single probe-parent-death cut. O-identity retains its frozen
title while porting the Darwin-only inspection-denial control to a real Linux
non-dumpable child. O1 remains worker-death release; O2-runner owns finalizer
authority after actual runner death and its crash/refusal/idempotence table.
No additional per-edge coverage cases duplicate these owners.

Each behavior records a reached RED assertion, minimal GREEN, scoped REFACTOR,
source identity and restoration hash. A missing-driver or boot failure cannot
substitute for a private-read falsification. Full qualification reconciles exact
files/titles, validates the reporter, and retains separate preflight, timing and
pre-containment leak observations.

### Linux environments and qualification (Designed)

| Environment | Required runtime/provisioning | Evidence meaning |
|---|---|---|
| Local qualification | Ubuntu 24.04 amd64 native/VM, ordinary nonroot harness; separate Node 24.22.3 and 26.13.1, frozen pnpm, real Docker Postgres 16, host proc inspection, authenticated pinned distro bwrap/source, GNU coreutils/Git/C compiler, permitted required namespaces/AppArmor | Current full Linux 57 plus independent I-CI, source/build/runtime identities, exact report validation, timings and zero leaks; prerequisite for hosting amendment |
| ARM64 container development | Record image digest/host kernel/architecture/UID mapping/seccomp/capabilities/nested namespace policy; nonroot apps, no blanket privileged mode/host PID/host root bind | Development only; cannot close amd64 or hosted gates |
| Proposed hosted qualification | Standard ubuntu-24.04 amd64, Node 24.22.3, authenticated packages and narrowly scoped bwrap AppArmor allowance if needed; tests/apps ordinary nonroot | Exact owner-pushed candidate, current Linux 57 plus independent I-CI and all other mandatory jobs green; capability and speed measured |
| Darwin regression | Existing sandbox-exec and separate preflight with 53 required cases, labeled architecture/Node/source | Preserves Darwin behavior; cannot qualify Linux |

Validation child processes use umask `0022`, matching the existing atomic-file
`0644` acceptance assertion. Record the inherited parent mask and apply this
only when spawning the validation child.

The Linux setup script is a test prerequisite, not production deployment.
Package revision, checksum, source and profile are recorded when provisioned;
no floating clone, global npm install or host-wide namespace/AppArmor disable.
The current production Dockerfile does not provision this test driver.
Docker client, daemon, container startup, migration and query failures are
distinct diagnostic stages; retries require an identified transient operation.

The accepted macOS recipe remains the default. After complete local Linux
qualification, A13 in the existing plan explicitly decides retention or
adoption; only adoption activates a prospective hosting amendment and recipe
change. Retention never claims hosted Linux qualification. Linux qualification remains
serial/unsharded; the authorized two-job macOS recipe does not qualify Linux,
with the 60-minute job limit, 15-minute setup and 10-minute separate preflight
steps. The full-slice budget remains `min(2340, 3240 - elapsed_job_seconds)`;
nonpositive budget refuses launch. Preserve the 30-second TERM/KILL reserve,
3300-second final trap boundary and last five minutes for artifacts/cleanup.
Record numeric setup/build/suite/slice/upload/cleanup/job durations and headroom.
Upload reports before always-run owned finalization, then cleanup diagnostics.
Never stop/prune a shared Docker daemon. Timeout, missing/full-invalid report or
reaped survivor is failed qualification, even when containment succeeds.

Public HTTP/SSE/ACP/auth/error contracts, main and Brain Drizzle schemas,
both migration journals/snapshots, supervisor SQLite schema, production
Docker/Compose/systemd/`.env.example` and config DSL remain unchanged. Real
ephemeral main-then-Brain migration and ordinary receipt/object operations
exercise the existing contracts. Any demonstrated persistent/API delta first
returns to specification and fresh/upgrade gates; no migration number is
reserved for this driver.

### CI setup and inspection controls

The Docker availability guard measures actual Engine `/info` contact against
the endpoint selected by the installed Testcontainers strategies. Its default
deadline remains three seconds, with the existing 30-second override in
known-Docker lanes. Compose discovery and complete client construction have
a separate 30-second startup ceiling; they cannot produce a
late success receipt after that phase has failed. Endpoint, TLS and socket
selection must match Testcontainers, and a configured unreachable endpoint
must fail explicitly. No container may start before both phases pass.

Both full-schema fixtures read committed migrations through Drizzle. They
preserve its ledger schema, hashes, timestamps, ordering and pending-file
selection. Each lineage executes inside one transaction. A failed later
file rolls back earlier files and ledger writes and retains the original
failure cause.

- Main-only setup uses `migrateTestDatabaseByFile`. Each submission contains
  one file and its ledger entry. The client avoids constructing an extra
  SQL buffer containing the whole lineage.
- The paired fixture uses `migrateTestDatabase` for main and then Brain.
  Each fresh lineage takes six submissions. Both helpers take five for
  a no-op with no pending files.

Every SQL fragment executes against real PostgreSQL.
The existing `pg-container.integration.test.ts` parity owner compares schema,
seeds and both ledgers with the installed official migrator, exercises
incremental application/reapplication and runtime-failure rollback, and records
measured transport costs. Production migration commands and historical
partial-upgrade helpers retain their existing execution paths. These setup
optimizations preserve every acceptance case; elapsed timings remain
platform-labelled evidence, not a promised hosted speedup.

An explicit Darwin PID lookup reads that PID directly, independently of a
global process catalogue. Its PID, UID, start identity and invocation tag
checks remain mandatory. Inspector exclusion applies to resource-discovery
snapshots, not explicit parent-identity reads; returning an unowned parent
identity never authorizes signaling it. A watchdog inspection failure writes
its invocation, expected identities and bounded native/cause diagnostics
synchronously before terminating itself. The corrective error path retires
its group only when a fresh full snapshot proves every live member's exact invocation tag and inspected identity. A selected-owner
read failure must not leave an otherwise provably owned worker running.
If the group cannot be inspected or contains a foreign member, only the
watchdog itself may be killed. Unknown identity still fails closed; no stored
group identity or failed read grants signal authority.

Each watchdog tick batches its distinct owner/parent PIDs into one fresh
Darwin reader execution, retaining the before/environment/after proof for
each requested PID. The internal selected-list API refuses an empty list;
duplicates share an observation while each expected identity still compares
separately. A missing peer or failed kernel-identity read must not become
healthy because another PID was observed. Single-PID callers, full resource
snapshots and group retirement retain their existing paths and authority. A revalidated kernel
identity with unreadable environment remains observable for liveness with
`owned:false` and `inspected:false`; registration and signaling still refuse
that incomplete ownership proof.

The watchdog keeps its 500ms cadence. Its existing loop records bounded
lookup wall timings on the first successful check and every 120 successful
checks, together with selected PIDs, check count, elapsed span and
platform/invocation identity. Each record includes `threadId` and
`isMainThread`: a build worker can inherit the preload and share its process's
kernel identity while running a distinct sampler. Audit keys include the
invocation, PID, kernel birth and thread; duplicate file copies are separate
from different streams. Ambiguous older records cannot establish a per-stream
total. Diagnostics retain the records. These samples
overlap application work and can end before the fixture's lifetime ends;
cumulative lookup wall time is neither CPU share nor an additive lane cost.
No additional timer, global catalogue or cached process authority is used.
Linux uses its existing per-PID `/proc` reader for the distinct list; the
changed watchdog composition requires Linux regression evidence separately
from Darwin qualification.

## Expectations

1. Unit/build tests MUST NOT require a reachable Docker runtime.
   Controlled minimum-delay witnesses use a monotonic deadline and remain held
   until that deadline, including when a native timer wakes slightly early.
   Record the observed elapsed time and retain the strict minimum assertions;
   a single wall-clock timer is not proof of the required fault window.
2. Integration/E2E checks MUST fail with `TestDatabaseDockerUnavailableError`
   and the documented Docker-boundary message when Docker is unavailable,
   including a Docker failure that occurs after the runtime probe.
3. Every helper-created database MUST be unique to its test process and
   disposed through pool-before-container teardown; container shutdown MUST
   still be attempted if pool shutdown fails.
   Pool retirement includes the actual `end` event of every connected client,
   not only resolution of `Pool.end()`. Track connection retirement before
   queries start and await it before stopping a container or dropping a clone;
   the installed pg-pool removes clients before their socket-end callbacks.
   Do not ignore administrator-termination errors to conceal a teardown race.
   Production fault suites may own one disposable container and a frozen,
   main-then-Brain migrated template for their lifetime. Each case receives a
   distinct database cloned from that template before any application seed or
   audit trigger is installed. The template accepts no connections after
   migration; application state, DDL and sequences cannot carry between cases.
   Case teardown ends its pool and drops only its database after its web and
   supervisor stop. Suite teardown stops the container even when case cleanup
   fails, and reports any unclosed case as a failure. Historical migration tests
   retain fresh bare containers. This changes no production schema or API.
4. Raw historical SQL replay MUST start from the bare lineage only.
5. Main migrations MUST precede Brain migrations in every applicable lineage.
6. E2E MUST pass only its ephemeral `DB_URL` to Playwright and MUST NEVER
   mutate a developer database or reset a schema.
7. On E2E interruption, Playwright's process-group exit MUST be observed before the wrapper
   tears down its database.
8. A lane runner MUST exit non-zero when any invocation-tagged process
   survives its final sweep, even when the sweep killed it successfully, and
   each reclaimer (processes, containers, roots) MUST run even if an earlier
   one throws. Both rules live in ONE composition, `releaseInvocation` in
   `web/test-support/process-invocation.ts`, which the A/B runner
   `scripts/run-stage-ab-tests.mjs` and the E2E wrapper `web/e2e/run.ts` both
   call — enforced by `web/test-support/__tests__/invocation-release.test.ts`
   (the composition),
   `web/test-support/__tests__/execution-ab-process-cleanup.integration.test.ts`
   (the real A/B lane) and `web/e2e/__tests__/run.test.ts` (the wrapper fails
   its lane on the release's errors and always attempts database stop after it).
   E2E Git/root disposal additionally follows the [quiescent linked-worktree
   order](#e2e-lifecycle), covered by
   `web/test-support/__tests__/worktree-test-root.integration.test.ts`.
9. Disposing a fault barrier that is still `armed` or `reached` MUST fail
   before cleanup — enforced by `assertDrained()` in
   `web/test-support/supervisor-fault-proxy.ts`, which `close()` calls, and
   exercised by `web/test-support/__tests__/execution-ab-partitions.integration.test.ts`.
10. Isolated Linux web/probes MUST use the immutable explicit-bind policy and
    refuse absent capabilities, private aliases and exported known private
    inodes, enforced by the Linux driver and LI-boundary/LI-refusal (Designed).
11. Isolated Linux descendants MUST terminate on verified parent/namespace
    death while graceful drain retains actual app outcome and refuses foreign
    signal authority, enforced by the outer/child launchers and LI-term,
    LI-kill, LI-parent and O-identity (Designed).
12. Linux hosting MUST remain unqualified until complete local amd64/both-Node
    and exact owner-pushed hosted report, fixed-budget and zero-leak gates pass,
    enforced by platform manifests, validateLaneReport and the owner-push
    checkpoint (Designed).

### S5.2 partition and process-death acceptance (Implemented; hosted checkpoint accepted)

The [CI-R9d hosted checkpoint](../../.ai-factory/plans/s53a-linux-isolation.md#ci-r9d--t15--accepted-macos-hosted-checkpoint-2026-10-20)
qualifies the owner-pushed source on macOS Intel: seven suites/50 cases, two
preflights, unchanged budgets and zero leaks. Linux, browser lifecycle and
separate-user deployment remain separate gates.

The historical full local qualification report is
`/private/tmp/maister-s52-20260922/maister-ab-isolation-B4QR4S/vitest.json`:
40/40 required controls across all six isolation files, exit 0, zero skips or
runtime errors, zero process/container leaks, 836.089 s including cleanup.
Runtime: Darwin ARM64/Node 24.15.0 with `sandbox-exec`; invocation
`19274cea-53f9-4083-841c-c2c39abca4cc`. Source: `7566ba10` (now `1651f6c8`) plus the implementation
working tree recorded by `qualified-source-sha256.json` under that evidence
root, now incorporated in `c191e3dc` (now `259f6ae5`). The implementation plan records the exact fault/guard falsification
assertions and their restored source hashes. This local report does not supply
hosted Intel CI evidence; the linked checkpoint supplies that separately.
Accepted in-process web rows are qualified by
`maister-ab-isolation-wA8ncn/vitest.json` under the same evidence root:
445/445 tests in all 33 web A/B files, invocation
`c4899dcf-7407-40da-b105-8ed9421f52d6`, 2,987.540 s, zero skips/errors/leaks.
Its runner used the serial pool; its semantic lane remains **web / in-process**,
including ADR-175/176/177, rather than production isolation. The remaining
463-file web inventory passes 3,939 tests in `maister-ab-isolation-JYlNmS/vitest.json`
(1,681.864 s, zero skips/errors/leaks); together with the refreshed one-case
preflight in `maister-ab-isolation-jgGRMZ/vitest.json`, the four disjoint primary
gates cover all 503 integration files and 4,425 tests. This remains local evidence.

All new controls run through production `startRealWeb`, `startRealSupervisor`
and `pg-container.ts`. Every row names its lane, file and distinguishing
observation. Existing in-process proofs are accepted only for the stated
service semantics; they are never relabelled production boot. Elapsed sleeps
cannot establish a fault window. Every barrier must be resolved in teardown.

| Test / window | Barrier | Lane / file | Mandatory distinguishing observation and RED target |
| --- | --- | --- | --- |
| **P1: ACK dropped after host commit → web SIGKILL + restart → exactly one result, no duplicate session.prompt** | B1 reached; drop ACK and observe downstream close with no headers/completed response; SIGKILL web PGID after committed acceptance, restart same DB/roots through production boot; release target event hold to settle. | isolation; `web/test-support/__tests__/execution-ab-partitions.integration.test.ts`, P1 | Original immutable command/request, exactly one host ACP effect and one domain result/application. RED target: second `session.prompt` or lost result. Preserve AT-07's parent-plan sentence: “Unknown remains recoverable through web restart; reconnect yields one correct result and no duplicate prompt”. |
| **P2: receipts unavailable beyond the 5× budget, then evidence resumes** | Persistent ACK loss plus route-specific hold of `GET /commands/{id}` across dispatch retries; hold this command's accepted **and** terminal SSE evidence so neither can acknowledge/settle it early. Keep health, unrelated commands and unrelated SSE flowing. Await actual lookup exhaustion and persisted reconciliation state before release. | isolation; `web/test-support/__tests__/execution-ab-partitions.integration.test.ts`, P2 | `transport_state=unknown` during uncertainty; exhausted command has `state=queued`, `transport_state=reconciliation_required`, never fabricated failure; release yields agreeing receipt/canonical evidence and one application. Five receipt attempts are **per dispatch**, separate from the current three-dispatch prompt budget. Record both counters and actual deadlines; an arrival is not exhaustion. Sibling health/receipt control remains available. RED target: fabricated failure or unknown stuck after evidence returns. |
| **P3: cut SSE mid-replay and mid-live** (two named subcases) | Record high-water at stream open; cut both upstream and downstream after selected frame or selected partial frame. Replay frame ≤ frozen high-water; live frame > it. Reconnect from last fully committed exclusive cursor. Explicitly inject one previously forwarded complete frame for the duplicate subcontrol. | isolation; `web/test-support/__tests__/execution-ab-partitions.integration.test.ts`, P3 replay and P3 live | No missing canonical sequence, partial frame never ingested, duplicate classified as `duplicate` by production ingest (log evidence — `execution_events.ingest_disposition` carries no `duplicate` value) and durably proved by the absence of a second row for that sequence, without another effect, monotone committed/consumer watermarks and advanced `last_seen_at`. A clean exclusive reconnect alone is not duplicate evidence. RED target: gap, replayed effect or unadvanced watermark. Budget each subcase ≥90 s, accounting for 30 s claims and 250 ms reconnect floor; waits prove rows/frames, not log timing. |
| **P4: delayed old response arrives after successor epoch** | Hold epoch N response on a still-live downstream request and deliver it after N+1 commits via the ordinary operator path. Snapshot successor authority and domain fields before releasing the scoped barrier on N's receipt settlement. | isolation; `web/test-support/__tests__/execution-ab-checkpoint-fencing.integration.test.ts`, P4 | Prove the late body reaches its intended handler before the request deadline. N settles historically and the old handler returns 409 without writing current owner fields. The successor produces its own result once. RED target is a current-owner write from N evidence (EVT-05 / ADR-167 D4). |

| Death window / test | Barrier or evidence trigger | Lane / exact file | Sufficiency and mandatory distinguishing observation |
| --- | --- | --- | --- |
| Web SIGKILL mid-prompt — flow | Accepted, unapplied `flow_node_attempt` command; actual web PGID dies. | isolation; `web/test-support/__tests__/durable-workers-boot.integration.test.ts`, `applies the flow_node_attempt owner after the production web restarts` | Existing production proof accepted: restart worker applies once; no second prompt. |
| Web SIGKILL mid-prompt — agent | Same, `agent_turn`. | isolation; `web/test-support/__tests__/durable-workers-boot.integration.test.ts`, `applies the agent_turn owner after the production web restarts` | Existing production proof accepted; one correct agent domain result. |
| Web SIGKILL mid-prompt — scratch | Same, `scratch_message`. | isolation; `web/test-support/__tests__/durable-workers-boot.integration.test.ts`, `applies the scratch_message owner after the production web restarts` | Existing production proof accepted; one reply from intended owner. |
| Web SIGKILL after dependency claim | A PostgreSQL account lock holds the first claim before any install effect. Kill its web process, expire the retained lease and restart the same database. | isolation; `web/test-support/__tests__/durable-workers-boot.integration.test.ts`, AC03 | The restarted worker records the original malformed package attempt as failed and attaches the valid sibling once. Both outcomes use the original attempt IDs, without another dependency request. |
| Web SIGTERM with held claim | Hold the real command-output manifest only while its exact run/command/session/request has a live application token; forward preclaim reconciliation reads unchanged. Recheck that token before SIGTERM and retain the observed process outcome. | isolation; `web/test-support/__tests__/durable-workers-concurrency.integration.test.ts`, `E: SIGTERM while a claim is held either releases it in the drain or fails shutdown loudly` | Clean exit requires confirmed release/application. Loud failure requires observed nonzero exit with its shutdown failure/deadline record and retained claim; one application after restart. Direct HTTP applications join shutdown alongside worker slots; R3 also requires admission refusal during quiesce. |
| Two web instances | Dead instance's unapplied command; two live production claimants. | isolation; `web/test-support/__tests__/durable-workers-concurrency.integration.test.ts`, `D2: two production web instances on one database apply a dead instance's command exactly once` | Existing production proof accepted; winner attributed, losing claimant does not apply. Preserve D1 too. |
| Web SIGKILL + restart under denied roots | I1 negative control then I3 restart; I4 host control. | isolation; `web/test-support/__tests__/execution-ab-isolation.integration.test.ts:335`, I3 | Existing production proof accepted with I1–I4: same history/object bytes, further turn, supervisor untouched, driver-specific errno. |
| Supervisor SIGKILL mid-turn | Accepted real prompt, `sup.restart()`, receipt/canonical ordering variants. | web; `web/lib/execution-host/__tests__/command-recovery.integration.test.ts:766`, `RED 1/3 — SIGKILL mid-prompt + restart, ... → Crashed turn-lost, attempt closed, command discharged, recoverable` | **In-process proof accepted** for ADR-177 classification/evidence-order semantics: real host dies, turn_lost → Crashed, Recover → Done, one new prompt. Production worker activation is separately proven by boot suites; do not duplicate the 14-case family. |
| Adapter SIGKILL mid-turn | Exact adapter PID belonging to run/host; persisted crash evidence. | web; `web/lib/flows/graph/__tests__/prompt-owners.integration.test.ts:3319`, `owner-flow-crash-recover: a crashed agent node recovers to a terminal state with one new prompt under the new epoch`; supporting controls and `crash-recover-continuation.integration.test.ts` | **In-process proof accepted** for ADR-175 domain/epoch semantics: real adapter killed; Recover → Done; one new prompt, zero when agreeing terminal source already exists. Keep all named subvariants. |
| Supervisor restart during NeedsInput — checkpoint/idle | Durable permission + NeedsInput; kill owned host before checkpoint succeeds; hold checkpoint traffic at a reached route barrier while exercising the unavailable-host response, then restart same host root and release. | isolation; `web/test-support/__tests__/execution-ab-process-death.integration.test.ts`, D1 | Production proof qualified locally: respond while unavailable returns 503 EXECUTOR_UNAVAILABLE, stored option survives and `responded_at` stays null; checkpoint transport unavailability retains NeedsInput. After restart, definitive missing-session checkpoint permits NeedsInputIdle/released assignment; idle retry resumes through 202 and eventually records delivery/continuation. Observe checkpoint handle and epoch. No arbitrary typed-error pass, new deadline or UI behavior. |
| Supervisor restart during session create — W2, before host effect | Hold original create **before forwarding**; prove durable create intent and absent host receipt; kill/restart host, terminate the blocked attempt and release for production retry. | isolation; `web/test-support/__tests__/execution-ab-process-death.integration.test.ts`, D2a | Production proof qualified locally: owning driver reissues original intent/ID once, host creates one logical session, binding committed once. Generic reconciliation must not manufacture private create payload. Existing web `command-recovery.integration.test.ts:202` ACK-write error lacks restart. |
| Supervisor restart during session create — W2, after host commit | B1 holds committed create ACK; direct matching receipt/intent witness, restart host with same root, drop old ACK. | isolation; `web/test-support/__tests__/execution-ab-process-death.integration.test.ts`, D2b | Existing receipt is folded into the original binding; **no extra create is required** to obtain a new ACK. One logical session/intent, one binding application; do not demand that a dead pre-restart adapter remains live. Recovery path must match stored receipt rather than blindly reissue. |
| Supervisor restart during session create — W2, receipt accepted, turn unfinished | Strand the create with the request lost in flight (one spent attempt, no manager-side outcome), then re-enter against the restarted host's `accepted` receipt with `inflight: false`. | web; `web/lib/execution-host/__tests__/command-recovery.integration.test.ts`, D2c | The lost turn is recorded on the original command and ONE replacement generation is issued from the stored bytes (`generation: 1`, `supersedesCommandId` = original), which the real host answers with exactly one live session and one binding. `preparePayload` is never called again. The split is on `inflight`: a live incarnation still owning the turn defers instead. |
| Postgres connection loss during projection | B3: committed consumer claim, identified backend blocked at its domain write; terminate that backend. | isolation; `web/test-support/__tests__/execution-ab-process-death.integration.test.ts`, D3; retain web `web/lib/execution-host/events/__tests__/projection-worker.integration.test.ts:163,201` | Existing tests prove failed **shutdown cleanup**, not loss during apply. Production control proves effect/cursor rollback together, original failure visible, successor claim retries and projects once without new event. Preserve cleanup tests' EXECUTOR_UNAVAILABLE/retained-claim assertions. |
| Web death between create ACK and first prompt | Create ACK and binding committed; proxy holds first prompt before upstream forwarding. Kill web group, then restart. | isolation; `web/test-support/__tests__/execution-ab-process-death.integration.test.ts`, D4 | Production proof qualified locally. Same create intent/session recovered, zero host prompts at death, one prompt/application after restart. Existing `web/lib/flows/graph/__tests__/prompt-owners.integration.test.ts:1015` before_admission/before_effect/**before_ack** windows do not prove this post-ACK window. |

Non-browser lifecycle acceptance also retains
`web/lib/execution-host/__tests__/lifecycle-regression.integration.test.ts:329`
E1 (permission → checkpoint → idle → response, epoch fencing and cleanup) and
`:540` E2 (retryable resume spawn failure rolls back/reclaims its generation).
Their in-process proof is sufficient for these service semantics; new D1/D2
cover missing production restart boundaries. I1–I4 cover production launch,
history and object readback. **L1 active cancellation** runs at isolation/production
boot in `execution-ab-process-death.integration.test.ts`: it holds an accepted live
ACP turn, uses the ordinary authenticated scratch interrupt route and observes fenced
cancel ACK `cancelled: true`, canonical terminal `stopReason=cancelled` and one
owner application. It signals the adapter after settlement and proves the
applied terminal, its evidence and its single application are unchanged — a
late SUCCESSFUL overwrite is not provable at this seam, because one ACP prompt
yields exactly one response — then sends one subsequent turn through the same
live session. Existing
`deliverer.integration.test.ts:281` cancels after its prompt completed and checks
only a boolean; `scratch-runs/__tests__/scratch-placement.integration.test.ts:292`
Q2 uses a fake host. Those retain their narrower coverage and do not substitute
for active cancellation. This is the requested non-browser lifecycle row, not
AT-17. Browser half stays open under S5.3.


## Edge cases

- Linux capability, policy and probe-output failures use test-only typed
  isolation errors rather than product `MaisterError` codes; no ordinary-exec
  fallback is permitted (Designed).
- Private paths absent in the Linux view return `ENOENT`, while read-only
  writes return `EROFS`; Darwin denial remains `EPERM` (Designed).
- Intentional secret export via a hardlink or inherited private descriptor is
  a fixture-policy violation; a naming rule alone cannot revoke that authority
  (Designed).
- A live, reused or unreadable runner and replaced cleanup reference/ledger
  refuse finalization; survivor discovery fails even if containment reaps it
  (Designed).
- A Docker probe timeout produces `TestDatabaseDockerUnavailableError` without
  exposing a connection-string password.
- A container startup failure after a successful Docker probe still produces
  `TestDatabaseDockerUnavailableError` without exposing a connection-string
  password.
- The pinned SDK's pre-SQL port-binding timeout permits one fresh allocation only
  after label-scoped cleanup proves the first allocation absent. Emit a structured
  warning. Cleanup failure, non-transient errors and a second failure remain fatal
  with the last cause. Never retry tests, migrations or SQL, extend deadlines, restart
  Docker, reuse a database or remove sibling resources. The owning real-Docker
  IT-UX-05 control proves first-allocation absence and a live sibling's SQL response.
- Migration or E2E seed failure still attempts to stop the pool and container.
- The E2E child receives the ephemeral `DB_URL`; its Next server keeps its
  normal runtime `NODE_ENV`.
- `SIGINT` and `SIGTERM` abort the wrapper, terminate the detached Playwright
  process group with bounded SIGKILL escalation, then follow the same database
  teardown path.
- The E2E wrapper mints its own process invocation before the database starts,
  registers the Playwright child under it (an unverifiable child fails the
  lane) and hands its tag to Playwright, so everything Playwright spawns is
  owned. After Playwright exits it follows the [E2E cleanup order](#e2e-lifecycle),
  then attempts database stop even when release fails; a survivor fails the lane
  even when the sweep reaped it.

## Linked artifacts

- [ADR-193](../decisions.md#adr-193-rootless-linux-namespace-isolation-for-production-test-fixtures)
- [Linux isolation implementation plan](../../.ai-factory/plans/s53a-linux-isolation.md)
- [ADR-135](../decisions.md#adr-135-testcontainers-only-ephemeral-postgres-for-database-backed-tests)
- [`pg-container.ts`](../../web/test-support/pg-container.ts)
- [`run.ts`](../../web/e2e/run.ts)
- [`pg-container.integration.test.ts`](../../web/test-support/__tests__/pg-container.integration.test.ts)
- [`run.test.ts`](../../web/e2e/__tests__/run.test.ts)
- [CI workflow](../../.github/workflows/ci.yml)
- [A/B lane runner and partition tests](../../scripts/run-stage-ab-tests.test.mjs)
- [Colima provisioning script](../../scripts/setup-isolation-ci-runtime.sh)
- [feature specification](../../.ai-factory/specs/feature-unified-test-database-testcontainers.md)

The mandatory workflow runs once per pull-request update and on master pushes, using the runtime matrix and disjoint A/B partitions specified above. Superseded runs are cancelled. Missing files, empty discovery, failed or skipped cases fail each leg. The same runner owns the serial `isolation` slice (AT-16 core, above) and the AT-12 browser lane is `pnpm --filter maister-web test:e2e:execution-ab` (`playwright.execution-ab.config.ts`: a REAL supervisor started by `e2e/execution-ab-global-setup.ts` behind the production server from `e2e/web-server.ts`; `e2e/execution-ab-content.spec.ts`). The real-supervisor fixture refuses to start without a process invocation, so the lane's wrapper `web/e2e/run.ts` mints one the way the A/B runner does and replaces any caller-supplied `MAISTER_TEST_WORKTREE_INVOCATION_ID`; the Playwright process, the web server, the supervisor and its adapters all carry the tag and are released through the same `releaseInvocation` as the A/B lanes when the lane ends. Browser and production-fixture lanes run sequentially on a host, with fixed sources for the duration of each run, because they share build artifacts and the configured resource budget. The [hosted isolation matrix](#s52-hosted-ci-repair-contract-implemented-hosted-qualification-pending) requires all reports from the same source SHA. The browser lane stays with S5.3. A separate mandatory image job builds the pinned Dockerfile, exercises real binary HTTP and runs `web/scripts/smoke-production-image.ts` through the default image ENTRYPOINT/CMD with a migrated PostgreSQL container. It verifies HTTP readiness, SIGTERM completion and no remaining web PostgreSQL sessions. The browser runtime/image matrix remains part of S5.3.

All six Intel isolation parts enable bounded PostgreSQL core dumps inside their
disposable Colima guests. For a reported backend fatal crash signal (`SIGILL`,
`SIGABRT`, `SIGBUS`, or `SIGSEGV`), the test fixtures preserve the matching
core in a private runner directory before dropping the database. It compresses
the dump inside the guest to limit transfer time. The workflow
uses the recorded image and matching PGDG build ID to symbolize it before runtime
cleanup. The diagnostics artifact contains the bounded backtrace without frame
arguments or local variables. Core files stay outside the artifact directory.

The durable worker boot and concurrency suites record the live container
state and a bounded PostgreSQL log tail in `durable-workers-postgres-<task-id>.json`
on failure, before the next case can displace the server log. A client refusal
with SQLSTATE `57P03` during recovery identifies when admission failed. Use
the earlier server entries to determine what initiated recovery. D1 also
requires the live launch stream and the admitted command to identify the
same Run. Only D2 and E deliberately stop the issuing Web process.

Admin browser specs are opt-in alternatives in `AUTHED_SPEC`; discovery is a
contract because any omitted filename falls into the unauthenticated Chromium
project. `admin-execution-host.spec.ts` and `admin-scheduler.spec.ts` are named
explicitly and must list only in `authed`. The execution-host spec owns literal
HTTP 403 for a member and a live-demoted admin, absence of diagnostic content,
the safe poison rearm command, EN/RU copy, and expanded/collapsed/mobile links.
