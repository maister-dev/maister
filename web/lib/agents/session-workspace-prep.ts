import "server-only";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { CompanyAgentSessionContext } from "@/lib/agents/company-session-context";
import type { OperationalProbeContext } from "@/lib/agents/operational-diagnostics";
import type { AgentPreparationOwner } from "@/lib/agents/preparation-workspace";
import type { AgentRetryRecipe } from "@/lib/agents/retry-types";
import type {
  ContextMountSnapshot,
  ContextRepoDecl,
} from "@/lib/context-mounts/types";
import type { Project, Run } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  OperationalIntegrityBaseline,
  OperationalResourceKind,
} from "@/lib/run-results/operational-types";
import type { AgentTriggerSource } from "./launch-types";

import { lstat, mkdir } from "node:fs/promises";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { materializeAgentReadOnlySettings } from "@/lib/agents/dirty-watchdog";
import { finalizeAgentRun } from "@/lib/agents/finalization";
import { captureOperationalBaseline } from "@/lib/agents/operational-integrity";
import {
  captureOperationalContextMounts,
  inspectOperationalContexts,
  inspectOperationalRun,
  operationalResourceKind,
} from "@/lib/agents/operational-context";
import { assertPreparationCommit } from "@/lib/agents/preparation-ownership";
import { resolveWorkspaceRefCommittish } from "./workspace-ref-local";
import {
  agentReadOnlyWorkdirPath,
  agentWorkdirPath,
  sharedAgentWorktreePath,
} from "@/lib/agents/workspace-paths";
import {
  prepareContextMounts,
  prepareOperationalContextMounts,
} from "@/lib/context-mounts/launch";
import { agentProjectLinks, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { executeRepositoryGit } from "@/lib/project-config-persistence/git-process";
import { requireLocalProjectPath } from "@/lib/project-source";
import { findSharedTreeWorkspace } from "@/lib/runs/shared-tree";
import { assertTaskAgentPreparationSource } from "@/lib/tasks/launch-agent-execution";
import {
  addDetachedWorktree,
  addWorktree,
  listWorktrees,
  removeWorktree,
  resolveBaseCommit,
  statusPorcelain,
} from "@/lib/worktree";
import { ensureWorktreeProvenance } from "@/lib/worktree-provenance";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

export type SessionDriverRun = Run & {
  acpSessionId: string | null;
  runnerSnapshot: RunnerSnapshot | null;
  runnerId: string | null;
  capabilityAgent: string | null;
  runnerResolutionTier: string | null;
};

export type SessionPreparationWorkspace = Readonly<{
  cwd: string;
  repoPath: string | null;
  resourceKind: OperationalResourceKind;
}>;

export type SessionCompanyWorkspace =
  | Readonly<{
      ownerKind: "company";
      companyId: string;
      cwd: string;
      runtimePath: string;
      repoPath?: null;
      resourceKind: OperationalResourceKind;
    }>
  | Readonly<{
      cwd: string;
      repoPath: string;
      resourceKind: OperationalResourceKind;
      runtimePath?: string;
    }>
  | null;

export type WorkspaceCheckoutResult =
  | Readonly<{ finalized: true }>
  | Readonly<{
      finalized: false;
      cwd: string | null;
      snapshot: RunnerSnapshot;
      preparationCommit: string | null;
    }>;

export async function prepareAttachedContextMounts(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  agentId: string;
  project: Project | undefined;
  companyContext: CompanyAgentSessionContext | null;
}): Promise<ContextMountSnapshot[]> {
  if (args.companyContext || !args.project) return [];

  // ADR-157 (T30): read-only sibling-repo mounts for a platform-agent run. The
  // declaration is the PROJECT ATTACHMENT's `context_repos` — the definition's
  // `recommended` bindings are prefill for the attach dialog only and can never
  // name a real project by themselves (package slugs are not portable).
  // D11: no launching user exists here, so consent was the attach-time admin
  // action (`authorizeContextRepos` on the attach route) — not re-checked.
  // FLAT single-table read (V14): a multi-table select mis-maps same-named
  // columns in the app runtime.
  const contextRepoLinks = await args.db
    .select({ contextRepos: agentProjectLinks.contextRepos })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.agentId, args.agentId),
        eq(agentProjectLinks.projectId, args.project.id),
      ),
    );

  const prepare =
    args.run.agentKind === "operational"
      ? prepareOperationalContextMounts
      : prepareContextMounts;

  return prepare({
    db: args.db,
    runId: args.runId,
    consumingProjectSlug: args.project.slug,
    decls: contextRepoLinks[0]?.contextRepos as ContextRepoDecl[] | null,
    consent: { kind: "attach-time" },
  });
}

