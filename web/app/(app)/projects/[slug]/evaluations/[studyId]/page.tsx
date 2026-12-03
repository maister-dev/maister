import type {
  ExecutionView,
  ParticipantView,
  VerdictView,
} from "@/components/evaluations/study-lab";
import type { Metadata } from "next";
import type { ReactElement } from "react";

import { ArrowLeftIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { ProjectTabs } from "@/components/board/project-tabs";
import { StudyLab } from "@/components/evaluations/study-lab";
import { getProjectRole, getSessionUser } from "@/lib/authz";
import { isProjectBrainIndexingAvailable } from "@/lib/brain/availability";
import { getBoardTaskCount } from "@/lib/queries/board";
import {
  listComparableTaskRuns,
  listEnabledProfiles,
  listStudyExecutions,
  loadControlledLaunchContext,
} from "@/lib/evaluations/lab-queries";
import {
  getStudyForProject,
  listParticipants,
} from "@/lib/evaluations/studies";
import { listVerdicts } from "@/lib/evaluations/verdicts";
import { MaisterError } from "@/lib/errors";
import { getProjectBySlug } from "@/lib/queries/project";

interface PageProps {
  params: Promise<{ slug: string; studyId: string }>;
}

function canManage(role: string): boolean {
  return role === "owner" || role === "admin" || role === "member";
}

// Standardization is `manageProjectEvaluationOverrides` (admin). Global admins
// map to "owner" on this page; project admins are "admin".
function canStandardize(role: string): boolean {
  return role === "owner" || role === "admin";
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("nav");

  return { title: t("evaluations") };
}

export default async function StudyDetailPage({
  params,
}: PageProps): Promise<ReactElement> {
  const { slug, studyId } = await params;
  const user = await getSessionUser();

  if (!user) notFound();

  const project = await getProjectBySlug(slug);

  if (!project || project.archivedAt) notFound();

  const role =
    user.role === "admin" ? "owner" : await getProjectRole(user.id, project.id);

  if (role === null) notFound();

  let study: Record<string, unknown>;

  try {
    study = await getStudyForProject({ studyId, projectId: project.id });
  } catch (err) {
    // A cross-project or unknown study id is hidden as 404 (ownership guard).
    if (err instanceof MaisterError && err.code === "PRECONDITION") notFound();
    throw err;
  }

  const t = await getTranslations("evaluationsLab");
  const [
    participantRows,
    executionRows,
    profiles,
    comparableRuns,
    verdictRows,
    controlledLaunch,
    boardCount,
    showBrain,
  ] = await Promise.all([
    listParticipants(studyId),
    listStudyExecutions(studyId),
    listEnabledProfiles(),
    listComparableTaskRuns(study.taskId as string),
    listVerdicts(studyId),
    loadControlledLaunchContext({
      studyId,
      projectId: project.id,
      taskId: (study.taskId as string | null) ?? null,
      status: study.status as string,
    }),
    getBoardTaskCount(project.id),
    isProjectBrainIndexingAvailable(project),
  ]);

  const participants: ParticipantView[] = participantRows
    .filter((row) => !row.removedAt)
    .map((row) => ({
      id: row.id as string,
      label: row.label as string,
      sourceType: row.sourceType as "observed" | "launched",
      runId: (row.runId as string | null) ?? null,
      runStatus:
        ((row.runIdentity as { status?: string } | null)?.status as
          string | undefined) ?? null,
    }));

  const verdicts: VerdictView[] = verdictRows.map((row) => ({
    id: row.id as string,
    outcome: row.outcome as string,
    createdAt:
      row.createdAt instanceof Date ? row.createdAt.toISOString() : null,
  }));

  // Explicit field mapping (like participants/verdicts): only what the lab
  // renders crosses the RSC boundary — `dispersion`/`requestedAt` stay behind.
  const executions: ExecutionView[] = executionRows.map((row) => ({
    id: row.id,
    status: row.status,
    terminalReason: row.terminalReason,
    methodQualifiedId: row.methodQualifiedId,
    aggregate: row.aggregate
      ? {
          displayTotal: row.aggregate.displayTotal,
          perCriterion: row.aggregate.perCriterion,
          warnings: row.aggregate.warnings,
        }
      : null,
    tournament: row.tournament,
  }));

  return (
    <div className="w-full px-6 py-8">
      <ProjectTabs
        active="evaluations"
        boardCount={boardCount}
        showBrain={showBrain}
        slug={slug}
      />
      <div className="mb-2">
        <Link
          className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-mute hover:text-ink"
          href={`/projects/${slug}/evaluations`}
        >
          <ArrowLeftIcon aria-hidden="true" className="h-3.5 w-3.5" />
          {t("backToStudies")}
        </Link>
      </div>

      <StudyLab
        canConclude={canManage(role)}
        canManage={canManage(role)}
        canStandardize={canStandardize(role)}
        comparableRuns={comparableRuns}
        controlledLaunch={controlledLaunch}
        executions={executions}
        participants={participants}
        profiles={profiles}
        slug={slug}
        study={{
          id: study.id as string,
          title: study.title as string,
          status: study.status as string,
          version: study.version as number,
        }}
        verdicts={verdicts}
      />
    </div>
  );
}
