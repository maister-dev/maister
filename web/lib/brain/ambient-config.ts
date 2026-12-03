import "server-only";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { BRAIN_POLICY } from "./policy";

const log = pino({
  name: "brain:ambient-config",
  level: process.env.LOG_LEVEL ?? "info",
});

const warnedInvalidEnv = new Set<string>();

function boundedIntFromEnv(
  envName: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[envName];

  if (!raw || raw.trim().length === 0) return fallback;

  const parsed = Number(raw);

  if (!Number.isInteger(parsed) || parsed < 1) {
    if (!warnedInvalidEnv.has(envName)) {
      warnedInvalidEnv.add(envName);
      log.warn(
        { envName, fallback },
        "[AmbientContext.limits] invalid integer env value — using default",
      );
    }

    return fallback;
  }

  return Math.min(max, Math.max(min, parsed));
}

export type AmbientConfigDb = {
  execute(query: SQL): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export interface AmbientRuntimeLimits {
  readonly maxChars: number;
  readonly timeoutMs: number;
  readonly maxFacts: number;
  readonly maxExcerptChars: number;
  readonly failureTtlMs: number;
}

export function getAmbientRuntimeLimits(): AmbientRuntimeLimits {
  return {
    maxChars: boundedIntFromEnv(
      "MAISTER_AMBIENT_MEMORY_MAX_CHARS",
      BRAIN_POLICY.ambientDefaultMaxChars,
      200,
      32_000,
    ),
    timeoutMs: boundedIntFromEnv(
      "MAISTER_AMBIENT_MEMORY_TIMEOUT_MS",
      BRAIN_POLICY.ambientDefaultTimeoutMs,
      100,
      30_000,
    ),
    maxFacts: BRAIN_POLICY.ambientMaxFacts,
    maxExcerptChars: BRAIN_POLICY.ambientMaxExcerptChars,
    failureTtlMs: BRAIN_POLICY.ambientFailureTtlMs,
  };
}

export interface AmbientPolicyResolution {
  readonly effective: boolean;
  readonly platformDefault: boolean;
  readonly projectDefault: boolean | null;
  readonly flowOrAgentDefault: boolean | null;
  readonly runOverride: boolean | null;
}

/**
 * Inheritance: platform_runtime_settings.ambient_memory_enabled (default true)
 *   -> projects.ambient_memory_enabled (null = inherit)
 *   -> flow/agent default (null = inherit)
 *   -> runs.brain_context / launch override (null = inherit, false = opt-out, true = opt-in)
 * Platform false kill switch overrides project/flow defaults and even runOverride=true.
 */
export async function resolveAmbientMemoryEnabled(
  db: AmbientConfigDb,
  input: {
    projectId?: string | null;
    flowOrAgentDefault?: boolean | null;
    runOverride?: boolean | null;
  },
): Promise<AmbientPolicyResolution> {
  const platformRes = await db.execute(
    sql`SELECT ambient_memory_enabled FROM platform_runtime_settings WHERE id = 'singleton' LIMIT 1`,
  );
  const rawPlatform = platformRes.rows[0]?.ambient_memory_enabled;
  const platformDefault = rawPlatform === false ? false : true;

  let projectDefault: boolean | null = null;

  if (typeof input.projectId === "string" && input.projectId.length > 0) {
    const projectRes = await db.execute(
      sql`SELECT ambient_memory_enabled FROM projects WHERE id = ${input.projectId} LIMIT 1`,
    );
    const rawProject = projectRes.rows[0]?.ambient_memory_enabled;

    if (rawProject === true) projectDefault = true;
    else if (rawProject === false) projectDefault = false;
  }

  const flowOrAgentDefault =
    input.flowOrAgentDefault === undefined ? null : input.flowOrAgentDefault;
  const runOverride =
    input.runOverride === undefined ? null : input.runOverride;

  let effective: boolean;

  if (!platformDefault) {
    effective = false;
  } else if (runOverride !== null) {
    effective = runOverride;
  } else if (flowOrAgentDefault !== null) {
    effective = flowOrAgentDefault;
  } else if (projectDefault !== null) {
    effective = projectDefault;
  } else {
    effective = platformDefault;
  }

  log.debug(
    {
      projectId: input.projectId ?? null,
      runOverride,
      flowOrAgentDefault,
      projectDefault,
      platformDefault,
      effective,
    },
    "[AmbientContext.resolvePolicy] ambient memory policy resolved",
  );

  return {
    effective,
    platformDefault,
    projectDefault,
    flowOrAgentDefault,
    runOverride,
  };
}

export async function resolveLaunchBrainContext(
  db: AmbientConfigDb,
  input: {
    projectId?: string | null;
    flowOrAgentDefault?: boolean | null;
    runOverride?: boolean | null;
  },
): Promise<boolean> {
  const resolution = await resolveAmbientMemoryEnabled(db, input);

  return resolution.effective;
}