export async function verifyAcceptedWorktreeCheckout(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  cwd: string;
  project: Project;
  retryRecipe: AgentRetryRecipe | null;
  preparation: AgentPreparationOwner | null;
  preparationCommit: string | null;
  verifiedWritableResumeHead?: string | null;
}): Promise<string | null> {
  const {
    db,
    run,
    runId,
    cwd,
    project,
    retryRecipe,
    preparation,
    verifiedWritableResumeHead,
  } = args;
  let preparationCommit = args.preparationCommit;
  const replacementWorktree =
    retryRecipe?.version === 2 ? retryRecipe.replacement?.worktree : undefined;

  if (!(
    (run.taskLaunchIntentId || replacementWorktree) &&
    (run.agentWorkspace ?? "none") === "worktree"
  ))
    return preparationCommit;

  const sharedOwner =
    run.workspaceMode === "shared" && run.rootRunId
      ? await findSharedTreeWorkspace(db, run.rootRunId)
      : null;
  const [ownedWorkspace] = await db
    .select()
    .from(workspaces)
    .where(
      sharedOwner
        ? eq(workspaces.id, sharedOwner.id)
        : eq(workspaces.runId, runId),
    );

  if (
    !ownedWorkspace ||
    ownedWorkspace.removedAt ||
    !ownedWorkspace.baseCommit ||
    !ownedWorkspace.parentRepoPath ||
    !ownedWorkspace.branch ||
    ownedWorkspace.worktreePath !== cwd
  )
    throw new MaisterError(
      "PRECONDITION",
      "Accepted agent workspace identity is incomplete",
      {
        details: {
          reason: verifiedWritableResumeHead
            ? "resumed_worktree_missing"
            : "launch_workspace_changed",
        },
      },
    );

  // T20 (ADR-256): on a verified writable primary resume, NEVER recreate a
  // missing worktree, NEVER reset HEAD, and NEVER demand a pristine baseCommit
  // checkout — preserve the exact parked local commits and dirty files.
  if (verifiedWritableResumeHead) {
    const existing = (await listWorktrees(ownedWorkspace.parentRepoPath)).find(
      (tree) => tree.path === cwd,
    );

    if (!existing) {
      throw new MaisterError(
        "PRECONDITION",
        "The parked writable worktree is missing; checkpoint preserved",
        { details: { reason: "resumed_worktree_missing" } },
      );
    }
    await preparation?.advance({
      phase: "checkout_ready",
      ...(preparation.operation.resolvedCommit === null
        ? { resolvedCommit: verifiedWritableResumeHead }
        : {}),
    });

    return verifiedWritableResumeHead;
  }
  if (replacementWorktree) {
    const [sameRepository] = (
      await db.execute(sql`
      SELECT task_launch_admission_digest(to_jsonb(${project.repoPath}::text))=${replacementWorktree.repositorySha256} AS matches
    `)
    ).rows;

    if (
      sameRepository?.matches !== true ||
      ownedWorkspace.parentRepoPath !== project.repoPath ||
      ownedWorkspace.baseCommit !== replacementWorktree.baseCommit ||
      ownedWorkspace.baseBranch !== replacementWorktree.baseBranch
    )
      throw new MaisterError(
        "PRECONDITION",
        "The replacement worktree no longer matches its admitted source",
        {
          details: { reason: "launch_workspace_changed" },
        },
      );
  }
  const existing = (await listWorktrees(ownedWorkspace.parentRepoPath)).find(
    (tree) => tree.path === cwd,
  );

  if (!existing && run.workspaceMode === "shared")
    throw new MaisterError(
      "PRECONDITION",
      "Preserve the missing shared agent checkout for root-owner recovery",
      { details: { reason: "launch_workspace_changed" } },
    );
  if (!existing) {
    await preparation?.advance({
      phase: "claimed",
      resolvedCommit: ownedWorkspace.baseCommit,
    });
    await addWorktree({
      projectRepoPath: ownedWorkspace.parentRepoPath,
      worktreePath: cwd,
      branch: ownedWorkspace.branch,
      startPoint: ownedWorkspace.baseCommit,
      provenance: {
        version: 2,
        runId,
        parentRepoPath: ownedWorkspace.parentRepoPath,
        projectId: project.id,
        branch: ownedWorkspace.branch,
        workspaceKind: "agent",
        createdAt: new Date().toISOString(),
      },
    });
  }
  await ensureWorktreeProvenance({
    worktreePath: cwd,
    metadata: { runId: sharedOwner?.runId ?? runId },
  });
  if (
    run.workspaceMode !== "shared" &&
    !run.operationalIntegrityBaseline &&
    ((await resolveBaseCommit({
      projectRepoPath: cwd,
      baseRef: "HEAD",
    })) !== ownedWorkspace.baseCommit ||
      (await statusPorcelain({ worktreePath: cwd })).trim())
  )
    throw new MaisterError(
      "PRECONDITION",
      "Preserve the accepted agent checkout; its pristine identity changed",
      { details: { reason: "launch_workspace_changed" } },
    );
  const currentCommit = sharedOwner
    ? await resolveBaseCommit({ projectRepoPath: cwd, baseRef: "HEAD" })
    : ownedWorkspace.baseCommit;

  await preparation?.advance({
    phase: "checkout_ready",
    resolvedCommit: currentCommit,
  });
  preparationCommit = currentCommit;

  return preparationCommit;
}

