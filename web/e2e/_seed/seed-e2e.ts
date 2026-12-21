/* eslint-disable no-console */
// Standalone e2e fixture seeder. Deliberately uses raw `pg` SQL and avoids
// importing `@/lib/db/schema` (and anything `server-only`) so it runs in the
// plain tsx/Playwright context without the register shim. Invoked by
// e2e/global-setup.ts against the DEDICATED e2e database (never the dev DB).
//
// It plants ONE fixture PER authed spec, each on its OWN project/run/worktree
// (distinct ids + a `.worktrees/<slug>` path) so the `fullyParallel` authed
// specs claim/return against their own run and never race a shared fixture:
//
//   • `e2e-m11a` — a run parked in `NeedsInput` with a graph `human` review
//     HITL whose schema declares the approve/rework allow-list. The M11a
//     review→rework spec drives this; it has a real worktree so review-source
//     and feedback-preview contracts use the same Git boundary as production.
//   • `e2e-m11b` — a GRAPH run paused at the `aif` `review` (human_review) node
//     offering the `takeover` decision: a REAL on-disk git worktree (parent
//     repo `git init` + base commit + `git worktree add` the run branch), real
//     `node_attempts` history (implement Succeeded → checks Succeeded + a PASSED
//     command_check gate → review NeedsInput) and a pending `human_review` HITL
//     whose schema includes `takeover`. The M11b takeover spec claims, commits
//     in the worktree, returns through the UI, and asserts the staled re-entry
//     gate reruns to a fresh review — so the return route's
//     resolveBaseRef/logRange/diffRange operate on real git state.
import type { AdapterId } from "@/lib/acp-runners/adapter-support";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import bcrypt from "bcryptjs";
import { Pool } from "pg";

import { createE2EDbPool } from "./db";
import { DELEGATED_FLOW_RELEASE } from "./delegated-release";
import { resetFakeGhState } from "./fake-gh";
import {
  E2E_EXECUTION_HOST_SLUG,
  E2E_ORCHESTRATOR_SLUG,
  E2E_PREWORK_FAILURE_RUNNER,
} from "./fixtures";
import { E2E_HOLD_TURN_MARKER } from "./stub-supervisor";

import { resolveTestWorktreesRoot } from "@/test-support/worktree-test-root";
import { LEGACY_STEPS_REFUSAL_MESSAGE } from "@/lib/flows/manifest-shape";

const execFileAsync = promisify(execFile);

type SeedAdapterId = AdapterId;

const ADMIN_EMAIL = "e2e-admin@maister.local";
const ADMIN_PASSWORD = "E2eReview!pass1";
const MUST_CHANGE_EMAIL = "e2e-must-change@maister.local";
const MUST_CHANGE_I18N_EMAIL = "e2e-must-change-i18n@maister.local";
const MUST_CHANGE_PASSWORD = "E2eMustChange!pass1";
const PENDING_EMAIL = "e2e-pending@maister.local";
const PENDING_PASSWORD = "E2ePending!pass1";
const DISABLED_EMAIL = "e2e-disabled@maister.local";
const DISABLED_PASSWORD = "E2eDisabled!pass1";
const MEMBER_EMAIL = "e2e-member@maister.local";
const MEMBER_PASSWORD = "E2eMember!pass1";
const EDIT_TARGET_EMAIL = "e2e-edit-target@maister.local";
const EDIT_TARGET_PASSWORD = "E2eEditTarget!pass1";
const DELETABLE_EMAIL = "e2e-deletable@maister.local";
const DELETABLE_PASSWORD = "E2eDeletable!pass1";
const MEMBER_CANDIDATE_EMAIL = "e2e-member-candidate@maister.local";
const MEMBER_CANDIDATE_PASSWORD = "E2eMemberCandidate!pass1";

const BOARD_SLUG = "e2e-acceptance-board";
const SCRATCH_SLUG = "e2e-acceptance-scratch";
const REGISTRATION_SLUG = "e2e-registerable";
const REGISTRATION_DUP_SLUG = "e2e-registerable-dup";
const HUMAN_ASK_SLUG = "e2e-human-ask";
const HUMAN_ASK_QUESTION =
  "Which deployment environment should receive this release?";

const RUNTIME_ROOT = path.join(
  resolveTestWorktreesRoot("e2e", process.env),
  "fixtures",
);
const PLATFORM_DEFAULT_RUNNER_ID = "claude-code";
const CODEX_RUNNER_ID = "codex-openai";
const NOT_READY_RUNNER_ID = "codex-zai-glm";

// M42 (ADR-114): `runs` no longer carries the runner/resume mirror columns
// (runner_id, runner_resolution_tier, capability_agent, runner_snapshot,
// acp_session_id) — `run_sessions` is the SOLE source of truth. Seeds insert the
// run WITHOUT those columns, then add the run's `default` session via
// `seedDefaultRunSession` (mirrors the production insert in lib/services/runs.ts).
function e2eClaudeRunnerSnapshot(runnerId: string) {
  return {
    id: runnerId,
    adapter: "claude",
    capabilityAgent: "claude",
    model: "claude-sonnet-4-6",
    provider: { kind: "anthropic" },
    providerKind: "anthropic",
    permissionPolicy: "default",
  };
}

