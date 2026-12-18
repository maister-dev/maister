import "server-only";

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";

import { eq, or } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { requireGlobalRole } from "@/lib/authz";
import { loadProjectConfig, parseProjectConfig } from "@/lib/config";
import { serializeProjectConfig } from "@/lib/packages/yaml-writeback";
import { getDb } from "@/lib/db/client";
import { projects } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { registrationDependencies } from "@/lib/project-dependencies/registration";
import {
  cleanRegistrationDirectory,
  createRegistrationDirectory,
  type OwnedDirectory,
} from "@/lib/registration-directory";
import { withRegistrationLock } from "@/lib/registration-lock";
import { deriveTaskKey, TASK_KEY_REGEX } from "@/lib/social/task-key";
import {
  gitInit,
  resolveProjectSource,
  type ResolvedSource,
} from "@/lib/repo-source";
import { getDefaultBranch } from "@/lib/worktree";

import {
  deriveSlug,
  isUniqueViolation,
  lockRegistrationDecision,
  requireRegistrationRunner,
  writeRegistration,
} from "@/lib/project-registration";
import { PROJECT_NAME_MAX_LENGTH } from "@/lib/project-slug";
import { registerRemoteProject } from "@/lib/remote-registration";
import { privateJson, readPrivateJson } from "@/lib/api/private-json";
import {
  assertRegistrationOrigin,
  registrationError,
} from "./registrations/responses";

const log = pino({
  name: "api-projects",
  level: process.env.LOG_LEVEL ?? "info",
});

// `repoUrl`/`target` are body-controlled and flow into filesystem reads + git
// clone. Deep path/URL validation lives in resolveProjectSource (sink-invariant
// rule). The slug is derived server-side from project.name — never from the body.
const postBodySchema = z
  .object({
    sourceKind: z.literal("local").optional(),
    repoUrl: z.string().min(1).max(2048).optional(),
    target: z.string().min(1).max(4096).optional(),
    // The body name initializes runtime defaults only when the repo has no
    // maister.yaml; an existing manifest remains authoritative.
    name: z.string().min(1).max(PROJECT_NAME_MAX_LENGTH).optional(),
    // ADR-078 D2: body-controlled but regex allow-listed; names no path and
    // no cross-resource lookup — it becomes an attribute of the new project.
    taskKey: z
      .string()
      .regex(TASK_KEY_REGEX, "task key must match ^[A-Z][A-Z0-9]{1,9}$")
      .optional(),
    // ADR-093: onboarding mode — optional; absent infers clone (repoUrl) /
    // existing (target). "new" must be explicit (greenfield mkdir + git init).
    mode: z.enum(["clone", "existing", "new"]).optional(),
    // ADR-093: one-off HTTPS token (NEVER persisted) — answered to git's
    // credential prompt via askpass; only used for an http(s) clone.
    token: z.string().min(1).max(512).optional(),
  })
  .refine((b) => Boolean(b.repoUrl || b.target), "provide repoUrl or target");

function authRefusalReason(code: string): string | undefined {
  switch (code) {
    case "UNAUTHENTICATED":
      return "session_required";
    case "UNAUTHORIZED":
      return "registration_forbidden";
    case "PASSWORD_CHANGE_REQUIRED":
      return "password_change_required";
    case "ACCOUNT_INACTIVE":
      return "account_inactive";
    default:
      return undefined;
  }
}

function errorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    // ADR-093: surface the advisory clone { reason, detail } (when present) so
    // the UI can map reason -> a specific remediation. UI still branches on code.
    const details = err.details ?? {};
    const status =
      details.reason === "json_body_too_large"
        ? 413
        : httpStatusForCode(err.code);
    const reason =
      "reason" in details ? details.reason : authRefusalReason(err.code);

    return NextResponse.json(
      {
        status,
        code: err.code,
        message: err.message,
        ...(reason !== undefined ? { reason } : {}),
        ...("detail" in details ? { detail: details.detail } : {}),
      },
      { status },
    );
  }
  log.error(
    { errorType: err instanceof Error ? err.name : "unknown" },
    "POST /api/projects unhandled error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    case "CONFIG":
      return 422;
    case "FLOW_INSTALL":
      return 502;
    default:
      return 500;
  }
}