async function resolveAndCaptureOperationalBaseline(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  agentId: string;
  cwd: string;
  project: Project | undefined;
  companyContext: CompanyAgentSessionContext | null;
  companyWorkspace: SessionCompanyWorkspace;
  preparation: AgentPreparationOwner | null;
  preparationWorkspace: SessionPreparationWorkspace | null;
  preparationCommit: string | null;
  preparationContext: OperationalProbeContext;
  existingBaseline: OperationalIntegrityBaseline | null;
  verifiedWritableResumeHead?: string | null;
}): Promise<{
  integrityBaseline: OperationalIntegrityBaseline | null;
  contextMounts: ContextMountSnapshot[];
}> {
  const {
    db,
    run,
    runId,
    agentId,
    cwd,
    project,
    companyContext,
    companyWorkspace,
    preparation,
    preparationWorkspace,
    preparationCommit,
    preparationContext,
    verifiedWritableResumeHead,
  } = args;
  let integrityBaseline = args.existingBaseline;
  let contextMounts = run.contextMounts ?? [];

  if (verifiedWritableResumeHead) {
    return { integrityBaseline, contextMounts };
  }

  if (run.agentKind === "operational" && !integrityBaseline) {
    if (contextMounts.length > 0)
      throw new MaisterError(
        "PRECONDITION",
        "Operational context mounts have no frozen baseline; preserve them for diagnosis before retrying",
        { details: { reason: "operational_context_baseline_missing" } },
      );
    contextMounts = await prepareAttachedContextMounts({
      db,
      run,
      runId,
      agentId,
      project,
      companyContext,
    });
  }

  if (
    run.agentKind === "operational" ||
    (run.taskLaunchIntentId && !integrityBaseline)
  ) {
    if (integrityBaseline) {
      assertPreparationCommit(preparationCommit, integrityBaseline.head);
      const verdict =
        integrityBaseline.generation > 0
          ? await inspectOperationalRun(
              db,
              { ...run, contextMounts },
              "dispatch",
            )
          : await inspectOperationalContexts(
              db,
              {
                ...run,
                contextMounts,
              },
              "dispatch",
            );

      if (verdict.verdict !== "clean")
        throw new MaisterError(
          "PRECONDITION",
          "operational workspace changed before continuation",
          {
            details: {
              reason: "operational_integrity_refused",
              reasons: verdict.reasonCodes,
              integrityLimit: verdict.integrityLimit,
            },
          },
        );
    } else {
      if (run.taskLaunchIntentId)
        await assertTaskAgentPreparationSource(db, run);
      const baseline = await captureOperationalBaseline(
        db,
        cwd,
        preparationWorkspace?.resourceKind ?? operationalResourceKind(run),
        {
          legacyEphemeral: run.agentKind !== "operational",
          context: {
            ...preparationContext,
            stage: "baseline",
          },
        },
      );

      assertPreparationCommit(preparationCommit, baseline.head);
      const publishedBaseline: OperationalIntegrityBaseline = {
        ...baseline,
        owner:
          companyWorkspace && "ownerKind" in companyWorkspace
            ? {
                kind: "company",
                companyId: companyWorkspace.companyId,
                runId,
                cwd,
                runtimePath: companyWorkspace.runtimePath,
              }
            : {
                cwd,
                repoPath: requireLocalProjectPath(
                  preparationWorkspace?.repoPath ?? project?.repoPath ?? null,
                  "agents/launch:baseline",
                ),
                projectSlug: project?.slug ?? "",
              },
        contextMounts: await captureOperationalContextMounts(db, contextMounts),
      };

      integrityBaseline = publishedBaseline;
      await preparation?.publishBaseline(publishedBaseline);
    }
    if (run.operationalIntegrityBaseline && integrityBaseline)
      await preparation?.advance({
        phase: "baseline_ready",
        generation: integrityBaseline.generation,
      });
  }

  return { integrityBaseline, contextMounts };
}

