import "server-only";
import type { Db } from "./execution-host/db";
import type { RegistrationIntent } from "./project-registration-intent";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import { registrationLocator } from "../../runtime/execution-host-registration";
import { detectProvider } from "../../runtime/repository-url";
import { parseProjectConfig } from "./config";
import {
  projectRegistrationIntents as intents,
  projectHostOperations as operations,
} from "./db/schema";
import { MaisterError } from "./errors";
import { isMaisterErrorCode } from "../../runtime/maister-error";
import { isRegistrationReason } from "./registration-refusal";
import { databaseNow } from "./execution-host/enrollment/invitations";
import { reconcileProjectOperation } from "./execution-host/project-operation-recovery";
import { projectSlugSchema } from "./flow-paths";
import { serializeProjectConfig } from "./packages/yaml-writeback";
import { registrationDependencies } from "./project-dependencies/registration";
import {
  deriveSlug,
  isUniqueViolation,
  lockRegistrationDecision,
  requireRegistrationRunner,
  writeRegistration,
} from "./project-registration";
import {
  activeInspection,
  authorizeRegistration,
  confirmationKey,
  lockRegistrationIntent,
  queueInspection,
  registrationPreview,
  staleRegistration,
} from "./project-registration-intent";
import { PROJECT_NAME_MAX_LENGTH } from "./project-slug";
import { registrationBinding } from "./registration-binding";
import { withRegistrationLock } from "./registration-lock";
import { TASK_KEY_REGEX } from "./social/task-key";

const log = pino({ name: "remote-registration" });
const fields = {
  mode: z.literal("remote"),
  intentId: z.string().min(1).max(128),
  previewRevision: z.number().int().positive(),
  previewDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  slug: projectSlugSchema,
  taskKey: z.string().regex(TASK_KEY_REGEX),
};
const confirmation = z.discriminatedUnion("manifestDecision", [
  z.strictObject({ ...fields, manifestDecision: z.literal("import") }),
  z.strictObject({
    ...fields,
    manifestDecision: z.literal("defaults"),
    name: z.string().max(PROJECT_NAME_MAX_LENGTH).trim().min(1),
  }),
]);
type Confirmation = z.infer<typeof confirmation>;
function invalid(): never {
  throw new MaisterError("PRECONDITION", "Invalid project confirmation", {
    details: { reason: "invalid_project_request" },
  });
}
function registrationConfig(i: RegistrationIntent, body: Confirmation) {
  const preview = registrationPreview(i);
  if (
    preview.previewDigest !== body.previewDigest ||
    preview.previewRevision !== body.previewRevision
  )
    staleRegistration();
  const mainBranch = preview.ref.slice("refs/heads/".length);
  if (!preview.ref.startsWith("refs/heads/") || !mainBranch)
    staleRegistration();
  if (body.manifestDecision === "defaults") {
    return parseProjectConfig(
      serializeProjectConfig({
        name: body.name,
        mainBranch,
        branchPrefix: "maister/",
        defaultRunnerId: null,
        promotionMode: null,
      }),
      "registration defaults",
    );
  }
  if (preview.manifestState !== "present") invalid();
  const raw = i.manifestSnapshot?.raw;
  if (
    typeof raw !== "string" ||
    createHash("sha256").update(raw).digest("hex") !== preview.manifest.sha256
  )
    staleRegistration();
  const parsed = parseProjectConfig(raw, "maister.yaml");
  // Inspection only authorized the observed default ref.
  return { ...parsed, project: { ...parsed.project, main_branch: mainBranch } };
}

