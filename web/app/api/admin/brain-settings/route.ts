import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import pino from "pino";
import { z } from "zod";

import { requireGlobalRole } from "@/lib/authz";
import { assertBrainSchemaApplied } from "@/lib/brain/guard";
import {
  ENV_REF_RE,
  getBrainSettings,
  MAX_EMBEDDING_DIMENSIONS,
  updateBrainSettings,
} from "@/lib/brain/settings";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { privateJson, readPrivateJson } from "@/lib/api/private-json";
import {
  readMemoryAuthoringSettings,
  skillChangeSchema,
} from "@/lib/memory-authoring/settings";

// Admin-only platform Project-Brain embedding + distillation config (ADR-122),
// mirroring the webhook-settings admin route: the singleton
// platform_runtime_settings row. API keys are stored ONLY as env:NAME
// references — never secret values.

const log = pino({
  name: "api-admin-brain-settings",
  level: process.env.LOG_LEVEL ?? "info",
});

function statusForCode(code: string): number {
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

function errorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    const reason = err.details?.reason;

    if (reason === "json_body_too_large") {
      log.warn(
        { reason, status: 413 },
        "[FIX] admin Brain settings body refused",
      );

      return privateJson(
        { code: err.code, message: err.message, details: { reason } },
        413,
      );
    }

    return privateJson(
      {
        code: err.code,
        message: err.message,
        ...(err.details?.reason === "stale_authoring_settings" && {
          details: {
            reason: err.details.reason,
            currentRevision: err.details.currentRevision,
          },
        }),
      },
      statusForCode(err.code),
    );
  }

  log.error(
    { err: err instanceof Error ? err.message : String(err) },
    "admin brain settings error",
  );

  return privateJson({ code: "CRASH", message: "internal error" }, 500);
}

const patchSchema = z
  .object({
    // A URL with embedded credentials would also leak into logs — require a
    // parseable URL shape up front.
    ambientMemoryEnabled: z.boolean().optional(),
    embeddingBaseUrl: z.string().url().nullable().optional(),
    embeddingModel: z.string().min(1).nullable().optional(),
    embeddingDimensions: z
      .number()
      .int()
      .positive()
      .max(MAX_EMBEDDING_DIMENSIONS)
      .nullable()
      .optional(),
    embeddingApiKeyRef: z.string().regex(ENV_REF_RE).nullable().optional(),
    distillBaseUrl: z.string().url().nullable().optional(),
    distillModel: z.string().min(1).nullable().optional(),
    distillApiKeyRef: z.string().regex(ENV_REF_RE).nullable().optional(),
    knowledgeLanguage: z.enum(["en", "ru"]).optional(),
    expectedInstallationRevision: z
      .number()
      .int()
      .positive()
      .max(2147483647)
      .optional(),
    skillChange: skillChangeSchema.optional(),
  })
  .strict();

export async function GET(): Promise<NextResponse> {
  try {
    await requireGlobalRole("admin");
    await assertBrainSchemaApplied(getDb());

    const db = getDb();

    return privateJson({
      ...(await getBrainSettings(db)),
      ...(await readMemoryAuthoringSettings(db)),
    });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  try {
    const admin = await requireGlobalRole("admin");
    const db = getDb();

    await assertBrainSchemaApplied(db);

    const body = await readPrivateJson(req);
    const parsed = patchSchema.safeParse(body);

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        parsed.error.issues[0]?.message ?? "invalid brain settings body",
      );
    }

    const {
      knowledgeLanguage,
      expectedInstallationRevision,
      skillChange,
      ...providerPatch
    } = parsed.data;
    const modifiesAuthoring =
      knowledgeLanguage !== undefined || skillChange !== undefined;

    if (modifiesAuthoring && expectedInstallationRevision === undefined)
      throw new MaisterError(
        "CONFIG",
        "The expected installation revision is required",
      );
    const authoring =
      modifiesAuthoring && expectedInstallationRevision !== undefined
        ? {
            actorUserId: admin.id,
            patch: {
              knowledgeLanguage,
              expectedInstallationRevision,
              skillChange,
            },
          }
        : undefined;

    await readMemoryAuthoringSettings(db);
    const updated = await updateBrainSettings(providerPatch, db, authoring);

    return privateJson({
      ...updated,
      ...(await readMemoryAuthoringSettings(db)),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