async function verifyExistingPreparationCheckout(
  cwd: string,
  committish: string,
): Promise<void> {
  const options = {
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
  };
  const head = await executeRepositoryGit(
    cwd,
    ["rev-parse", "--verify", "HEAD"],
    options,
  );
  const status = await executeRepositoryGit(
    cwd,
    ["status", "--porcelain=v1", "--untracked-files=all", "--ignored"],
    options,
  );

  if (head.stdout.trim() !== committish || status.stdout.length > 0)
    throw new MaisterError(
      "PRECONDITION",
      "Preserve the checkout; its pristine preparation identity cannot be verified",
      {
        details: {
          reason: "operational_preparation_inventory_required",
        },
      },
    );
}

async function verifyReplacementReadOnlyCheckout(
  cwd: string | null,
  commit: string,
): Promise<string> {
  if (!cwd)
    throw new MaisterError(
      "PRECONDITION",
      "The replacement checkout has no local owner",
      {
        details: { reason: "launch_workspace_changed" },
      },
    );
  assertPreparationCommit(
    commit,
    await resolveBaseCommit({ projectRepoPath: cwd, baseRef: "HEAD" }),
  );
  if ((await statusPorcelain({ worktreePath: cwd })).trim())
    throw new MaisterError(
      "PRECONDITION",
      "The read-only replacement checkout must remain clean",
      {
        details: { reason: "launch_workspace_changed" },
      },
    );

  return commit;
}

async function resolveWorktreeCwd(
  db: ExecutionDb,
  run: SessionDriverRun,
  runId: string,
  project: Project,
  preparationWorkspace: SessionPreparationWorkspace | null,
): Promise<string> {
  // M37 Phase 10 (ADR-099): a shared-mode child resolves the tree from its
  // root_run_id (a reusing sibling has NO workspaces row of its own — the
  // allocator owns it under the UNIQUE worktree_path), so the shared path is
  // computed deterministically rather than read back.
  if (run.workspaceMode === "shared" && run.rootRunId) {
    return (
      preparationWorkspace?.cwd ??
      sharedAgentWorktreePath(project.slug, run.rootRunId)
    );
  }

  const wsRows = await db
    .select({ worktreePath: workspaces.worktreePath })
    .from(workspaces)
    .where(eq(workspaces.runId, runId));

  return (
    preparationWorkspace?.cwd ??
    wsRows[0]?.worktreePath ??
    agentWorkdirPath(project.slug, runId)
  );
}