// [FIX] Codex F3: only a genuinely missing file may be bootstrapped. A
// present-but-unreadable manifest (EACCES/EPERM) or transient I/O error fails
// fast as CONFIG; it must never be mistaken for an absent configuration.
async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);

    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    if (code === "ENOENT" || code === "ENOTDIR") return false;

    throw new MaisterError(
      "CONFIG",
      `cannot stat ${p}: ${(err as Error).message}`,
    );
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    // [FIX] Codex F4: authenticate/authorize BEFORE parsing the body, so an
    // unauthenticated/unauthorized caller gets 401/403 — not a schema-specific
    // 422 that leaks the route contract before the auth gate.
    const admin = await requireGlobalRole("admin");

    // Reject cross-origin browser requests before parsing any body bytes.
    const secFetchSite = req.headers.get("sec-fetch-site");
    if (
      req.headers.has("origin") ||
      (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none")
    ) {
      try {
        assertRegistrationOrigin(req);
      } catch (error) {
        return registrationError(error);
      }
    }

    let body: z.infer<typeof postBodySchema>;

    let raw: unknown;

    try {
      raw = await readPrivateJson(req);
    } catch (err) {
      if (isMaisterError(err) && err.details?.reason === "json_body_too_large") {
        return errorResponse(err);
      }
      throw new MaisterError(
        "CONFIG",
        `invalid POST body: ${(err as Error).message}`,
      );
    }

    if (
      raw &&
      typeof raw === "object" &&
      "mode" in raw &&
      raw.mode === "remote"
    ) {
      try {
        assertRegistrationOrigin(req);
        return privateJson(
          await registerRemoteProject(getDb(), admin.id, raw),
          201,
        );
      } catch (error) {
        return registrationError(error);
      }
    }

    try {
      body = postBodySchema.parse(raw);
    } catch (err) {
      throw new MaisterError(
        "CONFIG",
        `invalid POST body: ${(err as Error).message}`,
      );
    }

    // Serialize the clone+register critical section so two concurrent
    // registrations can't race on the same derived target (TOCTOU).
    return await withRegistrationLock(async () => {
      const resolved = await resolveProjectSource(body);

      let accepted;

      try {
        accepted = await register(resolved, admin.id, body.taskKey, body.name);
      } catch (err) {
        if (resolved.ownedDirectory && !isUnknownCommit(err))
          await cleanRegistrationDirectory(resolved.ownedDirectory);
        throw err;
      }

      return NextResponse.json(accepted, { status: 201 });
    });
  } catch (err) {
    return errorResponse(err);
  }
}

function isUnknownCommit(err: unknown): boolean {
  return (
    isMaisterError(err) && err.details?.reason === "registration_commit_unknown"
  );
}

