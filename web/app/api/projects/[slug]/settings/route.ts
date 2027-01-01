import "server-only";

import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertBrainSchemaApplied } from "@/lib/brain/guard";
import { saveBrainAutonomyConfig } from "@/lib/brain/autonomy";
import { reconcileBrainIndexJobs } from "@/lib/brain/settings";
import {
  applyBrainIndexingProfile,
  enqueueAllBrainSourcesReindex,
  seedDefaultBrainSourcesForFirstSetup,
} from "@/lib/brain/sources";
import { BRAIN_INDEXING_PROFILE_VALUES } from "@/lib/brain/indexing-profiles";
import {
  saveBrainHomeResolution,
  type BrainHomeResolution,
} from "@/lib/brain/home-resolution";
import { getDb } from "@/lib/db/client";
import { platformAcpRunners, projects, tasks } from "@/lib/db/schema";
import { lockProjectSettingsGrant } from "@/lib/project-action-authority";
import { configMutationError } from "@/lib/project-config-persistence/mutation-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  assertDeliveryPolicyRestrictions,
  projectDeliveryPolicyRestrictionsSchema,
  storedDeliveryPolicySchema,
} from "@/lib/runs/delivery-policy";
import {
  resolveAllowAgentAutoLaunch,
  taskQueueSettingsSchema,
} from "@/lib/tasks/queue-settings";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { autoPromotionConfigSchema } from "@/lib/auto-promotion/config";
import { projectCompletionPatchSchema } from "@/lib/auto-promotion/completion-policy";
import { setProjectCompletion } from "@/lib/auto-promotion/completion-settings";
import {
  type SettingsSubmission,
  isolationSettingsError,
  parseIsolationPatch,
  readSettingsBody,
  writeProjectIsolation,
} from "@/lib/execution-isolation/settings";

const log = pino({
  name: "api-project-settings",
  level: process.env.LOG_LEVEL ?? "info",
});

const patchBodySchema = z
  .object({
    isolation: z.unknown().optional(),
    taskQualificationPolicy: z
      .enum(["legacy", "required"])
      .nullable()
      .optional(),
    runnerId: z.string().min(1).nullable().optional(),
    deliveryPolicyDefault: storedDeliveryPolicySchema.nullable().optional(),
    deliveryPolicyRestrictions: projectDeliveryPolicyRestrictionsSchema
      .nullable()
      .optional(),
    // ADR-121 §4.3: per-project queue settings. `null` clears the override (env
    // defaults apply). `.strict()` + `maxInFlightAuto.min(1)` reject bad input → 422.
    taskQueueSettings: taskQueueSettingsSchema.nullable().optional(),
    expectedTaskQueueSettings: taskQueueSettingsSchema.nullable().optional(),
    // ADR-122: toggle the Project Brain for this repo.
    brainEnabled: z.boolean().optional(),
    knowledgeLanguage: z.enum(["en", "ru"]).nullable().optional(),
    suggestLessonsFromTaskRuns: z.boolean().optional(),
    ambientMemoryEnabled: z.boolean().nullable().optional(),
    // ADR-126: auto-promotion lane config. `null` clears to shipped defaults +
    // master OFF. `.strict()` rejects unknown keys → 422.
    autoPromotion: autoPromotionConfigSchema.nullable().optional(),
    autonomousCompletion: projectCompletionPatchSchema.optional(),
    // ADR-141: branch-sync defaults. `syncStrategyDefault` is non-nullable
    // (clear = back to "rebase"); `syncRunnerId` null clears the resolver-runner
    // override (launch-time resolver chain applies).
    syncStrategyDefault: z.enum(["rebase", "merge"]).optional(),
    syncRunnerId: z.string().min(1).nullable().optional(),
    homeResolution: z
      .object({
        decision: z.enum(["owned", "indexed"]).optional(),
        direction: z.enum(["owned", "indexed"]).optional(),
      })
      .strict()
      .optional(),
    brainIndexingProfile: z.enum(BRAIN_INDEXING_PROFILE_VALUES).optional(),
    projectionFlowId: z.string().min(1).nullable().optional(),
    autonomyDefaults: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

type RouteParams = { params: Promise<{ slug: string }> };

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 422;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    default:
      return 500;
  }
}