export async function prepareLocalWorkspaceCheckout(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  agentId: string;
  assignmentId: string | null;
  project: Project | undefined;
  effective: EffectiveAgentDefinition;
  workspace: "none" | "repo_read" | "worktree";
  addressedWorkspace: { id: string } | undefined;
  companyWorkspace: SessionCompanyWorkspace;
  retryRecipe: AgentRetryRecipe | null;
  preparation: AgentPreparationOwner | null;
  preparationWorkspace: SessionPreparationWorkspace | null;
  preparationCommit: string | null;
  verifiedWritableResumeHead?: string | null;
}): Promise<WorkspaceCheckoutResult> {
  const {
    db,
    run,
    runId,
    agentId,
    assignmentId,
    project,
    effective,
    workspace,
    addressedWorkspace,
    companyWorkspace,
    retryRecipe,
    preparation,
    preparationWorkspace,
    verifiedWritableResumeHead,
  } = args;
  let preparationCommit = args.preparationCommit;
  const replacementReadOnly =
    retryRecipe?.version === 2 ? retryRecipe.replacement?.readOnly : undefined;

  if (
    replacementReadOnly &&
    [project?.repoPath, preparationWorkspace?.repoPath].some(
      (repoPath) =>
        contentDigest(repoPath) !== replacementReadOnly.repositorySha256,
    )
  )
    throw new MaisterError(
      "PRECONDITION",
      "The read-only replacement repository changed after admission",
      {
        details: { reason: "launch_workspace_changed" },
      },
    );

  let cwd: string | null;

  if (addressedWorkspace) {
    cwd = null;
  } else if (companyWorkspace) {
    cwd = companyWorkspace.cwd;
    await mkdir(cwd, { recursive: true });
  } else {
    if (!project) {
      throw new MaisterError("PRECONDITION", "Project context missing");
    }

    if (workspace === "repo_read" && effective.parsed.workspaceRef) {
      // ADR-090 rework: ephemeral detached checkout at the trigger-derived ref
      // — the user's checkout is never switched; removed at the terminal choke.
      cwd =
        preparationWorkspace?.cwd ??
        agentReadOnlyWorkdirPath(project.slug, runId);
      if (replacementReadOnly) preparationCommit = replacementReadOnly.commit;

      try {
        if (!(
          (run.agentKind === "operational" || run.taskLaunchIntentId) &&
          run.operationalIntegrityBaseline
        )) {
          const committish =
            replacementReadOnly?.commit ??
            preparation?.operation.resolvedCommit ??
            (await resolveWorkspaceRefCommittish(db, {
              agentId,
              projectId: project.id,
              workspaceRef: effective.parsed.workspaceRef,
              taskQualificationSnapshot: run.taskQualificationSnapshot,
              repoPath: requireLocalProjectPath(
                project.repoPath,
                "agents/launch",
              ),
              trigger: {
                source: run.triggerSource as AgentTriggerSource,
                eventId: run.triggerEventId,
                payload: run.triggerPayload as Record<string, unknown> | null,
              },
            }));

          if (preparation) {
            preparationCommit = committish;
            let existing = false;

            try {
              await lstat(cwd);
              existing = true;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            }
            if (existing && !preparation.previous?.resolvedCommit)
              throw new MaisterError(
                "PRECONDITION",
                "Preserve the unowned checkout and inspect its preparation history before retrying",
                {
                  details: {
                    reason: "operational_preparation_inventory_required",
                  },
                },
              );
            if (existing)
              await verifyExistingPreparationCheckout(cwd, committish);
            await preparation.advance({
              phase: "claimed",
              resolvedCommit: committish,
            });
            if (!existing)
              await addDetachedWorktree({
                projectRepoPath: requireLocalProjectPath(
                  project.repoPath,
                  "agents/launch",
                ),
                worktreePath: cwd,
                committish,
              });
            await preparation.advance({
              phase: "checkout_ready",
              resolvedCommit: committish,
            });
          } else {
            await removeWorktree({
              projectRepoPath: requireLocalProjectPath(
                project.repoPath,
                "agents/launch",
              ),
              worktreePath: cwd,
              force: true,
            });
            await addDetachedWorktree({
              projectRepoPath: requireLocalProjectPath(
                project.repoPath,
                "agents/launch",
              ),
              worktreePath: cwd,
              committish,
            });
          }
        }
      } catch (err) {
        if (preparation) throw err;
        log.error(
          { runId, err: err instanceof Error ? err.message : String(err) },
          "agent read-only checkout failed",
        );
        await finalizeAgentRun(runId, "Failed", {
          db,
          expectedAssignmentId: assignmentId,
          reason: "repo_read_checkout_failed",
        });

        return { finalized: true };
      }
    } else if (workspace === "repo_read") {
      cwd =
        preparationWorkspace?.cwd ??
        requireLocalProjectPath(project.repoPath, "agents/launch");
      if (replacementReadOnly) {
        preparationCommit = await verifyReplacementReadOnlyCheckout(
          cwd,
          replacementReadOnly.commit,
        );
      }
    } else if (workspace === "worktree") {
      cwd = await resolveWorktreeCwd(
        db,
        run,
        runId,
        project,
        preparationWorkspace,
      );
    } else {
      cwd = preparationWorkspace?.cwd ?? agentWorkdirPath(project.slug, runId);
      await mkdir(cwd, { recursive: true });
    }

    if (cwd !== null) {
      preparationCommit = await verifyAcceptedWorktreeCheckout({
        db,
        run,
        runId,
        cwd,
        project,
        retryRecipe,
        preparation,
        preparationCommit,
        verifiedWritableResumeHead,
      });
    }
  }

  const snapshot = run.runnerSnapshot;

  if (!snapshot) {
    await finalizeAgentRun(runId, "Failed", {
      db,
      expectedAssignmentId: assignmentId,
      reason: "run has no runner snapshot",
    });

    return { finalized: true };
  }

  return {
    finalized: false,
    cwd,
    snapshot,
    preparationCommit,
  };
}