async function decision(
  db: Db,
  actor: string,
  body: Confirmation,
  digest: string,
) {
  const i = await lockRegistrationIntent(db, body.intentId);
  await authorizeRegistration(db, i, actor);
  if (i.state === "committed") {
    if (i.confirmationDigest !== digest)
      staleRegistration("idempotency_payload_mismatch");
    return { intent: i, committed: true as const };
  }
  if (i.state === "expired") staleRegistration("registration_intent_expired");
  if (i.state === "pending_consent")
    throw new MaisterError("UNAUTHORIZED", "Consent required", {
      details: { reason: "registration_consent_required" },
    });
  if (i.state === "failed") {
    if (
      i.errorReason &&
      i.errorReason !== "registration_preview_stale" &&
      isRegistrationReason(i.errorReason)
    ) {
      const code =
        i.errorCode && isMaisterErrorCode(i.errorCode)
          ? i.errorCode
          : i.errorReason === "source_access_revoked"
            ? "UNAUTHORIZED"
            : i.errorReason === "source_unavailable" ||
                i.errorReason === "effect_unconfirmed" ||
                i.errorReason === "project_operation_busy"
              ? "EXECUTOR_UNAVAILABLE"
              : i.errorReason === "source_manifest_invalid" ||
                  i.errorReason === "source_locator_unapproved"
                ? "CONFIG"
                : "PRECONDITION";
      throw new MaisterError(code, "Remote registration confirmation failed", {
        details: { reason: i.errorReason },
      });
    }
    staleRegistration();
  }
  if (i.state !== "reviewed") staleRegistration();
  const config = registrationConfig(i, body);
  if (deriveSlug(config.project.name) !== body.slug) invalid();
  const declarations = registrationDependencies(config);
  if (declarations.some((d) => !registrationLocator(d.desired.source)))
    throw new MaisterError(
      "CONFIG",
      "Remote dependency requires an approved Git source",
      { details: { reason: "source_locator_unapproved" } },
    );
  await requireRegistrationRunner(db, config.project.default_runner ?? null);
  return { intent: i, committed: false as const, config, declarations };
}

export async function registerRemoteProject(
  db: Db,
  actor: string,
  input: unknown,
) {
  const parsed = confirmation.safeParse(input);
  if (!parsed.success) invalid();
  const body = parsed.data;
  const digest = workspaceEvidenceDigest([
    "remote-registration.v1",
    actor,
    body,
  ]);
  const reservation = await db.transaction(async (tx) => {
    const current = await decision(tx, actor, body, digest);
    if (current.committed) return { intent: current.intent };
    const operationId = await queueInspection(tx, current.intent, {
      confirmationDigest: digest,
    });
    return { operationId, intent: current.intent };
  });
  const projectId = reservation.intent.reservedProjectId;
  if (reservation.operationId) {
    const operationId = reservation.operationId;
    // The connector may need another Web replica to redeem its signed window.
    // Never wait for that work under either registration lock.
    await reconcileProjectOperation(db, operationId);
    try {
      await withRegistrationLock(() =>
        db.transaction(async (tx) => {
          await lockRegistrationDecision(tx, projectId);
          const current = await decision(tx, actor, body, digest);
          if (current.committed) return;
          const { intent: i, config, declarations } = current;
          const [op] = await tx
            .select()
            .from(operations)
            .where(eq(operations.id, operationId));
          if (
            !op ||
            op.registrationIntentId !== i.id ||
            op.scopedKey !== confirmationKey(i, digest) ||
            op.deadlineAt <= (await databaseNow(tx))
          )
            staleRegistration();
          if (op.state !== "succeeded")
            throw new MaisterError(
              "EXECUTOR_UNAVAILABLE",
              "Confirmation pending",
              { details: { reason: "project_operation_busy" } },
            );
          await activeInspection(tx, op);
          await writeRegistration(tx, {
            projectId,
            adminId: actor,
            slug: body.slug,
            taskKey: body.taskKey,
            config,
            declarations,
            source: {
              sourceKind: "remote",
              repoPath: null,
              repoUrl: i.locator,
              maisterYamlPath: null,
              provider: detectProvider(i.locator),
              sourceLocatorDigest: i.locatorDigest,
              defaultExecutionHostId: null,
              executionHostAutoPlacement: false,
            },
          });
          await tx
            .update(intents)
            .set({
              state: "committed",
              committedProjectId: projectId,
              confirmationDigest: digest,
              manifestSnapshot: null,
              updatedAt: await databaseNow(tx),
            })
            .where(eq(intents.id, i.id));
        }),
      );
      log.info(
        { projectId, intentId: body.intentId, operationId },
        "registration committed",
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      log.warn(
        { intentId: body.intentId, operationId },
        "registration uniqueness conflict",
      );
      throw new MaisterError(
        "CONFLICT",
        "Registration conflicts with an existing project",
        { details: { reason: "non_run_operation_conflict" } },
      );
    }
  }
  const { binding } = await registrationBinding(db, reservation.intent);
  return { projectId, binding };
}