function errorResponse(
  err: unknown,
  slug: string,
  submitted: SettingsSubmission,
): NextResponse {
  const failure = configMutationError(err);

  if (isMaisterError(failure)) {
    return NextResponse.json(
      submitted === null || submitted.isolation !== undefined
        ? isolationSettingsError(failure)
        : {
            code: failure.code,
            message: failure.message,
            ...(failure.details ? { details: failure.details } : {}),
          },
      { status: httpStatusForCode(failure.code) },
    );
  }

  log.error(
    { slug, errorType: failure instanceof Error ? failure.name : "unknown" },
    "project settings API error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

export async function PATCH(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug } = await params;
  let submitted: SettingsSubmission = null;

  try {
    // Auth-first (Codex-4): authenticate + resolve + authorize BEFORE touching the
    // request body, so an unauthenticated caller gets 401/403 and can never probe
    // the body schema or force body parsing via a validation error.
    const actor = await requireActiveSession();

    const db = getDb();
    const projectRows = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, slug));
    const project = projectRows[0];

    if (!project || project.archivedAt) {
      throw new MaisterError("PRECONDITION", `project not found: ${slug}`);
    }

    await requireProjectAction(project.id, "editSettings");
    const body = await readSettingsBody(req, patchBodySchema);

    submitted = body;
    const isolationPatch =
      body.isolation === undefined
        ? undefined
        : parseIsolationPatch(body.isolation);

    async function assertRunnerUsable(runnerId: string): Promise<void> {
      const runnerRows = await db
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, runnerId));
      const runner = runnerRows[0];

      if (!runner) {
        throw new MaisterError(
          "PRECONDITION",
          `ACP runner not found: ${runnerId}`,
        );
      }
      if (runner.enabled === false) {
        throw new MaisterError(
          "PRECONDITION",
          `ACP runner is disabled: ${runnerId}`,
        );
      }
      if (runner.readinessStatus !== "Ready") {
        throw new MaisterError(
          "PRECONDITION",
          `ACP runner is not ready: ${runnerId}`,
        );
      }
    }

    if (body.runnerId !== undefined && body.runnerId !== null) {
      await assertRunnerUsable(body.runnerId);
    }

    // ADR-141: the resolver-runner override must clear the same catalog gate as
    // the default runner (null clears the override, no gate).
    if (body.syncRunnerId !== undefined && body.syncRunnerId !== null) {
      await assertRunnerUsable(body.syncRunnerId);
    }

    // ADR-234 lexical-first activation: Project Brain requires only that the Brain
    // migration lineage is applied (no embedding or distill_model gate).
    if (
      body.brainEnabled === true ||
      body.homeResolution !== undefined ||
      body.brainIndexingProfile !== undefined ||
      body.projectionFlowId !== undefined ||
      body.autonomyDefaults !== undefined
    ) {
      // A Postgres database that never ran `db:migrate:brain` refuses with the exact command
      // instead of letting harvest/recall hit raw 42P01s post-enable.
      await assertBrainSchemaApplied(db);
    }

    const update: PgUpdateSetSource<typeof projects> = {};

    if (body.taskQualificationPolicy !== undefined) {
      update.taskQualificationOverride = body.taskQualificationPolicy;
    }
    if (body.runnerId !== undefined) {
      update.defaultRunnerId = body.runnerId;
    }
    if (body.deliveryPolicyDefault !== undefined) {
      update.deliveryPolicyDefault = body.deliveryPolicyDefault;
    }
    if (body.deliveryPolicyRestrictions !== undefined) {
      update.deliveryPolicyRestrictions = body.deliveryPolicyRestrictions;
    }

    const nextDeliveryPolicyDefault =
      body.deliveryPolicyDefault !== undefined
        ? body.deliveryPolicyDefault
        : project.deliveryPolicyDefault;
    const nextDeliveryPolicyRestrictions =
      body.deliveryPolicyRestrictions !== undefined
        ? body.deliveryPolicyRestrictions
        : project.deliveryPolicyRestrictions;

    if (nextDeliveryPolicyDefault && nextDeliveryPolicyRestrictions) {
      assertDeliveryPolicyRestrictions({
        policy: {
          ...nextDeliveryPolicyDefault,
          targetBranch:
            nextDeliveryPolicyDefault.targetBranch ?? project.mainBranch,
        },
        projectMainBranch: project.mainBranch,
        projectRestrictions: nextDeliveryPolicyRestrictions,
      });
    }
    if (body.expectedTaskQueueSettings !== undefined && body.taskQueueSettings === undefined) {
      throw new MaisterError("CONFIG", "Expected queue settings require a queue update");
    }
    if (body.taskQueueSettings !== undefined) {
      update.taskQueueSettings = body.taskQueueSettings;
    }
    if (body.brainEnabled !== undefined) {
      update.brainEnabled = body.brainEnabled;
    }
    if (body.knowledgeLanguage !== undefined)
      update.knowledgeLanguage = body.knowledgeLanguage;
    if (body.suggestLessonsFromTaskRuns !== undefined) {
      update.lessonSuggestionGeneration = body.suggestLessonsFromTaskRuns
        ? sql`coalesce(${projects.lessonSuggestionGeneration},gen_random_uuid()::text)`
        : null;
      update.lessonSuggestionEnabledAt = body.suggestLessonsFromTaskRuns
        ? sql`coalesce(${projects.lessonSuggestionEnabledAt},clock_timestamp())`
        : null;
    }
    if (body.ambientMemoryEnabled !== undefined) {
      update.ambientMemoryEnabled = body.ambientMemoryEnabled;
    }
    // SET/CLEAR symmetry: null clears to defaults+OFF, a config sets it.
    if (body.autoPromotion !== undefined) {
      update.autoPromotion = body.autoPromotion;
    }
    if (body.syncStrategyDefault !== undefined) {
      update.syncStrategyDefault = body.syncStrategyDefault;
    }
    if (body.syncRunnerId !== undefined) {
      update.syncRunnerId = body.syncRunnerId;
    }

    if (
      Object.keys(update).length === 0 &&
      isolationPatch === undefined &&
      body.autonomousCompletion === undefined &&
      body.homeResolution === undefined &&
      body.brainIndexingProfile === undefined &&
      body.projectionFlowId === undefined &&
      body.autonomyDefaults === undefined
    ) {
      throw new MaisterError("CONFIG", "PATCH body contains no settings");
    }

    const { completionSettings, isolation } = await db.transaction(
      async (tx) => {
        if (!(await lockProjectSettingsGrant(tx, project.id, actor.id)))
          throw new MaisterError("UNAUTHORIZED", "Cannot edit project settings");

        // The queue editor replaces all overrides. Compare the original JSONB
        // under the project lock before any section writes or task disarming.
        if (body.expectedTaskQueueSettings !== undefined) {
          const expected = body.expectedTaskQueueSettings === null
            ? null
            : JSON.stringify(body.expectedTaskQueueSettings);
          const [current] = await tx.select({ id: projects.id }).from(projects)
            .where(and(
              eq(projects.id, project.id),
              sql`${projects.taskQueueSettings} IS NOT DISTINCT FROM ${expected}::jsonb`,
            ))
            .for("update");

          if (!current) {
            log.debug({ projectId: project.id }, "queue settings changed before save");
            throw new MaisterError("CONFLICT", "Reload the changed task queue settings before saving", {
              details: { reason: "task_queue_settings_changed" },
            });
          }
        }

        const isolation =
          isolationPatch === undefined
            ? undefined
            : await writeProjectIsolation(
                tx,
                project.id,
                actor.id,
                isolationPatch,
              );
        const completion =
          body.autonomousCompletion === undefined
            ? undefined
            : await setProjectCompletion(
                tx,
                project.id,
                actor.id,
                body.autonomousCompletion,
              );

        if (Object.keys(update).length > 0) {
          await tx
            .update(projects)
            .set(update)
            .where(eq(projects.id, project.id));
        }

        // ADR-255 (P5/DAR-06) + F16: turning off project-level automatic
        // direct-agent launch disarms ALL non-terminal (Backlog + InFlight
        // failure-backoff) armed agent tasks so re-enabling later never
        // triggers a delayed dispatch of a stale arm.
        // Canonical lock order (under projects FOR UPDATE): sorted
        // lockTaskLaunchReservation ASC -> tasks ORDER BY id FOR UPDATE -> UPDATE.
        if (
          body.taskQueueSettings !== undefined &&
          !resolveAllowAgentAutoLaunch({
            taskQueueSettings: body.taskQueueSettings,
          })
        ) {
          const armedRows = await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.projectId, project.id),
                inArray(tasks.status, ["Backlog", "InFlight"]),
                isNotNull(tasks.assignedAgentLinkId),
                eq(tasks.launchMode, "auto"),
              ),
            )
            .orderBy(asc(tasks.id));

          if (armedRows.length > 0) {
            const armedTaskIds = armedRows.map((row) => row.id);

            for (const taskId of armedTaskIds) {
              await lockTaskLaunchReservation(tx, taskId);
            }
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(
                and(
                  eq(tasks.projectId, project.id),
                  inArray(tasks.id, armedTaskIds),
                ),
              )
              .orderBy(asc(tasks.id))
              .for("update");
            const disarmed = await tx
              .update(tasks)
              .set({
                launchMode: null,
                launchArmedAt: null,
                queueClaimedAt: null,
              })
              .where(
                and(
                  eq(tasks.projectId, project.id),
                  inArray(tasks.id, armedTaskIds),
                  inArray(tasks.status, ["Backlog", "InFlight"]),
                  isNotNull(tasks.assignedAgentLinkId),
                  eq(tasks.launchMode, "auto"),
                ),
              )
              .returning({ id: tasks.id });

            if (disarmed.length > 0) {
              log.info(
                {
                  projectId: project.id,
                  disarmedCount: disarmed.length,
                  reason: "project_agent_auto_launch_disabled",
                },
                "agent-automatic-tasks-disarmed",
              );
            }
          }
        }

        if (body.homeResolution !== undefined) {
          await saveBrainHomeResolution(
            tx,
            project.id,
            body.homeResolution as BrainHomeResolution,
          );
        }

        if (
          body.projectionFlowId !== undefined ||
          body.autonomyDefaults !== undefined
        ) {
          await saveBrainAutonomyConfig(tx, project.id, {
            projectionFlowId: body.projectionFlowId,
            autonomyDefaults: body.autonomyDefaults,
          });
        }

        if (body.brainEnabled === true) {
          await seedDefaultBrainSourcesForFirstSetup(tx, project.id);
        }

        if (body.brainIndexingProfile !== undefined) {
          await applyBrainIndexingProfile(tx, {
            projectId: project.id,
            profile: body.brainIndexingProfile,
          });
        }

        return { completionSettings: completion, isolation };
      },
    );

    // ADR-122: a project re-enabled AFTER a generation switch has old-generation
    // embeddings only — reconcile-enqueue a reindex job so its vector leg
    // catches up (no-op when coverage is current or a job is already live).
    // Best-effort: the settings-save reconcile + reindex sweep are the belt.
    const brainEnabledAfter =
      body.brainEnabled === undefined
        ? Boolean(project.brainEnabled)
        : body.brainEnabled;

    if (brainEnabledAfter && body.brainIndexingProfile !== undefined) {
      try {
        await enqueueAllBrainSourcesReindex(db, {
          projectId: project.id,
          reason: "manual",
        });
      } catch (err) {
        log.warn(
          {
            projectId: project.id,
            err: err instanceof Error ? err.message : String(err),
          },
          "brain source reindex enqueue after profile save failed",
        );
      }
    }

    if (body.brainEnabled === true) {
      try {
        await enqueueAllBrainSourcesReindex(db, {
          projectId: project.id,
          reason: "manual",
        });
        await reconcileBrainIndexJobs(db, {
          projectId: project.id,
          reason: "manual",
        });
      } catch (err) {
        log.warn(
          {
            projectId: project.id,
            err: err instanceof Error ? err.message : String(err),
          },
          "brain reindex reconcile on enable failed (sweep will catch up)",
        );
      }
    }

    log.info(
      {
        projectId: project.id,
        ...(isolation
          ? { isolationRevision: isolation.revision, actorId: actor.id }
          : {}),
        runnerId: body.runnerId,
        deliveryPolicyDefault: body.deliveryPolicyDefault,
        ...(body.taskQueueSettings !== undefined
          ? {
              allowAgentAutoLaunch: resolveAllowAgentAutoLaunch({
                taskQueueSettings: body.taskQueueSettings,
              }),
            }
          : {}),
        homeResolutionChanged: body.homeResolution !== undefined,
        ambientMemoryEnabled: body.ambientMemoryEnabled,
        brainIndexingProfileChanged: body.brainIndexingProfile !== undefined,
        projectionFlowChanged: body.projectionFlowId !== undefined,
        autonomyPolicyChanged: body.autonomyDefaults !== undefined,
        ...(completionSettings
          ? {
              autonomousCompletionRevision: completionSettings.revision,
              actorId: actor.id,
            }
          : {}),
      },
      "project settings updated",
    );

    return NextResponse.json({
      ok: true,
      projectId: project.id,
      ...(isolation ? { isolation } : {}),
      ...(completionSettings
        ? { autonomousCompletion: completionSettings }
        : {}),
      taskQualificationPolicy: {
        version: 1,
        baseline: project.taskQualificationBaseline,
        override:
          body.taskQualificationPolicy === undefined
            ? project.taskQualificationOverride
            : body.taskQualificationPolicy,
        mode:
          (body.taskQualificationPolicy === undefined
            ? project.taskQualificationOverride
            : body.taskQualificationPolicy) ??
          project.taskQualificationBaseline,
      },
      defaultRunnerId:
        body.runnerId === undefined ? project.defaultRunnerId : body.runnerId,
      deliveryPolicyDefault: nextDeliveryPolicyDefault,
      deliveryPolicyRestrictions: nextDeliveryPolicyRestrictions,
      taskQueueSettings:
        body.taskQueueSettings === undefined
          ? project.taskQueueSettings
          : body.taskQueueSettings,
      autoPromotion:
        body.autoPromotion === undefined
          ? project.autoPromotion
          : body.autoPromotion,
      syncStrategyDefault:
        body.syncStrategyDefault === undefined
          ? project.syncStrategyDefault
          : body.syncStrategyDefault,
      syncRunnerId:
        body.syncRunnerId === undefined
          ? project.syncRunnerId
          : body.syncRunnerId,
      homeResolution: body.homeResolution,
      brainIndexingProfile: body.brainIndexingProfile,
      projectionFlowId: body.projectionFlowId,
      autonomyDefaults: body.autonomyDefaults,
    });
  } catch (err) {
    return errorResponse(err, slug, submitted);
  }
}