async function seedDefaultRunSession(
  pool: Pool,
  args: {
    acpSessionId?: string | null;
    capabilityAgent?: string | null;
    runId: string;
    runnerId: string | null;
    runnerResolutionTier?: string | null;
    runnerSnapshot?: unknown;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO run_sessions (id, run_id, session_name, runner_id, runner_resolution_tier, capability_agent, runner_snapshot, acp_session_id)
     VALUES ($1, $2, 'default', $3, $4, $5, $6, $7)
     ON CONFLICT (run_id, session_name) DO NOTHING`,
    [
      randomUUID(),
      args.runId,
      args.runnerId,
      args.runnerResolutionTier ?? null,
      args.capabilityAgent ?? null,
      args.runnerSnapshot != null ? JSON.stringify(args.runnerSnapshot) : null,
      args.acpSessionId ?? null,
    ],
  );
}

// --- M11a fixture: parked review→rework (real worktree, never resumes) ------

const M11A_SLUG = "e2e-m11a";
const M11A_BRANCH = "maister/e2e-review-rework";

const OUTPUT_REPAIR_REWORK_SLUG = "e2e-output-repair-rework";
const OUTPUT_REPAIR_REWORK_BRANCH = "maister/e2e-output-repair-rework";

const OUTPUT_REPAIR_REWORK_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep", "rewind-to-node-checkpoint", "fresh-attempt"],
  commentsVar: "review_comments",
};

const OUTPUT_REPAIR_REWORK_MANIFEST = {
  schemaVersion: 1,
  name: "Output Repair Rework (e2e)",
  compat: { engine_min: "3.18.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      output: {
        changes: { required: true },
        repair: { enabled: true, max_turns: 2 },
      },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      finish: {
        human: {
          decisions: ["approve", "rework"],
          commentsVar: "review_comments",
        },
      },
      transitions: { approve: "done", rework: "implement" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: [
          "keep",
          "rewind-to-node-checkpoint",
          "fresh-attempt",
        ],
        allow_session_override: true,
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

const M11A_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
  commentsVar: "review_comments",
};

const M11A_MANIFEST = {
  schemaVersion: 1,
  name: "AIF (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
    },
    {
      id: "review",
      type: "human",
      decisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "implement" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

// --- Review-comments fixture (ADR-072): review gate + anchored threads ------
// A NeedsInput run parked at the graph `review` human gate with a REAL parent
// repo + worktree carrying ONE committed change (src/greeting.ts added on the
// run branch), so GET /diff and the review-comment anchor lib operate on a real
// committed base..branch diff. Seeded review_comments: two OPEN inline roots
// whose line_content byte-matches the fixture diff (single source of truth:
// RC_FILE_LINES — the worktree file AND the stored line_content are written
// from the same array), one of them carrying a reply; plus one OPEN root whose
// stored line_content deliberately mismatches → placement "outdated". The
// pending gate's schema carries {review, maxLoops, gateAttempt} so the loop
// chip renders (ADR-072 D5); a PRIOR responded review hitl row (visit 1)
// anchors the seeded threads' FK + gate_attempt=1. The review-comments e2e
// spec adds a root + reply through the UI, resolves a thread, and submits the
// rework decision.

const RC_SLUG = "e2e-review-comments";
const RC_BRANCH = "maister/e2e-review-comments";
const RC_FILE_PATH = "src/greeting.ts";
const RC_FILE_LINES = [
  "export function greet(name: string): string {",
  "  return `Hello, ${name}!`;",
  "}",
  "",
  'export const VERSION = "1.0.0";',
];
const RC_STALE_LINE_CONTENT = "} // stale snapshot from review visit 1";
const RC_MAX_LOOPS = 3;
const RC_GATE_ATTEMPT = 2;

const RC_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
  commentsVar: "review_comments",
  maxLoops: RC_MAX_LOOPS,
  gateAttempt: RC_GATE_ATTEMPT,
};

const RC_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Review Comments (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
    },
    {
      id: "review",
      type: "human",
      decisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "implement" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: ["keep"],
        maxLoops: RC_MAX_LOOPS,
        commentsVar: "review_comments",
      },
    },
  ],
};

type ReviewCommentsFixtureRecord = FixtureRecord & {
  filePath: string;
  // Seeded threads (anchor line on the NEW side + body text the spec asserts).
  inline: { line: number; body: string; reply: string };
  second: { line: number; body: string };
  outdated: { line: number; body: string; staleContent: string };
  // A diff line with NO seeded thread — free for the spec's UI-added root.
  composeLine: number;
  maxLoops: number;
  gateAttempt: number;
};

// --- M12 fixture: evidence-graph surface on a parked review run --------------
// A NeedsInput run parked at the aif `review` node with a full M12 evidence
// trail: node_attempts (plan/implement/checks/judge Succeeded → review
// NeedsInput), artifact_instances (plan-summary, impl-diff [requiredFor
// review+merge, inline locator so the payload route returns text without git],
// lint-report, judge-verdict — all `current`), and a PASSED blocking
// artifact_required gate on the review attempt. The e2e spec drives the
// evidence explorer, the artifact payload drawer, and the board
// mergeBlocked/evidenceStale pills (by flipping validity/gate status in-DB).

const M12_SLUG = "e2e-m12";
const M12_BRANCH = "maister/e2e-evidence";

const M12_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
};

// The migrated aif manifest (M12 typed artifacts) — kept in lockstep with
// the AIF flow fixture so the run-detail settings/evidence reads resolve.
const M12_MANIFEST = {
  schemaVersion: 1,
  name: "aif",
  compat: { engine_min: "1.2.0" },
  nodes: [
    {
      id: "plan",
      type: "ai_coding",
      action: { prompt: "/aif-plan {{ task.prompt }}" },
      output: { produces: [{ id: "plan-summary", kind: "human_note" }] },
      transitions: { success: "implement" },
    },
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/aif-implement\n\n{{ review_comments }}" },
      input: { requires: [{ artifact: "plan-summary", kind: "human_note" }] },
      output: {
        produces: [
          { id: "impl-diff", kind: "diff", requiredFor: ["review", "merge"] },
        ],
      },
      transitions: { success: "checks" },
    },
    {
      id: "checks",
      type: "check",
      action: { command: "pnpm -s lint" },
      output: { produces: [{ id: "lint-report", kind: "lint_report" }] },
      transitions: { success: "judge" },
    },
    {
      id: "judge",
      type: "judge",
      action: { prompt: "Review the implementation diff." },
      input: {
        requires: [
          { artifact: "impl-diff", kind: "diff" },
          { artifact: "lint-report", kind: "lint_report" },
        ],
      },
      output: { produces: [{ id: "judge-verdict", kind: "ai_judgment" }] },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      input: { requires: [{ artifact: "judge-verdict", kind: "ai_judgment" }] },
      pre_finish: {
        gates: [
          {
            id: "impl-diff-required",
            kind: "artifact_required",
            mode: "blocking",
            inputArtifacts: ["impl-diff"],
          },
        ],
      },
      finish: {
        human: {
          role: "maintainer",
          decisions: ["approve", "rework", "takeover"],
          commentsVar: "review_comments",
        },
      },
      transitions: { approve: "done", rework: "implement", takeover: "checks" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

// --- ADR-141 fixtures: branch sync + PR reopen -------------------------------
// syncBehind: a Review run whose branch is BOTH ahead 1 (its own commit) and
// behind 1 (target moved) — the mechanical rebase has real work to do and the
// post-sync promote has a real commit to merge.
// prReopen: a Done run whose PR is open + unmergeable, the reopen entry state.

const SYNC_SLUG = "e2e-run-sync";
const SYNC_BRANCH = "maister/e2e-sync";
const REOPEN_SLUG = "e2e-pr-reopen";
const REOPEN_BRANCH = "maister/e2e-reopen";

// --- M11b fixture: graph run paused at a takeover-capable review node --------

// --- ADR-160 fixture: a FINISHED graph run sitting in Review ----------------
// Same graph shape as m11b, but the run has already reached `Review`: the human
// node ran and approved, `current_step_id` is NULL (what runGraph writes on
// reaching Review), and there is no open HITL. That is the exact state a rework
// claim starts from — and why the anchor and the re-entry node must both be
// derived from the LEDGER rather than from a cursor.
// --- ADR-161 fixture: a run PARKED by an operator node interrupt -----------
// `plan` ran and finished; `implement` was interrupted mid-turn and is parked
// NeedsInput with a `node_interrupt` HITL. This is the state the four-option
// card renders from — and `plan` in the ledger is what makes `restart_from`
// eligible at all (targets are ledger-derived, never topological).
const ADR160_SLUG = "e2e-node-interrupt";
const ADR160_BRANCH = "maister/e2e-node-interrupt";
const ADR160_NODE = "implement";
const ADR160_EARLIER = "plan";

const ADR159_SLUG = "e2e-rework-claim";
const ADR159_BRANCH = "maister/e2e-rework-claim";
const ADR159_REENTRY_NODE = "checks";
const ADR159_REVIEW_NODE = "review";

const M11B_SLUG = "e2e-m11b";
const M11B_BRANCH = "maister/e2e-takeover";
const M11B_REENTRY_NODE = "checks";
const M11B_REVIEW_NODE = "review";

// implement (ai_coding, never re-run on resume) -> checks (check with a passing
// command_check gate) -> review (human; takeover -> checks). The `checks` and
// its gate run local commands only (`true`), so the return-route resume drives
// to a fresh review HITL with NO supervisor — supervisor-independent, the same
// shape the takeover-resume integration test pins.
const M11B_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Takeover (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/impl\n\n{{ review_comments }}" },
      transitions: { success: M11B_REENTRY_NODE },
    },
    {
      id: M11B_REENTRY_NODE,
      type: "check",
      action: { command: "true" },
      pre_finish: {
        gates: [
          {
            id: "lint",
            kind: "command_check",
            mode: "blocking",
            command: "true",
          },
        ],
      },
      transitions: { success: M11B_REVIEW_NODE },
    },
    {
      id: M11B_REVIEW_NODE,
      type: "human",
      finish: {
        human: {
          role: "maintainer",
          decisions: ["approve", "rework", "takeover"],
        },
      },
      transitions: {
        approve: "done",
        rework: "implement",
        takeover: M11B_REENTRY_NODE,
      },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

const M11B_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework", "takeover"],
  transitions: {
    approve: "done",
    rework: "implement",
    takeover: M11B_REENTRY_NODE,
  },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
};

type FixtureRecord = {
  runId: string;
  hitlRequestId: string;
  projectSlug: string;
  branch: string;
  worktreePath: string;
};

// The M12 evidence fixture additionally carries the impl-diff artifact id and
// the artifact_required gate id so the e2e spec can flip them in-DB (stale /
// failed → and back) to drive the board mergeBlocked/evidenceStale pills.
type M12FixtureRecord = FixtureRecord & {
  implDiffArtifactId: string;
  gateResultId: string;
};

// The M15 readiness fixture carries two run IDs (failed + overridden) to test
// the readiness badge and panel with different gate statuses.
type M15FixtureRecord = {
  projectSlug: string;
  failedRunId: string;
  failedHitlRequestId: string;
  overriddenRunId: string;
  overriddenHitlRequestId: string;
  gateId: string;
};

// The M11c refusal fixture has no run yet (the whole point is that launching it
// is refused before a run exists), so it carries the task id and the node/class
// the refusal message must name instead of a runId.
type RefuseFixtureRecord = {
  projectSlug: string;
  taskId: string;
  nodeId: string;
  refusedClass: string;
};

type UserFixture = {
  id: string;
  email: string;
  password: string;
  name: string;
};

type ProjectFixture = {
  projectId: string;
  projectSlug: string;
  repoPath: string;
  runnerId: string;
  flowId: string;
  taskId?: string;
  runId?: string;
  hitlRequestId?: string;
  worktreePath?: string;
  branch?: string;
};

type HumanAskFixture = {
  projectSlug: string;
  taskId: string;
  hitlRequestId: string;
  question: string;
};

type RegistrationFixture = {
  repoPath: string;
  duplicateRepoPath: string;
  expectedSlug: string;
  duplicateSlug: string;
};

const ACCEPTANCE_MANIFEST = {
  schemaVersion: 1,
  name: "Acceptance Flow",
  nodes: [
    {
      id: "review",
      type: "human",
      finish: { human: { decisions: ["approve"] } },
      transitions: { approve: "done" },
    },
  ],
};

// --- M11c fixture A: settings VISIBLE on a parked review run ----------------
// A NeedsInput run parked at a `review` human node (no worktree, never resumes)
// whose `implement` ai_coding node carries `settings` with an all-`instruct`
// enforcement map. The run-detail settings panel reads the pinned manifest
// (flows.manifest fallback in getRunSettings) and runs evaluateNodeEnforcement
// live → every declared class resolves to `instructed`.

const M11C_VISIBLE_SLUG = "e2e-m11c-visible";
const M11C_VISIBLE_BRANCH = "maister/e2e-m11c-visible";
const M11C_VISIBLE_NODE = "implement";

// --- M34 platform-agents fixtures (ADR-089) ---------------------------------
// One launchable project carrying: a Backlog task for the manual agent launch
// (spec a), a repo_read auditor agent for the quarantine path (spec c), and a
// SECOND task bound to a graph flow whose ai_coding node declares
// `settings.agent` (spec b). The stub supervisor records every prompt, so the
// binding spec asserts the substituted system prompt by its marker line.
const AGENTS_SLUG = "e2e-agents";
// ADR-089 rework: package-qualified agent ids `<flowRefId>:<stem>`.
const E2E_HELPER_AGENT = "e2e-agents-pkg:e2e-helper";
const E2E_AUDITOR_AGENT = "e2e-agents-pkg:e2e-auditor";
const AGENT_BODY_MARKER = "E2E-HELPER-SYSTEM-PROMPT-MARKER";

// --- M37 orchestrator-loop fixture (ADR-098) --------------------------------
// One launchable project carrying a Backlog task bound to a graph flow whose
// single node is an `orchestrator` (engine_min 1.6.0) + a catalog `worker`
// agent (workspace=none, so a delegated child finalizes Done) attached to the
// project. The orchestrator-loop spec launches the task from the board; the
// test supervisor (wired in global-setup) simulates the coordinator's agent
// session and spawns 2 children through the REAL ext delegate HTTP route, the
// orchestrator parks on WaitingOnChildren, and the run-tree subtree renders the
// 2 children on the orchestrator's workbench.
// ADR-163: a SECOND orchestrator project whose coordinator delegates to a FLOW.
// Separate from the agent-delegation project on purpose — the test supervisor
// picks the delegation target by looking for this project's delegated flow, so
// the two loops cannot interfere with each other's child counts.
const ORCHESTRATOR_FLOW_SLUG = "e2e-orchestrator-flow";
const E2E_WORKER_AGENT = "e2e-orc-pkg:e2e-worker";

// --- ADR-166 execution-host contract fixture (T6.2) -------------------------
// One launchable project with a Backlog task bound to a single-`ai_coding`
// graph. The execution-host-contract spec launches it from the board; the test
// supervisor (keyed on E2E_EXECUTION_HOST_SLUG) answers the first prompt with a
// permission request, is checkpointed by the keep-alive sweeper, and re-issues
// the request on the resumed session — the launch/checkpoint/resume epochs the
// spec asserts in the DB.
const EXECUTION_HOST_MANIFEST = {
  schemaVersion: 1,
  name: "E2E Execution Host",
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "Apply the execution-host contract change." },
      transitions: { success: "done" },
    },
  ],
};

type ExecutionHostFixture = ProjectFixture & { taskNumber: number };

const ORCHESTRATOR_MANIFEST = {
  schemaVersion: 1,
  name: "E2E Orchestrator",
  compat: { engine_min: "1.6.0" },
  nodes: [
    {
      id: "coordinate",
      type: "orchestrator",
      action: { prompt: "/coordinate the delivery into sub-tasks" },
      transitions: { success: "done" },
    },
  ],
};

// ADR-163: the FLOW the orchestrator delegates to. Deliberately an IN-REPO
// fixture, not a third-party package: REQ-23 keeps production Flow packages out
// of this repository, and a two-node graph is enough to prove the whole chain
// (a governed child that provisions a worktree, produces a diff, and parks in
// `Review` so the parent's wake edge fires). Its first node waits for the spec's
// release file (`delegated-release.ts`): released only after the coordinator
// parks, the children reach `Review` in the order the wake exists for.
const E2E_DELEGATED_FLOW_REF = "e2e-delegated-flow";

const DELEGATED_FLOW_MANIFEST = {
  schemaVersion: 1,
  name: "E2E Delegated Flow",
  compat: { engine_min: "3.0.0" },
  nodes: [
    {
      id: "touch",
      type: "cli",
      action: {
        command: `while [ ! -e '${DELEGATED_FLOW_RELEASE}' ]; do sleep 0.2; done; echo delegated > delegated.txt`,
      },
      transitions: { success: "verify" },
    },
    {
      id: "verify",
      type: "check",
      action: { command: "test -f delegated.txt" },
      transitions: { success: "done" },
    },
  ],
};

// ADR-165 — the recursive-agent-harness e2e fixture: a DEPTH-2 tree.
//
//   rah-root-d2 (flow)              depth 0 — publishes a reduce result
//     └─ rah-research (flow) × 2    depth 1 — exports a research result and
//         └─ e2e-worker (agent) × 2 depth 2   finishes Done by RESULT-ONLY
//                                             completion, changing nothing
//
// It mirrors `web/test-fixtures/rah/` — the same shapes, cut down to what an
// e2e can drive: the fixture package proves the manifests, this proves the loop
// over real HTTP. Both are in-repo (REQ-23).
const RAH_ROOT_FLOW_REF = "e2e-rah-root";
const RAH_RESEARCH_FLOW_REF = "e2e-rah-research";
const RAH_RESEARCH_PROFILE = "research";

const RAH_RESEARCH_SCHEMA_DOC = {
  schemaVersion: 1,
  fields: [
    { name: "summary", type: "string", required: true },
    {
      name: "outcome",
      type: "enum",
      required: true,
      options: ["completed", "blocked", "needs_input"],
    },
  ],
};

const RAH_REDUCE_SCHEMA_DOC = {
  schemaVersion: 1,
  fields: [
    { name: "summary", type: "string", required: true },
    {
      name: "outcome",
      type: "enum",
      required: true,
      options: ["completed", "blocked", "needs_input"],
    },
    {
      name: "consumedChildRunIds",
      type: "array",
      required: true,
      items: { type: "string" },
    },
  ],
};

// The root coordinator. One orchestrator node that delegates the research
// children and publishes the REDUCE result.
//
// Unlike the in-repo `rah-root-d2` fixture, this root EXPORTS its result rather
// than promoting a diff: it has no writer node, so a diff is not what it
// produces, and a run whose answer is its reduce says so with `result.export`.
// That also makes the root itself finish by result-only completion — the same
// exit its children take, one level up.
const RAH_ROOT_MANIFEST = {
  schemaVersion: 1,
  name: "E2E RAH Root",
  compat: { engine_min: "3.7.0" },
  result: {
    export: {
      schema: "./schemas/reduce-result.v1.json",
      from: ["orchestrate"],
      required: true,
    },
  },
  nodes: [
    {
      id: "orchestrate",
      type: "orchestrator",
      action: { prompt: "Delegate the research and reduce the findings." },
      settings: {
        delegation: {
          max_depth: 2,
          max_fanout: 4,
          max_active_children: 3,
          budget: {
            max_tokens: 2000000,
            wall_clock_minutes: 120,
            max_child_runs: 8,
            consecutive_failures: 3,
          },
        },
      },
      output: {
        result: {
          schema: "./schemas/reduce-result.v1.json",
          required: true,
        },
      },
      transitions: { success: "done" },
    },
  ],
};

// The research child. Its `result.export` is what lets it finish `Done` by
// result-only completion — it provisions a worktree, writes nothing, and its
// answer IS the export. `max_depth: 2` because the bound is ABSOLUTE from the
// tree root: its own agents sit at depth 2.
const RAH_RESEARCH_MANIFEST = {
  schemaVersion: 1,
  name: "E2E RAH Research",
  compat: { engine_min: "3.7.0" },
  result: {
    export: {
      schema: "./schemas/research-result.v1.json",
      from: ["orchestrate"],
      required: true,
    },
  },
  nodes: [
    {
      id: "orchestrate",
      type: "orchestrator",
      action: { prompt: "Fan out the researchers and summarize." },
      settings: {
        delegation: {
          max_depth: 2,
          max_fanout: 3,
          max_active_children: 2,
          budget: {
            max_tokens: 500000,
            wall_clock_minutes: 45,
            max_child_runs: 4,
            consecutive_failures: 2,
          },
        },
      },
      output: {
        result: {
          schema: "./schemas/research-result.v1.json",
          required: true,
        },
      },
      transitions: { success: "done" },
    },
  ],
};

type RahFixture = ProjectFixture & {
  taskNumber: number;
  researchFlowRef: string;
  resultProfile: string;
};

type OrchestratorFixture = ProjectFixture & {
  // The catalog agent the orchestrator delegates each child to.
  workerAgentId: string;
  // ADR-163: the flow ref the orchestrator delegates a FLOW child to.
  delegatedFlowRef: string;
  // The Backlog task's KEY-N number (the board launch target).
  taskNumber: number;
  // The agent-package install root the test supervisor's delegation resolves.
  agentsRoot: string;
};

const AGENTS_BINDING_MANIFEST = {
  schemaVersion: 1,
  name: "Agent Bound (e2e)",
  compat: { engine_min: "1.5.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "Apply the bound-agent e2e change." },
      settings: { agent: E2E_HELPER_AGENT },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      finish: {
        human: { role: "maintainer", decisions: ["approve"] },
      },
      transitions: { approve: "done" },
    },
  ],
};

const M11C_VISIBLE_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Settings Visible (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: M11C_VISIBLE_NODE,
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      transitions: { success: "review" },
      settings: {
        mcps: ["github"],
        tools: { claude: ["Edit"] },
        enforcement: { mcps: "instruct", tools: "instruct" },
      },
    },
    {
      id: "review",
      type: "human",
      finish: {
        human: { role: "maintainer", decisions: ["approve", "rework"] },
      },
      transitions: { approve: "done", rework: M11C_VISIBLE_NODE },
      rework: {
        allowedTargets: [M11C_VISIBLE_NODE],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

const M11C_VISIBLE_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: M11C_VISIBLE_NODE },
  reworkTargets: [M11C_VISIBLE_NODE],
  workspacePolicies: ["keep"],
};

// --- M11c fixture B: strict-enforcement REFUSAL at launch -------------------
// A launchable Backlog task whose enabled flow revision pins an ai_coding
// `implement` node requiring strict restrictions. Restrictions are instructed
// on every supported agent, so POST /api/runs
// refuses with CONFIG (400) at the settings-enforcement gate — BEFORE any
// worktree/run/workspace is created. The flow row is Enabled + trusted and points
// at a flow_revisions row carrying the strict manifest (the launch path resolves
// the manifest from flow.enabledRevisionId → flow_revisions.manifest).

const M11C_REFUSE_SLUG = "e2e-m11c-refuse";
const M11C_REFUSE_NODE = "implement";

const M11C_REFUSE_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Strict Refusal (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: M11C_REFUSE_NODE,
      type: "ai_coding",
      action: { prompt: "/aif-implement {{ task.prompt }}" },
      transitions: { success: "done" },
      settings: { enforcement: { restrictions: "strict" } },
    },
  ],
};

// --- Flow Studio Phase 2 (T2.5) fixture: installed-package viewer + fork ----
// A REAL on-disk immutable bundle (written to ${RUNTIME_ROOT}/flows/...) plus
// the `flows` + enabled `flow_revisions` rows that point at it. The nav-path
// e2e (flow-package-viewer.spec.ts) clicks: board → Packages tab → package card
// → viewer (static graph + raw flow.yaml + a file from the list) → Fork → the
// authored-flow editor → Save. The manifest is a graph with two presentation-
// positioned nodes so the static graph renders honoring x/y; every bundle file
// is valid UTF-8 text so the fork reads it cleanly. `name` is slug-shaped so
// `resolvePackageSlug` (fork path) resolves from the manifest, never the `@`-dir
// basename.
const FLOW_VIEWER_SLUG = "e2e-flow-viewer";
const FLOW_VIEWER_REF = "aif-flow-viewer";
const FLOW_VIEWER_VERSION = "v0.0.1";
const FLOW_VIEWER_IMPLEMENT_NODE = "implement";
const FLOW_VIEWER_REVIEW_NODE = "review";

const FLOW_VIEWER_MANIFEST = {
  schemaVersion: 1,
  name: "flow-package-viewer-demo",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: FLOW_VIEWER_IMPLEMENT_NODE,
      type: "ai_coding",
      action: {
        prompt: "/aif-implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      transitions: { success: FLOW_VIEWER_REVIEW_NODE },
    },
    {
      id: FLOW_VIEWER_REVIEW_NODE,
      type: "human",
      finish: {
        human: { role: "maintainer", decisions: ["approve", "rework"] },
      },
      transitions: { approve: "done", rework: FLOW_VIEWER_IMPLEMENT_NODE },
      rework: {
        allowedTargets: [FLOW_VIEWER_IMPLEMENT_NODE],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
  presentation: {
    nodes: [
      { id: FLOW_VIEWER_IMPLEMENT_NODE, x: 80, y: 60 },
      { id: FLOW_VIEWER_REVIEW_NODE, x: 80, y: 260 },
    ],
  },
};

// The raw flow.yaml written to disk + read read-only by the viewer. Kept
// byte-consistent with FLOW_VIEWER_MANIFEST (same nodes/presentation) so the
// rendered graph and the raw text agree.
const FLOW_VIEWER_FLOW_YAML = `schemaVersion: 1
name: flow-package-viewer-demo
compat:
  engine_min: "1.1.0"
nodes:
  - id: ${FLOW_VIEWER_IMPLEMENT_NODE}
    type: ai_coding
    action:
      prompt: |-
        /aif-implement {{ task.prompt }}

        {{ review_comments }}
    transitions:
      success: ${FLOW_VIEWER_REVIEW_NODE}
  - id: ${FLOW_VIEWER_REVIEW_NODE}
    type: human
    finish:
      human:
        role: maintainer
        decisions: [approve, rework]
    transitions:
      approve: done
      rework: ${FLOW_VIEWER_IMPLEMENT_NODE}
    rework:
      allowedTargets: [${FLOW_VIEWER_IMPLEMENT_NODE}]
      workspacePolicies: [keep]
      maxLoops: 3
      commentsVar: review_comments
presentation:
  nodes:
    - id: ${FLOW_VIEWER_IMPLEMENT_NODE}
      x: 80
      y: 60
    - id: ${FLOW_VIEWER_REVIEW_NODE}
      x: 80
      y: 260
`;

// Bundle artifact files (besides flow.yaml). Each is valid UTF-8 text so the
// fork's `readAuthoredFlowPackageDirectory` decodes them without throwing, and
// each classifies to its kind by path (skills/→skill, rules/→rule, etc.).
const FLOW_VIEWER_BUNDLE_FILES: Record<string, string> = {
  "skills/demo/SKILL.md": `---
name: demo
description: A demo skill bundled with the viewer fixture flow.
---

# Demo skill

This skill exists to populate the package file list for the viewer e2e.
`,
  "rules/guard.md": `---
allowed_paths:
  - src/**
forbidden_paths:
  - .git/**
---

# Guard rule

Keep edits inside src.
`,
  "schemas/review.json": `${JSON.stringify(
    {
      schemaVersion: 1,
      fields: [
        {
          name: "decision",
          label: "Decision",
          type: "enum",
          required: true,
          options: ["approve", "rework"],
        },
        { name: "notes", label: "Notes", type: "string" },
      ],
    },
    null,
    2,
  )}\n`,
  "scripts/run.sh": `#!/usr/bin/env bash
set -euo pipefail
echo "viewer fixture script"
`,
  "setup.sh": `#!/usr/bin/env bash
set -euo pipefail
echo "viewer fixture setup (never executed by the fork)"
`,
  "README.md": `# flow-package-viewer-demo

Fixture flow package for the Flow Studio Phase 2 nav-path e2e.
`,
};

type FlowViewerFixtureRecord = {
  projectSlug: string;
  flowRefId: string;
  revisionId: string;
  implementNode: string;
  reviewNode: string;
  // A bundle file the spec opens from the viewer's file list (kind: skill).
  sampleFilePath: string;
};

// Local copy of `@/lib/flows/editor/package-file-tree` `classifyPackageFilePath`
// (the seeder cannot import app modules). Used to build the artifacts fixture's
// `body.files[].kind` the same way `readAuthoredFlowPackageDirectory` would.
type BundleFileKind =
  | "readme"
  | "setup"
  | "schema"
  | "skill"
  | "rule"
  | "agent_definition"
  | "script"
  | "template"
  | "asset";

function classifyBundlePath(relativePath: string): BundleFileKind {
  if (relativePath === "README.md") return "readme";
  if (relativePath === "setup.sh") return "setup";
  if (relativePath.startsWith("schemas/")) return "schema";
  if (relativePath.startsWith("skills/")) return "skill";
  if (relativePath.startsWith("rules/")) return "rule";
  if (relativePath.startsWith("agents/")) return "agent_definition";
  if (relativePath.startsWith("scripts/")) return "script";
  if (relativePath.startsWith("templates/")) return "template";

  return "asset";
}

// --- M19 fixture: reconcile + GC UI ----------------------------------------
// One project carrying a recoverable Crashed flow run plus two terminal
// Abandoned runs with staggered workspace removal deadlines. The Crashed run's
// `current_step_id` points at the manifest's `ai_coding` node so
// resolveCurrentNodeKind → "ai_coding" and the run-detail DTO computes
// recoverable:true (status Crashed + acpSessionId present + agent node). None of
// these runs resumes — no real worktree is provisioned (the M19 UI assertions
// are read-only: run-detail crashed section, board Crashed column, left-rail TTL
// badge, cron route). gcWarningDays defaults to 2 and gcAgeDays to 14.

const M19_SLUG = "e2e-m19";
const M19_CRASHED_BRANCH = "maister/e2e-m19-crashed";
const M19_NOT_RECOVERABLE_BRANCH = "maister/e2e-m19-not-recoverable";
const M19_WARNING_BRANCH = "maister/e2e-m19-warning";
const M19_DUE_BRANCH = "maister/e2e-m19-due";
const M19_AGENT_NODE = "implement";

const M19_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Reconcile/GC (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: M19_AGENT_NODE,
      type: "ai_coding",
      action: { prompt: "implement {{ task.prompt }}" },
      transitions: { success: "done" },
    },
  ],
};

// --- M15 fixture: readiness summary badge & panel coverage ------------------
// ONE project carrying TWO seeded runs to demonstrate readiness badge on
// board/portfolio cards and the run-detail ReadinessSummary panel:
//   • A run in Review with a BLOCKING gate seeded `failed` → board/portfolio
//     show [data-readiness="failed"]; run-detail panel shows "Failed" state +
//     reason.
//   • A run in Review with the SAME gate OVERRIDDEN → board/portfolio show
//     [data-readiness="overridden"]; panel shows "Overridden" state.
// Both runs use a manifest with a blocking gate, no worktree provisioned
// (readiness is pure DB gate_results read, supervisor-independent).

const M15_SLUG = "e2e-m15";
const M15_FAILED_BRANCH = "maister/e2e-m15-failed";
const M15_OVERRIDDEN_BRANCH = "maister/e2e-m15-overridden";
const M15_GATE_ID = "quality-check";

const M15_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Readiness (e2e)",
  compat: { engine_min: "1.2.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      pre_finish: {
        gates: [
          {
            id: M15_GATE_ID,
            kind: "external_check",
            mode: "blocking",
            external: {
              description: "Quality check required",
              staleOnNewCommit: false,
            },
          },
        ],
      },
      finish: {
        human: { role: "maintainer", decisions: ["approve", "rework"] },
      },
      transitions: { approve: "done", rework: "implement" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

const M15_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
};

// --- M16 fixture: external-operations API ------------------------------------
// ONE launchable project carrying a Backlog task (token-auth task-create +
// run-launch land a real 201/202 against the same enabled flow path the board
// fixture uses) AND a SEPARATE review run parked at a `review` human node whose
// pre_finish declares a BLOCKING `external_check` gate seeded `pending`. The
// gate is the vehicle for the readiness / gate-report / re-stale / evidence
// steps — all supervisor-independent, driven from seeded DB rows. The review
// run's flow row carries M16_MANIFEST so resolveGateExternalConfig reads the
// gate's `external` block (staleOnNewCommit) from nodes[].pre_finish.gates[].

const M16_SLUG = "e2e-m16";
const M16_REVIEW_BRANCH = "maister/e2e-m16-review";
const M16_GATE_ID = "ci-test-report";

const M16_MANIFEST = {
  schemaVersion: 1,
  name: "AIF External Check (e2e)",
  compat: { engine_min: "1.2.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      pre_finish: {
        gates: [
          {
            id: M16_GATE_ID,
            kind: "external_check",
            mode: "blocking",
            external: {
              description: "CI test report required",
              staleOnNewCommit: true,
            },
          },
        ],
      },
      finish: {
        human: { role: "maintainer", decisions: ["approve", "rework"] },
      },
      transitions: { approve: "done", rework: "implement" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

const M16_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
};

// --- M18 fixture: flow runs at `Review` for branch-targeted promotion --------
// ONE project with a REAL parent git repo (a `release` target branch + a base
// commit) and THREE flow runs parked at `status='Review'`, each on its OWN run
// branch + real worktree carrying a committed change so `diffRange` renders and
// `promoteLocalMerge` (`git merge --no-ff`) actually runs:
//   • `merge`    — run branch off `release` with a non-conflicting commit. The
//     spec opens the ReviewPanel, asserts the diff + "Promote to release", clicks
//     promote (local_merge) → run reaches `Done` (clean `--no-ff` merge).
//   • `conflict` — run branch + `release` both edit the SAME line, so the
//     `--no-ff` merge aborts → CONFLICT → the conflict/assignment card surfaces.
//   • `pr`       — promotion_mode `pull_request` with a PRE-SEEDED `pr_url`/
//     `pr_number` (PR exec is NOT run in CI — display only: the panel/board shows
//     the PR link / `PR #N`).
// No blocking gates on any run → readiness rolls up `ready` (the promote gate
// passes). The flow manifest is the minimal implement→review shape (like M11a).

// --- M17 fixture: cross-project HITL inbox with graph human_review ---------
// Two projects each with runs in NeedsInput + pending HITL requests:
// - Project 1: permission kind (binary) + human_review kind with criticality badge
// - Project 2: human review with an on_reject rework schema.
// Inbox hands each review to the code Review Workspace.

const M17_PROJECT1_SLUG = "e2e-m17-project1";
const M17_PROJECT2_SLUG = "e2e-m17-project2";
const M17_BRANCH1 = "maister/e2e-m17-proj1";
const M17_BRANCH2 = "maister/e2e-m17-proj2";
const PLAN_REVIEW_SLUG = "e2e-plan-review";
const PLAN_REVIEW_TASK_TITLE = "Plan review decisions";

const M17_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
  commentsVar: "review_comments",
};

const M17_MANIFEST = {
  schemaVersion: 1,
  name: "AIF HITL (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
    },
    {
      id: "review",
      type: "human",
      decisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "implement" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

const M18_SLUG = "e2e-m18";
// One target branch PER SCENARIO. They used to share a single `release`, which
// coupled the tests: the merge scenario's promote advances its target, and the
// conflict scenario carries a `reviewedTargetCommit` read at page load — so
// under `fullyParallel` a merge landing between the conflict test's render and
// its promote click made the promote fail target-drift (`PRECONDITION`) instead
// of reaching the merge that is supposed to conflict (`CONFLICT`).
const M18_MERGE_TARGET_BRANCH = "release-merge";
const M18_CONFLICT_TARGET_BRANCH = "release-conflict";
const M18_PR_TARGET_BRANCH = "release-pr";
const M18_MERGE_BRANCH = "maister/e2e-m18-merge";
const M18_CONFLICT_BRANCH = "maister/e2e-m18-conflict";
const M18_PR_BRANCH = "maister/e2e-m18-pr";
const M18_PR_URL = "https://github.com/maister/maister/pull/4242";
const M18_PR_NUMBER = 4242;
const M18_REVIEW_NODE = "review";

const M18_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Promote (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      prompt: "implement {{ task.prompt }}",
    },
    {
      id: M18_REVIEW_NODE,
      type: "human",
      decisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "implement" },
    },
  ],
};

const M18_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
};

// --- M27 fixture: workbench lifecycle actions ------------------------------
// One project with a Review flow workbench and a Review scratch workbench, both
// backed by real git worktrees and a file-based `origin` remote. The flow
// worktree carries dirty untracked work so the smoke can snapshot, create a
// handoff branch, archive, and drop without sharing mutable state with M18/M22.

const M27_SLUG = "e2e-m27";
const M27_FLOW_BRANCH = "maister/e2e-m27-flow";
const M27_SCRATCH_BRANCH = "maister/e2e-m27-scratch";

const M27_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Lifecycle (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "implement {{ task.prompt }}" },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      finish: {
        human: { role: "maintainer", decisions: ["approve", "rework"] },
      },
      transitions: { approve: "done", rework: "implement" },
    },
  ],
};

// --- M22 fixture: workbench (flow-graph view + git-tracked file tree + diff) --
// ONE project with a REAL parent repo carrying TRACKED files (README.md, a
// src/ subdir, AND an oversized blob > 524288 bytes so the too-large marker is
// exercised), plus a run branch carrying a committed DIFF off base so the Diff
// tab renders changed-files. ONE flow run parked at `Running` with
// `current_step_id` = the `implement` node, real node_attempts (plan Succeeded,
// implement Running on the current node, review Pending) + a PASSED gate so node
// colors and current-node emphasis are assertable. A VIEWER user + a viewer
// project_members row proves the readRepoFiles member-gate (viewer → 403).

const M22_SLUG = "e2e-m22";
const M22_BRANCH =
  "maister/e2e-m22-workbench/" +
  "extended-branch-description-".repeat(6) +
  "review";
const M22_CURRENT_NODE = "implement";
const M22_READER_EMAIL = "e2e-m22-reader@maister.local";
const M22_VIEWER_EMAIL = "e2e-m22-viewer@maister.local";
const M22_VIEWER_PASSWORD = "E2eM22Viewer!pass1";
// > 524288 (DEFAULT_WORKBENCH_MAX_FILE_BYTES) so readBlob reports too-large.
const M22_OVERSIZED_BYTES = 600_000;

// implement (ai_coding, current node, Running) -> checks (check + a PASSED
// command_check gate) -> review (human). The compiled topology node ids equal
// these manifest node ids, so current_step_id='implement' and the node_attempts
// statuses both map onto real flow-graph nodes.
const M22_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Workbench (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "plan",
      type: "ai_coding",
      action: { prompt: "/aif-plan {{ task.prompt }}" },
      transitions: { success: M22_CURRENT_NODE },
    },
    {
      id: M22_CURRENT_NODE,
      type: "ai_coding",
      action: { prompt: "/aif-implement" },
      transitions: { success: "checks" },
    },
    {
      id: "checks",
      type: "check",
      action: { command: "true" },
      pre_finish: {
        gates: [
          {
            id: "lint",
            kind: "command_check",
            mode: "blocking",
            command: "true",
          },
        ],
      },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      finish: {
        human: { role: "maintainer", decisions: ["approve", "rework"] },
      },
      transitions: { approve: "done", rework: M22_CURRENT_NODE },
    },
  ],
  // Authored layout (ADR-064): node positions ship in the flow manifest, read
  // by the read-only flow-graph view. There is no runtime layout store.
  presentation: {
    nodes: [
      { id: "plan", x: 0, y: 0 },
      { id: M22_CURRENT_NODE, x: 220, y: 0 },
      { id: "checks", x: 440, y: 0 },
      { id: "review", x: 660, y: 0 },
    ],
  },
};

// --- M38 fixture: decide/on_mismatch routing (ADR-103, engine 1.7.0) ---------
// TWO launchable projects, each carrying ONE Backlog task wired to an
// ALL-`cli` graph flow (no ai_coding/judge → background runFlow runs to a
// terminal state with NO supervisor session, only the GET /health gate). The
// e2e spec launches each from the board and asserts the routed run-detail:
//   • HAPPY (`e2e-m38-route`): a `cli` `classify` node writes
//     {"verdict":"bug"} to $MAISTER_OUTPUT_FILE, `decide:{from:"output.verdict"}`
//     routes to `fixit` (not `designit`). The run reaches Review; the timeline
//     ledger shows classify+fixit Succeeded and designit ABSENT; the P7 writer
//     leaves `<worktree>/.maister/run.json`.
//   • NEGATIVE (`e2e-m38-mismatch`): a `cli` `classify` node emits {"score":1}
//     (missing required `verdict`) with `output.result` but NO `on_mismatch` →
//     structured-output validation CONFIG-fails → run ends Failed, never
//     promotes.
// Both flows declare `output.result.schema: ./schemas/result.json`; the schema
// doc is written into each flow's installed_path so resolveOutputResultSchema
// reads it at runtime (the m26 fixture grammar: verdict string required, score
// number). The launch snapshots flow.enabledRevisionId → runs.flow_revision_id,
// so the runtime resolves the manifest + install dir from the flow_revisions
// row this fixture overrides.

const M38_ROUTE_SLUG = "e2e-m38-route";
const M38_MISMATCH_SLUG = "e2e-m38-mismatch";
const M38_ROUTE_TASK_TITLE = "Classify and route the change";
const M38_MISMATCH_TASK_TITLE = "Emit malformed structured output";
const M38_OUTPUT_SCHEMA_REL = "./schemas/result.json";

// The m26 structured-output schema doc (verdict required, score optional),
// written to each flow's install dir so the runtime resolver can read it.
const M38_RESULT_SCHEMA_DOC = {
  schemaVersion: 1,
  fields: [
    { name: "verdict", type: "string", required: true },
    { name: "score", type: "number" },
  ],
};

// Happy path: from:output routing. `classify` emits verdict "bug" → the
// allow-listed `bug` transition routes to `fixit`; `designit` never runs.
const M38_ROUTE_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Decide Route (e2e)",
  compat: { engine_min: "1.7.0" },
  nodes: [
    {
      id: "classify",
      type: "cli",
      action: {
        command: `echo '{"verdict":"bug","score":1}' > "$MAISTER_OUTPUT_FILE"`,
      },
      output: { result: { schema: M38_OUTPUT_SCHEMA_REL } },
      decide: { from: "output.verdict" },
      transitions: { bug: "fixit", feature: "designit" },
    },
    {
      id: "fixit",
      type: "cli",
      action: { command: "echo fixing" },
      transitions: { success: "done" },
    },
    {
      id: "designit",
      type: "cli",
      action: { command: "echo designing" },
      transitions: { success: "done" },
    },
  ],
};

// Negative path: malformed output (missing required `verdict`) with NO
// on_mismatch → structured-output validation CONFIG-fails → run ends Failed.
const M38_MISMATCH_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Mismatch Fail (e2e)",
  compat: { engine_min: "1.7.0" },
  nodes: [
    {
      id: "classify",
      type: "cli",
      action: {
        command: `echo '{"score":1}' > "$MAISTER_OUTPUT_FILE"`,
      },
      output: { result: { schema: M38_OUTPUT_SCHEMA_REL } },
      transitions: { success: "done" },
    },
  ],
};

// --- M38 Flow Studio fixture: an authored DRAFT flow whose `classify` node
// declares `output.result` + a `decide.from` block, so selecting it in the
// Studio graph editor renders the new Routing panel (node-decide /
// node-decide-source / node-decide-path) populated. The editor reads the
// manifest from authored_capability_revisions.body — the schema file does NOT
// need to exist on disk (showRouting keys on `typeof result.schema === string`).
const M38_STUDIO_SLUG = "e2e-m38-studio";
const M38_STUDIO_NODE = "classify";

const M38_STUDIO_MANIFEST = {
  schemaVersion: 1,
  name: "M38 Decide Studio",
  compat: { engine_min: "1.7.0" },
  nodes: [
    {
      id: M38_STUDIO_NODE,
      type: "cli",
      action: {
        command: `echo '{"verdict":"bug"}' > "$MAISTER_OUTPUT_FILE"`,
      },
      output: { result: { schema: M38_OUTPUT_SCHEMA_REL } },
      decide: { from: "output.verdict" },
      transitions: { bug: "fixit", feature: "designit" },
    },
    {
      id: "fixit",
      type: "cli",
      action: { command: "echo fixing" },
      transitions: { success: "done" },
    },
    {
      id: "designit",
      type: "cli",
      action: { command: "echo designing" },
      transitions: { success: "done" },
    },
  ],
};

const M38_STUDIO_FLOW_YAML = `schemaVersion: 1
name: M38 Decide Studio
compat:
  engine_min: "1.7.0"
nodes:
  - id: ${M38_STUDIO_NODE}
    type: cli
    action:
      command: echo '{"verdict":"bug"}' > "$MAISTER_OUTPUT_FILE"
    output:
      result:
        schema: ${M38_OUTPUT_SCHEMA_REL}
    decide:
      from: output.verdict
    transitions:
      bug: fixit
      feature: designit
  - id: fixit
    type: cli
    action:
      command: echo fixing
    transitions:
      success: done
  - id: designit
    type: cli
    action:
      command: echo designing
    transitions:
      success: done
`;

function resetDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

function writeYamlLike(pathName: string, content: string): void {
  writeFileSync(pathName, `${content.trim()}\n`, "utf8");
}

async function createGitRepo(repoPath: string): Promise<void> {
  resetDir(repoPath);
  await execFileAsync("git", ["init", "-b", "main", repoPath]);
  await execFileAsync("git", [
    "-C",
    repoPath,
    "config",
    "user.email",
    "e2e@maister.local",
  ]);
  await execFileAsync("git", [
    "-C",
    repoPath,
    "config",
    "user.name",
    "MAIster E2E",
  ]);
  writeFileSync(path.join(repoPath, "README.md"), "base\n", "utf8");
  await execFileAsync("git", ["-C", repoPath, "add", "."]);
  await execFileAsync("git", ["-C", repoPath, "commit", "-m", "base"]);
}

function createLocalFlowSource(flowPath: string): void {
  resetDir(flowPath);
  writeYamlLike(
    path.join(flowPath, "flow.yaml"),
    `
schemaVersion: 1
name: Acceptance Flow
nodes:
  - id: review
    type: human
    finish:
      human:
        decisions: [approve]
    transitions:
      approve: done
`,
  );
}

function writeMaisterYaml(args: {
  repoPath: string;
  projectName: string;
  flowSource: string;
  runnerId?: string;
}): void {
  writeYamlLike(
    path.join(args.repoPath, "maister.yaml"),
    `
schemaVersion: 2
project:
  name: ${args.projectName}
  repo_path: ${args.repoPath}
  main_branch: main
  branch_prefix: maister/
  default_runner: ${args.runnerId ?? "claude-sonnet"}
capabilities:
  mcps: []
  skills: []
  rules: []
  restrictions: []
  settings: []
  tools: []
flows:
  - id: acceptance
    source: ${args.flowSource}
    version: v0.0.1
    runner: ${args.runnerId ?? "claude-sonnet"}
`,
  );
}

function writeRegisterableMaisterYaml(args: {
  repoPath: string;
  projectName: string;
}): void {
  writeYamlLike(
    path.join(args.repoPath, "maister.yaml"),
    `
schemaVersion: 2
project:
  name: ${args.projectName}
  repo_path: ${args.repoPath}
  main_branch: main
  branch_prefix: maister/
  default_runner: claude-code
flows: []
`,
  );
}

async function seedPlatformRuntime(pool: Pool): Promise<void> {
  await pool.query(
    `DELETE FROM platform_runtime_settings WHERE id = 'singleton'`,
  );
  await pool.query(
    `DELETE FROM platform_acp_runners WHERE id = ANY($1::text[])`,
    [
      [
        PLATFORM_DEFAULT_RUNNER_ID,
        CODEX_RUNNER_ID,
        NOT_READY_RUNNER_ID,
        E2E_PREWORK_FAILURE_RUNNER,
      ],
    ],
  );
  // ADR-094: the readiness seeded here equals what reconcilePlatformRunners
  // derives from the stub diagnostics (claude + codex binaries available,
  // ZAI_API_KEY absent) — claude-code/codex-openai Ready, codex-zai-glm
  // NotReady. Specs that launch a run WITHOUT visiting /settings (the reconcile
  // only runs on the settings page) therefore see deterministic readiness; the
  // platform-acp-runners spec visits /settings, where the reconcile recomputes
  // the same verdicts (idempotent) over the dot-based UI.
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES
       ($1, 'claude', 'claude', 'claude-sonnet-4-6', $2::jsonb, 'default',
        'Ready', '[]'::jsonb, true),
       ($3, 'codex', 'codex', 'gpt-5-codex', $4::jsonb, 'default',
        'Ready', '[]'::jsonb, true),
       ($5, 'codex', 'codex', 'glm-5.1', $6::jsonb, 'default',
        'NotReady', $7::jsonb, true),
       ($8, 'claude', 'claude', $8, $2::jsonb, 'default',
        'Ready', '[]'::jsonb, true)`,
    [
      PLATFORM_DEFAULT_RUNNER_ID,
      JSON.stringify({ kind: "anthropic" }),
      CODEX_RUNNER_ID,
      JSON.stringify({ kind: "openai" }),
      NOT_READY_RUNNER_ID,
      JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "https://api.z.ai/api/paas/v4",
        apiKey: "env:ZAI_API_KEY",
        wireApi: "responses",
      }),
      JSON.stringify([
        "Codex OpenAI-compatible provider materialization is not verified",
      ]),
      E2E_PREWORK_FAILURE_RUNNER,
    ],
  );
  await pool.query(
    `INSERT INTO platform_runtime_settings (id, default_runner_id)
     VALUES ('singleton', $1)`,
    [PLATFORM_DEFAULT_RUNNER_ID],
  );
}

async function insertUser(
  pool: Pool,
  input: {
    email: string;
    password: string;
    name: string;
    role: "admin" | "member" | "viewer";
    accountStatus: "pending" | "active" | "disabled";
    mustChangePassword: boolean;
  },
): Promise<UserFixture> {
  const id = randomUUID();
  const passwordHash = await bcrypt.hash(input.password, 12);

  await pool.query(
    `INSERT INTO users (id, name, email, password_hash, role, account_status, must_change_password)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      input.name,
      input.email,
      passwordHash,
      input.role,
      input.accountStatus,
      input.mustChangePassword,
    ],
  );

  return {
    id,
    email: input.email,
    password: input.password,
    name: input.name,
  };
}

async function provisionWorktree(
  repoPath: string,
  worktreePath: string,
  branch: string,
): Promise<void> {
  resetDir(repoPath);
  await execFileAsync("git", ["init", "-b", "main", repoPath]);
  await execFileAsync("git", [
    "-C",
    repoPath,
    "config",
    "user.email",
    "e2e@maister.local",
  ]);
  await execFileAsync("git", [
    "-C",
    repoPath,
    "config",
    "user.name",
    "MAIster E2E",
  ]);
  writeFileSync(path.join(repoPath, "README.md"), "base\n");
  await execFileAsync("git", ["-C", repoPath, "add", "."]);
  await execFileAsync("git", ["-C", repoPath, "commit", "-m", "base"]);
  await execFileAsync("git", [
    "-C",
    repoPath,
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
  ]);
}

// ADR-141: provision a run branch that is ahead 1 AND behind 1 of its
// target, so `aheadBehindCounts` reports a real drift, the mechanical rebase has
// work, and the post-sync promote still merges a real commit. Returns the base
// commit the worktree branched from.
async function provisionDivergedWorktree(
  repoPath: string,
  worktreePath: string,
  branch: string,
): Promise<string> {
  await provisionWorktree(repoPath, worktreePath, branch);

  // The run branch gets its OWN commit (ahead 1).
  writeFileSync(path.join(worktreePath, "feature.txt"), "run work\n");
  await execFileAsync("git", ["-C", worktreePath, "add", "."]);
  await execFileAsync("git", ["-C", worktreePath, "commit", "-m", "feature"]);

  const base = (
    await execFileAsync("git", ["-C", repoPath, "rev-parse", "HEAD"])
  ).stdout.trim();

  // The TARGET moves on (behind 1). A different file → the rebase is clean.
  writeFileSync(path.join(repoPath, "target-moved.txt"), "target work\n");
  await execFileAsync("git", ["-C", repoPath, "add", "."]);
  await execFileAsync("git", ["-C", repoPath, "commit", "-m", "target moves"]);

  return base;
}

// ADR-141 — Review run behind its target, ready to Sync then Promote.
async function seedSyncFixture(
  pool: Pool,
  userId: string,
): Promise<FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    member: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-sync`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [SYNC_SLUG]);

  mkdirSync(path.dirname(repoPath), { recursive: true });
  const baseCommit = await provisionDivergedWorktree(
    repoPath,
    worktreePath,
    SYNC_BRANCH,
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      SYNC_SLUG,
      "MAIster E2E Branch Sync",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-sync@v0.0.1`,
      JSON.stringify(M11A_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E branch sync", "sync the branch", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, flow_version, started_at, review_entered_at)
     VALUES ($1, $2, $3, $4, 'Review', 'v0.0.1', now(), now())`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces
       (id, run_id, project_id, branch, worktree_path, parent_repo_path,
        base_branch, base_commit, target_branch, promotion_mode)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', $7, 'main', 'local_merge')`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      SYNC_BRANCH,
      worktreePath,
      repoPath,
      baseCommit,
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    hitlRequestId: "",
    projectSlug: SYNC_SLUG,
    branch: SYNC_BRANCH,
    worktreePath,
  };
}

// ADR-141 — Done run whose PR is open + unmergeable (reopen entry).
async function seedReopenFixture(
  pool: Pool,
  userId: string,
): Promise<FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    member: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-reopen`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [REOPEN_SLUG]);

  mkdirSync(path.dirname(repoPath), { recursive: true });
  const baseCommit = await provisionDivergedWorktree(
    repoPath,
    worktreePath,
    REOPEN_BRANCH,
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      REOPEN_SLUG,
      "MAIster E2E PR Reopen",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-reopen@v0.0.1`,
      JSON.stringify(M11A_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'Done', 'Done')`,
    [ids.task, ids.project, "E2E PR reopen", "reopen the run", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, flow_version, started_at, ended_at)
     VALUES ($1, $2, $3, $4, 'Done', 'v0.0.1', now(), now())`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  // The PR is open and unmergeable — exactly what pr_state_scan records and what
  // makes the run reopen-eligible.
  await pool.query(
    `INSERT INTO workspaces
       (id, run_id, project_id, branch, worktree_path, parent_repo_path,
        base_branch, base_commit, target_branch, promotion_mode,
        promotion_state, pr_url, pr_number, pr_state, pr_has_conflicts)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', $7, 'main', 'pull_request',
        'done', $8, 42, 'open', true)`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      REOPEN_BRANCH,
      worktreePath,
      repoPath,
      baseCommit,
      "https://github.com/maister/e2e/pull/42",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    hitlRequestId: "",
    projectSlug: REOPEN_SLUG,
    branch: REOPEN_BRANCH,
    worktreePath,
  };
}

// ADR-181 T4.1 — a Failed run whose real worktree carries an uncommitted
// change, on a project whose origin is a bare remote and whose PR provider is
// the fake `gh` on the dev server's PATH (e2e/_seed/fake-gh.ts; C16: a local
// Gitea is unreachable). The spec drives the whole panel path: commit →
// publish under the public name → open a PR → finalize to Done.
const WORKBENCH_GIT_SLUG = "e2e-workbench-git";
const WORKBENCH_GIT_TASK_TITLE = "Fix the widget";

type WorkbenchGitFixtureRecord = {
  projectSlug: string;
  runId: string;
  taskKey: string;
  publicBranch: string;
  worktreePath: string;
  remotePath: string;
};

async function seedWorkbenchGitFixture(
  pool: Pool,
  userId: string,
): Promise<WorkbenchGitFixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    member: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const remotePath = `${RUNTIME_ROOT}/${ids.project}.origin.git`;
  // Under MAISTER_WORKTREES_ROOT, like m27's (the lifecycle containment guard).
  const worktreeRoot = path.join(
    process.env.MAISTER_WORKTREES_ROOT ??
      path.resolve("e2e/.runtime/worktrees"),
    ids.project,
  );
  const worktreePath = path.join(worktreeRoot, "run");
  const branch = "maister/ewg-1/attempt-1";

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [
    WORKBENCH_GIT_SLUG,
  ]);
  resetFakeGhState();

  mkdirSync(path.dirname(repoPath), { recursive: true });
  await createGitRepo(repoPath);
  resetDir(remotePath);
  resetDir(worktreeRoot);
  await execFileAsync("git", [
    "-C",
    remotePath,
    "init",
    "--bare",
    "-b",
    "main",
  ]);
  await execFileAsync("git", [
    "-C",
    repoPath,
    "remote",
    "add",
    "origin",
    remotePath,
  ]);
  await execFileAsync("git", ["-C", repoPath, "push", "-q", "origin", "main"]);

  const { stdout: baseSha } = await execFileAsync("git", [
    "-C",
    repoPath,
    "rev-parse",
    "HEAD",
  ]);

  await execFileAsync("git", [
    "-C",
    repoPath,
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
    "main",
  ]);
  writeFileSync(path.join(worktreePath, "feature.txt"), "feature\n", "utf8");
  await execFileAsync("git", ["-C", worktreePath, "add", "feature.txt"]);
  await execFileAsync("git", ["-C", worktreePath, "commit", "-m", "feature"]);
  // The change the spec commits from the panel.
  writeFileSync(
    path.join(worktreePath, "uncommitted.txt"),
    "commit me from the git panel\n",
    "utf8",
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key, provider, repo_url)
     VALUES ($1, $2, $3, $4, 'main', $5, 'EWG', 'github', $6)`,
    [
      ids.project,
      WORKBENCH_GIT_SLUG,
      "MAIster E2E Run Git Panel",
      repoPath,
      `${repoPath}/maister.yaml`,
      // Never contacted: the fake `gh` answers every provider call.
      "https://github.com/maister-e2e/workbench-git.git",
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-workbench-git@v0.0.1`,
      JSON.stringify(M11A_MANIFEST),
    ],
  );
  // A Failed latest run returns its task to Backlog (1:N task→run).
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, 1, $3, $4, $5, 'Backlog', 'Backlog')`,
    [
      ids.task,
      ids.project,
      WORKBENCH_GIT_TASK_TITLE,
      "fix the widget",
      ids.flow,
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, flow_version, started_at, ended_at)
     VALUES ($1, $2, $3, $4, 'Failed', 'v0.0.1', now(), now())`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces
       (id, run_id, project_id, branch, worktree_path, parent_repo_path,
        base_branch, base_commit, target_branch, promotion_mode)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', $7, 'main', 'local_merge')`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      branch,
      worktreePath,
      repoPath,
      baseSha.trim(),
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    projectSlug: WORKBENCH_GIT_SLUG,
    runId: ids.run,
    taskKey: "EWG-1",
    publicBranch: "feature/EWG-1-fix-the-widget",
    worktreePath,
    remotePath,
  };
}

async function seedM11aFixture(
  pool: Pool,
  userId: string,
): Promise<FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-review`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M11A_SLUG]);
  await provisionWorktree(repoPath, worktreePath, M11A_BRANCH);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M11A_SLUG,
      "MAIster E2E",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif@v0.0.1`,
      JSON.stringify(M11A_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E review→rework", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1')`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [ids.workspace, ids.run, ids.project, M11A_BRANCH, worktreePath, repoPath],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify(M11A_REVIEW_SCHEMA),
      "Review the implementation. Approve to ship, or request rework.",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    hitlRequestId: ids.hitl,
    projectSlug: M11A_SLUG,
    branch: M11A_BRANCH,
    worktreePath,
  };
}

// ADR-252 (E2E-RWS-06): Human Gate rework session selection, full rework
// (fresh-attempt), and Run UI output-repair history visibility.
async function seedOutputRepairReworkFixture(
  pool: Pool,
  userId: string,
): Promise<FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
    implAttempt: randomUUID(),
    reviewAttempt: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-output-repair-rework`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [
    OUTPUT_REPAIR_REWORK_SLUG,
  ]);
  await provisionWorktree(repoPath, worktreePath, OUTPUT_REPAIR_REWORK_BRANCH);
  const { stdout: baseShaRaw } = await execFileAsync("git", [
    "-C",
    worktreePath,
    "rev-parse",
    "HEAD",
  ]);
  const baseSha = baseShaRaw.trim();

  writeFileSync(
    path.join(worktreePath, "implementation.ts"),
    "export const repaired = true;\n",
  );
  await execFileAsync("git", ["-C", worktreePath, "add", "."]);
  await execFileAsync("git", [
    "-C",
    worktreePath,
    "commit",
    "-m",
    "implement with repaired output",
  ]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      OUTPUT_REPAIR_REWORK_SLUG,
      "MAIster E2E Output Repair",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'output-repair-rework', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/e2e-output-repair-rework",
      `${RUNTIME_ROOT}/flows/output-repair-rework@v0.0.1`,
      JSON.stringify(OUTPUT_REPAIR_REWORK_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.task,
      ids.project,
      "E2E output repair and rework session selection",
      "Implement feature and verify declared outputs.",
      ids.flow,
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1')`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      OUTPUT_REPAIR_REWORK_BRANCH,
      worktreePath,
      repoPath,
    ],
  );

  const nowIso = new Date().toISOString();
  const outputRepairLedger = {
    schemaVersion: 1,
    status: "repaired",
    maxTurns: 2,
    usedTurns: 1,
    originalFailure: {
      deficiencies: [
        {
          code: "structured_field_missing",
          recoverable: true,
          fieldPath: "/summary",
          summary: "missing required property summary",
        },
      ],
      summary: "missing required property summary",
      detectedAt: nowIso,
    },
    rounds: [
      {
        round: 1,
        promptOrdinal: 1,
        commandId: randomUUID(),
        sessionMode: "live_reuse",
        promptSha256: "a".repeat(64),
        promptBytes: 420,
        startedAt: nowIso,
        endedAt: nowIso,
        deficienciesRequested: [
          {
            code: "structured_field_missing",
            recoverable: true,
            fieldPath: "/summary",
            summary: "missing required property summary",
          },
        ],
        outcome: "repaired",
        durationMs: 1200,
      },
    ],
    disposition: "repaired",
  };
  const privateSnapshot = {
    schemaVersion: 1,
    pendingPrompt: {
      round: 1,
      deltaText: "PRIVATE_SNAPSHOT_DO_NOT_LEAK",
      deltaSha256: "a".repeat(64),
    },
  };

  await pool.query(
    `INSERT INTO node_attempts
       (id, run_id, node_id, node_type, attempt, status, acp_session_id, checkpoint_ref,
        action_prompt_ordinal, output_repair, output_repair_snapshot, started_at, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', $3, $4, 1, $5::jsonb, $6::jsonb,
       now() - interval '2 minutes', now() - interval '1 minute')`,
    [
      ids.implAttempt,
      ids.run,
      "sess-e2e-impl-secret-token",
      baseSha,
      JSON.stringify(outputRepairLedger),
      JSON.stringify(privateSnapshot),
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now() - interval '30 seconds')`,
    [ids.reviewAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify(OUTPUT_REPAIR_REWORK_REVIEW_SCHEMA),
      "Review repaired output. Approve, or request rework with workspace and session controls.",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    hitlRequestId: ids.hitl,
    projectSlug: OUTPUT_REPAIR_REWORK_SLUG,
    branch: OUTPUT_REPAIR_REWORK_BRANCH,
    worktreePath,
  };
}

async function seedM12EvidenceFixture(
  pool: Pool,
  userId: string,
): Promise<M12FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
    planAttempt: randomUUID(),
    implAttempt: randomUUID(),
    checksAttempt: randomUUID(),
    judgeAttempt: randomUUID(),
    reviewAttempt: randomUUID(),
    planSummary: randomUUID(),
    implDiff: randomUUID(),
    lintReport: randomUUID(),
    judgeVerdict: randomUUID(),
    gate: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-evidence`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M12_SLUG]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M12_SLUG,
      "MAIster E2E M12 Evidence",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m12@v0.0.1`,
      JSON.stringify(M12_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E evidence graph", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1', now())`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [ids.workspace, ids.run, ids.project, M12_BRANCH, worktreePath, repoPath],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify(M12_REVIEW_SCHEMA),
      "Review the implementation. Approve to ship, or request rework.",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  // Ledger: plan/implement/checks/judge Succeeded → review NeedsInput.
  const attempts: Array<[string, string, string, string]> = [
    [ids.planAttempt, "plan", "ai_coding", "Succeeded"],
    [ids.implAttempt, "implement", "ai_coding", "Succeeded"],
    [ids.checksAttempt, "checks", "check", "Succeeded"],
    [ids.judgeAttempt, "judge", "judge", "Succeeded"],
  ];

  for (const [id, nodeId, nodeType, status] of attempts) {
    await pool.query(
      `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at, ended_at)
       VALUES ($1, $2, $3, $4, 1, $5, now(), now())`,
      [id, ids.run, nodeId, nodeType, status],
    );
  }
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now())`,
    [ids.reviewAttempt, ids.run],
  );

  // Artifacts (validity current, producer runner). impl-diff uses an inline
  // locator so the payload route returns text without touching git.
  const artifacts: Array<[string, string, string, string, unknown, unknown]> = [
    [
      ids.planSummary,
      ids.planAttempt,
      "plan",
      "plan-summary",
      "human_note",
      { kind: "inline", text: "Plan: implement feature X in three steps." },
    ],
    [
      ids.implDiff,
      ids.implAttempt,
      "implement",
      "impl-diff",
      "diff",
      {
        kind: "inline",
        text: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-export const x = 0;\n+export const x = 1;\n",
      },
    ],
    [
      ids.lintReport,
      ids.checksAttempt,
      "checks",
      "lint-report",
      "lint_report",
      { kind: "inline", text: "0 problems (0 errors, 0 warnings)" },
    ],
    [
      ids.judgeVerdict,
      ids.judgeAttempt,
      "judge",
      "judge-verdict",
      "ai_judgment",
      { kind: "inline", text: '{"verdict":"pass","confidence":0.9}' },
    ],
  ];

  for (const ordinal of [1, 2, 3]) {
    artifacts.push([
      randomUUID(),
      ids.checksAttempt,
      "checks",
      `viewport-note-${ordinal}`,
      "human_note",
      { kind: "inline", text: `Viewport note ${ordinal}` },
    ]);
  }

  for (const [
    id,
    nodeAttemptId,
    nodeId,
    artifactDefId,
    kind,
    locator,
  ] of artifacts) {
    const requiredFor =
      artifactDefId === "impl-diff" ? ["review", "merge"] : null;

    await pool.query(
      `INSERT INTO artifact_instances
         (id, run_id, node_attempt_id, node_id, attempt, artifact_def_id, kind,
          producer, locator, validity, required_for, visibility, retention, created_at)
       VALUES ($1, $2, $3, $4, 1, $5, $6, 'runner', $7, 'current', $8, 'internal', 'run', now())`,
      [
        id,
        ids.run,
        nodeAttemptId,
        nodeId,
        artifactDefId,
        kind,
        JSON.stringify(locator),
        requiredFor ? JSON.stringify(requiredFor) : null,
      ],
    );
  }

  // A PASSED blocking artifact_required gate on the review attempt.
  await pool.query(
    `INSERT INTO gate_results
       (id, run_id, node_attempt_id, gate_id, kind, mode, status, input_artifact_refs, created_at, ended_at)
     VALUES ($1, $2, $3, 'impl-diff-required', 'artifact_required', 'blocking', 'passed', $4, now(), now())`,
    [ids.gate, ids.run, ids.reviewAttempt, JSON.stringify(["impl-diff"])],
  );

  return {
    runId: ids.run,
    hitlRequestId: ids.hitl,
    projectSlug: M12_SLUG,
    branch: M12_BRANCH,
    worktreePath,
    implDiffArtifactId: ids.implDiff,
    gateResultId: ids.gate,
  };
}

async function seedM11bFixture(
  pool: Pool,
  userId: string,
): Promise<FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
    implAttempt: randomUUID(),
    checksAttempt: randomUUID(),
    reviewAttempt: randomUUID(),
    gate: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-takeover`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M11B_SLUG]);

  // Real on-disk git: parent repo + base commit + a worktree on the run branch,
  // so resolveBaseRef (merge-base main..branch) and logRange/diffRange resolve.
  mkdirSync(path.dirname(repoPath), { recursive: true });
  await provisionWorktree(repoPath, worktreePath, M11B_BRANCH);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M11B_SLUG,
      "MAIster E2E Takeover",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-takeover@v0.0.1`,
      JSON.stringify(M11B_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E manual takeover", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', $5, 'v0.0.1', now())`,
    [ids.run, ids.task, ids.project, ids.flow, M11B_REVIEW_NODE],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [ids.workspace, ids.run, ids.project, M11B_BRANCH, worktreePath, repoPath],
  );

  // Ledger history: implement Succeeded → checks Succeeded (+ PASSED gate) →
  // review NeedsInput. The passed `lint` gate is the one that MUST flip stale on
  // return and rerun. No owner row yet — the spec claims through the UI.
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
    [ids.implAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, $3, 'check', 1, 'Succeeded', now())`,
    [ids.checksAttempt, ids.run, M11B_REENTRY_NODE],
  );
  await pool.query(
    `INSERT INTO gate_results (id, run_id, node_attempt_id, gate_id, kind, mode, status, ended_at)
     VALUES ($1, $2, $3, 'lint', 'command_check', 'blocking', 'passed', now())`,
    [ids.gate, ids.run, ids.checksAttempt],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status)
     VALUES ($1, $2, $3, 'human', 1, 'NeedsInput')`,
    [ids.reviewAttempt, ids.run, M11B_REVIEW_NODE],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, $3, 'human', $4, $5)`,
    [
      ids.hitl,
      ids.run,
      M11B_REVIEW_NODE,
      JSON.stringify(M11B_REVIEW_SCHEMA),
      "Review the implementation. Approve, request rework, or take over locally.",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    hitlRequestId: ids.hitl,
    projectSlug: M11B_SLUG,
    branch: M11B_BRANCH,
    worktreePath,
  };
}

// ADR-160: a Review-status run with a finished ledger and a passed gate on the
// re-entry node — the gate that MUST go stale when the claim is returned.
async function seedAdr159ReworkClaimFixture(
  pool: Pool,
  userId: string,
): Promise<FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    member: randomUUID(),
    implAttempt: randomUUID(),
    checksAttempt: randomUUID(),
    reviewAttempt: randomUUID(),
    gate: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-rework-claim`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [ADR159_SLUG]);

  mkdirSync(path.dirname(repoPath), { recursive: true });
  await provisionWorktree(repoPath, worktreePath, ADR159_BRANCH);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      ADR159_SLUG,
      "MAIster E2E Rework Claim",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-rework-claim@v0.0.1`,
      JSON.stringify(M11B_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E rework claim", "do the thing", ids.flow],
  );
  // Review with a NULL cursor — the state runGraph leaves behind.
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'Review', NULL, 'v0.0.1', now())`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      ADR159_BRANCH,
      worktreePath,
      repoPath,
    ],
  );

  // A FINISHED ledger: implement → checks (+ passed gate) → review, all closed,
  // with started_at strictly in the past so the claim row that follows is the
  // newest row (hasPendingTakeoverResume compares against it).
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now() - interval '30 minutes', now() - interval '29 minutes')`,
    [ids.implAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at, ended_at)
     VALUES ($1, $2, $3, 'check', 1, 'Succeeded', now() - interval '20 minutes', now() - interval '19 minutes')`,
    [ids.checksAttempt, ids.run, ADR159_REENTRY_NODE],
  );
  await pool.query(
    `INSERT INTO gate_results (id, run_id, node_attempt_id, gate_id, kind, mode, status, ended_at)
     VALUES ($1, $2, $3, 'lint', 'command_check', 'blocking', 'passed', now() - interval '19 minutes')`,
    [ids.gate, ids.run, ids.checksAttempt],
  );
  // The human node RAN and finished — no open HITL, which is what makes this a
  // Review run rather than an M11b takeover candidate.
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, decision, started_at, ended_at)
     VALUES ($1, $2, $3, 'human', 1, 'Succeeded', 'approve', now() - interval '10 minutes', now() - interval '9 minutes')`,
    [ids.reviewAttempt, ids.run, ADR159_REVIEW_NODE],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    // No open HITL in this fixture; the field is part of the shared record shape.
    hitlRequestId: ids.reviewAttempt,
    projectSlug: ADR159_SLUG,
    branch: ADR159_BRANCH,
    worktreePath,
  };
}

// ADR-161: a flow run parked by an operator node interrupt.
async function seedAdr160NodeInterruptFixture(
  pool: Pool,
  userId: string,
): Promise<FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    member: randomUUID(),
    planAttempt: randomUUID(),
    parkedAttempt: randomUUID(),
    hitl: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-node-interrupt`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [ADR160_SLUG]);

  mkdirSync(path.dirname(repoPath), { recursive: true });
  await provisionWorktree(repoPath, worktreePath, ADR160_BRANCH);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      ADR160_SLUG,
      "MAIster E2E Node Interrupt",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-node-interrupt@v0.0.1`,
      JSON.stringify(M11B_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E node interrupt", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', $5, 'v0.0.1', now())`,
    [ids.run, ids.task, ids.project, ids.flow, ADR160_NODE],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      ADR160_BRANCH,
      worktreePath,
      repoPath,
    ],
  );

  // `plan` finished; `implement` is the parked attempt the operator interrupted.
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at, ended_at)
     VALUES ($1, $2, $3, 'ai_coding', 1, 'Succeeded', now() - interval '20 minutes', now() - interval '19 minutes')`,
    [ids.planAttempt, ids.run, ADR160_EARLIER],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, $3, 'ai_coding', 1, 'NeedsInput', now() - interval '2 minutes')`,
    [ids.parkedAttempt, ids.run, ADR160_NODE],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, $3, 'node_interrupt', $4, $5)`,
    [
      ids.hitl,
      ids.run,
      ADR160_NODE,
      JSON.stringify({
        kind: "node_interrupt",
        nodeId: ADR160_NODE,
        decisions: ["resume", "restart_node", "restart_from", "stop"],
        workspacePolicies: [
          "keep",
          "rewind-to-node-checkpoint",
          "fresh-attempt",
        ],
      }),
      'You interrupted "implement" mid-turn. Resume it as-is, restart it, restart from an earlier node, or stop the run.',
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    hitlRequestId: ids.hitl,
    projectSlug: ADR160_SLUG,
    branch: ADR160_BRANCH,
    worktreePath,
  };
}

// Parent repo with a base commit (README) + the run branch worktree carrying
// ONE committed change: src/greeting.ts written from RC_FILE_LINES — the same
// array the seeded threads' line_content comes from, so inline placement
// byte-matches by construction. Returns the base SHA for workspaces.base_commit.
async function provisionReviewCommentsRepo(
  repoPath: string,
  worktreePath: string,
  branch: string,
): Promise<{ baseCommit: string }> {
  mkdirSync(path.dirname(repoPath), { recursive: true });
  await createGitRepo(repoPath);

  const { stdout: baseSha } = await execFileAsync("git", [
    "-C",
    repoPath,
    "rev-parse",
    "HEAD",
  ]);
  const baseCommit = baseSha.trim();

  await execFileAsync("git", [
    "-C",
    repoPath,
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
  ]);
  mkdirSync(path.join(worktreePath, "src"), { recursive: true });
  writeFileSync(
    path.join(worktreePath, RC_FILE_PATH),
    `${RC_FILE_LINES.join("\n")}\n`,
    "utf8",
  );
  await execFileAsync("git", ["-C", worktreePath, "add", RC_FILE_PATH]);
  await execFileAsync("git", [
    "-C",
    worktreePath,
    "commit",
    "-m",
    "add greeting module",
  ]);

  return { baseCommit };
}

async function seedReviewCommentsFixture(
  pool: Pool,
  user: UserFixture,
  projectSlug: string,
): Promise<ReviewCommentsFixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitlPrior: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
    implAttempt1: randomUUID(),
    reviewAttempt1: randomUUID(),
    implAttempt2: randomUUID(),
    reviewAttempt2: randomUUID(),
    threadInline: randomUUID(),
    threadInlineReply: randomUUID(),
    threadSecond: randomUUID(),
    threadOutdated: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-review-comments`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [projectSlug]);

  const { baseCommit } = await provisionReviewCommentsRepo(
    repoPath,
    worktreePath,
    RC_BRANCH,
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      projectSlug,
      "MAIster E2E Review Comments",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-review-comments@v0.0.1`,
      JSON.stringify(RC_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E review comments", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1', now())`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces
       (id, run_id, project_id, branch, worktree_path, parent_repo_path,
        base_branch, base_commit, target_branch)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', $7, 'main')`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      RC_BRANCH,
      worktreePath,
      repoPath,
      baseCommit,
    ],
  );

  // Ledger: visit 1 (implement → review, responded rework) → visit 2
  // (implement attempt 2 → review attempt 2 parked NeedsInput) — consistent
  // with the pending schema's gateAttempt = 2.
  const attempts: Array<[string, string, string, number, string]> = [
    [ids.implAttempt1, "implement", "ai_coding", 1, "Succeeded"],
    [ids.reviewAttempt1, "review", "human", 1, "Succeeded"],
    [ids.implAttempt2, "implement", "ai_coding", 2, "Succeeded"],
  ];

  for (const [id, nodeId, nodeType, attempt, status] of attempts) {
    await pool.query(
      `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, now(), now())`,
      [id, ids.run, nodeId, nodeType, attempt, status],
    );
  }
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 2, 'NeedsInput', now())`,
    [ids.reviewAttempt2, ids.run],
  );

  // Visit 1's CLOSED review gate (the seeded threads' authoring visit) + the
  // CURRENT pending gate whose schema carries maxLoops/gateAttempt (D5).
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt, response, decision, workspace_policy, rework_target, responded_at)
     VALUES ($1, $2, 'review', 'human', $3, $4, $5, 'rework', 'keep', 'implement', now())`,
    [
      ids.hitlPrior,
      ids.run,
      JSON.stringify({ ...RC_REVIEW_SCHEMA, gateAttempt: 1 }),
      "Review the implementation. Approve to ship, or request rework.",
      JSON.stringify({
        decision: "rework",
        comments: "First pass: see the inline comments.",
        workspacePolicy: "keep",
      }),
    ],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify(RC_REVIEW_SCHEMA),
      "Re-review the implementation. Approve to ship, or request rework.",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, user.id],
  );

  // Seeded threads (all authored on visit 1, FK'd to the responded gate):
  //   • inline root at new:2 + a reply — line_content byte-matches the diff;
  //   • inline root at new:5 — byte-matches (the spec resolves this one);
  //   • root at new:3 whose stored content mismatches → placement "outdated".
  const inline = {
    line: 2,
    body: "Use a template literal here.",
    reply: "Agreed — will fix in the next pass.",
  };
  const second = { line: 5, body: "Version constant looks good." };
  const outdated = {
    line: 3,
    body: "This brace placement is wrong.",
    staleContent: RC_STALE_LINE_CONTENT,
  };

  const roots: Array<[string, number, string, string]> = [
    [
      ids.threadInline,
      inline.line,
      RC_FILE_LINES[inline.line - 1],
      inline.body,
    ],
    [
      ids.threadSecond,
      second.line,
      RC_FILE_LINES[second.line - 1],
      second.body,
    ],
    [ids.threadOutdated, outdated.line, RC_STALE_LINE_CONTENT, outdated.body],
  ];

  for (const [id, line, lineContent, body] of roots) {
    await pool.query(
      `INSERT INTO review_comments
         (id, run_id, hitl_request_id, node_id, gate_attempt, author_user_id,
          author_label, file_path, side, line, line_content, body, status)
       VALUES ($1, $2, $3, 'review', 1, $4, $5, $6, 'new', $7, $8, $9, 'open')`,
      [
        id,
        ids.run,
        ids.hitlPrior,
        user.id,
        user.name,
        RC_FILE_PATH,
        line,
        lineContent,
        body,
      ],
    );
  }
  await pool.query(
    `INSERT INTO review_comments
       (id, run_id, hitl_request_id, node_id, gate_attempt, parent_id,
        author_user_id, author_label, body, status)
     VALUES ($1, $2, $3, 'review', 1, $4, $5, $6, $7, 'open')`,
    [
      ids.threadInlineReply,
      ids.run,
      ids.hitlPrior,
      ids.threadInline,
      user.id,
      user.name,
      inline.reply,
    ],
  );

  return {
    runId: ids.run,
    hitlRequestId: ids.hitl,
    projectSlug: projectSlug,
    branch: RC_BRANCH,
    worktreePath,
    filePath: RC_FILE_PATH,
    inline,
    second,
    outdated,
    composeLine: 1,
    maxLoops: RC_MAX_LOOPS,
    gateAttempt: RC_GATE_ATTEMPT,
  };
}

async function seedLaunchableProjectFixture(
  pool: Pool,
  args: {
    slug: string;
    projectName: string;
    userId: string;
    repoPath: string;
    branchPrefix?: string;
    task?: {
      title: string;
      prompt: string;
      status: "Backlog" | "InFlight";
      stage: "Backlog" | "Prepare";
    };
    hitl?: boolean;
    defaultRunnerId?: string | null;
    executor?: {
      refId: string;
      agent: SeedAdapterId;
      model: string;
    };
  },
): Promise<ProjectFixture> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    revision: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
  };
  const executor = args.executor ?? {
    refId: "claude-sonnet",
    agent: "claude" as const,
    model: "claude-sonnet-4-6",
  };
  const flowSource = path.join(RUNTIME_ROOT, "flows", `${args.slug}-flow`);

  createLocalFlowSource(flowSource);
  await createGitRepo(args.repoPath);
  writeMaisterYaml({
    repoPath: args.repoPath,
    projectName: args.projectName,
    flowSource,
    runnerId: executor.refId,
  });
  await execFileAsync("git", ["-C", args.repoPath, "add", "."]);
  await execFileAsync("git", [
    "-C",
    args.repoPath,
    "commit",
    "-m",
    "add maister config",
  ]);

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [args.slug]);
  await pool.query(
    `INSERT INTO projects
       (id, slug, name, repo_path, main_branch, branch_prefix,
        maister_yaml_path, default_runner_id, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, $6, $7, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      args.slug,
      args.projectName,
      args.repoPath,
      args.branchPrefix ?? "maister/",
      path.join(args.repoPath, "maister.yaml"),
      args.defaultRunnerId ?? null,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  // Respect an explicitly requested default runner (e.g. the scratch fixture
  // pins codex-openai); only fall back to the per-project Ready runner.
  await pool.query(`UPDATE projects SET default_runner_id = $1 WHERE id = $2`, [
    args.defaultRunnerId ?? ids.runner,
    ids.project,
  ]);
  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision, manifest_digest, manifest,
        schema_version, engine_min, installed_path, setup_status, package_status)
     VALUES ($1, 'acceptance', $2, 'v0.0.1', $3, $4, $5, 1, '1.0.0', $6,
        'not_required', 'Installed')`,
    [
      ids.revision,
      flowSource,
      randomUUID().replace(/-/g, "").padEnd(40, "0").slice(0, 40),
      `sha256:${ids.revision}`,
      JSON.stringify(ACCEPTANCE_MANIFEST),
      flowSource,
    ],
  );
  await pool.query(
    `INSERT INTO flows
       (id, project_id, flow_ref_id, source, version, revision, installed_path,
        manifest, schema_version, enabled_revision_id, enablement_state, trust_status)
     VALUES ($1, $2, 'acceptance', $3, 'v0.0.1', $4, $3, $5, 1, $6,
        'Enabled', 'trusted_by_policy')`,
    [
      ids.flow,
      ids.project,
      flowSource,
      ids.revision.replace(/-/g, "").padEnd(40, "0").slice(0, 40),
      JSON.stringify(ACCEPTANCE_MANIFEST),
      ids.revision,
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, args.userId],
  );

  const fixture: ProjectFixture = {
    projectId: ids.project,
    projectSlug: args.slug,
    repoPath: args.repoPath,
    runnerId: args.defaultRunnerId ?? PLATFORM_DEFAULT_RUNNER_ID,
    flowId: ids.flow,
  };

  if (!args.task) {
    return fixture;
  }

  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, $6, $7)`,
    [
      ids.task,
      ids.project,
      args.task.title,
      args.task.prompt,
      ids.flow,
      args.task.status,
      args.task.stage,
    ],
  );
  fixture.taskId = ids.task;

  if (!args.hitl) {
    return fixture;
  }

  const hitlTaskId = randomUUID();
  const branch = `${args.branchPrefix ?? "maister/"}acceptance-needs-input`;
  const worktreePath = path.join(args.repoPath, ".worktrees", "needs-input");

  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      hitlTaskId,
      ids.project,
      "Acceptance review pending",
      "Seed a pending human review for the board and portfolio.",
      ids.flow,
    ],
  );
  await execFileAsync("git", [
    "-C",
    args.repoPath,
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
  ]);
  await pool.query(
    `INSERT INTO runs
       (id, task_id, project_id, flow_id, status, current_step_id,
        flow_version, flow_revision, flow_revision_id, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review',
        'v0.0.1', $5, $6, now())`,
    [ids.run, hitlTaskId, ids.project, ids.flow, ids.revision, ids.revision],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [ids.workspace, ids.run, ids.project, branch, worktreePath, args.repoPath],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify({
        review: true,
        allowedDecisions: ["approve", "rework"],
        transitions: { approve: "done", rework: "review" },
      }),
      "Acceptance review is waiting on you.",
    ],
  );

  fixture.runId = ids.run;
  fixture.hitlRequestId = ids.hitl;
  fixture.branch = branch;
  fixture.worktreePath = worktreePath;

  return fixture;
}

// ADR-136 acceptance fixture: the source agent has already reached Done, while
// its active clarification remains actionable through the task-bound HITL row.
// Keeping this project separate prevents a visibility test from changing the
// ordering or count assumptions of existing Inbox fixtures.
async function seedHumanAskFixture(
  pool: Pool,
  userId: string,
): Promise<HumanAskFixture> {
  const ids = {
    project: randomUUID(),
    task: randomUUID(),
    agent: "e2e-human-ask:release-agent",
    run: randomUUID(),
    hitl: randomUUID(),
    clarification: randomUUID(),
    membership: randomUUID(),
  };
  const schema = {
    schemaVersion: 1,
    fields: [
      {
        name: "environment",
        type: "enum",
        required: true,
        options: ["staging", "production"],
      },
    ],
  };

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [HUMAN_ASK_SLUG]);
  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, task_key)
     VALUES ($1, $2, 'E2E Human Ask', $3, 'ASK')`,
    [
      ids.project,
      HUMAN_ASK_SLUG,
      path.join(RUNTIME_ROOT, "repos", HUMAN_ASK_SLUG),
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.membership, ids.project, userId],
  );
  await pool.query(
    `INSERT INTO agents
       (id, package_name, version_label, origin, name, description, workspace,
        mode, triggers, risk_tier, source_path)
     VALUES ($1, 'e2e-human-ask', 'v1.0.0', 'authored', 'Release agent',
        'Requests a deployment target from a human.', 'none', 'session',
        '[]'::jsonb, 'standard', '${RUNTIME_ROOT}/human-ask/release-agent.md')
     ON CONFLICT (id) DO UPDATE SET version_label = EXCLUDED.version_label`,
    [ids.agent],
  );
  await pool.query(
    `INSERT INTO agent_project_links (id, agent_id, project_id, enabled)
     VALUES ($1, $2, $3, true)`,
    [randomUUID(), ids.agent, ids.project],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, status, stage)
     VALUES ($1, $2, 1, 'Choose release environment',
        'Ship the accepted release to the selected environment.', 'InFlight', 'Backlog')`,
    [ids.task, ids.project],
  );
  await pool.query(
    `INSERT INTO runs
       (id, run_kind, agent_id, project_id, task_id, status, current_step_id,
        flow_version, flow_revision, agent_workspace, ended_at)
     VALUES ($1, 'agent', $2, $3, $4, 'Done', 'agent', 'agent', 'human-ask',
        'none', now())`,
    [ids.run, ids.agent, ids.project, ids.task],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
    runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
  });
  await pool.query(
    `INSERT INTO hitl_requests
       (id, run_id, step_id, kind, schema, prompt, task_id, activation_state, retrigger_mode)
     VALUES ($1, $2, 'agent', 'agent_question', $3, $4, $5, 'active', 'agent')`,
    [ids.hitl, ids.run, JSON.stringify(schema), HUMAN_ASK_QUESTION, ids.task],
  );
  await pool.query(
    `INSERT INTO task_clarifications
       (id, task_id, seq, origin_kind, source_hitl_request_id, origin_run_id, origin_agent_id,
        question, question_schema, retrigger_mode)
     VALUES ($1, $2, 1, 'agent_run', $3, $4, $5, $6, $7, 'agent')`,
    [
      ids.clarification,
      ids.task,
      ids.hitl,
      ids.run,
      ids.agent,
      HUMAN_ASK_QUESTION,
      JSON.stringify(schema),
    ],
  );

  return {
    projectSlug: HUMAN_ASK_SLUG,
    taskId: ids.task,
    hitlRequestId: ids.hitl,
    question: HUMAN_ASK_QUESTION,
  };
}

async function createRegistrationFixture(): Promise<RegistrationFixture> {
  const repoPath = path.join(RUNTIME_ROOT, "repos", REGISTRATION_SLUG);
  const duplicateRepoPath = path.join(
    RUNTIME_ROOT,
    "repos",
    REGISTRATION_DUP_SLUG,
  );

  for (const candidate of [
    { path: repoPath, name: "E2E Registerable" },
    { path: duplicateRepoPath, name: "E2E Registerable Dup" },
  ]) {
    await createGitRepo(candidate.path);
    writeRegisterableMaisterYaml({
      repoPath: candidate.path,
      projectName: candidate.name,
    });
    await execFileAsync("git", ["-C", candidate.path, "add", "."]);
    await execFileAsync("git", [
      "-C",
      candidate.path,
      "commit",
      "-m",
      "add maister config",
    ]);
  }

  return {
    repoPath,
    duplicateRepoPath,
    expectedSlug: REGISTRATION_SLUG,
    duplicateSlug: REGISTRATION_DUP_SLUG,
  };
}

async function seedM11cVisibleFixture(
  pool: Pool,
  userId: string,
): Promise<FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-m11c-visible`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M11C_VISIBLE_SLUG]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M11C_VISIBLE_SLUG,
      "MAIster E2E M11c Visible",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m11c-visible@v0.0.1`,
      JSON.stringify(M11C_VISIBLE_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E settings visible", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1')`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      M11C_VISIBLE_BRANCH,
      worktreePath,
      repoPath,
    ],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify(M11C_VISIBLE_REVIEW_SCHEMA),
      "Review the implementation. Approve to ship, or request rework.",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    hitlRequestId: ids.hitl,
    projectSlug: M11C_VISIBLE_SLUG,
    branch: M11C_VISIBLE_BRANCH,
    worktreePath,
  };
}

async function seedM11cRefuseFixture(
  pool: Pool,
  userId: string,
): Promise<RefuseFixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    revision: randomUUID(),
    task: randomUUID(),
    member: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const installedPath = `${RUNTIME_ROOT}/flows/aif-m11c-refuse@v0.0.1`;

  // The ADR-087 launch dialog loads /api/runs/launch-options, which lists the
  // project repo's branches — the refusal path now needs a REAL git repo even
  // though the launch itself is refused before any worktree op.
  await createGitRepo(repoPath);
  mkdirSync(installedPath, { recursive: true });
  writeYamlLike(
    path.join(installedPath, "flow.yaml"),
    JSON.stringify(M11C_REFUSE_MANIFEST, null, 2),
  );

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M11C_REFUSE_SLUG]);
  // flow_revisions is project-independent (keyed by flow_ref_id + resolved
  // revision); delete the prior row by that unique key for idempotency.
  await pool.query(
    `DELETE FROM flow_revisions WHERE flow_ref_id = 'aif-m11c-refuse'`,
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M11C_REFUSE_SLUG,
      "MAIster E2E M11c Refuse",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  // M14 capability registry: register the `github` mcp the manifest's `implement`
  // node declares in `settings.mcps`. Without it the M14 capability-ref check
  // (firstUnknownCapabilityRef) rejects the launch with CONFIG "unknown mcp
  // capability ref github" BEFORE the M11c settings-enforcement gate runs — so
  // the launch never reaches the gate this fixture exists to exercise (`mcps:
  // strict` refusal). agents `[]` + the column defaults keep the row minimal.
  await pool.query(
    `INSERT INTO capability_records
       (id, project_id, capability_ref_id, kind, label, source, agents)
     VALUES ($1, $2, 'github', 'mcp', 'GitHub', 'project', '[]'::jsonb)`,
    [randomUUID(), ids.project],
  );
  // The enabled revision the launch path resolves the manifest from. Installed +
  // setup done + supported schema + engine-compatible so launch reaches the
  // settings-enforcement gate rather than failing an earlier precondition.
  // The enabled revision carries default_runner_id (platformFlowDefault tier)
  // so the launch resolves a runner and reaches the settings-enforcement gate
  // rather than throwing EXECUTOR_UNAVAILABLE first.
  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision, manifest_digest,
        manifest, schema_version, engine_min, installed_path, setup_status, package_status,
        default_runner_id)
     VALUES ($1, 'aif-m11c-refuse', $2, 'v0.0.1', 'rev-m11c-refuse', 'sha-m11c-refuse',
        $3, 1, '1.1.0', $4, 'done', 'Installed', $5)`,
    [
      ids.revision,
      "github.com/maister/maister-flow-aif",
      JSON.stringify(M11C_REFUSE_MANIFEST),
      installedPath,
      ids.runner,
    ],
  );
  // The project flow row: Enabled + trusted, pointing at the strict revision.
  await pool.query(
    `INSERT INTO flows
       (id, project_id, flow_ref_id, source, version, revision, installed_path, manifest,
        schema_version, enabled_revision_id, enablement_state, trust_status)
     VALUES ($1, $2, 'aif-m11c-refuse', $3, 'v0.0.1', 'rev-m11c-refuse', $4, $5, 1,
        $6, 'Enabled', 'trusted')`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      installedPath,
      JSON.stringify(M11C_REFUSE_MANIFEST),
      ids.revision,
    ],
  );
  // A launchable Backlog task → the board shows a Launch button on its card.
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'Backlog', 'Backlog')`,
    [
      ids.task,
      ids.project,
      "E2E strict refusal",
      "implement the feature",
      ids.flow,
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    projectSlug: M11C_REFUSE_SLUG,
    taskId: ids.task,
    nodeId: M11C_REFUSE_NODE,
    refusedClass: "restrictions",
  };
}

type M19FixtureRecord = {
  projectId: string;
  projectSlug: string;
  repoPath: string;
  crashedRunId: string;
  crashedBranch: string;
  notRecoverableRunId: string;
  notRecoverableBranch: string;
  warningRunId: string;
  warningBranch: string;
  dueRunId: string;
  dueBranch: string;
};

async function seedM19Fixture(
  pool: Pool,
  userId: string,
): Promise<M19FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    member: randomUUID(),
    crashedTask: randomUUID(),
    crashedRun: randomUUID(),
    crashedWorkspace: randomUUID(),
    crashedAttempt: randomUUID(),
    notRecoverableTask: randomUUID(),
    notRecoverableRun: randomUUID(),
    notRecoverableWorkspace: randomUUID(),
    notRecoverableAttempt: randomUUID(),
    warningTask: randomUUID(),
    warningRun: randomUUID(),
    warningWorkspace: randomUUID(),
    dueTask: randomUUID(),
    dueRun: randomUUID(),
    dueWorkspace: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const now = Date.now();
  const DAY_MS = 86_400_000;
  // gcWarningDays defaults to 2 → warning deadline 1 day out (inside window).
  const warningRemovalAt = new Date(now + 1 * DAY_MS).toISOString();
  // due deadline already past → ttlState "due".
  const dueRemovalAt = new Date(now - 1 * DAY_MS).toISOString();

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M19_SLUG]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M19_SLUG,
      "MAIster E2E M19",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(`UPDATE projects SET default_runner_id = $1 WHERE id = $2`, [
    ids.runner,
    ids.project,
  ]);
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m19@v0.0.1`,
      JSON.stringify(M19_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  // (1) Recoverable Crashed flow run: acp_session_id present + current node is
  // the ai_coding node → run-detail recoverable:true, board Crashed column.
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.crashedTask,
      ids.project,
      "E2E crashed recoverable",
      "do the thing",
      ids.flow,
    ],
  );
  // Realistic reconcile-crash shape: current_step_id is nulled, the node id is
  // retained in resume_target_step_id (ADR-034). Recover resolves ai_coding +
  // acp_session_id → resume-agent → recoverable.
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, resume_target_step_id, flow_version, started_at, ended_at)
     VALUES ($1, $2, $3, $4, 'Crashed', $5, 'v0.0.1', now(), now())`,
    [ids.crashedRun, ids.crashedTask, ids.project, ids.flow, M19_AGENT_NODE],
  );
  await seedDefaultRunSession(pool, {
    acpSessionId: "acp-m19-crashed",
    capabilityAgent: "claude",
    runId: ids.crashedRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status)
     VALUES ($1, $2, $3, 'ai_coding', 1, 'Crashed')`,
    [ids.crashedAttempt, ids.crashedRun, M19_AGENT_NODE],
  );
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.crashedWorkspace,
      ids.crashedRun,
      ids.project,
      M19_CRASHED_BRANCH,
      `${repoPath}/.worktrees/m19-crashed`,
      repoPath,
    ],
  );

  // (1b) Non-recoverable Crashed flow run: an agent node with NO acp_session_id
  // → resolves discard-only → recoverable:false. Recover is hidden, but Discard
  // MUST still render so the run can enter the GC countdown (the F1 guard). Same
  // realistic crash shape: current_step_id nulled, node retained in
  // resume_target_step_id.
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.notRecoverableTask,
      ids.project,
      "E2E crashed not-recoverable",
      "do the thing",
      ids.flow,
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, resume_target_step_id, flow_version, started_at, ended_at)
     VALUES ($1, $2, $3, $4, 'Crashed', $5, 'v0.0.1', now(), now())`,
    [
      ids.notRecoverableRun,
      ids.notRecoverableTask,
      ids.project,
      ids.flow,
      M19_AGENT_NODE,
    ],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.notRecoverableRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status)
     VALUES ($1, $2, $3, 'ai_coding', 1, 'Crashed')`,
    [ids.notRecoverableAttempt, ids.notRecoverableRun, M19_AGENT_NODE],
  );
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.notRecoverableWorkspace,
      ids.notRecoverableRun,
      ids.project,
      M19_NOT_RECOVERABLE_BRANCH,
      `${repoPath}/.worktrees/m19-not-recoverable`,
      repoPath,
    ],
  );

  // (2) Abandoned run, workspace removal inside the warning window.
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'Abandoned', 'Backlog')`,
    [ids.warningTask, ids.project, "E2E ttl warning", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at, ended_at)
     VALUES ($1, $2, $3, $4, 'Abandoned', $5, 'v0.0.1', now(), now())`,
    [ids.warningRun, ids.warningTask, ids.project, ids.flow, M19_AGENT_NODE],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.warningRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path, scheduled_removal_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      ids.warningWorkspace,
      ids.warningRun,
      ids.project,
      M19_WARNING_BRANCH,
      `${repoPath}/.worktrees/m19-warning`,
      repoPath,
      warningRemovalAt,
    ],
  );

  // (3) Abandoned run, workspace removal deadline already past (due).
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'Abandoned', 'Backlog')`,
    [ids.dueTask, ids.project, "E2E ttl due", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at, ended_at)
     VALUES ($1, $2, $3, $4, 'Abandoned', $5, 'v0.0.1', now(), now())`,
    [ids.dueRun, ids.dueTask, ids.project, ids.flow, M19_AGENT_NODE],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.dueRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path, scheduled_removal_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      ids.dueWorkspace,
      ids.dueRun,
      ids.project,
      M19_DUE_BRANCH,
      `${repoPath}/.worktrees/m19-due`,
      repoPath,
      dueRemovalAt,
    ],
  );

  return {
    projectId: ids.project,
    projectSlug: M19_SLUG,
    repoPath,
    crashedRunId: ids.crashedRun,
    crashedBranch: M19_CRASHED_BRANCH,
    notRecoverableRunId: ids.notRecoverableRun,
    notRecoverableBranch: M19_NOT_RECOVERABLE_BRANCH,
    warningRunId: ids.warningRun,
    warningBranch: M19_WARNING_BRANCH,
    dueRunId: ids.dueRun,
    dueBranch: M19_DUE_BRANCH,
  };
}

async function seedM15Fixture(
  pool: Pool,
  userId: string,
): Promise<M15FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    failedTask: randomUUID(),
    failedRun: randomUUID(),
    failedWorkspace: randomUUID(),
    failedHitl: randomUUID(),
    failedImplAttempt: randomUUID(),
    failedReviewAttempt: randomUUID(),
    failedGate: randomUUID(),
    overriddenTask: randomUUID(),
    overriddenRun: randomUUID(),
    overriddenWorkspace: randomUUID(),
    overriddenHitl: randomUUID(),
    overriddenImplAttempt: randomUUID(),
    overriddenReviewAttempt: randomUUID(),
    overriddenGate: randomUUID(),
    member: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const failedWorktreePath = `${repoPath}/.worktrees/e2e-m15-failed`;
  const overriddenWorktreePath = `${repoPath}/.worktrees/e2e-m15-overridden`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M15_SLUG]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M15_SLUG,
      "MAIster E2E M15 Readiness",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-readiness@v0.0.1`,
      JSON.stringify(M15_MANIFEST),
    ],
  );

  // Fixture 1: A run in Review with a BLOCKING gate seeded `failed`.
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.failedTask,
      ids.project,
      "E2E readiness failed",
      "do the thing",
      ids.flow,
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'Review', 'review', 'v0.0.1', now())`,
    [ids.failedRun, ids.failedTask, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.failedRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.failedWorkspace,
      ids.failedRun,
      ids.project,
      M15_FAILED_BRANCH,
      failedWorktreePath,
      repoPath,
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
    [ids.failedImplAttempt, ids.failedRun],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now())`,
    [ids.failedReviewAttempt, ids.failedRun],
  );
  await pool.query(
    `INSERT INTO gate_results (id, run_id, node_attempt_id, gate_id, kind, mode, status, created_at, ended_at)
     VALUES ($1, $2, $3, $4, 'external_check', 'blocking', 'failed', now(), now())`,
    [ids.failedGate, ids.failedRun, ids.failedReviewAttempt, M15_GATE_ID],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.failedHitl,
      ids.failedRun,
      JSON.stringify(M15_REVIEW_SCHEMA),
      "Review the implementation.",
    ],
  );

  // Fixture 2: A run in Review with the SAME gate OVERRIDDEN.
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.overriddenTask,
      ids.project,
      "E2E readiness overridden",
      "do the thing",
      ids.flow,
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'Review', 'review', 'v0.0.1', now())`,
    [ids.overriddenRun, ids.overriddenTask, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.overriddenRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.overriddenWorkspace,
      ids.overriddenRun,
      ids.project,
      M15_OVERRIDDEN_BRANCH,
      overriddenWorktreePath,
      repoPath,
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
    [ids.overriddenImplAttempt, ids.overriddenRun],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now())`,
    [ids.overriddenReviewAttempt, ids.overriddenRun],
  );
  await pool.query(
    `INSERT INTO gate_results (id, run_id, node_attempt_id, gate_id, kind, mode, status, created_at, ended_at)
     VALUES ($1, $2, $3, $4, 'external_check', 'blocking', 'overridden', now(), now())`,
    [
      ids.overriddenGate,
      ids.overriddenRun,
      ids.overriddenReviewAttempt,
      M15_GATE_ID,
    ],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.overriddenHitl,
      ids.overriddenRun,
      JSON.stringify(M15_REVIEW_SCHEMA),
      "Review the implementation.",
    ],
  );

  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    projectSlug: M15_SLUG,
    failedRunId: ids.failedRun,
    failedHitlRequestId: ids.failedHitl,
    overriddenRunId: ids.overriddenRun,
    overriddenHitlRequestId: ids.overriddenHitl,
    gateId: M15_GATE_ID,
  };
}

type M16FixtureRecord = ProjectFixture & {
  launchFlowId: string;
  runId: string;
  hitlRequestId: string;
  gateId: string;
};

async function seedM16Fixture(
  pool: Pool,
  userId: string,
): Promise<M16FixtureRecord> {
  // Reuse the launchable scaffolding (real git repo, enabled flow revision,
  // Backlog task) so the token-auth task-create + run-launch reach 201/202.
  const base = await seedLaunchableProjectFixture(pool, {
    slug: M16_SLUG,
    projectName: "E2E M16 External Ops",
    userId,
    repoPath: path.join(RUNTIME_ROOT, "repos", M16_SLUG),
    task: {
      title: "M16 backlog launch",
      prompt: "Exercise the external-operations launch path.",
      status: "Backlog",
      stage: "Backlog",
    },
  });

  // The parked review run lives on a SECOND flow row whose manifest carries the
  // external_check gate (so resolveGateExternalConfig reads its `external`
  // block). No on-disk worktree — the gate/readiness/evidence steps are pure
  // DB reads + the report endpoint, supervisor-independent.
  const ids = {
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    implAttempt: randomUUID(),
    reviewAttempt: randomUUID(),
    gate: randomUUID(),
  };
  const repoPath = base.repoPath;
  const worktreePath = `${repoPath}/.worktrees/e2e-m16-review`;

  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif-external', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      base.projectId,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-external@v0.0.1`,
      JSON.stringify(M16_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, base.projectId, "M16 external review", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1', now())`,
    [ids.run, ids.task, base.projectId, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: base.runnerId,
    runnerResolutionTier: "projectDefault",
    runnerSnapshot: {
      id: base.runnerId,
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic" },
      providerKind: "anthropic",
      permissionPolicy: "default",
    },
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.workspace,
      ids.run,
      base.projectId,
      M16_REVIEW_BRANCH,
      worktreePath,
      repoPath,
    ],
  );

  // Ledger: implement Succeeded → review NeedsInput. The external_check gate
  // hangs off the LIVE review attempt (latest attempt per node), so readiness
  // and the report endpoint both resolve it.
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
    [ids.implAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now())`,
    [ids.reviewAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO gate_results (id, run_id, node_attempt_id, gate_id, kind, mode, status)
     VALUES ($1, $2, $3, $4, 'external_check', 'blocking', 'pending')`,
    [ids.gate, ids.run, ids.reviewAttempt, M16_GATE_ID],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify(M16_REVIEW_SCHEMA),
      "Review the implementation once the external check passes.",
    ],
  );

  return {
    ...base,
    launchFlowId: base.flowId,
    flowId: ids.flow,
    runId: ids.run,
    hitlRequestId: ids.hitl,
    gateId: M16_GATE_ID,
  };
}

// --- M17 Fixture type and seeding function --------------------------------

type M17FixtureRecord = {
  project1Slug: string;
  project1Id: string;
  project1RunId: string;
  project1HitlId: string;
  project1Branch: string;
  project2Slug: string;
  project2Id: string;
  project2RunId: string;
  project2HitlId: string;
  project2Branch: string;
};

type PlanReviewFixtureRecord = {
  projectSlug: string;
  runId: string;
  taskTitle: string;
};

type BudgetForkFixtureRecord = {
  projectSlug: string;
  projectId: string;
  runId: string;
  hitlRequestId: string;
  taskTitle: string;
};

const BUDGET_FORK_SLUG = "e2e-budget-fork";
const BUDGET_FORK_BRANCH = "maister/e2e-budget-fork";
const BUDGET_FORK_TASK_TITLE = "Budget Fork Decision";
const BUDGET_FORK_SCHEMA = {
  kind: "budget_breach",
  scope: "run",
  meter: "tokens",
  current: 1200,
  limit: 1000,
  decisions: ["raise", "abandon"],
};

async function seedM17Fixture(
  pool: Pool,
  _userId: string,
): Promise<M17FixtureRecord> {
  const ids = {
    project1: randomUUID(),
    executor1: randomUUID(),
    flow1: randomUUID(),
    task1: randomUUID(),
    run1: randomUUID(),
    workspace1: randomUUID(),
    hitl1: randomUUID(),
    implAttempt1: randomUUID(),
    reviewAttempt1: randomUUID(),
    project2: randomUUID(),
    executor2: randomUUID(),
    flow2: randomUUID(),
    task2: randomUUID(),
    run2: randomUUID(),
    workspace2: randomUUID(),
    hitl2: randomUUID(),
    implAttempt2: randomUUID(),
    reviewAttempt2: randomUUID(),
  };

  const repoPath1 = `${RUNTIME_ROOT}/${ids.project1}`;
  const repoPath2 = `${RUNTIME_ROOT}/${ids.project2}`;
  const worktreePath1 = `${repoPath1}/.worktrees/e2e-m17-proj1`;
  const worktreePath2 = `${repoPath2}/.worktrees/e2e-m17-proj2`;

  // Clean up any prior M17 state
  await pool.query(`DELETE FROM projects WHERE slug IN ($1, $2)`, [
    M17_PROJECT1_SLUG,
    M17_PROJECT2_SLUG,
  ]);

  // --- Project 1: permission + human_review with criticality ---
  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project1,
      M17_PROJECT1_SLUG,
      "MAIster E2E M17 Project 1",
      repoPath1,
      `${repoPath1}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow1,
      ids.project1,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m17@v0.0.1`,
      JSON.stringify(M17_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.task1,
      ids.project1,
      "M17 Project 1 Review",
      "Review and approve the implementation",
      ids.flow1,
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1', now())`,
    [ids.run1, ids.task1, ids.project1, ids.flow1],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run1,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
    runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.workspace1,
      ids.run1,
      ids.project1,
      M17_BRANCH1,
      worktreePath1,
      repoPath1,
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
    [ids.implAttempt1, ids.run1],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now())`,
    [ids.reviewAttempt1, ids.run1],
  );
  // Human review with criticality "high"
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt, criticality)
     VALUES ($1, $2, 'review', 'human', $3, $4, 'high')`,
    [
      ids.hitl1,
      ids.run1,
      JSON.stringify(M17_REVIEW_SCHEMA),
      "Review the implementation for code quality and correctness.",
    ],
  );

  // --- Project 2: human review with an on_reject rework schema ---
  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project2,
      M17_PROJECT2_SLUG,
      "MAIster E2E M17 Project 2",
      repoPath2,
      `${repoPath2}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow2,
      ids.project2,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m17-proj2@v0.0.1`,
      JSON.stringify(M17_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.task2,
      ids.project2,
      "M17 Project 2 Review",
      "Review and decide on the feature",
      ids.flow2,
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1', now())`,
    [ids.run2, ids.task2, ids.project2, ids.flow2],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run2,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
    runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.workspace2,
      ids.run2,
      ids.project2,
      M17_BRANCH2,
      worktreePath2,
      repoPath2,
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
    [ids.implAttempt2, ids.run2],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now())`,
    [ids.reviewAttempt2, ids.run2],
  );
  // Human review with medium criticality and on_reject schema for send-back
  const schemaWithOnReject = {
    ...M17_REVIEW_SCHEMA,
    onReject: {
      goto_step: "implement",
      commentsVar: "review_comments",
    },
  };

  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt, criticality)
     VALUES ($1, $2, 'review', 'human', $3, $4, 'medium')`,
    [
      ids.hitl2,
      ids.run2,
      JSON.stringify(schemaWithOnReject),
      "Review the feature design and provide feedback.",
    ],
  );

  return {
    project1Slug: M17_PROJECT1_SLUG,
    project1Id: ids.project1,
    project1RunId: ids.run1,
    project1HitlId: ids.hitl1,
    project1Branch: M17_BRANCH1,
    project2Slug: M17_PROJECT2_SLUG,
    project2Id: ids.project2,
    project2RunId: ids.run2,
    project2HitlId: ids.hitl2,
    project2Branch: M17_BRANCH2,
  };
}

async function seedPlanReviewFixture(
  pool: Pool,
): Promise<PlanReviewFixtureRecord> {
  const ids = {
    artifact: randomUUID(),
    flow: randomUUID(),
    parentHitl: randomUUID(),
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    workspace: randomUUID(),
    decisionA: randomUUID(),
    decisionB: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-plan-review`;
  const parentSchema = {
    review: true,
    allowedDecisions: ["approve", "rework"],
    transitions: { approve: "done", rework: "implement" },
    reworkTargets: ["implement"],
    workspacePolicies: ["keep"],
    planReview: {
      sourceArtifactId: ids.artifact,
      answersVar: "plan_answers",
      assumptions: [],
      decisions: [{ id: "database" }, { id: "resume" }],
    },
  };

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [PLAN_REVIEW_SLUG]);
  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, 'MAIster E2E Plan Review', $3, $4, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [ids.project, PLAN_REVIEW_SLUG, repoPath, `${repoPath}/maister.yaml`],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'plan-review', 'github.com/maister/plan-review', 'v0.0.1', $3, $4, 1)`,
    [
      ids.flow,
      ids.project,
      `${RUNTIME_ROOT}/flows/plan-review@v0.0.1`,
      JSON.stringify(M17_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, 1, $3, 'Review this plan', $4, 'InFlight', 'InFlight')`,
    [ids.task, ids.project, PLAN_REVIEW_TASK_TITLE, ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1', now())`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
    runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, 'maister/e2e-plan-review', $4, $5)`,
    [ids.workspace, ids.run, ids.project, worktreePath, repoPath],
  );
  await pool.query(
    `INSERT INTO artifact_instances (
      id, run_id, artifact_def_id, node_id, attempt, kind, producer, locator, validity
    ) VALUES ($1, $2, 'plan-review', 'implement', 1, 'plan', 'runner', $3, 'current')`,
    [
      ids.artifact,
      ids.run,
      JSON.stringify({ kind: "file", path: "artifacts/plan-review.json" }),
    ],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, 'Review the plan')`,
    [ids.parentHitl, ids.run, JSON.stringify(parentSchema)],
  );
  await pool.query(
    `INSERT INTO hitl_requests (
      id, run_id, step_id, kind, schema, prompt, parent_hitl_request_id, source_artifact_id, decision_id
    ) VALUES
      ($1, $2, 'review', 'decision_request', $3, 'Choose a database', $4, $5, 'database'),
      ($6, $2, 'review', 'decision_request', $7, 'Choose a resume mode', $4, $5, 'resume')`,
    [
      ids.decisionA,
      ids.run,
      JSON.stringify({
        version: 1,
        sourceArtifactId: ids.artifact,
        decisionId: "database",
        question: "Choose a database",
        options: [
          { id: "postgres", label: "Postgres", consequences: "Transactional" },
          { id: "files", label: "Files", consequences: "Separate protocol" },
        ],
      }),
      ids.parentHitl,
      ids.artifact,
      ids.decisionB,
      JSON.stringify({
        version: 1,
        sourceArtifactId: ids.artifact,
        decisionId: "resume",
        question: "Choose a resume mode",
        options: [
          { id: "graph", label: "Graph", consequences: "Cap-safe" },
          {
            id: "checkpoint",
            label: "Checkpoint",
            consequences: "Requires a later resume",
          },
        ],
      }),
    ],
  );

  return {
    projectSlug: PLAN_REVIEW_SLUG,
    runId: ids.run,
    taskTitle: PLAN_REVIEW_TASK_TITLE,
  };
}

async function seedBudgetForkFixture(
  pool: Pool,
  _userId: string,
): Promise<BudgetForkFixtureRecord> {
  const ids = {
    project: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    implAttempt: randomUUID(),
    reviewAttempt: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-budget-fork`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [BUDGET_FORK_SLUG]);
  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      BUDGET_FORK_SLUG,
      "MAIster E2E Budget Fork",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-budget-fork@v0.0.1`,
      JSON.stringify(M17_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.task,
      ids.project,
      BUDGET_FORK_TASK_TITLE,
      "Decide how to handle a budget breach",
      ids.flow,
    ],
  );
  await pool.query(
    `INSERT INTO runs
       (id, task_id, project_id, flow_id, status, current_step_id, flow_version,
        execution_policy, budget_state, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1', $5, $6, now() - interval '17 minutes')`,
    [
      ids.run,
      ids.task,
      ids.project,
      ids.flow,
      JSON.stringify({
        preset: "supervised",
        overrides: {
          budget: {
            run: {
              maxTokens: 1000,
              consecutiveFailures: 3,
              wallClockMinutes: 60,
            },
          },
          onBudgetBreach: "escalate",
        },
      }),
      JSON.stringify({ notified: { run: "escalate" }, ceilingOverride: {} }),
    ],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
    runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
  });
  await pool.query(
    `INSERT INTO workspaces
       (id, run_id, project_id, branch, worktree_path, parent_repo_path, base_branch, target_branch)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', 'maister/e2e-budget-target')`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      BUDGET_FORK_BRANCH,
      worktreePath,
      repoPath,
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
    [ids.implAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now())`,
    [ids.reviewAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt, criticality)
     VALUES ($1, $2, 'review', 'budget_breach', $3, $4, 'high')`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify(BUDGET_FORK_SCHEMA),
      "Budget exceeded; choose how to continue.",
    ],
  );

  return {
    projectSlug: BUDGET_FORK_SLUG,
    projectId: ids.project,
    runId: ids.run,
    hitlRequestId: ids.hitl,
    taskTitle: BUDGET_FORK_TASK_TITLE,
  };
}

// --- M40 Fixture (guardrail hooks) ---------------------------------------
// One project, two NeedsInput flow runs each parked on a `hook_trip` HITL: a
// `repetition` trip (carries an offending toolCall, drives the render + abort
// assertions) and a `no_progress` trip (no toolCall, drives the resume route
// assertion). The web e2e supervisor stub cannot DYNAMICALLY trip a guardrail
// (no tool-call scripting — that lives in supervisor integration tests), so the
// trip state is seeded directly, mirroring how M17 seeds a `human_review` HITL.
const M40_PROJECT_SLUG = "e2e-m40-guardrail";
const M40_BRANCH_REPETITION = "maister/e2e-m40-repetition";
const M40_BRANCH_NOPROGRESS = "maister/e2e-m40-no-progress";
const M40_REPETITION_TITLE = "M40 Repetition trip";
const M40_NOPROGRESS_TITLE = "M40 No-progress trip";

// A flow whose ai_coding node declares `hooks` (engine_min >= 1.8.0 per ADR-108
// D6). Mirrors M17_MANIFEST's compiling shape; the trip is parked on `implement`.
const M40_MANIFEST = {
  schemaVersion: 1,
  name: "Guardrail hooks (e2e)",
  compat: { engine_min: "1.8.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      settings: {
        hooks: { repetition: { max: 5 }, noProgress: { maxTurns: 15 } },
      },
    },
    {
      id: "review",
      type: "human",
      decisions: ["approve", "rework"],
      transitions: { approve: "done", rework: "implement" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

type M40FixtureRecord = {
  projectSlug: string;
  projectId: string;
  repetitionRunId: string;
  repetitionHitlId: string;
  repetitionTaskTitle: string;
  noProgressRunId: string;
  noProgressHitlId: string;
  noProgressTaskTitle: string;
};

async function seedM40HookTripRun(
  pool: Pool,
  projectId: string,
  flowId: string,
  branch: string,
  taskTitle: string,
  schema: Record<string, unknown>,
  prompt: string,
): Promise<{ runId: string; hitlId: string }> {
  const ids = {
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    implAttempt: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${projectId}`;
  const worktreePath = `${repoPath}/.worktrees/${branch.split("/").pop()}`;

  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, projectId, taskTitle, "Loop on a boring task", flowId],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'implement', 'v0.0.1', now())`,
    [ids.run, ids.task, projectId, flowId],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
    runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [ids.workspace, ids.run, projectId, branch, worktreePath, repoPath],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'NeedsInput', now())`,
    [ids.implAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'implement', 'hook_trip', $3, $4)`,
    [ids.hitl, ids.run, JSON.stringify(schema), prompt],
  );

  return { runId: ids.run, hitlId: ids.hitl };
}

async function seedM40Fixture(
  pool: Pool,
  _userId: string,
): Promise<M40FixtureRecord> {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const repoPath = `${RUNTIME_ROOT}/${projectId}`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M40_PROJECT_SLUG]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      projectId,
      M40_PROJECT_SLUG,
      "MAIster E2E M40 Guardrail",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      flowId,
      projectId,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m40@v0.0.1`,
      JSON.stringify(M40_MANIFEST),
    ],
  );

  const repetition = await seedM40HookTripRun(
    pool,
    projectId,
    flowId,
    M40_BRANCH_REPETITION,
    M40_REPETITION_TITLE,
    {
      kind: "hook_trip",
      rule: "repetition",
      decisions: ["resume", "abort"],
      toolCall: { title: "Edit src/app.ts" },
    },
    'Guardrail "repetition" tripped: the agent repeated the same tool call too many times (last tool: Edit src/app.ts). Resume the run or abort.',
  );
  const noProgress = await seedM40HookTripRun(
    pool,
    projectId,
    flowId,
    M40_BRANCH_NOPROGRESS,
    M40_NOPROGRESS_TITLE,
    {
      kind: "hook_trip",
      rule: "no_progress",
      decisions: ["resume", "abort"],
    },
    'Guardrail "no_progress" tripped: the agent made no progress for too many turns. Resume the run or abort.',
  );

  return {
    projectSlug: M40_PROJECT_SLUG,
    projectId,
    repetitionRunId: repetition.runId,
    repetitionHitlId: repetition.hitlId,
    repetitionTaskTitle: M40_REPETITION_TITLE,
    noProgressRunId: noProgress.runId,
    noProgressHitlId: noProgress.hitlId,
    noProgressTaskTitle: M40_NOPROGRESS_TITLE,
  };
}

// --- Capability enforcement fixture (ADR-130) ------------------------------
// One project, one NeedsInput flow run whose `implement` ai_coding node declares
// `enforcement.tools: "strict"` with a `tools` allow-list, parked on a
// `capability_guard` `hook_trip` HITL (an out-of-profile tool call that tripped
// the N-consecutive-deny breaker). Drives THREE e2e slices no other spec covers:
//  (1) the run-detail settings panel resolves the strict tools class to the
//      "Enforced" verdict (ADR-130 table flip, evaluated live off the pinned
//      manifest) — AC-5;
//  (2) the `capability_guard` rule survives the full fan-out to the run-detail
//      hook_trip card (supervisor event → hitl schema → localized label) —
//      REQ-22/24, the exact gap the T5.5 grep-sentinel caught;
//  (3) resume round-trips a 2xx through the real respond route — AC-2/REQ-21.
// The DYNAMIC trip DETECTION (in-profile allow / out-of-profile deny / N-halt /
// evidence-gated launch refusal) is covered at the unit + integration layer
// (supervisor guardrail-capability + guardrail-interceptor.integration; web
// enforcement-profile + enforcement-evidence) — the web e2e stub cannot script
// tool-call streams, identical to the M40 guardrail boundary above.
const CAP_ENFORCE_SLUG = "e2e-capability-enforcement";
const CAP_ENFORCE_BRANCH = "maister/e2e-capability-enforcement";
const CAP_ENFORCE_NODE = "implement";
const CAP_ENFORCE_TITLE = "Capability guard halt";

const CAP_ENFORCE_MANIFEST = {
  schemaVersion: 1,
  name: "Capability enforcement (e2e)",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: CAP_ENFORCE_NODE,
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      transitions: { success: "review" },
      settings: {
        tools: { claude: ["Edit"] },
        enforcement: { tools: "strict" },
      },
    },
    {
      id: "review",
      type: "human",
      finish: {
        human: { role: "maintainer", decisions: ["approve", "rework"] },
      },
      transitions: { approve: "done", rework: CAP_ENFORCE_NODE },
      rework: {
        allowedTargets: [CAP_ENFORCE_NODE],
        workspacePolicies: ["keep"],
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

type CapabilityEnforcementFixtureRecord = {
  projectSlug: string;
  projectId: string;
  runId: string;
  hitlId: string;
  taskTitle: string;
  nodeId: string;
};

async function seedCapabilityEnforcementFixture(
  pool: Pool,
  _userId: string,
): Promise<CapabilityEnforcementFixtureRecord> {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const repoPath = `${RUNTIME_ROOT}/${projectId}`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [CAP_ENFORCE_SLUG]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      projectId,
      CAP_ENFORCE_SLUG,
      "MAIster E2E Capability Enforcement",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      flowId,
      projectId,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-cap@v0.0.1`,
      JSON.stringify(CAP_ENFORCE_MANIFEST),
    ],
  );

  const { runId, hitlId } = await seedM40HookTripRun(
    pool,
    projectId,
    flowId,
    CAP_ENFORCE_BRANCH,
    CAP_ENFORCE_TITLE,
    {
      kind: "hook_trip",
      rule: "capability_guard",
      decisions: ["resume", "abort"],
      toolCall: { title: "WebFetch https://example.com" },
    },
    "Capability guard denied a tool call outside the enforced allow-list (tool: WebFetch; allowed: Edit). Consecutive denials halted the run. Resume or abort.",
  );

  return {
    projectSlug: CAP_ENFORCE_SLUG,
    projectId,
    runId,
    hitlId,
    taskTitle: CAP_ENFORCE_TITLE,
    nodeId: CAP_ENFORCE_NODE,
  };
}

// The M18 fixture carries the three Review run ids (one per promotion scenario)
// plus the target branch + the pre-seeded PR display fields, so the e2e spec can
// navigate each run-detail page and assert the promote / conflict / PR-display
// surfaces deterministically.
type M18FixtureRecord = {
  projectSlug: string;
  repoPath: string;
  mergeRunId: string;
  mergeBranch: string;
  mergeTargetBranch: string;
  conflictRunId: string;
  conflictBranch: string;
  conflictTargetBranch: string;
  prRunId: string;
  prBranch: string;
  prUrl: string;
  prNumber: number;
};

type M27FixtureRecord = {
  projectSlug: string;
  repoPath: string;
  flowRunId: string;
  scratchRunId: string;
  flowBranch: string;
  scratchBranch: string;
};

// Build one run-branch worktree per scenario, off that scenario's OWN target
// branch, carrying a committed change. The base commit = the target HEAD the run
// branched from (so `diffRange(base...runBranch)` shows only the run's change).
// For the conflict scenario, `conflictOnRelease` advances ITS target on the SAME
// line AFTER the run branched — so the two diverge from their common ancestor
// and a later `git merge --no-ff <target> ← runBranch` aborts on a textual
// conflict. Each scenario owning its target is what keeps one scenario's promote
// from moving another's tip.
async function provisionM18RunBranch(
  repoPath: string,
  branch: string,
  worktreePath: string,
  opts: {
    fileName: string;
    runLine: string;
    conflictOnRelease?: string;
    targetBranch: string;
  },
): Promise<{ baseCommit: string }> {
  // The scenario's own target branch, forked from `main`.
  await execFileAsync("git", [
    "-C",
    repoPath,
    "branch",
    opts.targetBranch,
    "main",
  ]);

  // Base = that target's HEAD (the common ancestor the run forks from).
  const { stdout: baseSha } = await execFileAsync("git", [
    "-C",
    repoPath,
    "rev-parse",
    opts.targetBranch,
  ]);
  const baseCommit = baseSha.trim();

  // The run branch + worktree, off `release`, with a committed change.
  await execFileAsync("git", [
    "-C",
    repoPath,
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
    opts.targetBranch,
  ]);
  writeFileSync(path.join(worktreePath, opts.fileName), opts.runLine);
  await execFileAsync("git", ["-C", worktreePath, "add", opts.fileName]);
  await execFileAsync("git", [
    "-C",
    worktreePath,
    "commit",
    "-m",
    `run change on ${branch}`,
  ]);

  // Conflict case: advance `release` on the SAME line AFTER the run branched, so
  // the `--no-ff` merge of the run branch into `release` aborts.
  if (opts.conflictOnRelease) {
    const relWt = `${repoPath}/.worktrees/_rel-${randomUUID().slice(0, 8)}`;

    await execFileAsync("git", [
      "-C",
      repoPath,
      "worktree",
      "add",
      relWt,
      opts.targetBranch,
    ]);
    writeFileSync(path.join(relWt, opts.fileName), opts.conflictOnRelease);
    await execFileAsync("git", ["-C", relWt, "add", opts.fileName]);
    await execFileAsync("git", [
      "-C",
      relWt,
      "commit",
      "-m",
      "release diverges on the shared line",
    ]);
    await execFileAsync("git", [
      "-C",
      repoPath,
      "worktree",
      "remove",
      "--force",
      relWt,
    ]);
  }

  return { baseCommit };
}

async function provisionM27Repo(args: {
  repoPath: string;
  remotePath: string;
  worktreeRoot: string;
  flowWorktreePath: string;
  scratchWorktreePath: string;
}): Promise<{ baseCommit: string }> {
  mkdirSync(path.dirname(args.repoPath), { recursive: true });
  await createGitRepo(args.repoPath);
  resetDir(args.remotePath);
  resetDir(args.worktreeRoot);
  await execFileAsync("git", [
    "-C",
    args.remotePath,
    "init",
    "--bare",
    "-b",
    "main",
  ]);
  await execFileAsync("git", [
    "-C",
    args.repoPath,
    "remote",
    "add",
    "origin",
    args.remotePath,
  ]);

  const { stdout: baseSha } = await execFileAsync("git", [
    "-C",
    args.repoPath,
    "rev-parse",
    "HEAD",
  ]);
  const baseCommit = baseSha.trim();

  await execFileAsync("git", [
    "-C",
    args.repoPath,
    "worktree",
    "add",
    "-b",
    M27_FLOW_BRANCH,
    args.flowWorktreePath,
    "main",
  ]);
  writeFileSync(
    path.join(args.flowWorktreePath, "dirty-lifecycle.txt"),
    "snapshot me before handoff\n",
    "utf8",
  );

  await execFileAsync("git", [
    "-C",
    args.repoPath,
    "worktree",
    "add",
    "-b",
    M27_SCRATCH_BRANCH,
    args.scratchWorktreePath,
    "main",
  ]);
  writeFileSync(
    path.join(args.scratchWorktreePath, "scratch-lifecycle.txt"),
    "scratch workbench lifecycle\n",
    "utf8",
  );

  return { baseCommit };
}

async function seedM18Fixture(
  pool: Pool,
  userId: string,
): Promise<M18FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    member: randomUUID(),
    // per-scenario task/run/workspace/hitl/attempt ids
    mergeTask: randomUUID(),
    mergeRun: randomUUID(),
    mergeWorkspace: randomUUID(),
    mergeHitl: randomUUID(),
    mergeImpl: randomUUID(),
    mergeReview: randomUUID(),
    conflictTask: randomUUID(),
    conflictRun: randomUUID(),
    conflictWorkspace: randomUUID(),
    conflictHitl: randomUUID(),
    conflictImpl: randomUUID(),
    conflictReview: randomUUID(),
    prTask: randomUUID(),
    prRun: randomUUID(),
    prWorkspace: randomUUID(),
    prHitl: randomUUID(),
    prImpl: randomUUID(),
    prReview: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M18_SLUG]);

  // Real parent repo. Each scenario creates its OWN target branch off `main`
  // inside provisionM18RunBranch — there is no shared target to move.
  mkdirSync(path.dirname(repoPath), { recursive: true });
  await createGitRepo(repoPath);

  // Scenario worktrees + run-branch commits.
  const mergeWt = `${repoPath}/.worktrees/e2e-m18-merge`;
  const conflictWt = `${repoPath}/.worktrees/e2e-m18-conflict`;
  const prWt = `${repoPath}/.worktrees/e2e-m18-pr`;

  const merge = await provisionM18RunBranch(
    repoPath,
    M18_MERGE_BRANCH,
    mergeWt,
    {
      fileName: "feature-merge.txt",
      runLine: "clean merge change\n",
      targetBranch: M18_MERGE_TARGET_BRANCH,
    },
  );
  const conflict = await provisionM18RunBranch(
    repoPath,
    M18_CONFLICT_BRANCH,
    conflictWt,
    {
      fileName: "shared.txt",
      runLine: "run side of the conflict\n",
      conflictOnRelease: "release side of the conflict\n",
      targetBranch: M18_CONFLICT_TARGET_BRANCH,
    },
  );
  const pr = await provisionM18RunBranch(repoPath, M18_PR_BRANCH, prWt, {
    fileName: "feature-pr.txt",
    runLine: "pr-mode change\n",
    targetBranch: M18_PR_TARGET_BRANCH,
  });

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, provider, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', 'github', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M18_SLUG,
      "MAIster E2E M18 Promotion",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m18@v0.0.1`,
      JSON.stringify(M18_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  // Plant one flow Review run per scenario. Each: task InFlight → run Review →
  // workspace with base/target/promotion_mode → implement Succeeded + review
  // NeedsInput→Review ledger → review HITL. No blocking gates → readiness ready.
  type Scenario = {
    taskTitle: string;
    taskId: string;
    runId: string;
    workspaceId: string;
    hitlId: string;
    implId: string;
    reviewId: string;
    branch: string;
    worktreePath: string;
    baseCommit: string;
    promotionMode: "local_merge" | "pull_request";
    prUrl: string | null;
    prNumber: number | null;
    targetBranch: string;
  };

  const scenarios: Scenario[] = [
    {
      taskTitle: "E2E M18 clean merge",
      taskId: ids.mergeTask,
      runId: ids.mergeRun,
      workspaceId: ids.mergeWorkspace,
      hitlId: ids.mergeHitl,
      implId: ids.mergeImpl,
      reviewId: ids.mergeReview,
      branch: M18_MERGE_BRANCH,
      worktreePath: mergeWt,
      baseCommit: merge.baseCommit,
      promotionMode: "local_merge",
      prUrl: null,
      prNumber: null,
      targetBranch: M18_MERGE_TARGET_BRANCH,
    },
    {
      taskTitle: "E2E M18 merge conflict",
      taskId: ids.conflictTask,
      runId: ids.conflictRun,
      workspaceId: ids.conflictWorkspace,
      hitlId: ids.conflictHitl,
      implId: ids.conflictImpl,
      reviewId: ids.conflictReview,
      branch: M18_CONFLICT_BRANCH,
      worktreePath: conflictWt,
      baseCommit: conflict.baseCommit,
      promotionMode: "local_merge",
      prUrl: null,
      prNumber: null,
      targetBranch: M18_CONFLICT_TARGET_BRANCH,
    },
    {
      taskTitle: "E2E M18 PR display",
      taskId: ids.prTask,
      runId: ids.prRun,
      workspaceId: ids.prWorkspace,
      hitlId: ids.prHitl,
      implId: ids.prImpl,
      reviewId: ids.prReview,
      branch: M18_PR_BRANCH,
      worktreePath: prWt,
      baseCommit: pr.baseCommit,
      promotionMode: "pull_request",
      prUrl: M18_PR_URL,
      prNumber: M18_PR_NUMBER,
      targetBranch: M18_PR_TARGET_BRANCH,
    },
  ];

  for (const s of scenarios) {
    await pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
       VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
      [s.taskId, ids.project, s.taskTitle, "do the thing", ids.flow],
    );
    await pool.query(
      `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
       VALUES ($1, $2, $3, $4, 'Review', $5, 'v0.0.1', now())`,
      [s.runId, s.taskId, ids.project, ids.flow, M18_REVIEW_NODE],
    );
    await seedDefaultRunSession(pool, {
      capabilityAgent: "claude",
      runId: s.runId,
      runnerId: ids.runner,
      runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
    });
    await pool.query(
      `INSERT INTO workspaces
         (id, run_id, project_id, branch, worktree_path, parent_repo_path,
          base_branch, base_commit, target_branch, promotion_mode,
          pr_url, pr_number, promotion_state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'none')`,
      [
        s.workspaceId,
        s.runId,
        ids.project,
        s.branch,
        s.worktreePath,
        repoPath,
        s.targetBranch,
        s.baseCommit,
        s.targetBranch,
        s.promotionMode,
        s.prUrl,
        s.prNumber,
      ],
    );
    await pool.query(
      `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
       VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
      [s.implId, s.runId],
    );
    await pool.query(
      `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at, ended_at)
       VALUES ($1, $2, $3, 'human', 1, 'Succeeded', now(), now())`,
      [s.reviewId, s.runId, M18_REVIEW_NODE],
    );
    await pool.query(
      `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt, decision, response, responded_at)
       VALUES ($1, $2, $3, 'human', $4, $5, 'approve', '{"decision":"approve"}'::jsonb, now())`,
      [
        s.hitlId,
        s.runId,
        M18_REVIEW_NODE,
        JSON.stringify(M18_REVIEW_SCHEMA),
        "Review the implementation, then promote to the target branch.",
      ],
    );
  }

  return {
    projectSlug: M18_SLUG,
    repoPath,
    mergeRunId: ids.mergeRun,
    mergeBranch: M18_MERGE_BRANCH,
    mergeTargetBranch: M18_MERGE_TARGET_BRANCH,
    conflictRunId: ids.conflictRun,
    conflictBranch: M18_CONFLICT_BRANCH,
    conflictTargetBranch: M18_CONFLICT_TARGET_BRANCH,
    prRunId: ids.prRun,
    prBranch: M18_PR_BRANCH,
    prUrl: M18_PR_URL,
    prNumber: M18_PR_NUMBER,
  };
}

async function seedM27Fixture(
  pool: Pool,
  userId: string,
): Promise<M27FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    member: randomUUID(),
    flowTask: randomUUID(),
    flowRun: randomUUID(),
    flowWorkspace: randomUUID(),
    flowImplement: randomUUID(),
    flowReview: randomUUID(),
    flowHitl: randomUUID(),
    scratchRun: randomUUID(),
    scratchWorkspace: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const remotePath = `${RUNTIME_ROOT}/${ids.project}.origin.git`;
  // Under `MAISTER_WORKTREES_ROOT`, which `playwright.config.ts` sets before
  // this seed runs — NOT a path inside the repo.
  //
  // The lifecycle service removes a worktree through a containment guard
  // (`removeOwnedWorktree({ allowedRoot: worktreesRoot() })`), and
  // `worktreesRoot()` reads that same variable. Seeding into
  // `e2e/.runtime/worktrees` put every m27 worktree OUTSIDE the only root the
  // guard accepts, so Archive and Drop answered `409 PRECONDITION
  // "worktreePath is outside allowed root"` — a refusal the spec could only
  // see as `waitForResponse` never matching its 200. This was the last
  // `.runtime/worktrees` use in the tree; every other seed already reads the
  // variable.
  const worktreeRoot = path.join(
    process.env.MAISTER_WORKTREES_ROOT ??
      path.resolve("e2e/.runtime/worktrees"),
    ids.project,
  );
  const flowWorktreePath = path.join(worktreeRoot, "flow");
  const scratchWorktreePath = path.join(worktreeRoot, "scratch");

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M27_SLUG]);

  const { baseCommit } = await provisionM27Repo({
    repoPath,
    remotePath,
    worktreeRoot,
    flowWorktreePath,
    scratchWorktreePath,
  });

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M27_SLUG,
      "MAIster E2E M27 Lifecycle",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m27@v0.0.1`,
      JSON.stringify(M27_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), 'E2E M27 lifecycle', 'exercise lifecycle controls', $3, 'InFlight', 'Backlog')`,
    [ids.flowTask, ids.project, ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, created_by_user_id, started_at)
     VALUES ($1, $2, $3, $4, 'Review', 'review', 'v0.0.1', $5, now())`,
    [ids.flowRun, ids.flowTask, ids.project, ids.flow, userId],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.flowRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path, base_branch, base_commit, target_branch)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', $7, 'main')`,
    [
      ids.flowWorkspace,
      ids.flowRun,
      ids.project,
      M27_FLOW_BRANCH,
      flowWorktreePath,
      repoPath,
      baseCommit,
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', now())`,
    [ids.flowImplement, ids.flowRun],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now())`,
    [ids.flowReview, ids.flowRun],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, 'Review the lifecycle fixture.')`,
    [
      ids.flowHitl,
      ids.flowRun,
      JSON.stringify({
        review: true,
        allowedDecisions: ["approve", "rework"],
        transitions: { approve: "done", rework: "implement" },
      }),
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, run_kind, project_id, flow_id, status, flow_version, created_by_user_id, started_at)
     VALUES ($1, 'scratch', $2, $3, 'Review', 'scratch', $4, now())`,
    [ids.scratchRun, ids.project, ids.flow, userId],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.scratchRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path, base_branch, base_commit, target_branch)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', $7, 'main')`,
    [
      ids.scratchWorkspace,
      ids.scratchRun,
      ids.project,
      M27_SCRATCH_BRANCH,
      scratchWorktreePath,
      repoPath,
      baseCommit,
    ],
  );
  await pool.query(
    `INSERT INTO scratch_runs
       (run_id, project_id, name, initial_prompt, work_mode, reasoning_effort,
        plan_mode, base_branch, base_commit, target_branch, dialog_status,
        created_by_user_id, visibility)
     VALUES ($1, $2, 'M27 scratch lifecycle', 'Exercise scratch lifecycle controls.',
        'auto', 'high', 'off', 'main', $3, 'main', 'Review', $4, 'project')`,
    [ids.scratchRun, ids.project, baseCommit, userId],
  );

  return {
    projectSlug: M27_SLUG,
    repoPath,
    flowRunId: ids.flowRun,
    scratchRunId: ids.scratchRun,
    flowBranch: M27_FLOW_BRANCH,
    scratchBranch: M27_SCRATCH_BRANCH,
  };
}

// The M22 fixture carries the run id (workbench owner), the project slug (repo
// tab), the current node id (current-node emphasis), a Succeeded node id (node
// color), the run branch, and the seeded VIEWER credentials (member-gate proof).
type M22FixtureRecord = {
  projectSlug: string;
  repoPath: string;
  runId: string;
  branch: string;
  currentNode: string;
  succeededNode: string;
  oversizedFile: string;
  reader: UserFixture;
  viewerEmail: string;
  viewerPassword: string;
};

// Build the M22 parent repo: base commit carrying README.md, src/app.ts, and an
// oversized tracked blob; then a run branch off base with a committed change so
// `diffRange(base...runBranch)` renders changed-files. Returns the base SHA.
async function provisionM22Repo(
  repoPath: string,
  worktreePath: string,
  branch: string,
  oversizedFile: string,
): Promise<{ baseCommit: string }> {
  resetDir(repoPath);
  await execFileAsync("git", ["init", "-b", "main", repoPath]);
  await execFileAsync("git", [
    "-C",
    repoPath,
    "config",
    "user.email",
    "e2e@maister.local",
  ]);
  await execFileAsync("git", [
    "-C",
    repoPath,
    "config",
    "user.name",
    "MAIster E2E",
  ]);

  writeFileSync(
    path.join(repoPath, "README.md"),
    "# M22 workbench fixture\n",
    "utf8",
  );
  mkdirSync(path.join(repoPath, "src"), { recursive: true });
  writeFileSync(
    path.join(repoPath, "src", "app.ts"),
    "export const answer = 42;\n",
    "utf8",
  );
  writeFileSync(
    path.join(repoPath, oversizedFile),
    "x".repeat(M22_OVERSIZED_BYTES),
    "utf8",
  );
  await execFileAsync("git", ["-C", repoPath, "add", "."]);
  await execFileAsync("git", ["-C", repoPath, "commit", "-m", "base"]);

  const { stdout: baseSha } = await execFileAsync("git", [
    "-C",
    repoPath,
    "rev-parse",
    "HEAD",
  ]);
  const baseCommit = baseSha.trim();

  // Run branch + worktree off base, with a committed change so the Diff tab
  // shows a changed file (README.md modified) on the run branch vs base.
  await execFileAsync("git", [
    "-C",
    repoPath,
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
  ]);
  writeFileSync(
    path.join(worktreePath, "README.md"),
    "# M22 workbench fixture\n\nworkbench diff change\n\n```mermaid\ngraph TD; A-->B;\n```\n",
    "utf8",
  );
  await execFileAsync("git", ["-C", worktreePath, "add", "README.md"]);
  await execFileAsync("git", [
    "-C",
    worktreePath,
    "commit",
    "-m",
    "run change on m22 branch",
  ]);

  return { baseCommit };
}

async function seedM22Fixture(
  pool: Pool,
  userId: string,
  viewer: UserFixture,
  reader: UserFixture,
): Promise<M22FixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    member: randomUUID(),
    viewerMember: randomUUID(),
    planAttempt: randomUUID(),
    implAttempt: randomUUID(),
    checksAttempt: randomUUID(),
    reviewAttempt: randomUUID(),
    gate: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-m22-workbench`;
  const oversizedFile = "big.txt";

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M22_SLUG]);

  mkdirSync(path.dirname(repoPath), { recursive: true });
  const { baseCommit } = await provisionM22Repo(
    repoPath,
    worktreePath,
    M22_BRANCH,
    oversizedFile,
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M22_SLUG,
      "MAIster E2E M22 Workbench",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-m22@v0.0.1`,
      JSON.stringify(M22_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [ids.task, ids.project, "E2E workbench", "do the thing", ids.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at, execution_policy)
     VALUES ($1, $2, $3, $4, 'Running', $5, 'v0.0.1', now(), '{"preset":"unattended"}')`,
    [ids.run, ids.task, ids.project, ids.flow, M22_CURRENT_NODE],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path, base_branch, base_commit, target_branch)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', $7, 'main')`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      M22_BRANCH,
      worktreePath,
      repoPath,
      baseCommit,
    ],
  );

  await pool.query(
    `INSERT INTO run_sync_attempts
       (id, run_id, workspace_id, attempt, strategy, mode, phase, target_ref)
     VALUES ($1, $2, $3, 1, 'rebase', 'agent', 'verifying', 'main')`,
    [randomUUID(), ids.run, ids.workspace],
  );

  // Ledger: plan Succeeded → implement Running (the current node) → review
  // Pending. The `checks` Succeeded attempt carries a PASSED blocking gate so a
  // gate rollup is present on the graph.
  const attempts: Array<[string, string, string, string]> = [
    [ids.planAttempt, "plan", "ai_coding", "Succeeded"],
    [ids.implAttempt, M22_CURRENT_NODE, "ai_coding", "Running"],
    [ids.checksAttempt, "checks", "check", "Succeeded"],
    [ids.reviewAttempt, "review", "human", "Pending"],
  ];

  for (const [id, nodeId, nodeType, status] of attempts) {
    await pool.query(
      `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
       VALUES ($1, $2, $3, $4, 1, $5, now())`,
      [id, ids.run, nodeId, nodeType, status],
    );
  }
  await pool.query(
    `INSERT INTO gate_results (id, run_id, node_attempt_id, gate_id, kind, mode, status, ended_at)
     VALUES ($1, $2, $3, 'lint', 'command_check', 'blocking', 'passed', now())`,
    [ids.gate, ids.run, ids.checksAttempt],
  );

  // The admin owner (workbench owner / member-gate pass) + a VIEWER member
  // (below readRepoFiles' `member` floor → 403 on the file routes).
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'viewer')`,
    [ids.viewerMember, ids.project, viewer.id],
  );

  // A project-only reader receives attention events for this fixture alone.
  await pool.query(
    "INSERT INTO project_members (id, project_id, user_id, role) VALUES ($1, $2, $3, 'member')",
    [randomUUID(), ids.project, reader.id],
  );

  return {
    reader,
    projectSlug: M22_SLUG,
    repoPath,
    runId: ids.run,
    branch: M22_BRANCH,
    currentNode: M22_CURRENT_NODE,
    succeededNode: "plan",
    oversizedFile,
    viewerEmail: viewer.email,
    viewerPassword: viewer.password,
  };
}

type M43CutoverFixtureRecord = {
  runId: string;
};

async function seedM43CutoverFixture(
  pool: Pool,
  m22: M22FixtureRecord,
): Promise<M43CutoverFixtureRecord> {
  const ids = {
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    session: randomUUID(),
  };
  const project = await pool.query<{ id: string; repo_path: string }>(
    `SELECT id, repo_path FROM projects WHERE slug = $1`,
    [m22.projectSlug],
  );
  const projectRow = project.rows[0];

  if (!projectRow) throw new Error("M43 fixture requires the M22 project");

  await pool.query(
    `INSERT INTO flows
     (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'legacy-cutover', 'e2e', 'v2.9.0', '/tmp/legacy-cutover',
       '{"schemaVersion":1,"name":"Legacy cut-over","nodes":[]}'::jsonb, 1)`,
    [ids.flow, projectRow.id],
  );
  await pool.query(
    `INSERT INTO tasks
       (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2,
       (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2),
       'Legacy run closed by engine 3.0', 'Retained cut-over history', $3,
       'Done', 'Backlog')`,
    [ids.task, projectRow.id, ids.flow],
  );
  await pool.query(
    `INSERT INTO runs
       (id, task_id, project_id, flow_id, status, flow_version, ended_at)
     VALUES ($1, $2, $3, $4, 'Failed', 'v2.9.0', now())`,
    [ids.run, ids.task, projectRow.id, ids.flow],
  );
  await pool.query(
    `INSERT INTO run_sessions
       (id, run_id, session_name, runner_id, runner_resolution_tier,
        capability_agent, runner_snapshot, acp_session_id, resolution_source)
     SELECT $1, $2, session_name, runner_id, runner_resolution_tier,
       capability_agent, runner_snapshot, NULL, resolution_source
     FROM run_sessions
     WHERE run_id = $3
     ORDER BY updated_at DESC
     LIMIT 1`,
    [ids.session, ids.run, m22.runId],
  );
  await pool.query(
    `INSERT INTO workspaces
       (id, run_id, project_id, branch, worktree_path, parent_repo_path,
        base_branch, target_branch)
     VALUES ($1, $2, $3, 'main', $4, $4, 'main', 'main')`,
    [ids.workspace, ids.run, projectRow.id, projectRow.repo_path],
  );
  // The post-M43 database trigger prevents creating a new legacy run. Build the
  // historical row with a graph-shaped cache, then model the old stored cache
  // after it is terminal. No run row is written against a legacy manifest.
  await pool.query(
    `UPDATE flows
     SET manifest = '{"schemaVersion":1,"name":"Legacy cut-over","steps":[]}'::jsonb
     WHERE id = $1`,
    [ids.flow],
  );
  await pool.query(
    `INSERT INTO domain_events
       (kind, project_id, task_id, run_id, actor_type, payload, occurred_at)
     VALUES ('run.failed', $1, $2, $3, 'system',
       jsonb_build_object(
         'runId', $3::text,
         'taskId', $2::text,
         'flowId', $4::text,
         'runKind', 'flow',
         'reason', 'legacy_steps_engine_3_cutover',
         'source', 'upgrade_cutover'
       ), now())`,
    [projectRow.id, ids.task, ids.run, ids.flow],
  );

  return { runId: ids.run };
}

// --- Scratch detail fixture (M35 T3.5) -------------------------------------
// A scratch run on the shared run shell: WaitingForUser (composer enabled), a
// committed branch diff (change size + Diff tab), tracked files (Files tab),
// and a short transcript (conversation center). Reuses provisionM22Repo for the
// real parent repo (README.md + src/app.ts + a committed run-branch change).
const SCRATCH_DETAIL_SLUG = "e2e-scratch-detail";
const SCRATCH_DETAIL_BRANCH = "maister/e2e-scratch-detail";

type ScratchDetailFixtureRecord = {
  projectSlug: string;
  repoPath: string;
  scratchRunId: string;
  branch: string;
};

async function seedScratchDetailFixture(
  pool: Pool,
  userId: string,
): Promise<ScratchDetailFixtureRecord> {
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    member: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-scratch-detail`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [
    SCRATCH_DETAIL_SLUG,
  ]);

  mkdirSync(path.dirname(repoPath), { recursive: true });
  const { baseCommit } = await provisionM22Repo(
    repoPath,
    worktreePath,
    SCRATCH_DETAIL_BRANCH,
    "big.txt",
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      SCRATCH_DETAIL_SLUG,
      "MAIster E2E Scratch Detail",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );
  await pool.query(
    `INSERT INTO capability_records
       (id, project_id, capability_ref_id, kind, label, source, agents, material)
     VALUES ($1, $2, 'aif-plan', 'skill', 'AIF Plan', 'flow-package',
       '["claude","codex"]'::jsonb,
       '{"description":"Plan a feature","argHint":"<feature>"}'::jsonb)`,
    [randomUUID(), ids.project],
  );
  // run.status mirrors runStatusForDialogStatus("WaitingForUser") = "Running".
  // Pure scratch runs carry no task or flow (flow_id null).
  await pool.query(
    `INSERT INTO runs (id, run_kind, project_id, status, flow_version, created_by_user_id, started_at)
     VALUES ($1, 'scratch', $2, 'Running', 'scratch', $3, now())`,
    [ids.run, ids.project, userId],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path, base_branch, base_commit, target_branch)
     VALUES ($1, $2, $3, $4, $5, $6, 'main', $7, 'main')`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      SCRATCH_DETAIL_BRANCH,
      worktreePath,
      repoPath,
      baseCommit,
    ],
  );
  await pool.query(
    `INSERT INTO scratch_runs
       (run_id, project_id, name, initial_prompt, work_mode, reasoning_effort,
        plan_mode, base_branch, base_commit, target_branch, dialog_status,
        created_by_user_id, visibility)
     VALUES ($1, $2, 'Scratch detail fixture', 'Edit the README.', 'auto', 'high',
        'off', 'main', $3, 'main', 'WaitingForUser', $4, 'project')`,
    [ids.run, ids.project, baseCommit, userId],
  );
  const messages: Array<[number, "user" | "assistant", string]> = [
    [1, "user", "Please tweak the README."],
    [2, "assistant", "Done — updated README.md. Anything else?"],
  ];

  for (const [sequence, role, content] of messages) {
    await pool.query(
      `INSERT INTO run_messages (id, run_id, sequence, role, content)
       VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), ids.run, sequence, role, content],
    );
  }

  return {
    projectSlug: SCRATCH_DETAIL_SLUG,
    repoPath,
    scratchRunId: ids.run,
    branch: SCRATCH_DETAIL_BRANCH,
  };
}

type M23FixtureRecord = {
  projectId: string;
  projectSlug: string;
  flowId: string;
  nodeId: string;
  scratchRunId: string;
  noCacheProjectSlug: string;
  // ADR-178: one run per settled outcome bucket, and a project-less scratch
  // run for the admin-only Platform row. No queued run: `Pending` is transient —
  // the real scheduler promotes a Pending flow run the moment a slot frees (the
  // cap is 64 here), and a task-less one fails its dispatch ("task not found")
  // and strands as Running.
  deliveredRunId: string;
  prOpenRunId: string;
  resultOnlyRunId: string;
  failedRunId: string;
  abandonedRunId: string;
  crashedRunId: string;
  platformScratchRunId: string;
  thirdTaskId: string;
};

// --- M23 fixture: read-only Observatory metrics ----------------------------
// ONE project with two flow runs carrying repeated check retries, failed
// blocking gates, rework HITL rows, and log artifacts. No supervisor or
// worktree is needed: Observatory reads only existing DB evidence.

const M23_SLUG = "e2e-m23";
const M23_NO_CACHE_SLUG = "e2e-m23-no-cache";
const M23_NODE_ID = "checks";
const M23_GATE_ID = "unit";

// M29 harness layer: `lint` never fails (10 passed executions >= the default
// MAISTER_HARNESS_NEVER_FIRED_MIN) -> never-fired badge; `implement` declares
// a skill guide with zero gates -> guides-without-sensors coverage flag.
const M23_SILENT_GATE_ID = "lint";

const M23_MANIFEST = {
  schemaVersion: 1,
  name: "AIF Observatory (e2e)",
  compat: { engine_min: "1.2.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      settings: { skills: ["m23-fixture-guide"] },
      action: { prompt: "implement {{ task.prompt }}" },
      transitions: { success: M23_NODE_ID },
    },
    {
      id: M23_NODE_ID,
      type: "check",
      action: { command: "pnpm test" },
      pre_finish: {
        gates: [
          { id: M23_GATE_ID, kind: "command_check", mode: "blocking" },
          { id: M23_SILENT_GATE_ID, kind: "command_check", mode: "blocking" },
        ],
      },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      transitions: { approve: "done", rework: "implement" },
    },
  ],
};

async function seedM23Fixture(
  pool: Pool,
  userId: string,
): Promise<M23FixtureRecord> {
  const ids = {
    project: randomUUID(),
    noCacheProject: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    revision: randomUUID(),
    firstTask: randomUUID(),
    secondTask: randomUUID(),
    firstRun: randomUUID(),
    secondRun: randomUUID(),
    scratchRun: randomUUID(),
    member: randomUUID(),
    noCacheMember: randomUUID(),
    firstCheck1: randomUUID(),
    firstCheck2: randomUUID(),
    firstReview: randomUUID(),
    secondCheck1: randomUUID(),
    secondCheck2: randomUUID(),
    secondReview: randomUUID(),
    firstGate: randomUUID(),
    secondGate: randomUUID(),
    firstGatePassed: randomUUID(),
    secondGatePassed: randomUUID(),
    firstHitl: randomUUID(),
    secondHitl: randomUUID(),
    firstArtifact: randomUUID(),
    secondArtifact: randomUUID(),
    thirdTask: randomUUID(),
    deliveredRun: randomUUID(),
    prOpenRun: randomUUID(),
    resultOnlyRun: randomUUID(),
    failedRun: randomUUID(),
    abandonedRun: randomUUID(),
    crashedRun: randomUUID(),
    platformScratchRun: randomUUID(),
    deliveredWorkspace: randomUUID(),
    prOpenWorkspace: randomUUID(),
    abandonedWorkspace: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M23_SLUG]);
  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M23_NO_CACHE_SLUG]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M23_SLUG,
      "MAIster E2E M23 Observatory",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, 'MAIster E2E M23 no cache', $3, $4,
       'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.noCacheProject,
      M23_NO_CACHE_SLUG,
      `${RUNTIME_ROOT}/no-cache-${ids.noCacheProject}`,
      `${RUNTIME_ROOT}/no-cache-${ids.noCacheProject}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO runs
       (id, project_id, run_kind, status, flow_version, launch_mode,
        started_at, ended_at, promoted_head_sha, diff_stat)
     VALUES
       ($1, $2, 'scratch', 'Done', 'scratch', 'manual',
        now() - interval '2 hours', now() - interval '1 hour', $3,
        $4::jsonb)`,
    [
      ids.scratchRun,
      ids.project,
      "e2e-scratch-delivery",
      JSON.stringify({ files: 1, additions: 2, deletions: 0 }),
    ],
  );
  await pool.query(
    `INSERT INTO repo_delivery_rollups
       (id, project_id, branch, bucket_start, bucket_end,
        commits, merge_pr_units, additions, deletions, delivery_refs,
        provider_complete, fetched_at, head_sha)
     VALUES
       ($1, $2, 'main', date_trunc('day', now()),
        date_trunc('day', now()) + interval '1 day',
        3, 3, 10, 0, $3::jsonb, true, now(), 'e2e-observatory-head')`,
    [
      randomUUID(),
      ids.project,
      JSON.stringify([
        {
          sha: "e2e-scratch-delivery",
          parentCount: 2,
          runIds: [ids.scratchRun],
        },
      ]),
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-observatory@v0.0.1`,
      JSON.stringify(M23_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision,
        manifest_digest, manifest, schema_version, installed_path)
     VALUES ($1, 'aif', $2, 'v0.0.1', $3, $4, $5, 1, $6)`,
    [
      ids.revision,
      "github.com/maister/maister-flow-aif",
      `rev-${ids.revision}`,
      `digest-${ids.revision}`,
      JSON.stringify(M23_MANIFEST),
      `${RUNTIME_ROOT}/flows/aif-observatory@v0.0.1`,
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES
       ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), 'E2E observatory first', 'observe first', $3, 'InFlight', 'InFlight'),
       ($4, $2, (SELECT COALESCE(MAX(number), 0) + 2 FROM tasks WHERE project_id = $2), 'E2E observatory second', 'observe second', $3, 'InFlight', 'InFlight')`,
    [ids.firstTask, ids.project, ids.flow, ids.secondTask],
  );
  await pool.query(
    `INSERT INTO runs
       (id, task_id, project_id, flow_id, flow_revision_id,
        status, current_step_id, flow_version, started_at, ended_at)
     VALUES
       ($1, $2, $3, $4, $8, 'Review', 'review', 'v0.0.1',
        now() - interval '3 hours', now() - interval '2 hours'),
       ($5, $6, $3, $4, $8, 'Running', $7, 'v0.0.1',
        now() - interval '90 minutes', null)`,
    [
      ids.firstRun,
      ids.firstTask,
      ids.project,
      ids.flow,
      ids.secondRun,
      ids.secondTask,
      M23_NODE_ID,
      ids.revision,
    ],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.firstRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.secondRun,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO node_attempts
       (id, run_id, node_id, node_type, attempt, status, error_code, exit_code, started_at, ended_at)
     VALUES
       ($1, $2, $3, 'check', 1, 'Failed', 'TEST_FAIL', 1, now() - interval '170 minutes', now() - interval '168 minutes'),
       ($4, $2, $3, 'check', 2, 'Succeeded', 'TEST_FAIL', null, now() - interval '166 minutes', now() - interval '164 minutes'),
       ($5, $2, 'review', 'human', 1, 'Reworked', null, null, now() - interval '150 minutes', now() - interval '145 minutes'),
       ($6, $7, $3, 'check', 1, 'Failed', 'TEST_FAIL', 1, now() - interval '80 minutes', now() - interval '78 minutes'),
       ($8, $7, $3, 'check', 2, 'Succeeded', 'TEST_FAIL', null, now() - interval '76 minutes', null),
       ($9, $7, 'review', 'human', 1, 'Reworked', null, null, now() - interval '70 minutes', now() - interval '68 minutes')`,
    [
      ids.firstCheck1,
      ids.firstRun,
      M23_NODE_ID,
      ids.firstCheck2,
      ids.firstReview,
      ids.secondCheck1,
      ids.secondRun,
      ids.secondCheck2,
      ids.secondReview,
    ],
  );
  await pool.query(
    `INSERT INTO gate_results
       (id, run_id, node_attempt_id, gate_id, kind, mode, status, verdict)
     VALUES
       ($1, $2, $3, $4, 'command_check', 'blocking', 'failed', $5::jsonb),
       ($6, $7, $8, $4, 'command_check', 'blocking', 'failed', $9::jsonb),
       ($10, $2, $11, $4, 'command_check', 'blocking', 'passed', null),
       ($12, $7, $13, $4, 'command_check', 'blocking', 'passed', null)`,
    [
      ids.firstGate,
      ids.firstRun,
      ids.firstCheck1,
      M23_GATE_ID,
      JSON.stringify({ verdict: "fail", reasons: ["ACCESS_TOKEN=abc failed"] }),
      ids.secondGate,
      ids.secondRun,
      ids.secondCheck1,
      JSON.stringify({ verdict: "fail", recommendedAction: "rerun tests" }),
      ids.firstGatePassed,
      ids.firstCheck2,
      ids.secondGatePassed,
      ids.secondCheck2,
    ],
  );
  // 10 passing executions of the declared-silent gate -> never-fired flag at
  // the default MAISTER_HARNESS_NEVER_FIRED_MIN=10 threshold.
  for (let index = 0; index < 10; index += 1) {
    await pool.query(
      `INSERT INTO gate_results
         (id, run_id, node_attempt_id, gate_id, kind, mode, status, verdict)
       VALUES ($1, $2, $3, $4, 'command_check', 'blocking', 'passed', null)`,
      [
        randomUUID(),
        index % 2 === 0 ? ids.firstRun : ids.secondRun,
        index % 2 === 0 ? ids.firstCheck2 : ids.secondCheck2,
        M23_SILENT_GATE_ID,
      ],
    );
  }
  await pool.query(
    `INSERT INTO hitl_requests
       (id, run_id, step_id, kind, prompt, decision, rework_target,
        workspace_policy, created_at, responded_at)
     VALUES
       ($1, $2, 'review', 'human', 'Review', 'rework', 'implement', 'keep',
        now() - interval '150 minutes', now() - interval '145 minutes'),
       ($3, $4, 'review', 'human', 'Review', 'rework', 'implement', 'keep',
        now() - interval '70 minutes', now() - interval '68 minutes')`,
    [ids.firstHitl, ids.firstRun, ids.secondHitl, ids.secondRun],
  );
  await pool.query(
    `INSERT INTO artifact_instances
       (id, run_id, node_attempt_id, node_id, attempt, artifact_def_id, kind,
        producer, locator, validity)
     VALUES
       ($1, $2, $3, $4, 2, null, 'log', 'runner', $5::jsonb, 'current'),
       ($6, $7, $8, $4, 2, null, 'log', 'runner', $9::jsonb, 'current')`,
    [
      ids.firstArtifact,
      ids.firstRun,
      ids.firstCheck2,
      M23_NODE_ID,
      JSON.stringify({ kind: "inline", text: "checks recovered" }),
      ids.secondArtifact,
      ids.secondRun,
      ids.secondCheck2,
      JSON.stringify({ kind: "inline", text: "checks recovered again" }),
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.noCacheMember, ids.noCacheProject, userId],
  );

  // ADR-178: one run per outcome bucket the overview table shows, a THIRD task
  // launched inside the window (so `tasksStarted` is not equal to
  // `tasksInWork`), and a project-less scratch run for the Platform row.
  await pool.query(
    // `stage` is left at its default: the overview's task columns derive from
    // runs (D2) and never read it, so inventing a value the enum does not
    // carry would only be noise.
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2),
       'E2E observatory third', 'observe third', $3, 'Done')`,
    [ids.thirdTask, ids.project, ids.flow],
  );
  await pool.query(
    `INSERT INTO runs
       (id, task_id, project_id, flow_id, run_kind, status, flow_version,
        started_at, ended_at)
     VALUES
       ($1, $9, $2, $3, 'flow', 'Done', 'v0.0.1',
        now() - interval '20 hours', now() - interval '19 hours'),
       ($4, null, $2, $3, 'flow', 'Done', 'v0.0.1',
        now() - interval '18 hours', now() - interval '17 hours'),
       ($5, null, $2, $3, 'flow', 'Done', 'v0.0.1',
        now() - interval '16 hours', now() - interval '15 hours'),
       ($6, null, $2, $3, 'flow', 'Failed', 'v0.0.1',
        now() - interval '14 hours', now() - interval '13 hours'),
       ($7, null, $2, $3, 'flow', 'Review', 'v0.0.1',
        now() - interval '12 hours', now() - interval '11 hours'),
       ($8, null, $2, $3, 'flow', 'Crashed', 'v0.0.1',
        now() - interval '10 hours', now() - interval '9 hours')`,
    [
      ids.deliveredRun,
      ids.project,
      ids.flow,
      ids.prOpenRun,
      ids.resultOnlyRun,
      ids.failedRun,
      ids.abandonedRun,
      ids.crashedRun,
      ids.thirdTask,
    ],
  );
  await pool.query(
    `INSERT INTO workspaces
       (id, run_id, project_id, branch, worktree_path, parent_repo_path,
        promotion_state, promotion_mode, pr_state, removed_at, removal_kind)
     VALUES
       ($1, $2, $3, 'maister/e2e-delivered', $4, $5, 'done', 'local_merge', null, null, null),
       ($6, $7, $3, 'maister/e2e-pr-open', $8, $5, 'done', 'pull_request', 'open', null, null),
       ($9, $10, $3, 'maister/e2e-abandoned', $11, $5, 'none', null, null, now(), 'drop')`,
    [
      ids.deliveredWorkspace,
      ids.deliveredRun,
      ids.project,
      `${repoPath}-wt-delivered`,
      repoPath,
      ids.prOpenWorkspace,
      ids.prOpenRun,
      `${repoPath}-wt-pr-open`,
      ids.abandonedWorkspace,
      ids.abandonedRun,
      `${repoPath}-wt-abandoned`,
    ],
  );
  // ADR-097: the Studio assistant scratch run carries no project. Visible on
  // the Platform row for a global admin only.
  await pool.query(
    `INSERT INTO runs
       (id, project_id, run_kind, status, flow_version, started_at, ended_at)
     VALUES ($1, null, 'scratch', 'Done', 'scratch',
       now() - interval '6 hours', now() - interval '5 hours')`,
    [ids.platformScratchRun],
  );

  return {
    projectId: ids.project,
    projectSlug: M23_SLUG,
    flowId: ids.flow,
    nodeId: M23_NODE_ID,
    scratchRunId: ids.scratchRun,
    noCacheProjectSlug: M23_NO_CACHE_SLUG,
    deliveredRunId: ids.deliveredRun,
    prOpenRunId: ids.prOpenRun,
    resultOnlyRunId: ids.resultOnlyRun,
    failedRunId: ids.failedRun,
    abandonedRunId: ids.abandonedRun,
    crashedRunId: ids.crashedRun,
    platformScratchRunId: ids.platformScratchRun,
    thirdTaskId: ids.thirdTask,
  };
}

// --- M27 fixture: authored flow capability for the flow-graph editor ---------
// ONE project with a DRAFT authored `flow` capability whose manifest compiles
// (plan ai_coding -> review human), so the editor page renders the canvas +
// diff tabs. The e2e adds a node via the toolbar, saves through the existing
// updateAuthoredFlowAction form, and asserts persistence + the invalid-edit
// hard-gate refusal.
const M27_EDITOR_SLUG = "e2e-m27-editor";

const M27_EDITOR_MANIFEST = {
  schemaVersion: 1,
  name: "M27 Editor Flow",
  compat: { engine_min: "1.3.0" },
  nodes: [
    {
      id: "plan",
      type: "ai_coding",
      action: { prompt: "Plan the work" },
      transitions: { done: "review" },
    },
    { id: "review", type: "human", transitions: { approve: "done" } },
  ],
};

const M27_FLOW_YAML = `schemaVersion: 1
name: M27 Editor Flow
compat:
  engine_min: "1.3.0"
nodes:
  - id: plan
    type: ai_coding
    action:
      prompt: Plan the work
    transitions:
      done: review
  - id: review
    type: human
    transitions:
      approve: done
`;

async function seedM27FlowEditorFixture(
  pool: Pool,
  adminId: string,
): Promise<{ projectId: string; projectSlug: string; capId: string }> {
  const ids = {
    project: randomUUID(),
    member: randomUUID(),
    cap: randomUUID(),
    revision: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M27_EDITOR_SLUG]);
  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      M27_EDITOR_SLUG,
      "M27 Flow Editor (e2e)",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, adminId],
  );

  const body = {
    flowYaml: M27_FLOW_YAML,
    manifest: M27_EDITOR_MANIFEST,
    packageMetadata: { slug: M27_EDITOR_SLUG, name: "M27 Editor Flow" },
    files: [],
    validation: {
      status: "valid",
      issueCount: 0,
      issues: [],
      manifestDigest: null,
      contentHash: null,
    },
  };

  await pool.query(
    `INSERT INTO authored_capabilities
       (id, project_id, kind, slug, title, lifecycle, draft_version,
        current_draft_revision_id)
     VALUES ($1, $2, 'flow', $3, $4, 'DRAFT', 1, $5)`,
    [ids.cap, ids.project, M27_EDITOR_SLUG, "M27 Editor Flow", ids.revision],
  );
  await pool.query(
    `INSERT INTO authored_capability_revisions
       (id, capability_id, project_id, kind, revision_number, lifecycle,
        draft_version, title, body, manifest, schema_version, content_hash)
     VALUES ($1, $2, $3, 'flow', 1, 'DRAFT', 1, $4, $5::jsonb, $6::jsonb, 1, $7)`,
    [
      ids.revision,
      ids.cap,
      ids.project,
      "M27 Editor Flow",
      JSON.stringify(body),
      JSON.stringify(M27_EDITOR_MANIFEST),
      "m27-e2e-seed",
    ],
  );

  return {
    projectId: ids.project,
    projectSlug: M27_EDITOR_SLUG,
    capId: ids.cap,
  };
}

// --- flows-authoring fixture: a DRAFT authored Flow capability to open in the
// CodeMirror editor (ADR-066 Phase 3). No real repo/worktree — the editor reads
// `body.flowYaml` straight from the revision row. The page resolves `capId`
// against `authored_capabilities.id`, scoped to the project.

const FLOWS_AUTHORING_SLUG = "e2e-flows-authoring";
const FLOWS_AUTHORING_CAP_SLUG = "e2e-authoring-flow";

const FLOWS_AUTHORING_FLOW_YAML = `schemaVersion: 1
name: E2E Authoring Flow
steps:
  - id: plan
    type: agent
    mode: new-session
    prompt: "/aif-plan {{ task.prompt }}"
`;

type FlowsAuthoringFixtureRecord = {
  projectSlug: string;
  capId: string;
  capSlug: string;
};

async function seedFlowsAuthoringFixture(
  pool: Pool,
  userId: string,
): Promise<FlowsAuthoringFixtureRecord> {
  const ids = {
    project: randomUUID(),
    member: randomUUID(),
    cap: randomUUID(),
    revision: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const body = {
    flowYaml: FLOWS_AUTHORING_FLOW_YAML,
    manifest: null,
    packageMetadata: {
      slug: FLOWS_AUTHORING_CAP_SLUG,
      name: "E2E Authoring Flow",
      versionLabel: "none",
    },
    files: [],
    // This fixture's body is a legacy `steps:` manifest, which the validator
    // REFUSES since the engine-3.0.0 graph-only cut-over — so "valid" with
    // zero issues was a state no production writer can produce. The flows page
    // derives `readinessReady` straight from `validation.status === "valid"`,
    // so the stale payload left Publish ENABLED on a flow that cannot compile,
    // and `flows-authoring.spec.ts`'s "blocks publish" assertion had nothing
    // to hold. Seed what the validator actually returns for this body.
    validation: {
      status: "invalid",
      issueCount: 1,
      issues: [{ path: "", message: LEGACY_STEPS_REFUSAL_MESSAGE }],
      manifestDigest: null,
      contentHash: null,
    },
  };

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [
    FLOWS_AUTHORING_SLUG,
  ]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      ids.project,
      FLOWS_AUTHORING_SLUG,
      "MAIster E2E Flows Authoring",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );
  await pool.query(
    `INSERT INTO authored_capabilities
       (id, project_id, kind, slug, title, lifecycle, draft_version,
        current_draft_revision_id)
     VALUES ($1, $2, 'flow', $3, $4, 'DRAFT', 1, $5)`,
    [
      ids.cap,
      ids.project,
      FLOWS_AUTHORING_CAP_SLUG,
      "E2E Authoring Flow",
      ids.revision,
    ],
  );
  await pool.query(
    `INSERT INTO authored_capability_revisions
       (id, capability_id, project_id, kind, revision_number, lifecycle,
        draft_version, title, body, manifest, schema_version, content_hash)
     VALUES ($1, $2, $3, 'flow', 1, 'DRAFT', 1, $4, $5::jsonb, NULL, 1, $6)`,
    [
      ids.revision,
      ids.cap,
      ids.project,
      "E2E Authoring Flow",
      JSON.stringify(body),
      "e2e0000000000000000000000000000000000000000000000000000000000000",
    ],
  );

  return {
    projectSlug: FLOWS_AUTHORING_SLUG,
    capId: ids.cap,
    capSlug: FLOWS_AUTHORING_CAP_SLUG,
  };
}

// --- Flow Studio Phase 2 (T5.1): artifact-editing DRAFT fixture --------------
// A DEDICATED authored `flow` DRAFT the artifact-editing spec opens DIRECTLY
// (page.goto /flows/<slug>/<capId>, like flows-authoring) — NOT a fork of the
// shared installed package. Decoupling kills the slug-probe race that flaked
// when flow-studio-artifacts and flow-package-viewer both forked aif-flow-viewer
// under fullyParallel (both probed the same free `aif-flow-viewer-fork` slug →
// one lost the (project_id,kind,slug) unique → CONFLICT 409).
//
// The body MIRRORS what `readAuthoredFlowPackageDirectory` produces for the
// viewer bundle (same flow.yaml + same SKILL.md / review.json / rule / script /
// setup / readme files), so the editor surface is byte-identical to a fork:
// the SKILL.md frontmatter form (journey 1), the review.json form-schema builder
// (journey 2), and — because the revision `manifest` column carries the 2-node
// graph with `compat.engine_min` — the Graph tab (journeys 3 + 4).
const FLOW_STUDIO_ARTIFACTS_SLUG = "e2e-flow-studio-artifacts";
const FLOW_STUDIO_ARTIFACTS_CAP_SLUG = "flow-package-viewer-demo";

// The body files: the viewer bundle (minus flow.yaml), classified by path and
// sorted by path — exactly the shape readAuthoredFlowPackageDirectory emits.
const FLOW_STUDIO_ARTIFACTS_FILES = Object.entries(FLOW_VIEWER_BUNDLE_FILES)
  .map(([rel, content]) => ({
    kind: classifyBundlePath(rel),
    path: rel,
    content,
  }))
  .sort((a, b) => a.path.localeCompare(b.path));

type FlowStudioArtifactsFixtureRecord = {
  projectSlug: string;
  capId: string;
  implementNode: string;
  reviewNode: string;
};

async function seedFlowStudioArtifactsFixture(
  pool: Pool,
  userId: string,
  projectSlug: string,
  taskKey: string,
): Promise<FlowStudioArtifactsFixtureRecord> {
  const ids = {
    project: randomUUID(),
    member: randomUUID(),
    cap: randomUUID(),
    revision: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const body = {
    flowYaml: FLOW_VIEWER_FLOW_YAML,
    manifest: FLOW_VIEWER_MANIFEST,
    packageMetadata: {
      slug: FLOW_STUDIO_ARTIFACTS_CAP_SLUG,
      name: "flow-package-viewer-demo",
      versionLabel: "none",
    },
    files: FLOW_STUDIO_ARTIFACTS_FILES,
    validation: {
      status: "valid",
      issueCount: 0,
      issues: [],
      manifestDigest: null,
      contentHash: null,
    },
  };

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [projectSlug]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, $6)`,
    [
      ids.project,
      projectSlug,
      "MAIster E2E Flow Studio Artifacts",
      repoPath,
      `${repoPath}/maister.yaml`,
      taskKey,
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );
  await pool.query(
    `INSERT INTO authored_capabilities
       (id, project_id, kind, slug, title, lifecycle, draft_version,
        current_draft_revision_id)
     VALUES ($1, $2, 'flow', $3, $4, 'DRAFT', 1, $5)`,
    [
      ids.cap,
      ids.project,
      FLOW_STUDIO_ARTIFACTS_CAP_SLUG,
      "flow-package-viewer-demo",
      ids.revision,
    ],
  );
  // The revision `manifest` column carries the 2-node graph (NOT null) so the
  // editor's buildAuthoredFlowGraph compiles → the Graph tab is available.
  await pool.query(
    `INSERT INTO authored_capability_revisions
       (id, capability_id, project_id, kind, revision_number, lifecycle,
        draft_version, title, body, manifest, schema_version, content_hash)
     VALUES ($1, $2, $3, 'flow', 1, 'DRAFT', 1, $4, $5::jsonb, $6::jsonb, 1, $7)`,
    [
      ids.revision,
      ids.cap,
      ids.project,
      "flow-package-viewer-demo",
      JSON.stringify(body),
      JSON.stringify(FLOW_VIEWER_MANIFEST),
      "e2e1111111111111111111111111111111111111111111111111111111111111",
    ],
  );

  return {
    projectSlug,
    capId: ids.cap,
    implementNode: FLOW_VIEWER_IMPLEMENT_NODE,
    reviewNode: FLOW_VIEWER_REVIEW_NODE,
  };
}

// --- Flow Studio Phase 2 (T2.5): installed-package viewer + fork fixture -----
// Writes a REAL immutable bundle to disk, then plants the `flows` + enabled
// `flow_revisions` rows pointing at it. The bundle dir is rebuilt from scratch
// each run (rm + recreate) so re-seeds are clean. `flows.source` ==
// `flow_revisions.source` (the `getFlowPackageDetail` join keys on both), and
// `package_status='Installed'` keeps the revision out of the `Removed` filter.
async function seedInstalledPackageFixture(
  pool: Pool,
  userId: string,
): Promise<FlowViewerFixtureRecord> {
  const ids = {
    project: randomUUID(),
    member: randomUUID(),
    flow: randomUUID(),
    revision: randomUUID(),
  };
  const repoPath = `${RUNTIME_ROOT}/${ids.project}`;
  const source = "github.com/maister/maister-flow-aif-viewer";
  const installedPath = `${RUNTIME_ROOT}/flows/${FLOW_VIEWER_REF}@${FLOW_VIEWER_VERSION}`;

  // Rebuild the on-disk bundle from scratch (idempotent across re-runs).
  rmSync(installedPath, { recursive: true, force: true });
  mkdirSync(installedPath, { recursive: true });
  writeFileSync(
    path.join(installedPath, "flow.yaml"),
    FLOW_VIEWER_FLOW_YAML,
    "utf8",
  );
  for (const [rel, content] of Object.entries(FLOW_VIEWER_BUNDLE_FILES)) {
    const abs = path.join(installedPath, rel);

    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [FLOW_VIEWER_SLUG]);
  // Scope by source too — flow_ref_id is NOT globally unique across projects, so
  // an unscoped delete could wipe an unrelated flow's revisions (Reviewer pass).
  await pool.query(
    `DELETE FROM flow_revisions WHERE flow_ref_id = $1 AND source = $2`,
    [FLOW_VIEWER_REF, source],
  );

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, 'main', $5, $6)`,
    [
      ids.project,
      FLOW_VIEWER_SLUG,
      "MAIster E2E Flow Viewer",
      repoPath,
      `${repoPath}/maister.yaml`,
      "E2EFVW",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );
  // The enabled revision: Installed + supported schema + on-disk bundle. The
  // viewer compiles `manifest` for the static graph and reads `installed_path`
  // for the raw flow.yaml + file list. `exec_trust='untrusted'` drives the
  // script-editor trust banner (display-only).
  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision, manifest_digest,
        manifest, schema_version, engine_min, installed_path, setup_status,
        package_status, exec_trust)
     VALUES ($1, $2, $3, $4, 'rev-flow-viewer',
        'f10wv1ewe40000000000000000000000000000000', $5, 1, '1.1.0', $6, 'done',
        'Installed', 'untrusted')`,
    [
      ids.revision,
      FLOW_VIEWER_REF,
      source,
      FLOW_VIEWER_VERSION,
      JSON.stringify(FLOW_VIEWER_MANIFEST),
      installedPath,
    ],
  );
  // The project flow row: Enabled + trusted, pointing at the revision. This
  // still drives the VIEWER page itself (the static graph, the raw flow.yaml,
  // the file list).
  await pool.query(
    `INSERT INTO flows
       (id, project_id, flow_ref_id, source, version, revision, installed_path,
        manifest, schema_version, enabled_revision_id, enablement_state, trust_status)
     VALUES ($1, $2, $3, $4, $5, 'rev-flow-viewer', $6, $7, 1, $8, 'Enabled', 'trusted')`,
    [
      ids.flow,
      ids.project,
      FLOW_VIEWER_REF,
      source,
      FLOW_VIEWER_VERSION,
      installedPath,
      JSON.stringify(FLOW_VIEWER_MANIFEST),
      ids.revision,
    ],
  );
  // ...but the packages TAB no longer reads flow rows. It lists
  // `project_package_attachments` → `package_installs`, and the per-package
  // block builds its flow cards from the on-disk BOM, which enumerates
  // `manifest.spec.flows`. That card is the only remaining inbound link to the
  // project package viewer, so without this pair the tab renders "No packages
  // attached" and the whole board → viewer nav path is unreachable — which is
  // exactly how `flow-package-viewer.spec.ts` failed.
  //
  // `flow.path` resolves against `installed_path`; the bundle above writes
  // `flow.yaml` at the package root. The BOM's flow card is labelled
  // `metadata.title ?? flow.id`, and this manifest carries no `metadata`, so
  // the link reads `aif-flow-viewer` — the ref the spec clicks by.
  const installId = randomUUID();

  await pool.query(
    `DELETE FROM project_package_attachments WHERE package_name = $1`,
    [FLOW_VIEWER_REF],
  );
  await pool.query(`DELETE FROM package_installs WHERE name = $1`, [
    FLOW_VIEWER_REF,
  ]);
  await pool.query(
    `INSERT INTO package_installs
       (id, source_url, name, version_label, resolved_revision, manifest,
        manifest_digest, installed_path, package_status, trust_status)
     VALUES ($1, $2, $3, $4, 'rev-flow-viewer', $5,
        'f10wv1ewe40000000000000000000000000000000', $6, 'Installed', 'trusted')`,
    [
      installId,
      source,
      FLOW_VIEWER_REF,
      FLOW_VIEWER_VERSION,
      JSON.stringify({
        spec: { flows: [{ id: FLOW_VIEWER_REF, path: "flow.yaml" }] },
      }),
      installedPath,
    ],
  );
  await pool.query(
    `INSERT INTO project_package_attachments
       (id, project_id, package_install_id, package_name)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), ids.project, installId, FLOW_VIEWER_REF],
  );

  return {
    projectSlug: FLOW_VIEWER_SLUG,
    flowRefId: FLOW_VIEWER_REF,
    revisionId: ids.revision,
    implementNode: FLOW_VIEWER_IMPLEMENT_NODE,
    reviewNode: FLOW_VIEWER_REVIEW_NODE,
    sampleFilePath: "skills/demo/SKILL.md",
  };
}

type PlatformAgentsFixture = ProjectFixture & {
  scheduled: { projectId: string; projectSlug: string };
  helperAgentId: string;
  auditorAgentId: string;
  manualTaskId: string;
  manualTaskNumber: number;
  boundTaskId: string;
  boundTaskNumber: number;
  agentBodyMarker: string;
  agentsRoot: string;
  // The repo_read quarantine scenario gets its OWN project: the spec dirties
  // this repo mid-run, which would flake the clean-parent-repo precondition
  // of the flow-binding launch if they shared one.
  quarantine: {
    projectId: string;
    projectSlug: string;
    repoPath: string;
    taskId: string;
    taskNumber: number;
  };
};

function writeAgentDefinition(args: {
  agentsRoot: string;
  id: string;
  workspace: "none" | "repo_read" | "worktree";
  triggers: string[];
  body: string;
}): string {
  // ADR-106: ids are package-qualified `<pkg>:<stem>` and the definition file
  // is `maister-agents/<stem>.md` at the package ROOT — the one layout
  // `registry.ts` (listAgentFileStems) and `effective.ts` scan off
  // `package_installs.installed_path`. The pre-ADR-106 `agents/<stem>.md` here
  // made every boot `resyncAgents()` fail to re-register these fixtures and
  // flip them to `enabled = false`.
  const stem = args.id.split(":").pop() ?? args.id;
  const dir = path.join(args.agentsRoot, "maister-agents");

  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${stem}.md`);

  writeFileSync(
    file,
    `---
name: ${stem}
description: e2e fixture agent
workspace: ${args.workspace}
mode: session
triggers:
${args.triggers.map((t) => `  - ${t}`).join("\n")}
risk_tier: read_only
---
${args.body}
`,
    "utf8",
  );

  return file;
}

async function seedPlatformAgentsFixture(
  pool: Pool,
  adminId: string,
): Promise<PlatformAgentsFixture> {
  const base = await seedLaunchableProjectFixture(pool, {
    slug: AGENTS_SLUG,
    projectName: "E2E Agents",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", AGENTS_SLUG),
    task: {
      title: "Manual agent launch target",
      prompt: `Target task for the standalone agent run. ${E2E_HOLD_TURN_MARKER}`,
      status: "Backlog",
      stage: "Backlog",
    },
  });
  const manualTaskId = base.taskId!;
  const manualTaskNumber = Number(
    (await pool.query(`SELECT number FROM tasks WHERE id = $1`, [manualTaskId]))
      .rows[0].number,
  );

  // The package ROOT of the fixture install: it holds the
  // maister-agents/<stem>.md definitions `agents.source_path` points at, and
  // is the `installed_path` both the boot resync and the launch-time
  // definition resolver scan (ADR-106).
  const agentsRoot = path.join(RUNTIME_ROOT, "agents");
  const helperPath = writeAgentDefinition({
    agentsRoot,
    id: E2E_HELPER_AGENT,
    workspace: "none",
    triggers: ["manual", "flow", "cron"],
    body: `${AGENT_BODY_MARKER}\nYou are the e2e helper agent. Reply tersely.`,
  });
  const auditorPath = writeAgentDefinition({
    agentsRoot,
    id: E2E_AUDITOR_AGENT,
    workspace: "repo_read",
    triggers: ["manual"],
    body: "You audit the repository without writing anything.",
  });

  await pool.query(`DELETE FROM agents WHERE id = ANY($1::text[])`, [
    [E2E_HELPER_AGENT, E2E_AUDITOR_AGENT],
  ]);
  await pool.query(
    `INSERT INTO agents
       (id, package_name, version_label, origin, name, description, workspace,
        mode, triggers, risk_tier, source_path)
     VALUES
       ($1, 'e2e-agents-pkg', 'v1.0.0', 'git', $1, 'e2e fixture agent', 'none',
        'session', '["manual","flow","cron"]'::jsonb, 'read_only', $2),
       ($3, 'e2e-agents-pkg', 'v1.0.0', 'git', $3, 'e2e fixture agent',
        'repo_read', 'session', '["manual"]'::jsonb, 'read_only', $4)`,
    [E2E_HELPER_AGENT, helperPath, E2E_AUDITOR_AGENT, auditorPath],
  );
  // RD4: launches resolve the EFFECTIVE definition through the project's
  // pinned revision of the providing package — register the e2e-agents-pkg
  // revision (installedPath = the dir writeAgentDefinition fills) and pin it
  // Enabled+trusted in the consuming projects.
  const agentsPkgRevisionId = randomUUID();

  await pool.query(
    `DELETE FROM flow_revisions WHERE flow_ref_id = 'e2e-agents-pkg'`,
  );
  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision,
        manifest_digest, manifest, schema_version, installed_path, package_status)
     VALUES ($1, 'e2e-agents-pkg', 'github.com/maister/e2e-agents-pkg', 'v1.0.0',
             'rev-e2e-agents', 'digest', '{}'::jsonb, 1, $2, 'Installed')`,
    [agentsPkgRevisionId, agentsRoot],
  );

  // (ADR-106) Agent registration and effective-definition resolution run off
  // `package_installs` + `project_package_attachments`, NOT the flow rows
  // above. Both are load-bearing, not ceremony: `instrumentation.ts` runs
  // `resyncAgents()` on every Next boot, which re-registers the
  // `<installed_path>/maister-agents/*.md` of the newest Installed install per
  // package NAME and DISABLES every catalog row it cannot re-register — so a
  // bare `agents` row comes back `enabled = false` and drops out of the task
  // page's "Run agent" picker. `resolveEffectiveAgentDefinition` then reads
  // the definition through the consuming project's attachment.
  const agentsPkgInstallId = randomUUID();
  const agentsPkgManifest = {
    spec: { schemaVersion: 1, name: "e2e-agents-pkg" },
    inventory: {
      skills: [],
      agents: [],
      platformAgents: [helperPath, auditorPath].map((file) =>
        path.basename(file, ".md"),
      ),
    },
  };

  await pool.query(
    `DELETE FROM project_package_attachments WHERE package_name = 'e2e-agents-pkg'`,
  );
  await pool.query(
    `DELETE FROM package_installs WHERE name = 'e2e-agents-pkg'`,
  );
  await pool.query(
    `INSERT INTO package_installs
       (id, source_url, name, version_label, resolved_revision, manifest,
        manifest_digest, installed_path, package_status, trust_status)
     VALUES ($1, 'github.com/maister/e2e-agents-pkg', 'e2e-agents-pkg',
             'v1.0.0', 'rev-e2e-agents', $2::jsonb, 'digest', $3,
             'Installed', 'trusted')`,
    [agentsPkgInstallId, JSON.stringify(agentsPkgManifest), agentsRoot],
  );

  const pinAgentsPkg = async (projectId: string): Promise<void> => {
    await pool.query(
      `INSERT INTO flows
         (id, project_id, flow_ref_id, source, version, installed_path,
          manifest, schema_version, enabled_revision_id, enablement_state,
          trust_status, version_binding)
       VALUES ($1, $2, 'e2e-agents-pkg', 'github.com/maister/e2e-agents-pkg',
               'v1.0.0', $3, '{}'::jsonb, 1, $4, 'Enabled', 'trusted', 'pinned')`,
      [randomUUID(), projectId, agentsRoot, agentsPkgRevisionId],
    );
    await pool.query(
      `INSERT INTO project_package_attachments
         (id, project_id, package_install_id, package_name)
       VALUES ($1, $2, $3, 'e2e-agents-pkg')`,
      [randomUUID(), projectId, agentsPkgInstallId],
    );
  };

  await pinAgentsPkg(base.projectId);
  // A manual launch changes the binding impact between preview and save.
  // Give the concurrent scheduler editor its own binding and membership.
  const scheduled = await seedLaunchableProjectFixture(pool, {
    slug: `${AGENTS_SLUG}-scheduled`,
    projectName: "E2E Agent Schedules",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", `${AGENTS_SLUG}-scheduled`),
  });

  await pinAgentsPkg(scheduled.projectId);
  await pool.query(
    "INSERT INTO agent_project_links (id, agent_id, project_id) VALUES ($1,$2,$3)",
    [randomUUID(), E2E_HELPER_AGENT, scheduled.projectId],
  );
  // The quarantine project — the auditor (repo_read) is linked HERE only.
  const quarantineBase = await seedLaunchableProjectFixture(pool, {
    slug: `${AGENTS_SLUG}-quarantine`,
    projectName: "E2E Agents Quarantine",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", `${AGENTS_SLUG}-quarantine`),
    task: {
      title: "Audit target",
      prompt: "Target task for the repo_read quarantine run.",
      status: "Backlog",
      stage: "Backlog",
    },
  });
  const quarantineTaskNumber = Number(
    (
      await pool.query(`SELECT number FROM tasks WHERE id = $1`, [
        quarantineBase.taskId!,
      ])
    ).rows[0].number,
  );

  await pinAgentsPkg(quarantineBase.projectId);

  await pool.query(
    `INSERT INTO agent_project_links (id, agent_id, project_id)
     VALUES ($1, $2, $3), ($4, $5, $6)`,
    [
      randomUUID(),
      E2E_HELPER_AGENT,
      base.projectId,
      randomUUID(),
      E2E_AUDITOR_AGENT,
      quarantineBase.projectId,
    ],
  );

  // Second flow: the graph manifest carrying the ai_coding `settings.agent`
  // binding (spec b), plus a Backlog task bound to it.
  const boundFlowSource = path.join(
    RUNTIME_ROOT,
    "flows",
    `${AGENTS_SLUG}-bound-flow`,
  );

  createLocalFlowSource(boundFlowSource);
  const boundRevisionId = randomUUID();
  const boundFlowId = randomUUID();
  const boundTaskId = randomUUID();

  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision, manifest_digest, manifest,
        schema_version, engine_min, installed_path, setup_status, package_status)
     VALUES ($1, 'agent-bound', $2, 'v0.0.1', $3, $4, $5, 1, '1.5.0', $6,
        'not_required', 'Installed')`,
    [
      boundRevisionId,
      boundFlowSource,
      randomUUID().replace(/-/g, "").padEnd(40, "0").slice(0, 40),
      `sha256:${boundRevisionId}`,
      JSON.stringify(AGENTS_BINDING_MANIFEST),
      boundFlowSource,
    ],
  );
  await pool.query(
    `INSERT INTO flows
       (id, project_id, flow_ref_id, source, version, revision, installed_path,
        manifest, schema_version, enabled_revision_id, enablement_state, trust_status)
     VALUES ($1, $2, 'agent-bound', $3, 'v0.0.1', $4, $3, $5, 1, $6,
        'Enabled', 'trusted_by_policy')`,
    [
      boundFlowId,
      base.projectId,
      boundFlowSource,
      boundRevisionId.replace(/-/g, "").padEnd(40, "0").slice(0, 40),
      JSON.stringify(AGENTS_BINDING_MANIFEST),
      boundRevisionId,
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2),
       'Bound-agent flow target', 'Run the agent-bound flow.', $3, 'Backlog', 'Backlog')`,
    [boundTaskId, base.projectId, boundFlowId],
  );
  const boundTaskNumber = Number(
    (await pool.query(`SELECT number FROM tasks WHERE id = $1`, [boundTaskId]))
      .rows[0].number,
  );

  return {
    ...base,
    scheduled: {
      projectId: scheduled.projectId,
      projectSlug: scheduled.projectSlug,
    },
    helperAgentId: E2E_HELPER_AGENT,
    auditorAgentId: E2E_AUDITOR_AGENT,
    manualTaskId,
    manualTaskNumber,
    boundTaskId,
    boundTaskNumber,
    agentBodyMarker: AGENT_BODY_MARKER,
    agentsRoot,
    quarantine: {
      projectId: quarantineBase.projectId,
      projectSlug: quarantineBase.projectSlug,
      repoPath: quarantineBase.repoPath,
      taskId: quarantineBase.taskId!,
      taskNumber: quarantineTaskNumber,
    },
  };
}

// M37 (ADR-098): a launchable orchestrator flow + its delegate-target agent.
// ADR-163: `withDelegatedFlow` additionally seeds the in-repo flow the
// coordinator delegates a FLOW child to.
async function seedOrchestratorE2EFixture(
  pool: Pool,
  adminId: string,
  opts: {
    slug?: string;
    projectName?: string;
    taskTitle?: string;
    withDelegatedFlow?: boolean;
    // The agent package is global (one `e2e-orc-pkg` install); only the FIRST
    // seeding creates it, the rest just attach the existing install.
    reuseAgentPackage?: boolean;
  } = {},
): Promise<OrchestratorFixture> {
  const slug = opts.slug ?? E2E_ORCHESTRATOR_SLUG;
  const base = await seedLaunchableProjectFixture(pool, {
    slug,
    projectName: opts.projectName ?? "E2E Orchestrator",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", slug),
    task: {
      title: opts.taskTitle ?? "Coordinate the delivery",
      prompt: "Break the delivery into sub-tasks and delegate them.",
      status: "Backlog",
      stage: "Backlog",
    },
  });

  // Override the default acceptance manifest with the orchestrator-node graph on
  // BOTH the revision and the project flow row (loadRun reads flows.manifest;
  // the launch precondition compiles the revision manifest).
  await pool.query(
    `UPDATE flow_revisions SET manifest = $1, engine_min = '1.6.0'
     WHERE flow_ref_id = 'acceptance' AND installed_path = $2`,
    [
      JSON.stringify(ORCHESTRATOR_MANIFEST),
      path.join(RUNTIME_ROOT, "flows", `${slug}-flow`),
    ],
  );
  await pool.query(`UPDATE flows SET manifest = $1 WHERE id = $2`, [
    JSON.stringify(ORCHESTRATOR_MANIFEST),
    base.flowId,
  ]);

  // The delegate-target worker agent (workspace=none → a delegated child
  // finalizes Done and emits run.done). Shipped as a package, pinned in the
  // project, attached to it — the same trust contour as platform-agents.
  const agentsRoot = path.join(RUNTIME_ROOT, "orc-agents");

  if (!opts.reuseAgentPackage) {
    await seedOrchestratorAgentPackage(pool, agentsRoot);
  }

  const orcPkgInstall = await pool.query(
    `SELECT id FROM package_installs WHERE name = 'e2e-orc-pkg'`,
  );

  await attachOrchestratorAgentPackage(pool, {
    projectId: base.projectId,
    agentsRoot,
    packageInstallId: orcPkgInstall.rows[0].id as string,
  });

  if (opts.withDelegatedFlow) {
    await seedDelegatedFlowForProject(pool, base.projectId, slug);
  }

  const taskNumber = Number(
    (await pool.query(`SELECT number FROM tasks WHERE id = $1`, [base.taskId!]))
      .rows[0].number,
  );

  return {
    ...base,
    workerAgentId: E2E_WORKER_AGENT,
    delegatedFlowRef: E2E_DELEGATED_FLOW_REF,
    taskNumber,
    agentsRoot,
  };
}

// ADR-165 (T9.3) — the depth-2 harness fixture. Reuses the orchestrator
// project shape (real git repo, Enabled/trusted/Installed flow, Backlog task),
// then swaps in the RAH manifests, writes both schema docs into the install
// dirs the runtime resolves against, and seeds `result_profiles` on the
// RESEARCH revision — profiles resolve against the DELEGATING run's pinned
// revision, and it is the research coordinator that delegates the agents.
async function seedRahE2EFixture(
  pool: Pool,
  adminId: string,
): Promise<RahFixture> {
  const slug = "e2e-rah";
  const base = await seedLaunchableProjectFixture(pool, {
    slug,
    projectName: "E2E Recursive Harness",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", slug),
    task: {
      title: "Research the change surface",
      prompt: "Delegate the research and reduce what comes back.",
      status: "Backlog",
      stage: "Backlog",
    },
  });

  const rootPath = path.join(RUNTIME_ROOT, "flows", `${slug}-flow`);
  const researchPath = path.join(RUNTIME_ROOT, "flows", `${slug}-research`);

  // Both schema docs live in BOTH install dirs: the root's reduce contract and
  // the research flow's export are resolved relative to their own flow dirs,
  // and the package-root `schemas/` copy at install is what makes that true in
  // production (materializeSharedPackageRootSchemas).
  for (const dir of [rootPath, researchPath]) {
    mkdirSync(path.join(dir, "schemas"), { recursive: true });
    writeFileSync(
      path.join(dir, "schemas", "research-result.v1.json"),
      `${JSON.stringify(RAH_RESEARCH_SCHEMA_DOC, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(
      path.join(dir, "schemas", "reduce-result.v1.json"),
      `${JSON.stringify(RAH_REDUCE_SCHEMA_DOC, null, 2)}\n`,
      "utf8",
    );
  }

  await pool.query(
    `UPDATE flow_revisions SET manifest = $1, engine_min = '3.7.0', flow_ref_id = $2
      WHERE flow_ref_id = 'acceptance' AND installed_path = $3`,
    [JSON.stringify(RAH_ROOT_MANIFEST), RAH_ROOT_FLOW_REF, rootPath],
  );
  await pool.query(
    `UPDATE flows SET manifest = $1, flow_ref_id = $2 WHERE id = $3`,
    [JSON.stringify(RAH_ROOT_MANIFEST), RAH_ROOT_FLOW_REF, base.flowId],
  );

  // The research flow: its own revision + project row, with the resolved
  // `result_profiles` map the agent delegation's `resultProfile: "research"`
  // resolves through.
  const researchRevisionId = randomUUID();
  const researchSchemaBytes = Buffer.from(
    `${JSON.stringify(RAH_RESEARCH_SCHEMA_DOC, null, 2)}\n`,
    "utf8",
  );
  const resultProfiles = {
    [RAH_RESEARCH_PROFILE]: {
      schemaPath: "./schemas/research-result.v1.json",
      schemaStem: "research-result.v1",
      schemaVersion: RAH_RESEARCH_SCHEMA_DOC.schemaVersion,
      sha256: createHash("sha256")
        .update(new Uint8Array(researchSchemaBytes))
        .digest("hex"),
      schema: RAH_RESEARCH_SCHEMA_DOC,
    },
  };

  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision,
        manifest_digest, manifest, schema_version, engine_min, installed_path,
        package_status, setup_status, result_profiles)
     VALUES ($1, $2, 'github.com/maister/e2e-rah', 'v1.0.0', 'rev-e2e-rah-research',
             'digest', $3::jsonb, 1, '3.7.0', $4, 'Installed', 'done', $5::jsonb)`,
    [
      researchRevisionId,
      RAH_RESEARCH_FLOW_REF,
      JSON.stringify(RAH_RESEARCH_MANIFEST),
      researchPath,
      JSON.stringify(resultProfiles),
    ],
  );
  await pool.query(
    `INSERT INTO flows
       (id, project_id, flow_ref_id, source, version, installed_path,
        manifest, schema_version, enabled_revision_id, enablement_state,
        trust_status, version_binding)
     VALUES ($1, $2, $3, 'github.com/maister/e2e-rah', 'v1.0.0', $4,
             $5::jsonb, 1, $6, 'Enabled', 'trusted', 'pinned')`,
    [
      randomUUID(),
      base.projectId,
      RAH_RESEARCH_FLOW_REF,
      researchPath,
      JSON.stringify(RAH_RESEARCH_MANIFEST),
      researchRevisionId,
    ],
  );

  // The grandchildren are the SAME `e2e-orc-pkg:e2e-worker` agent the
  // orchestrator specs use (workspace: none → finalizes Done). One agent
  // package for the whole suite; this project just attaches it.
  const orcPkgInstall = await pool.query(
    `SELECT id FROM package_installs WHERE name = 'e2e-orc-pkg'`,
  );

  await attachOrchestratorAgentPackage(pool, {
    projectId: base.projectId,
    agentsRoot: path.join(RUNTIME_ROOT, "orc-agents"),
    packageInstallId: orcPkgInstall.rows[0].id as string,
  });

  const taskNumber = Number(
    (await pool.query(`SELECT number FROM tasks WHERE id = $1`, [base.taskId!]))
      .rows[0].number,
  );

  return {
    ...base,
    taskNumber,
    researchFlowRef: RAH_RESEARCH_FLOW_REF,
    resultProfile: RAH_RESEARCH_PROFILE,
  };
}

// The global `e2e-orc-pkg` agent package: definition file, catalog row, and the
// Installed package_install every consuming project attaches to.
async function seedOrchestratorAgentPackage(
  pool: Pool,
  agentsRoot: string,
): Promise<void> {
  const workerPath = writeAgentDefinition({
    agentsRoot,
    id: E2E_WORKER_AGENT,
    workspace: "none",
    triggers: ["manual"],
    body: "You are an e2e delegated worker. Do the sub-task tersely.",
  });

  await pool.query(`DELETE FROM agents WHERE id = $1`, [E2E_WORKER_AGENT]);
  await pool.query(
    `INSERT INTO agents
       (id, package_name, version_label, origin, name, description, workspace,
        mode, triggers, risk_tier, source_path)
     VALUES ($1, 'e2e-orc-pkg', 'v1.0.0', 'git', $1, 'e2e worker agent', 'none',
        'session', '["manual"]'::jsonb, 'read_only', $2)`,
    [E2E_WORKER_AGENT, workerPath],
  );

  const orcPkgRevisionId = randomUUID();

  await pool.query(
    `DELETE FROM flow_revisions WHERE flow_ref_id = 'e2e-orc-pkg'`,
  );
  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision,
        manifest_digest, manifest, schema_version, installed_path, package_status)
     VALUES ($1, 'e2e-orc-pkg', 'github.com/maister/e2e-orc-pkg', 'v1.0.0',
             'rev-e2e-orc', 'digest', '{}'::jsonb, 1, $2, 'Installed')`,
    [orcPkgRevisionId, agentsRoot],
  );
  const orcPkgInstallId = randomUUID();

  await pool.query(
    `DELETE FROM project_package_attachments WHERE package_name = 'e2e-orc-pkg'`,
  );
  await pool.query(`DELETE FROM package_installs WHERE name = 'e2e-orc-pkg'`);
  await pool.query(
    `INSERT INTO package_installs
       (id, source_url, name, version_label, resolved_revision, manifest,
        manifest_digest, installed_path, package_status, trust_status)
     VALUES ($1, 'github.com/maister/e2e-orc-pkg', 'e2e-orc-pkg', 'v1.0.0',
             'rev-e2e-orc', '{}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [orcPkgInstallId, agentsRoot],
  );
}

// Attach the global `e2e-orc-pkg` package to ONE project: the project flow row,
// the package attachment, and the agent link.
//
// (ADR-106) Same contract as the platform-agents fixture: the boot
// `resyncAgents()` re-registers agents from Installed `package_installs` rows
// and DISABLES every catalog row it cannot re-register, and the delegate route
// resolves the effective definition through the project's attachment. Without
// both, the coordinator's delegation is refused with PRECONDITION
// `agent "e2e-orc-pkg:e2e-worker" is disabled`.
async function attachOrchestratorAgentPackage(
  pool: Pool,
  args: { projectId: string; agentsRoot: string; packageInstallId: string },
): Promise<void> {
  const revision = await pool.query(
    `SELECT id FROM flow_revisions WHERE flow_ref_id = 'e2e-orc-pkg'`,
  );

  await pool.query(
    `INSERT INTO flows
       (id, project_id, flow_ref_id, source, version, installed_path,
        manifest, schema_version, enabled_revision_id, enablement_state,
        trust_status, version_binding)
     VALUES ($1, $2, 'e2e-orc-pkg', 'github.com/maister/e2e-orc-pkg', 'v1.0.0',
             $3, '{}'::jsonb, 1, $4, 'Enabled', 'trusted', 'pinned')`,
    [randomUUID(), args.projectId, args.agentsRoot, revision.rows[0].id],
  );
  await pool.query(
    `INSERT INTO project_package_attachments
       (id, project_id, package_install_id, package_name)
     VALUES ($1, $2, $3, 'e2e-orc-pkg')`,
    [randomUUID(), args.projectId, args.packageInstallId],
  );
  await pool.query(
    `INSERT INTO agent_project_links (id, agent_id, project_id) VALUES ($1, $2, $3)`,
    [randomUUID(), E2E_WORKER_AGENT, args.projectId],
  );
}

// ADR-163: the delegate-target FLOW — Enabled, trusted, on an Installed
// revision whose setup completed and whose engine range this engine satisfies.
// The same trust contour as any project flow; the delegation resolver walks
// exactly these rows. IN-REPO by design (REQ-23): no production third-party
// Flow package enters this repository.
async function seedDelegatedFlowForProject(
  pool: Pool,
  projectId: string,
  slug: string,
): Promise<void> {
  const delegatedFlowPath = path.join(
    RUNTIME_ROOT,
    "flows",
    `${slug}-delegated`,
  );
  const delegatedRevisionId = randomUUID();

  mkdirSync(delegatedFlowPath, { recursive: true });
  writeYamlLike(
    path.join(delegatedFlowPath, "flow.yaml"),
    JSON.stringify(DELEGATED_FLOW_MANIFEST),
  );
  await pool.query(`DELETE FROM flow_revisions WHERE flow_ref_id = $1`, [
    E2E_DELEGATED_FLOW_REF,
  ]);
  await pool.query(
    `INSERT INTO flow_revisions
       (id, flow_ref_id, source, version_label, resolved_revision,
        manifest_digest, manifest, schema_version, engine_min, installed_path,
        package_status, setup_status)
     VALUES ($1, $2, 'github.com/maister/e2e-delegated-flow', 'v1.0.0',
             'rev-e2e-delegated', 'digest', $3::jsonb, 1, '3.0.0', $4,
             'Installed', 'done')`,
    [
      delegatedRevisionId,
      E2E_DELEGATED_FLOW_REF,
      JSON.stringify(DELEGATED_FLOW_MANIFEST),
      delegatedFlowPath,
    ],
  );
  await pool.query(
    `INSERT INTO flows
       (id, project_id, flow_ref_id, source, version, installed_path,
        manifest, schema_version, enabled_revision_id, enablement_state,
        trust_status, version_binding)
     VALUES ($1, $2, $3, 'github.com/maister/e2e-delegated-flow', 'v1.0.0', $4,
             $5::jsonb, 1, $6, 'Enabled', 'trusted', 'pinned')`,
    [
      randomUUID(),
      projectId,
      E2E_DELEGATED_FLOW_REF,
      delegatedFlowPath,
      JSON.stringify(DELEGATED_FLOW_MANIFEST),
      delegatedRevisionId,
    ],
  );
}

async function seedExecutionHostFixture(
  pool: Pool,
  adminId: string,
): Promise<ExecutionHostFixture> {
  const base = await seedLaunchableProjectFixture(pool, {
    slug: E2E_EXECUTION_HOST_SLUG,
    projectName: "E2E Execution Host",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", E2E_EXECUTION_HOST_SLUG),
    task: {
      title: "Execution host contract",
      prompt: "Exercise the launch → checkpoint → resume placement epochs.",
      status: "Backlog",
      stage: "Backlog",
    },
  });

  // Same override as the orchestrator fixture: the graph lives on BOTH the
  // revision (launch precondition) and the project flow row (loadRun).
  await pool.query(
    `UPDATE flow_revisions SET manifest = $1
     WHERE flow_ref_id = 'acceptance' AND installed_path = $2`,
    [
      JSON.stringify(EXECUTION_HOST_MANIFEST),
      path.join(RUNTIME_ROOT, "flows", `${E2E_EXECUTION_HOST_SLUG}-flow`),
    ],
  );
  await pool.query(`UPDATE flows SET manifest = $1 WHERE id = $2`, [
    JSON.stringify(EXECUTION_HOST_MANIFEST),
    base.flowId,
  ]);

  const taskNumber = Number(
    (await pool.query(`SELECT number FROM tasks WHERE id = $1`, [base.taskId!]))
      .rows[0].number,
  );

  return { ...base, taskNumber };
}

type M38DecideCase = {
  projectSlug: string;
  taskTitle: string;
  taskId: string;
  repoPath: string;
};

type M38DecideFixtureRecord = {
  route: M38DecideCase;
  mismatch: M38DecideCase;
  studio: { projectSlug: string; capId: string; nodeLabel: string };
};

// Seeds ONE launchable all-cli project per routing case. Reuses
// seedLaunchableProjectFixture (real git repo + Enabled/trusted/Installed
// `acceptance` flow + Backlog task), then overrides the flow manifest to the
// M38 decide/on_mismatch shape on BOTH the flow_revisions row (the launch
// precondition + runtime read it) and the flows row (loadRun/board read it),
// and writes the output schema doc into the flow's install dir.
// T3.4 (`E2E-STG-09`): two projects whose tasks share the /work table, and one
// member who belongs to exactly ONE of them. A single-project fixture cannot
// tell a working scope from a broken one — the member must be able to see
// something AND be denied something in the same run.
const WORK_ALPHA_SLUG = "e2e-work-alpha";
const WORK_BETA_SLUG = "e2e-work-beta";
const WORK_MEMBER_EMAIL = "e2e-work-member@maister.local";
const WORK_MEMBER_PASSWORD = "WorkMember!2345";

type WorkTableFixtureRecord = {
  alphaSlug: string;
  alphaName: string;
  betaSlug: string;
  betaName: string;
  alphaKeyRef: string;
  alphaExecutingKeyRef: string;
  betaKeyRef: string;
  member: UserFixture;
};

async function seedWorkTableFixture(
  pool: Pool,
  adminId: string,
): Promise<WorkTableFixtureRecord> {
  await pool.query(`DELETE FROM projects WHERE slug IN ($1, $2)`, [
    WORK_ALPHA_SLUG,
    WORK_BETA_SLUG,
  ]);
  await pool.query(`DELETE FROM users WHERE email = $1`, [WORK_MEMBER_EMAIL]);

  const member = await insertUser(pool, {
    email: WORK_MEMBER_EMAIL,
    password: WORK_MEMBER_PASSWORD,
    name: "E2E Work Member",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });

  async function seedProject(
    slug: string,
    name: string,
    taskKey: string,
  ): Promise<{ projectId: string; flowId: string }> {
    const projectId = randomUUID();
    const flowId = randomUUID();
    const repoPath = `${RUNTIME_ROOT}/${projectId}`;

    await pool.query(
      `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [projectId, slug, name, repoPath, `${repoPath}/maister.yaml`, taskKey],
    );
    await pool.query(
      `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
       VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
      [
        flowId,
        projectId,
        "github.com/maister/maister-flow-aif",
        `${RUNTIME_ROOT}/flows/aif-work@v0.0.1`,
        JSON.stringify({ schemaVersion: 1, name: "aif", nodes: [] }),
      ],
    );
    await pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, 'admin')`,
      [randomUUID(), projectId, adminId],
    );

    return { projectId, flowId };
  }

  async function seedTask(
    project: { projectId: string; flowId: string },
    title: string,
    withRun: boolean,
  ): Promise<number> {
    const taskId = randomUUID();
    const { rows } = await pool.query<{ number: number }>(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage, triage_status)
       VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, $6, 'Backlog', 'triaged')
       RETURNING number`,
      [
        taskId,
        project.projectId,
        title,
        "work table fixture",
        project.flowId,
        withRun ? "InFlight" : "Backlog",
      ],
    );
    const number = rows[0].number;

    if (withRun) {
      const runId = randomUUID();

      await pool.query(
        `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, started_at)
         VALUES ($1, $2, $3, $4, 'Running', 'plan', 'v0.0.1', now())`,
        [runId, taskId, project.projectId, project.flowId],
      );
      // The left rail renders active workspaces on EVERY page and refuses a run
      // whose snapshot carries no capability agent, so a workspace-bearing run
      // must have its session even though /work never reads one.
      await seedDefaultRunSession(pool, {
        capabilityAgent: "claude",
        runId,
        runnerId: PLATFORM_DEFAULT_RUNNER_ID,
        runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
      });
      await pool.query(
        `INSERT INTO workspaces (id, project_id, run_id, branch, worktree_path, parent_repo_path)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          randomUUID(),
          project.projectId,
          runId,
          `maister/work-${number}-${runId.slice(0, 8)}`,
          `${RUNTIME_ROOT}/wt-${runId}`,
          `${RUNTIME_ROOT}/${project.projectId}`,
        ],
      );
    }

    return number;
  }

  const alphaKey = "WKA";
  const betaKey = "WKB";
  const alpha = await seedProject(
    WORK_ALPHA_SLUG,
    "MAIster E2E Work Alpha",
    alphaKey,
  );
  const beta = await seedProject(
    WORK_BETA_SLUG,
    "MAIster E2E Work Beta",
    betaKey,
  );

  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'member')`,
    [randomUUID(), alpha.projectId, member.id],
  );

  const alphaReady = await seedTask(alpha, "Work alpha ready task", false);
  const alphaExecuting = await seedTask(
    alpha,
    "Work alpha executing task",
    true,
  );
  const betaReady = await seedTask(beta, "Work beta ready task", false);

  return {
    alphaSlug: WORK_ALPHA_SLUG,
    alphaName: "MAIster E2E Work Alpha",
    betaSlug: WORK_BETA_SLUG,
    betaName: "MAIster E2E Work Beta",
    alphaKeyRef: `${alphaKey}-${alphaReady}`,
    alphaExecutingKeyRef: `${alphaKey}-${alphaExecuting}`,
    betaKeyRef: `${betaKey}-${betaReady}`,
    member,
  };
}

const DESK_NOBODY_EMAIL = "e2e-desk-nobody@maister.local";
const DESK_NOBODY_PASSWORD = "DeskNobody!2345";

type DeskFixtureRecord = {
  /** A member of NO project — the only reader whose Desk is genuinely empty. */
  nobody: UserFixture;
};

/**
 * `E2E-EDGE-NAV-01` needs the Desk's empty state, and the shared e2e database
 * always has projects. A member with zero project memberships is the one reader
 * for whom `getVisibleProjectIds` returns nothing, so the Desk renders its
 * first-run frame — no seeded project required, and nothing for another spec to
 * collide with.
 */
async function seedDeskFixture(pool: Pool): Promise<DeskFixtureRecord> {
  await pool.query(`DELETE FROM users WHERE email = $1`, [DESK_NOBODY_EMAIL]);

  const nobody = await insertUser(pool, {
    email: DESK_NOBODY_EMAIL,
    password: DESK_NOBODY_PASSWORD,
    name: "E2E Desk Nobody",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });

  return { nobody };
}

const SPACES_ALPHA_SLUG = "e2e-space-alpha";
const SPACES_BETA_SLUG = "e2e-space-beta";
const SPACES_EXCLUDED_SLUG = "e2e-space-excluded";
const SPACES_RESTRICTED_EMAIL = "e2e-space-restricted@maister.local";
const SPACES_RESTRICTED_PASSWORD = "E2eSpaceRestricted!1";
const SPACES_GLOBAL_ADMIN_EMAIL = "e2e-space-global-admin@maister.local";
const SPACES_GLOBAL_ADMIN_PASSWORD = "E2eSpaceAdmin!1";

async function seedSpacesFixture(pool: Pool, adminId: string) {
  await pool.query(
    `DELETE FROM spaces WHERE slug IN ('e2e-space-a', 'e2e-space-b', 'e2e-space-empty', 'e2e-space-retired')`,
  );
  await pool.query(`DELETE FROM users WHERE email IN ($1, $2)`, [
    SPACES_RESTRICTED_EMAIL,
    SPACES_GLOBAL_ADMIN_EMAIL,
  ]);

  const restrictedMember = await insertUser(pool, {
    email: SPACES_RESTRICTED_EMAIL,
    password: SPACES_RESTRICTED_PASSWORD,
    name: "E2E Space Restricted",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });
  const globalAdminNoSpace = await insertUser(pool, {
    email: SPACES_GLOBAL_ADMIN_EMAIL,
    password: SPACES_GLOBAL_ADMIN_PASSWORD,
    name: "E2E Space Global Admin",
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  });

  const projAlpha = await seedLaunchableProjectFixture(pool, {
    slug: SPACES_ALPHA_SLUG,
    projectName: "E2E Space Alpha",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", SPACES_ALPHA_SLUG),
  });
  const projBeta = await seedLaunchableProjectFixture(pool, {
    slug: SPACES_BETA_SLUG,
    projectName: "E2E Space Beta",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", SPACES_BETA_SLUG),
  });
  const projExcluded = await seedLaunchableProjectFixture(pool, {
    slug: SPACES_EXCLUDED_SLUG,
    projectName: "E2E Space Excluded",
    userId: adminId,
    repoPath: path.join(RUNTIME_ROOT, "repos", SPACES_EXCLUDED_SLUG),
  });

  // Restricted member has access to projAlpha ONLY (zero access to projBeta or projExcluded).
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'member')`,
    [randomUUID(), projAlpha.projectId, restrictedMember.id],
  );

  const spaceA = {
    id: randomUUID(),
    slug: "e2e-space-a",
    name: "E2E Space A",
  };
  const spaceB = {
    id: randomUUID(),
    slug: "e2e-space-b",
    name: "E2E Space B",
  };
  const spaceEmpty = {
    id: randomUUID(),
    slug: "e2e-space-empty",
    name: "E2E Space Empty",
  };
  const spaceRetired = {
    id: randomUUID(),
    slug: "e2e-space-retired",
    name: "E2E Space Retired",
  };

  await pool.query(
    `INSERT INTO spaces (id, slug, name, description, status, scope_generation, revision, retired_at, retired_by_user_id, created_by_user_id)
     VALUES
       ($1, $2, $3, 'Primary cross-repo space', 'active', 1, 1, NULL, NULL, $13),
       ($4, $5, $6, 'Secondary space sharing alpha', 'active', 1, 1, NULL, NULL, $13),
       ($7, $8, $9, 'Empty space with zero projects', 'active', 1, 1, NULL, NULL, $13),
       ($10, $11, $12, 'Retired space with historical link', 'retired', 2, 2, now(), $13, $13)`,
    [
      spaceA.id,
      spaceA.slug,
      spaceA.name,
      spaceB.id,
      spaceB.slug,
      spaceB.name,
      spaceEmpty.id,
      spaceEmpty.slug,
      spaceEmpty.name,
      spaceRetired.id,
      spaceRetired.slug,
      spaceRetired.name,
      adminId,
    ],
  );

  for (const s of [spaceA, spaceB, spaceEmpty, spaceRetired]) {
    await pool.query(
      `INSERT INTO space_members (space_id, user_id, role, added_by_user_id)
       VALUES ($1, $2, 'owner', $2)`,
      [s.id, adminId],
    );
  }

  await pool.query(
    `INSERT INTO space_members (space_id, user_id, role, added_by_user_id)
     VALUES ($1, $2, 'reader', $3)`,
    [spaceA.id, restrictedMember.id, adminId],
  );

  await pool.query(
    `INSERT INTO space_projects (id, space_id, project_id, status, role_label, added_by_user_id, added_in_generation)
     VALUES
       ($1, $2, $3, 'active', 'platform', $10, 1),
       ($4, $2, $5, 'active', 'plugins', $10, 1),
       ($6, $7, $3, 'active', 'platform', $10, 1),
       ($8, $9, $3, 'active', 'platform', $10, 1)`,
    [
      randomUUID(),
      spaceA.id,
      projAlpha.projectId,
      randomUUID(),
      projBeta.projectId,
      randomUUID(),
      spaceB.id,
      randomUUID(),
      spaceRetired.id,
      adminId,
    ],
  );

  return {
    projAlpha: {
      id: projAlpha.projectId,
      slug: projAlpha.projectSlug,
      name: "E2E Space Alpha",
    },
    projBeta: {
      id: projBeta.projectId,
      slug: projBeta.projectSlug,
      name: "E2E Space Beta",
    },
    projExcluded: {
      id: projExcluded.projectId,
      slug: projExcluded.projectSlug,
      name: "E2E Space Excluded",
    },
    spaceA,
    spaceB,
    spaceEmpty,
    spaceRetired,
    restrictedMember,
    globalAdminNoSpace,
  };
}

const ACTIVITY_SLUG = "e2e-activity";
const ACTIVITY_NAME = "MAIster E2E Activity";
const ACTIVITY_MEMBER_EMAIL = "e2e-activity-member@maister.local";
const ACTIVITY_MEMBER_PASSWORD = "ActivityMember!2345";

type ActivityFeedFixtureRecord = {
  projectSlug: string;
  projectName: string;
  member: UserFixture;
  unreadKeyRefs: string[];
  seenKeyRefs: string[];
  flaggedKeyRef: string;
  decisions: number;
  unread: number;
};

/**
 * `E2E-ATN-10` needs a reader whose two counters are BOTH small and BOTH known,
 * which the shared admin can never be — it sees every seeded project. So this
 * fixture owns one project, one member, one flagged task (`decisions` = 1) and
 * four activity rows straddling a read cursor (`updates` = 2).
 */
async function seedActivityFeedFixture(
  pool: Pool,
  adminId: string,
): Promise<ActivityFeedFixtureRecord> {
  await pool.query(`DELETE FROM projects WHERE slug = $1`, [ACTIVITY_SLUG]);
  await pool.query(`DELETE FROM users WHERE email = $1`, [
    ACTIVITY_MEMBER_EMAIL,
  ]);

  const member = await insertUser(pool, {
    email: ACTIVITY_MEMBER_EMAIL,
    password: ACTIVITY_MEMBER_PASSWORD,
    name: "E2E Activity Member",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });

  const projectId = randomUUID();
  const flowId = randomUUID();
  const repoPath = `${RUNTIME_ROOT}/${projectId}`;
  const taskKey = "ACT";

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      projectId,
      ACTIVITY_SLUG,
      ACTIVITY_NAME,
      repoPath,
      `${repoPath}/maister.yaml`,
      taskKey,
    ],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'aif', $3, 'v0.0.1', $4, $5, 1)`,
    [
      flowId,
      projectId,
      "github.com/maister/maister-flow-aif",
      `${RUNTIME_ROOT}/flows/aif-activity@v0.0.1`,
      JSON.stringify({ schemaVersion: 1, name: "aif", nodes: [] }),
    ],
  );
  for (const [userId, role] of [
    [adminId, "admin"],
    [member.id, "member"],
  ] as const) {
    await pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, $4)`,
      [randomUUID(), projectId, userId, role],
    );
  }

  async function seedTask(
    title: string,
    triageStatus: "triaged" | "flagged",
  ): Promise<{ id: string; keyRef: string }> {
    const id = randomUUID();
    const { rows } = await pool.query<{ number: number }>(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage, triage_status, triage_flag_origin)
       VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, 'activity fixture', $4, 'Backlog', 'Backlog', $5,
         CASE WHEN $5 = 'flagged' THEN 'explicit' ELSE NULL END)
       RETURNING number`,
      [id, projectId, title, flowId, triageStatus],
    );

    return { id, keyRef: `${taskKey}-${rows[0].number}` };
  }

  const carrier = await seedTask("Activity carrier task", "triaged");
  const flagged = await seedTask("Activity flagged task", "flagged");

  // The cursor sits between the two pairs, so the feed has a divider with a
  // non-empty half on either side of it.
  const cursorAt = "now() - interval '6 hours'";
  const offsets = [
    { hours: 10, seen: true },
    { hours: 8, seen: true },
    { hours: 4, seen: false },
    { hours: 2, seen: false },
  ];

  for (const offset of offsets) {
    await pool.query(
      `INSERT INTO task_activity (id, task_id, project_id, actor_type, actor_id, event_kind, payload, created_at)
       VALUES ($1, $2, $3, 'user', $4, 'comment_added', '{}'::jsonb, now() - ($5 || ' hours')::interval)`,
      [randomUUID(), carrier.id, projectId, adminId, String(offset.hours)],
    );
  }

  await pool.query(
    `INSERT INTO user_activity_cursors (user_id, seen_through)
     VALUES ($1, ${cursorAt})
     ON CONFLICT (user_id) DO UPDATE SET seen_through = ${cursorAt}`,
    [member.id],
  );

  return {
    projectSlug: ACTIVITY_SLUG,
    projectName: ACTIVITY_NAME,
    member,
    unreadKeyRefs: [carrier.keyRef],
    seenKeyRefs: [carrier.keyRef],
    flaggedKeyRef: flagged.keyRef,
    decisions: 1,
    unread: 2,
  };
}