async function register(
  resolved: ResolvedSource,
  adminId: string,
  explicitTaskKey?: string,
  explicitName?: string,
): Promise<{
  projectId: string;
  slug: string;
  gitStatus: ResolvedSource["gitStatus"];
}> {
  const maisterYamlPath = path.join(resolved.dir, "maister.yaml");

  log.info(
    { dir: resolved.dir, gitStatus: resolved.gitStatus, userId: adminId },
    "register project start",
  );

  const manifestPresent = await pathExists(maisterYamlPath);
  const config = manifestPresent
    ? await loadProjectConfig(maisterYamlPath)
    : parseProjectConfig(
        serializeProjectConfig({
          name: explicitName?.trim() || path.basename(resolved.dir),
          mainBranch: await getDefaultBranch(resolved.dir),
          branchPrefix: "maister/",
          defaultRunnerId: null,
          promotionMode: null,
        }),
        "registration defaults",
      );

  log.info(
    { manifestPresent, dir: resolved.dir },
    "project registration configuration resolved",
  );

  const slug = deriveSlug(config.project.name);
  const repoPath = resolved.dir;

  const db = getDb();
  const declarations = registrationDependencies(config);

  // ADR-078 D2: explicit key wins, else derive from the project name. A
  // collision (explicit OR derived) refuses registration — auto-uniquify
  // exists only in the migration backfill.
  const taskKey = explicitTaskKey ?? deriveTaskKey(config.project.name, slug);

  log.info(
    { slug, taskKey, source: explicitTaskKey ? "explicit" : "derived" },
    "task key assigned",
  );

  // Phase (b): slug / repo_path / task_key uniqueness. Collision → CONFLICT (409).
  const collisions = await db
    .select({
      slug: projects.slug,
      repoPath: projects.repoPath,
      taskKey: projects.taskKey,
    })
    .from(projects)
    .where(
      or(
        eq(projects.slug, slug),
        eq(projects.repoPath, repoPath),
        eq(projects.taskKey, taskKey),
      ),
    );

  if (collisions.length > 0) {
    const taskKeyTaken = collisions.some(
      (c: { taskKey: string }) => c.taskKey === taskKey,
    );

    log.warn(
      { slug, repoPath, taskKey, taskKeyTaken, collisions: collisions.length },
      "register project collision",
    );
    throw new MaisterError(
      "CONFLICT",
      taskKeyTaken
        ? `task key "${taskKey}" already registered`
        : `project slug "${slug}" or repo_path "${repoPath}" already registered`,
    );
  }

  const projectId = randomUUID();
  const defaultRunnerId = config.project.default_runner ?? null;

  await requireRegistrationRunner(db, defaultRunnerId);

  // Phase (c): project + runner binding + owner membership in
  // ONE transaction (atomic — a crash mid-way leaves no owner-less project).
  let gitDirectory: OwnedDirectory | undefined;
  let readyToCommit = false;

  try {
    if (resolved.gitStatus === "initialized") {
      gitDirectory = await createRegistrationDirectory(
        path.join(resolved.dir, ".git"),
      );
      await gitInit(resolved.dir);
    }

    await db.transaction(async (tx) => {
      await lockRegistrationDecision(tx, projectId);
      await writeRegistration(tx, {
        projectId,
        adminId,
        slug,
        taskKey,
        config,
        declarations,
        source: {
          sourceKind: resolved.sourceKind,
          repoPath,
          repoUrl: resolved.repoUrl,
          provider: resolved.provider,
          maisterYamlPath: manifestPresent ? maisterYamlPath : null,
        },
      });
      readyToCommit = true;
    });
  } catch (err) {
    if (readyToCommit) {
      // Wait for the original transaction to finish before interpreting a missing row.
      // A lost COMMIT acknowledgment can otherwise destroy a successfully accepted clone.
      try {
        const row = await db.transaction(async (tx) => {
          await lockRegistrationDecision(tx, projectId);
          const [accepted] = await tx
            .select({
              slug: projects.slug,
              repoPath: projects.repoPath,
              repoUrl: projects.repoUrl,
            })
            .from(projects)
            .where(eq(projects.id, projectId));

          return accepted;
        });

        if (row) {
          if (
            row.slug === slug &&
            row.repoPath === repoPath &&
            row.repoUrl === resolved.repoUrl
          )
            return { projectId, slug, gitStatus: resolved.gitStatus };
          throw new MaisterError(
            "CONFLICT",
            "Registration identity changed during recovery.",
          );
        }
      } catch (cause) {
        log.error(
          { projectId, slug },
          "registration outcome unavailable; retaining source",
        );
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Could not verify the registration outcome. Check the project before retrying.",
          {
            cause: cause instanceof Error ? cause : undefined,
            details: { reason: "registration_commit_unknown" },
          },
        );
      }
    }
    if (gitDirectory) await cleanRegistrationDirectory(gitDirectory);
    if (isUniqueViolation(err)) {
      throw new MaisterError(
        "CONFLICT",
        `project slug "${slug}", repo_path "${repoPath}", or task key "${taskKey}" already registered`,
      );
    }
    throw err;
  }

  log.info(
    {
      projectId,
      slug,
      repoPath,
      provider: resolved.provider,
      gitStatus: resolved.gitStatus,
    },
    "register project success",
  );

  return { slug, projectId, gitStatus: resolved.gitStatus };
}