export async function prepareOperationalBaselineAndReadOnly(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  agentId: string;
  cwd: string | null;
  project: Project | undefined;
  snapshot: RunnerSnapshot;
  workspace: "none" | "repo_read" | "worktree";
  companyContext: CompanyAgentSessionContext | null;
  companyWorkspace: SessionCompanyWorkspace;
  preparation: AgentPreparationOwner | null;
  preparationWorkspace: SessionPreparationWorkspace | null;
  preparationCommit: string | null;
  preparationContext: OperationalProbeContext;
  existingBaseline: OperationalIntegrityBaseline | null;
  verifiedWritableResumeHead?: string | null;
}): Promise<OperationalIntegrityBaseline | null> {
  const {
    db,
    run,
    runId,
    agentId,
    cwd,
    project,
    snapshot,
    workspace,
    companyContext,
    companyWorkspace,
    preparation,
    preparationWorkspace,
    preparationCommit,
    preparationContext,
    existingBaseline,
    verifiedWritableResumeHead,
  } = args;
  const { integrityBaseline } = cwd
    ? await resolveAndCaptureOperationalBaseline({
        db,
        run,
        runId,
        agentId,
        cwd,
        project,
        companyContext,
        companyWorkspace,
        preparation,
        preparationWorkspace,
        preparationCommit,
        preparationContext,
        existingBaseline,
        verifiedWritableResumeHead,
      })
    : { integrityBaseline: existingBaseline };

  // ADR-090 L2 (materialize-only): instructed deny rules in the session
  // cwd; manifest-tracked and restored at the terminal choke point.
  if (cwd && workspace !== "worktree") {
    await materializeAgentReadOnlySettings(
      cwd,
      snapshot.adapter as AdapterId,
      runId,
      companyWorkspace ? snapshot.model : undefined,
    ).catch((err: unknown) => {
      if (run.agentKind === "operational") throw err;
      log.warn(
        { runId, err: err instanceof Error ? err.message : String(err) },
        "L2 materialization failed — L1/L3 carry the contract",
      );
    });
  }

  return integrityBaseline;
}