async function seedM38DecideFixture(
  pool: Pool,
  adminId: string,
): Promise<M38DecideFixtureRecord> {
  async function seedCase(args: {
    slug: string;
    projectName: string;
    taskTitle: string;
    manifest: unknown;
  }): Promise<M38DecideCase> {
    const repoPath = path.join(RUNTIME_ROOT, "repos", args.slug);
    const base = await seedLaunchableProjectFixture(pool, {
      slug: args.slug,
      projectName: args.projectName,
      userId: adminId,
      repoPath,
      task: {
        title: args.taskTitle,
        prompt: "Exercise M38 decide/on_mismatch routing.",
        status: "Backlog",
        stage: "Backlog",
      },
    });

    const flowSource = path.join(RUNTIME_ROOT, "flows", `${args.slug}-flow`);

    // The output schema doc the runtime resolves relative to the flow install
    // dir (= flow_revisions.installed_path = flowSource).
    mkdirSync(path.join(flowSource, "schemas"), { recursive: true });
    writeFileSync(
      path.join(flowSource, "schemas", "result.json"),
      `${JSON.stringify(M38_RESULT_SCHEMA_DOC, null, 2)}\n`,
      "utf8",
    );

    // Override the default acceptance manifest with the M38 graph on the enabled
    // revision (compiled by the launch precondition + read at runtime) and the
    // project flow row (read by loadRun + the board).
    await pool.query(
      `UPDATE flow_revisions SET manifest = $1, engine_min = '1.7.0'
       WHERE flow_ref_id = 'acceptance' AND installed_path = $2`,
      [JSON.stringify(args.manifest), flowSource],
    );
    await pool.query(`UPDATE flows SET manifest = $1 WHERE id = $2`, [
      JSON.stringify(args.manifest),
      base.flowId,
    ]);

    return {
      projectSlug: args.slug,
      taskTitle: args.taskTitle,
      taskId: base.taskId!,
      repoPath,
    };
  }

  const route = await seedCase({
    slug: M38_ROUTE_SLUG,
    projectName: "E2E M38 Decide Route",
    taskTitle: M38_ROUTE_TASK_TITLE,
    manifest: M38_ROUTE_MANIFEST,
  });
  const mismatch = await seedCase({
    slug: M38_MISMATCH_SLUG,
    projectName: "E2E M38 Mismatch Fail",
    taskTitle: M38_MISMATCH_TASK_TITLE,
    manifest: M38_MISMATCH_MANIFEST,
  });

  // Studio: a DRAFT authored flow (no repo/run) opened in the graph editor so
  // selecting the `classify` node renders the new Routing panel (the editor
  // reads the manifest from the authored revision; mirrors seedM27FlowEditorFixture).
  const studioIds = {
    project: randomUUID(),
    member: randomUUID(),
    cap: randomUUID(),
    revision: randomUUID(),
  };
  const studioRepoPath = `${RUNTIME_ROOT}/${studioIds.project}`;

  await pool.query(`DELETE FROM projects WHERE slug = $1`, [M38_STUDIO_SLUG]);
  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5(random()::text), 1, 8)))`,
    [
      studioIds.project,
      M38_STUDIO_SLUG,
      "M38 Decide Studio (e2e)",
      studioRepoPath,
      `${studioRepoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [studioIds.member, studioIds.project, adminId],
  );

  const studioBody = {
    flowYaml: M38_STUDIO_FLOW_YAML,
    manifest: M38_STUDIO_MANIFEST,
    packageMetadata: { slug: M38_STUDIO_SLUG, name: "M38 Decide Studio" },
    files: [],
    validation: {
      status: "valid",
      issueCount: 0,
      issues: [],
      manifestDigest: null,
      contentHash: null,
    },
  };

  await pool.query(
    `INSERT INTO authored_capabilities
       (id, project_id, kind, slug, title, lifecycle, draft_version,
        current_draft_revision_id)
     VALUES ($1, $2, 'flow', $3, $4, 'DRAFT', 1, $5)`,
    [
      studioIds.cap,
      studioIds.project,
      M38_STUDIO_SLUG,
      "M38 Decide Studio",
      studioIds.revision,
    ],
  );
  await pool.query(
    `INSERT INTO authored_capability_revisions
       (id, capability_id, project_id, kind, revision_number, lifecycle,
        draft_version, title, body, manifest, schema_version, content_hash)
     VALUES ($1, $2, $3, 'flow', 1, 'DRAFT', 1, $4, $5::jsonb, $6::jsonb, 1, $7)`,
    [
      studioIds.revision,
      studioIds.cap,
      studioIds.project,
      "M38 Decide Studio",
      JSON.stringify(studioBody),
      JSON.stringify(M38_STUDIO_MANIFEST),
      "m38-studio-seed",
    ],
  );

  return {
    route,
    mismatch,
    studio: {
      projectSlug: M38_STUDIO_SLUG,
      capId: studioIds.cap,
      nodeLabel: "Classify",
    },
  };
}

async function main(): Promise<void> {
  const url = process.env.DB_URL;

  if (!url || !url.startsWith("postgres")) {
    console.error(`seed-e2e: DB_URL must be a Postgres URL, got: ${url}`);
    process.exit(1);
  }

  const pool = createE2EDbPool(url);

  try {
    await pool.query(`DELETE FROM projects WHERE slug = ANY($1::text[])`, [
      [
        M11A_SLUG,
        M11B_SLUG,
        M12_SLUG,
        BOARD_SLUG,
        SCRATCH_SLUG,
        REGISTRATION_SLUG,
        REGISTRATION_DUP_SLUG,
        E2E_EXECUTION_HOST_SLUG,
        M11C_VISIBLE_SLUG,
        M11C_REFUSE_SLUG,
        M19_SLUG,
        M15_SLUG,
        M16_SLUG,
        M18_SLUG,
        M27_SLUG,
        M22_SLUG,
        M27_EDITOR_SLUG,
        FLOWS_AUTHORING_SLUG,
        RC_SLUG,
        FLOW_STUDIO_ARTIFACTS_SLUG,
        FLOW_VIEWER_SLUG,
        M38_ROUTE_SLUG,
        M38_MISMATCH_SLUG,
        M38_STUDIO_SLUG,
      ],
    ]);
    await pool.query(`DELETE FROM users WHERE email = ANY($1::text[])`, [
      [
        ADMIN_EMAIL,
        MUST_CHANGE_EMAIL,
        MUST_CHANGE_I18N_EMAIL,
        PENDING_EMAIL,
        DISABLED_EMAIL,
        MEMBER_EMAIL,
        EDIT_TARGET_EMAIL,
        M22_VIEWER_EMAIL,
        M22_READER_EMAIL,
        DELETABLE_EMAIL,
        MEMBER_CANDIDATE_EMAIL,
      ],
    ]);

    const admin = await insertUser(pool, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
      name: "E2E Admin",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    });
    const mustChange = await insertUser(pool, {
      email: MUST_CHANGE_EMAIL,
      password: MUST_CHANGE_PASSWORD,
      name: "E2E Must Change",
      role: "member",
      accountStatus: "active",
      mustChangePassword: true,
    });
    const mustChangeI18n = await insertUser(pool, {
      email: MUST_CHANGE_I18N_EMAIL,
      password: MUST_CHANGE_PASSWORD,
      name: "E2E Must Change I18n",
      role: "member",
      accountStatus: "active",
      mustChangePassword: true,
    });
    const pending = await insertUser(pool, {
      email: PENDING_EMAIL,
      password: PENDING_PASSWORD,
      name: "E2E Pending",
      role: "member",
      accountStatus: "pending",
      mustChangePassword: false,
    });
    const disabled = await insertUser(pool, {
      email: DISABLED_EMAIL,
      password: DISABLED_PASSWORD,
      name: "E2E Disabled",
      role: "member",
      accountStatus: "disabled",
      mustChangePassword: false,
    });
    const member = await insertUser(pool, {
      email: MEMBER_EMAIL,
      password: MEMBER_PASSWORD,
      name: "E2E Member",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    const editTarget = await insertUser(pool, {
      email: EDIT_TARGET_EMAIL,
      password: EDIT_TARGET_PASSWORD,
      name: "E2E Edit Target",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    // Unused pending account — no project_members rows → hard-delete eligible.
    const deletable = await insertUser(pool, {
      email: DELETABLE_EMAIL,
      password: DELETABLE_PASSWORD,
      name: "E2E Deletable",
      role: "member",
      accountStatus: "pending",
      mustChangePassword: false,
    });
    // Active member with no project membership — target for add/re-role/remove tests.
    const memberCandidate = await insertUser(pool, {
      email: MEMBER_CANDIDATE_EMAIL,
      password: MEMBER_CANDIDATE_PASSWORD,
      name: "E2E Member Candidate",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    // Global-role `viewer` so it does NOT bypass project RBAC: it proves the
    // readRepoFiles `member` floor (viewer project member → 403).
    const m22Viewer = await insertUser(pool, {
      email: M22_VIEWER_EMAIL,
      password: M22_VIEWER_PASSWORD,
      name: "E2E M22 Viewer",
      role: "viewer",
      accountStatus: "active",
      mustChangePassword: false,
    });

    await seedPlatformRuntime(pool);

    const m11a = await seedM11aFixture(pool, admin.id);
    const outputRepairRework = await seedOutputRepairReworkFixture(
      pool,
      admin.id,
    );
    const m11b = await seedM11bFixture(pool, admin.id);
    const adr160 = await seedAdr159ReworkClaimFixture(pool, admin.id);
    const adr161 = await seedAdr160NodeInterruptFixture(pool, admin.id);
    const runSync = await seedSyncFixture(pool, admin.id);
    const prReopen = await seedReopenFixture(pool, admin.id);
    const workbenchGit = await seedWorkbenchGitFixture(pool, admin.id);
    const m12 = await seedM12EvidenceFixture(pool, admin.id);
    const board = await seedLaunchableProjectFixture(pool, {
      slug: BOARD_SLUG,
      projectName: "E2E Acceptance Board",
      userId: admin.id,
      repoPath: path.join(RUNTIME_ROOT, "repos", BOARD_SLUG),
      task: {
        title: "Acceptance backlog launch",
        prompt: "Exercise supervisor readiness gating.",
        status: "Backlog",
        stage: "Backlog",
      },
      hitl: true,
    });
    const boardDeferralSlug = "e2e-product-board-deferral";
    const productBoardDeferral = await seedLaunchableProjectFixture(pool, {
      slug: boardDeferralSlug,
      projectName: "E2E Product Board Deferral",
      userId: admin.id,
      repoPath: path.join(RUNTIME_ROOT, "repos", boardDeferralSlug),
      task: {
        title: "Board deferral task",
        prompt: "Exercise the Product board read budget.",
        status: "Backlog",
        stage: "Backlog",
      },
      hitl: true,
    });
    // The artifact browser scenario archives its source project. Give it a
    // separate project so concurrent board reads keep their normal authority.
    const productArtifactSlug = "e2e-product-artifact-review";
    const productArtifactReview = await seedLaunchableProjectFixture(pool, {
      slug: productArtifactSlug,
      projectName: "E2E Product Artifact Review",
      userId: admin.id,
      repoPath: path.join(RUNTIME_ROOT, "repos", productArtifactSlug),
      task: {
        title: "Artifact review source",
        prompt: "Exercise product artifact sharing and access.",
        status: "Backlog",
        stage: "Backlog",
      },
      hitl: true,
    });
    const humanAsk = await seedHumanAskFixture(pool, admin.id);

    // ADR-083 social-board e2e fixture: a deterministic task key on the board
    // project (random elsewhere) plus a SECOND task to mention as EAB-2 from
    // a comment on EAB-1 (social-board.spec.ts).
    await pool.query(`UPDATE projects SET task_key = 'EAB' WHERE slug = $1`, [
      BOARD_SLUG,
    ]);
    await pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
       SELECT $1, p.id, 42,
              'Social mention target', 'Referenced from EAB-1 comments.', f.id, 'Backlog', 'Backlog'
       FROM projects p JOIN flows f ON f.project_id = p.id
       WHERE p.slug = $2`,
      [randomUUID(), BOARD_SLUG],
    );

    const scratch = await seedLaunchableProjectFixture(pool, {
      slug: SCRATCH_SLUG,
      projectName: "E2E Acceptance Scratch",
      userId: admin.id,
      repoPath: path.join(RUNTIME_ROOT, "repos", SCRATCH_SLUG),
      defaultRunnerId: CODEX_RUNNER_ID,
    });

    // FR-D: a project skill so the launcher's CapabilityComposer autocomplete
    // has a `/`-triggerable entry (scratch-composer.spec).
    await pool.query(
      `INSERT INTO capability_records
         (id, project_id, capability_ref_id, kind, label, source, agents, material)
       SELECT $1, p.id, 'aif-plan', 'skill', 'AIF Plan', 'flow-package',
         '["claude","codex"]'::jsonb,
         '{"description":"Plan a feature","argHint":"<feature>"}'::jsonb
       FROM projects p WHERE p.slug = $2`,
      [randomUUID(), SCRATCH_SLUG],
    );
    const registration = await createRegistrationFixture();
    const m11cVisible = await seedM11cVisibleFixture(pool, admin.id);
    const m11cRefuse = await seedM11cRefuseFixture(pool, admin.id);
    const m19 = await seedM19Fixture(pool, admin.id);
    const m15 = await seedM15Fixture(pool, admin.id);
    const m16 = await seedM16Fixture(pool, admin.id);
    const m17 = await seedM17Fixture(pool, admin.id);
    const planReview = await seedPlanReviewFixture(pool);
    const budgetFork = await seedBudgetForkFixture(pool, admin.id);
    const m18 = await seedM18Fixture(pool, admin.id);
    const m27 = await seedM27Fixture(pool, admin.id);
    const m22Reader = await insertUser(pool, {
      email: M22_READER_EMAIL,
      password: randomUUID(),
      name: "E2E M22 Reader",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    const m22 = await seedM22Fixture(pool, admin.id, m22Viewer, m22Reader);
    const m43Cutover = await seedM43CutoverFixture(pool, m22);
    const scratchDetail = await seedScratchDetailFixture(pool, admin.id);
    const m23 = await seedM23Fixture(pool, admin.id);
    const m27Editor = await seedM27FlowEditorFixture(pool, admin.id);
    const flowsAuthoring = await seedFlowsAuthoringFixture(pool, admin.id);
    const reviewComments = await seedReviewCommentsFixture(
      pool,
      admin,
      RC_SLUG,
    );
    const reviewDiffScopes = await seedReviewCommentsFixture(
      pool,
      admin,
      "e2e-review-diff-scopes",
    );
    const flowStudioArtifacts = await seedFlowStudioArtifactsFixture(
      pool,
      admin.id,
      FLOW_STUDIO_ARTIFACTS_SLUG,
      "E2EFSA",
    );
    const flowStudioWait = await seedFlowStudioArtifactsFixture(
      pool,
      admin.id,
      "e2e-flow-studio-wait",
      "E2EFSW",
    );
    const flowViewer = await seedInstalledPackageFixture(pool, admin.id);
    const platformAgents = await seedPlatformAgentsFixture(pool, admin.id);

    // ADR-151 agent-mention fixture (agent-mentions.spec.ts): TWO agents
    // attached to the BOARD project — `mention-summoner` carries an enabled
    // mention binding (so the composer popover offers it) and
    // `mention-bystander` does not (so a hand-typed handle expands to a chip
    // AND draws the not-summonable footnote).
    //
    // They ship from their OWN package_installs row whose installed_path holds
    // real `maister-agents/<stem>.md` files. That is load-bearing, not
    // ceremony: `instrumentation.ts` runs `resyncAgents()` on every Next boot,
    // and the resync DISABLES every agent it cannot re-register from an
    // Installed package — a bare catalog row (or one whose package lays its
    // definitions out the pre-ADR-106 way) comes back `enabled = false` and
    // silently stops being summonable.
    const mentionPkgRoot = path.join(RUNTIME_ROOT, "packages", "e2e-mentions");

    mkdirSync(path.join(mentionPkgRoot, "maister-agents"), { recursive: true });

    const mentionPkgInstallId = randomUUID();

    await pool.query(
      `INSERT INTO package_installs
         (id, source_url, name, version_label, resolved_revision, manifest,
          manifest_digest, installed_path, package_status, trust_status)
       VALUES ($1, 'github.com/maister/e2e-mentions-pkg', 'e2e-mentions-pkg',
               'v1.0.0', 'rev-e2e-mentions', '{}'::jsonb, 'digest', $2,
               'Installed', 'trusted')`,
      [mentionPkgInstallId, mentionPkgRoot],
    );
    await pool.query(
      `INSERT INTO project_package_attachments
         (id, project_id, package_install_id, package_name)
       SELECT $1, p.id, $2, 'e2e-mentions-pkg'
         FROM projects p WHERE p.slug = $3`,
      [randomUUID(), mentionPkgInstallId, BOARD_SLUG],
    );

    for (const [stem, summonable] of [
      ["summoner", true],
      ["bystander", false],
    ] as const) {
      const agentId = `e2e-mentions-pkg:${stem}`;
      const sourcePath = path.join(
        mentionPkgRoot,
        "maister-agents",
        `${stem}.md`,
      );

      writeFileSync(
        sourcePath,
        `---
name: ${stem}
description: e2e mention fixture agent
workspace: none
mode: session
triggers:
  - domain_event
risk_tier: read_only
---
You answer when summoned by an @mention.
`,
        "utf8",
      );

      await pool.query(
        `INSERT INTO agents
           (id, package_name, version_label, origin, name, description, workspace,
            mode, triggers, risk_tier, source_path)
         VALUES ($1, 'e2e-mentions-pkg', 'v1.0.0', 'git', $2,
                 'e2e mention fixture agent', 'none', 'session',
                 '["domain_event"]'::jsonb, 'read_only', $3)
         ON CONFLICT (id) DO UPDATE
           SET enabled = true, source_path = EXCLUDED.source_path`,
        [agentId, stem, sourcePath],
      );
      await pool.query(
        `INSERT INTO agent_project_links (id, agent_id, project_id)
         SELECT $1, $2, p.id FROM projects p WHERE p.slug = $3`,
        [randomUUID(), agentId, BOARD_SLUG],
      );
      if (summonable) {
        await pool.query(
          `INSERT INTO agent_schedules (id, agent_id, project_id, trigger_type)
           SELECT $1, $2, p.id, 'mention' FROM projects p WHERE p.slug = $3`,
          [randomUUID(), agentId, BOARD_SLUG],
        );
      }
    }

    const orchestrator = await seedOrchestratorE2EFixture(pool, admin.id);
    // ADR-163: a second orchestrator project whose coordinator delegates to a
    // FLOW. The agent package is global, so this one reuses it.
    const orchestratorFlow = await seedOrchestratorE2EFixture(pool, admin.id, {
      slug: ORCHESTRATOR_FLOW_SLUG,
      projectName: "E2E Orchestrator (flow target)",
      taskTitle: "Delegate a governed flow",
      withDelegatedFlow: true,
      reuseAgentPackage: true,
    });
    // ADR-165: the depth-2 recursive-harness project. Seeded AFTER the
    // orchestrator fixtures because it attaches the same global agent package.
    const rah = await seedRahE2EFixture(pool, admin.id);
    const executionHost = await seedExecutionHostFixture(pool, admin.id);
    const m38 = await seedM38DecideFixture(pool, admin.id);
    const workTable = await seedWorkTableFixture(pool, admin.id);
    const activityFeed = await seedActivityFeedFixture(pool, admin.id);
    const desk = await seedDeskFixture(pool);
    const spaces = await seedSpacesFixture(pool, admin.id);
    const m40 = await seedM40Fixture(pool, admin.id);
    const capabilityEnforcement = await seedCapabilityEnforcementFixture(
      pool,
      admin.id,
    );

    await pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, 'viewer')`,
      [randomUUID(), board.projectId, editTarget.id],
    );

    // fixtures.json: shared admin creds + a per-spec record under `byKey`. The
    // top-level run/hitl/branch fields preserve the M11a spec's existing reads.
    const fixtures = {
      adminEmail: ADMIN_EMAIL,
      adminPassword: ADMIN_PASSWORD,
      runId: m11a.runId,
      hitlRequestId: m11a.hitlRequestId,
      projectSlug: m11a.projectSlug,
      branch: m11a.branch,
      users: {
        admin,
        mustChange,
        mustChangeI18n,
        pending,
        disabled,
        member,
        editTarget,
        deletable,
        memberCandidate,
      },
      byKey: {
        m11a,
        outputRepairRework,
        m11b,
        adr160,
        adr161,
        runSync,
        prReopen,
        workbenchGit,
        m12,
        board,
        productBoardDeferral,
        productArtifactReview,
        humanAsk,
        scratch,
        registration,
        m11cVisible,
        m11cRefuse,
        m19,
        m15,
        m16,
        m17,
        planReview,
        budgetFork,
        m18,
        m27,
        m22,
        m43Cutover,
        scratchDetail,
        m23,
        m27Editor,
        flowsAuthoring,
        reviewComments,
        reviewDiffScopes,
        flowStudioArtifacts,
        flowStudioWait,
        flowViewer,
        platformAgents,
        orchestrator,
        orchestratorFlow,
        rah,
        executionHost,
        m38,
        m40,
        capabilityEnforcement,
        workTable,
        activityFeed,
        desk,
        spaces,
      },
    };
    const outDir = path.resolve("e2e/.auth");

    // ADR-078 D1: raw-SQL task fixtures above do not advance the per-project
    // allocation counter — reconcile every project so runtime createTask
    // never collides with a seeded number.
    await pool.query(
      `UPDATE projects p
       SET next_task_number = GREATEST(
         p.next_task_number,
         COALESCE((SELECT MAX(t.number) + 1 FROM tasks t WHERE t.project_id = p.id), 1)
       )`,
    );

    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, "fixtures.json"),
      `${JSON.stringify(fixtures, null, 2)}\n`,
      "utf8",
    );
    console.log(
      `seed-e2e: seeded m11a ${m11a.runId}, m11b ${m11b.runId}, m12 ${m12.runId} (${M12_SLUG}), board ${board.projectSlug}, scratch ${scratch.projectSlug}` +
        `, m11c-visible ${m11cVisible.runId} (${M11C_VISIBLE_SLUG}), m11c-refuse ${m11cRefuse.taskId} (${M11C_REFUSE_SLUG})` +
        `, m19 crashed ${m19.crashedRunId} (${M19_SLUG})` +
        `, m15 failed ${m15.failedRunId} overridden ${m15.overriddenRunId} (${M15_SLUG})` +
        `, m16 run ${m16.runId} gate ${m16.gateId} (${M16_SLUG})` +
        `, m17 proj1 ${m17.project1RunId} proj2 ${m17.project2RunId} (${M17_PROJECT1_SLUG}, ${M17_PROJECT2_SLUG})` +
        `, budget-fork ${budgetFork.runId} (${BUDGET_FORK_SLUG})` +
        `, m18 merge ${m18.mergeRunId} conflict ${m18.conflictRunId} pr ${m18.prRunId} (${M18_SLUG})` +
        `, m27 flow ${m27.flowRunId} scratch ${m27.scratchRunId} (${M27_SLUG})` +
        `, m22 run ${m22.runId} (${M22_SLUG})` +
        `, scratch-detail ${scratchDetail.scratchRunId} (${SCRATCH_DETAIL_SLUG})` +
        `, m23 project ${m23.projectSlug}` +
        `, flows-authoring cap ${flowsAuthoring.capId} (${FLOWS_AUTHORING_SLUG})` +
        `, review-comments ${reviewComments.runId} (${RC_SLUG})` +
        `, flow-studio-artifacts cap ${flowStudioArtifacts.capId} (${FLOW_STUDIO_ARTIFACTS_SLUG})` +
        `, flow-viewer ref ${flowViewer.flowRefId} (${FLOW_VIEWER_SLUG})` +
        `, platform-agents ${platformAgents.helperAgentId}/${platformAgents.auditorAgentId} (${AGENTS_SLUG})`,
    );
  } finally {
    await pool.end();
  }
}

/** Seeds only generated inputs; real native runs must be created through the API. */
export async function seedNativeCompanyBrain(): Promise<void> {
  const url = process.env.DB_URL;

  if (!url?.startsWith("postgres")) {
    throw new Error("Native qualification requires its owned Postgres DB_URL");
  }
  const pool = new Pool({ connectionString: url });

  try {
    const existing = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM runs",
    );

    if (existing.rows[0]?.count !== 0) {
      throw new Error(
        "Native qualification requires an empty execution ledger",
      );
    }
    const admin = await insertUser(pool, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
      name: "E2E Admin",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    });

    await seedPlatformRuntime(pool);
    const scratch = await seedLaunchableProjectFixture(pool, {
      slug: SCRATCH_SLUG,
      projectName: "E2E Acceptance Scratch",
      userId: admin.id,
      repoPath: path.join(RUNTIME_ROOT, "repos", SCRATCH_SLUG),
      defaultRunnerId: CODEX_RUNNER_ID,
    });
    const outDir = path.resolve("e2e/.auth");

    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, "fixtures.json"),
      JSON.stringify({
        adminEmail: ADMIN_EMAIL,
        adminPassword: ADMIN_PASSWORD,
        users: { admin },
        byKey: { scratch },
      }),
      "utf8",
    );
    console.log(
      "seed-native-company-brain: generated one project; no runs or Brain sources",
    );
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((err: unknown) => {
    console.error("seed-e2e failed:", err);
    process.exit(1);
  });
}
