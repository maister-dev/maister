import { readFileSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { ExecutorAgent } from "./types";

import { mkdir, readFile, rename } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import { ConversationSmokeV1Schema, type ConversationSmokeV1 } from "../../runtime/conversation-smoke";
import { MAX_ATTESTED_RUNNER_PROFILES, runnerSmokeProfileDigestPattern } from "../../runtime/runner-smoke-profile";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import {
  getAdapterRuntime,
  listAdapterRuntimes,
} from "./adapter-registry";

export const namedRunnerSmokeFailure = "Named runner model access check did not complete";

const AdapterSmokeEvidenceSchema = z
  .object({
    status: z.enum(["ok", "skipped", "error"]),
    reason: z.string().min(1).optional(),
    checkedAt: z.string().datetime(),
    protocolVersion: z.number().int().positive().optional(),
  })
  .strict();

const VersionedSmokeEvidenceSchema = AdapterSmokeEvidenceSchema.extend({
  probeVersion: z.number().int().positive().optional(),
}).strict();

// ADR-182: whether the smoke's `initialize` advertised steering. Optional, so
// every existing v2 cache still parses without a version bump.
const SteeringSmokeEvidenceSchema = z
  .object({
    supported: z.boolean(),
    checkedAt: z.string().datetime(),
  })
  .strict();

export const AttestedRunnerProfileSchema = z.strictObject({
  profileDigest: z.string().regex(runnerSmokeProfileDigestPattern), checkedAt: z.iso.datetime(),
});

const NativeSubagentProhibitionEvidenceSchema = VersionedSmokeEvidenceSchema.extend({
  hostId: z.string().min(1).optional(),
  adapterVersion: z.string().min(1).optional(),
  mode: z.enum(["native", "isolated"]).optional(),
  policyDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  resumeVerified: z.boolean().optional(),
}).strict();

const AdapterSmokeCacheEntrySchema = AdapterSmokeEvidenceSchema.extend({
  readOnlySession: VersionedSmokeEvidenceSchema.optional(),
  // ADR-130: cached evidence that capability_guard enforcement is safe at the seam.
  capabilityEnforcement: VersionedSmokeEvidenceSchema.optional(),
  // ADR-255 (P6/EDGE-DAD-01): cached evidence that native subagent prohibition
  // denies child execution before spawn and after resume on this host/adapter tuple.
  nativeSubagentProhibition: NativeSubagentProhibitionEvidenceSchema.optional(),
  steering: SteeringSmokeEvidenceSchema.optional(),
  attestedRunnerProfiles: z.array(AttestedRunnerProfileSchema).max(MAX_ATTESTED_RUNNER_PROFILES).optional(),
}).strict();

const AdapterSmokeAdaptersShape = {
  claude: AdapterSmokeCacheEntrySchema.optional(),
  codex: AdapterSmokeCacheEntrySchema.optional(),
  gemini: AdapterSmokeCacheEntrySchema.optional(),
  opencode: AdapterSmokeCacheEntrySchema.optional(),
  mimo: AdapterSmokeCacheEntrySchema.optional(),
  agy: AdapterSmokeCacheEntrySchema.optional(),
} satisfies Record<ExecutorAgent, z.ZodOptional<typeof AdapterSmokeCacheEntrySchema>>;

const AdapterSmokeAdaptersSchema = z
  .object(AdapterSmokeAdaptersShape)
  .strict();

const AdapterSmokeCacheV1Schema = z
  .object({
    version: z.literal(1),
    adapters: AdapterSmokeAdaptersSchema,
  })
  .strict();

const AdapterSmokeCacheV2Schema = z
  .object({
    version: z.literal(2),
    adapters: AdapterSmokeAdaptersSchema,
  })
  .strict();

const AdapterSmokeCacheSchema = z.union([
  AdapterSmokeCacheV1Schema,
  AdapterSmokeCacheV2Schema,
]);

type AdapterSmokeCacheEntry = z.infer<typeof AdapterSmokeCacheEntrySchema>;
type AdapterSmokeEvidence = z.infer<typeof AdapterSmokeEvidenceSchema>;

export type AdapterSmokeStatus =
  "not_required" | "pending" | AdapterSmokeCacheEntry["status"];

export type AdapterSmokeNativeSubagentDiagnostic = {
  readonly status: AdapterSmokeStatus | "stale";
  readonly reason: string | null;
  readonly checkedAt: string | null;
  readonly probeVersion: number | null;
  readonly hostId: string | null;
  readonly adapterVersion: string | null;
  readonly mode: "native" | "isolated" | null;
  readonly policyDigest: string | null;
  readonly resumeVerified: boolean | null;
  readonly staleReason: "probe_contract" | "freshness" | null;
};

export type AdapterSmokeDiagnostic = {
  readonly status: AdapterSmokeStatus;
  readonly reason: string | null;
  readonly checkedAt: string | null;
  readonly protocolVersion: number | null;
  readonly readOnlySession: AdapterSmokeDimensionDiagnostic;
  readonly capabilityEnforcement: AdapterSmokeCapabilityDiagnostic;
  readonly nativeSubagentProhibition?: AdapterSmokeNativeSubagentDiagnostic;
  readonly steering: AdapterSteeringDiagnostic;
  readonly attestedRunnerProfiles?: readonly z.infer<typeof AttestedRunnerProfileSchema>[];
};

// ADR-182: informational only — `supported: null` means no smoke evidence.
export type AdapterSteeringDiagnostic = {
  readonly supported: boolean | null;
  readonly checkedAt: string | null;
};

type AdapterSmokeDimensionDiagnosticBase = {
  readonly reason: string | null;
  readonly checkedAt: string | null;
  readonly protocolVersion: number | null;
  readonly probeVersion: number | null;
};

type NonStaleAdapterSmokeDimensionDiagnostic =
  AdapterSmokeDimensionDiagnosticBase & {
    readonly status: AdapterSmokeStatus;
    readonly staleReason: null;
  };

export type AdapterSmokeDimensionDiagnostic =
  | NonStaleAdapterSmokeDimensionDiagnostic
  | (AdapterSmokeDimensionDiagnosticBase & {
      readonly status: "stale";
      readonly staleReason: "probe_contract" | "freshness";
    });

// ADR-130: stale probe contracts are pending; the public diagnostic shape stays compatible.
export type AdapterSmokeCapabilityDiagnostic = {
  readonly status: AdapterSmokeStatus;
  readonly reason: string | null;
  readonly checkedAt: string | null;
  readonly protocolVersion: number | null;
};

export type AdapterSmokeCacheRead = {
  readonly entries: Partial<Record<ExecutorAgent, AdapterSmokeCacheEntry>>;
  readonly error: string | null;
  readonly cacheVersion?: 1 | 2;
};

export type AdapterSmokeCacheWriteEntry = {
  readonly adapter: ExecutorAgent;
  readonly status: AdapterSmokeEvidence["status"];
  readonly reason?: string;
  readonly protocolVersion?: number;
  readonly readOnlySession?: {
    readonly status: AdapterSmokeEvidence["status"];
    readonly reason?: string;
    readonly protocolVersion?: number;
  };
  readonly capabilityEnforcement?: {
    readonly status: AdapterSmokeEvidence["status"];
    readonly reason?: string;
    readonly protocolVersion?: number;
  };
  readonly steering?: { readonly supported: boolean };
  readonly runnerProfileDigest?: string;
};

export const SMOKE_REQUIRED_ADAPTERS: ReadonlySet<ExecutorAgent> = new Set(
  listAdapterRuntimes()
    .filter((runtime) => runtime.readOnlySessionSmoke === "required")
    .map((runtime) => runtime.id),
);

export const READ_ONLY_SMOKE_PROBE_VERSION = 1;
export const CAPABILITY_ENFORCEMENT_SMOKE_PROBE_VERSION = 2;
export const NATIVE_SUBAGENT_PROHIBITION_SMOKE_PROBE_VERSION = 1;
const READ_ONLY_SMOKE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export function isMissingFile(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { readonly code?: unknown }).code === "ENOENT"
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function adapterSmokeCachePath(runtimeRoot: string): string {
  const configured = process.env.MAISTER_ADAPTER_SMOKE_CACHE_PATH?.trim();

  return configured || join(runtimeRoot, "adapter-smoke-cache.json");
}

export async function readAdapterSmokeCache(
  cachePath: string,
): Promise<AdapterSmokeCacheRead> {
  try {
    const raw = await readFile(cachePath, "utf8");
    const parsed = AdapterSmokeCacheSchema.safeParse(JSON.parse(raw));

    if (!parsed.success) {
      return {
        entries: {},
        error: `adapter smoke cache is malformed: ${parsed.error.message}`,
      };
    }

    return {
      entries: parsed.data.adapters,
      error: null,
      cacheVersion: parsed.data.version,
    };
  } catch (err) {
    if (isMissingFile(err)) return { entries: {}, error: null };

    return {
      entries: {},
      error: `adapter smoke cache cannot be read: ${errorMessage(err)}`,
    };
  }
}

export function smokeDiagnosticForAdapter(
  adapter: ExecutorAgent,
  cache: AdapterSmokeCacheRead,
  evaluatedAt: Date = new Date(),
): AdapterSmokeDiagnostic {
  const readOnlySession = readOnlySessionDiagnosticForAdapter(
    adapter,
    cache,
    evaluatedAt,
  );
  const capabilityEnforcement = capabilityEnforcementDiagnosticForAdapter(
    adapter,
    cache,
  );
  const nativeSubagentProhibition =
    nativeSubagentProhibitionDiagnosticForAdapter(adapter, cache, evaluatedAt);
  const steering = steeringDiagnosticForAdapter(adapter, cache);
  const entry = cache.entries[adapter];
  const dimensions = {
    readOnlySession,
    capabilityEnforcement,
    ...(nativeSubagentProhibition ? { nativeSubagentProhibition } : {}),
    steering,
  };

  if (!SMOKE_REQUIRED_ADAPTERS.has(adapter)) {
    return {
      status: "not_required",
      reason: null,
      checkedAt: null,
      protocolVersion: null,
      ...dimensions,
      ...(entry?.attestedRunnerProfiles ? { attestedRunnerProfiles: entry.attestedRunnerProfiles } : {}),
    };
  }

  if (cache.error) {
    return {
      status: "error",
      reason: cache.error,
      checkedAt: null,
      protocolVersion: null,
      ...dimensions,
    };
  }

  if (!entry) {
    return {
      status: "pending",
      reason: `${adapter} ACP compatibility smoke has not been cached`,
      checkedAt: null,
      protocolVersion: null,
      ...dimensions,
    };
  }

  return {
    status: entry.status,
    reason: entry.reason ?? null,
    checkedAt: entry.checkedAt,
    protocolVersion: entry.protocolVersion ?? null,
    ...dimensions,
    ...(entry.attestedRunnerProfiles ? { attestedRunnerProfiles: entry.attestedRunnerProfiles } : {}),
  };
}

function steeringDiagnosticForAdapter(
  adapter: ExecutorAgent,
  cache: AdapterSmokeCacheRead,
): AdapterSteeringDiagnostic {
  const entry = cache.error ? undefined : cache.entries[adapter]?.steering;

  return {
    supported: entry?.supported ?? null,
    checkedAt: entry?.checkedAt ?? null,
  };
}

function smokeDimensionDiagnostic(
  entry: AdapterSmokeEvidence,
): NonStaleAdapterSmokeDimensionDiagnostic {
  return {
    status: entry.status,
    reason: entry.reason ?? null,
    checkedAt: entry.checkedAt,
    protocolVersion: entry.protocolVersion ?? null,
    probeVersion:
      "probeVersion" in entry && typeof entry.probeVersion === "number"
        ? entry.probeVersion
        : null,
    staleReason: null,
  };
}

type StaleReadOnlyReason = {
  readonly code: "probe_contract" | "freshness";
  readonly message: string;
};

function staleReadOnlyReason(
  cacheVersion: 1 | 2 | undefined,
  entry: z.infer<typeof VersionedSmokeEvidenceSchema>,
  evaluatedAt: Date,
): StaleReadOnlyReason | null {
  if (cacheVersion !== 2) {
    return {
      code: "probe_contract",
      message: "read-only-session evidence uses legacy cache format",
    };
  }

  if (entry.probeVersion !== READ_ONLY_SMOKE_PROBE_VERSION) {
    return {
      code: "probe_contract",
      message: `read-only-session probe version ${entry.probeVersion ?? "missing"} does not match ${READ_ONLY_SMOKE_PROBE_VERSION}`,
    };
  }

  const checkedAtMs = Date.parse(entry.checkedAt);
  const evaluatedAtMs = evaluatedAt.getTime();

  if (checkedAtMs > evaluatedAtMs) {
    return {
      code: "freshness",
      message: "read-only-session evidence is future-dated",
    };
  }

  if (evaluatedAtMs - checkedAtMs >= READ_ONLY_SMOKE_MAX_AGE_MS) {
    return {
      code: "freshness",
      message: "read-only-session evidence is seven days old or older",
    };
  }

  return null;
}

function readOnlySessionDiagnosticForAdapter(
  adapter: ExecutorAgent,
  cache: AdapterSmokeCacheRead,
  evaluatedAt: Date,
): AdapterSmokeDimensionDiagnostic {
  if (getAdapterRuntime(adapter).readOnlySessionSmoke !== "required") {
    return {
      status: "not_required",
      reason: null,
      checkedAt: null,
      protocolVersion: null,
      probeVersion: null,
      staleReason: null,
    };
  }

  if (cache.error) {
    return {
      status: "error",
      reason: cache.error,
      checkedAt: null,
      protocolVersion: null,
      probeVersion: null,
      staleReason: null,
    };
  }

  const entry = cache.entries[adapter]?.readOnlySession;
  const genericEntry = cache.entries[adapter];

  if (!entry) {
    return {
      status: "pending",
      reason: `${adapter} read-only-session smoke has not been cached`,
      checkedAt: null,
      protocolVersion: null,
      probeVersion: null,
      staleReason: null,
    };
  }

  if (entry.status === "ok" && genericEntry?.status !== "ok") {
    const genericStatus = genericEntry?.status ?? "missing";
    const genericReason = genericEntry?.reason
      ? `: ${genericEntry.reason}`
      : "";

    return {
      status: genericEntry?.status ?? "pending",
      reason: `${adapter} read-only-session smoke ignored because adapter ACP compatibility smoke is ${genericStatus}${genericReason}`,
      checkedAt: genericEntry?.checkedAt ?? null,
      protocolVersion: null,
      probeVersion: null,
      staleReason: null,
    };
  }

  if (entry.status === "ok") {
    const staleReason = staleReadOnlyReason(
      cache.cacheVersion,
      entry,
      evaluatedAt,
    );

    if (staleReason) {
      return {
        ...smokeDimensionDiagnostic(entry),
        status: "stale",
        reason: staleReason.message,
        staleReason: staleReason.code,
      };
    }
  }

  return smokeDimensionDiagnostic(entry);
}

function capabilityEnforcementDiagnosticForAdapter(
  adapter: ExecutorAgent,
  cache: AdapterSmokeCacheRead,
): AdapterSmokeCapabilityDiagnostic {
  if (getAdapterRuntime(adapter).capabilityEnforcementSmoke !== "required") {
    return {
      status: "not_required",
      reason: null,
      checkedAt: null,
      protocolVersion: null,
    };
  }

  if (cache.error) {
    return {
      status: "error",
      reason: cache.error,
      checkedAt: null,
      protocolVersion: null,
    };
  }

  const entry = cache.entries[adapter]?.capabilityEnforcement;
  const genericEntry = cache.entries[adapter];

  if (!entry) {
    return {
      status: "pending",
      reason: `${adapter} capability-enforcement smoke has not been cached`,
      checkedAt: null,
      protocolVersion: null,
    };
  }

  if (entry.status === "ok" && genericEntry?.status !== "ok") {
    const genericStatus = genericEntry?.status ?? "missing";
    const genericReason = genericEntry?.reason
      ? `: ${genericEntry.reason}`
      : "";

    return {
      status: genericEntry?.status ?? "pending",
      reason: `${adapter} capability-enforcement smoke ignored because adapter ACP compatibility smoke is ${genericStatus}${genericReason}`,
      checkedAt: genericEntry?.checkedAt ?? null,
      protocolVersion: null,
    };
  }

  if (
    entry.status === "ok" &&
    entry.probeVersion !== CAPABILITY_ENFORCEMENT_SMOKE_PROBE_VERSION
  ) {
    return {
      status: "pending",
      reason: `${adapter} capability-enforcement probe version ${entry.probeVersion ?? "missing"} does not match ${CAPABILITY_ENFORCEMENT_SMOKE_PROBE_VERSION}`,
      checkedAt: entry.checkedAt,
      protocolVersion: entry.protocolVersion ?? null,
    };
  }

  return {
    status: entry.status,
    reason: entry.reason ?? null,
    checkedAt: entry.checkedAt,
    protocolVersion: entry.protocolVersion ?? null,
  };
}

export function nativeSubagentProhibitionDiagnosticForAdapter(
  adapter: ExecutorAgent,
  cache: AdapterSmokeCacheRead,
  evaluatedAt: Date = new Date(),
): AdapterSmokeNativeSubagentDiagnostic | undefined {
  const entry = cache.error ? undefined : cache.entries[adapter]?.nativeSubagentProhibition;

  if (!entry) return undefined;
  const base = {
    checkedAt: entry.checkedAt,
    probeVersion: entry.probeVersion ?? null,
    hostId: entry.hostId ?? null,
    adapterVersion: entry.adapterVersion ?? null,
    mode: entry.mode ?? null,
    policyDigest: entry.policyDigest ?? null,
    resumeVerified: entry.resumeVerified ?? null,
  };

  if (entry.status === "ok") {
    if (entry.probeVersion !== NATIVE_SUBAGENT_PROHIBITION_SMOKE_PROBE_VERSION) {
      return {
        ...base,
        status: "stale",
        reason: `${adapter} native-subagent prohibition probe version ${entry.probeVersion ?? "missing"} does not match ${NATIVE_SUBAGENT_PROHIBITION_SMOKE_PROBE_VERSION}`,
        staleReason: "probe_contract",
      };
    }
    const ageMs = evaluatedAt.getTime() - new Date(entry.checkedAt).getTime();

    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > READ_ONLY_SMOKE_MAX_AGE_MS) {
      return {
        ...base,
        status: "stale",
        reason: `${adapter} native-subagent prohibition evidence expired`,
        staleReason: "freshness",
      };
    }
  }

  return {
    ...base,
    status: entry.status,
    reason: entry.reason ?? null,
    staleReason: null,
  };
}

// Keep the strict legacy v2 document readable by older supervisors. The
// adjacent receipt shares its mutation lock but has an independent lifetime.
function conversationCachePath(cachePath: string): string {
  return cachePath + ".conversation-v1.json";
}

export type ConversationInstallation = Readonly<{
  hostKey: string;
  storeId: string;
  buildId: string;
}>;

// The proof survives a service restart on this installation. Replacing the
// store, signed release, kernel or Node runtime requires another probe.
export function conversationInstallationDigest({
  hostKey,
  storeId,
  buildId,
}: ConversationInstallation): string {
  return workspaceEvidenceDigest({
    hostKey,
    storeId,
    buildId,
    os: process.platform,
    kernel: release(),
    architecture: process.arch,
    node: process.version,
  });
}

const installedConversationProof = z.strictObject({
  installationDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  evidence: ConversationSmokeV1Schema,
});

export type InstalledConversationProof = z.infer<
  typeof installedConversationProof
>;

function parseConversationCache(
  raw: string,
  installation: ConversationInstallation,
): ConversationSmokeV1 | null {
  const parsed = installedConversationProof.safeParse(JSON.parse(raw));

  if (
    !parsed.success ||
    parsed.data.evidence.hostKey !== installation.hostKey ||
    parsed.data.installationDigest !==
      conversationInstallationDigest(installation)
  )
    return null;

  return parsed.data.evidence;
}

/** Capability discovery uses a synchronous source bound to the installed host. */
export function readConversationSmokeCacheSync(
  cachePath: string,
  installation: ConversationInstallation,
): ConversationSmokeV1 | null {
  try {
    return parseConversationCache(
      readFileSync(conversationCachePath(cachePath), "utf8"),
      installation,
    );
  } catch (err) {
    if (isMissingFile(err) || err instanceof SyntaxError) return null;
    throw err;
  }
}

export async function readConversationSmokeCache(
  cachePath: string,
  installation: ConversationInstallation,
): Promise<ConversationSmokeV1 | null> {
  try {
    return parseConversationCache(
      await readFile(conversationCachePath(cachePath), "utf8"),
      installation,
    );
  } catch (err) {
    if (isMissingFile(err) || err instanceof SyntaxError) return null;
    throw err;
  }
}

/** Call while holding the cache's private SQLite lock. */
export async function writeAdapterSmokeCache(
  cachePath: string,
  entries:
    | readonly AdapterSmokeCacheWriteEntry[]
    | { conversationV1: InstalledConversationProof | null },
): Promise<void> {
  if ("conversationV1" in entries) {
    return persistSmokeDocument(
      conversationCachePath(cachePath),
      entries.conversationV1 === null
        ? null
        : installedConversationProof.parse(entries.conversationV1),
    );
  }
  const existing = await readAdapterSmokeCache(cachePath);
  const checkedAt = new Date().toISOString();
  const adapters: Partial<Record<ExecutorAgent, AdapterSmokeCacheEntry>> = {
    ...(existing.error ? {} : existing.entries),
  };

  for (const entry of entries) {
    // ADR-130: preserve the OTHER dimension when a write carries only one (the
    // readOnlySession and capabilityEnforcement rituals run as separate smoke
    // invocations) — a single-dimension write must not clobber the sibling. A
    // generic write (neither dimension) replaces the entry and clears both.
    const prev = adapters[entry.adapter];
    const nativeEvidence = prev?.nativeSubagentProhibition
      ? { nativeSubagentProhibition: prev.nativeSubagentProhibition }
      : {};
    const attestedRunnerProfiles = (prev?.attestedRunnerProfiles ?? [])
      .filter(({ profileDigest }) => profileDigest !== entry.runnerProfileDigest);
    const profiles = entry.runnerProfileDigest && entry.status === "ok"
      ? [{ profileDigest: entry.runnerProfileDigest, checkedAt }, ...attestedRunnerProfiles]
      : attestedRunnerProfiles;

    if (entry.runnerProfileDigest) {
      // A previous writer could replace generic smoke with this exact named failure.
      // Preserve independent dimensions and discard only that old aggregate refusal.
      const base: AdapterSmokeEvidence = prev && prev.reason !== namedRunnerSmokeFailure
        ? prev : { status: "skipped", checkedAt, reason: "Adapter compatibility smoke has not been run" };
      const { status, checkedAt: adapterCheckedAt, reason, protocolVersion } = base;
      adapters[entry.adapter] = {
        status,
        checkedAt: adapterCheckedAt,
        ...nativeEvidence,
        ...(reason ? { reason } : {}),
        ...(protocolVersion ? { protocolVersion } : {}),
        ...(prev?.readOnlySession ? { readOnlySession: prev.readOnlySession } : {}),
        ...(prev?.capabilityEnforcement ? { capabilityEnforcement: prev.capabilityEnforcement } : {}),
        ...(prev?.steering ? { steering: prev.steering } : {}),
        ...(profiles.length ? { attestedRunnerProfiles: profiles.slice(0, MAX_ATTESTED_RUNNER_PROFILES) } : {}),
      };
      continue;
    }

    adapters[entry.adapter] = {
      status: entry.status,
      checkedAt,
      ...nativeEvidence,
      ...(profiles.length ? { attestedRunnerProfiles: profiles.slice(0, MAX_ATTESTED_RUNNER_PROFILES) } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.protocolVersion
        ? { protocolVersion: entry.protocolVersion }
        : {}),
      ...(entry.capabilityEnforcement &&
      !entry.readOnlySession &&
      prev?.readOnlySession
        ? { readOnlySession: prev.readOnlySession }
        : {}),
      ...(entry.readOnlySession &&
      !entry.capabilityEnforcement &&
      prev?.capabilityEnforcement
        ? { capabilityEnforcement: prev.capabilityEnforcement }
        : {}),
      // ADR-182: a write without steering evidence keeps the previous one.
      ...(entry.steering
        ? { steering: { supported: entry.steering.supported, checkedAt } }
        : prev?.steering
          ? { steering: prev.steering }
          : {}),
      ...(entry.readOnlySession
        ? {
            readOnlySession: {
              status: entry.readOnlySession.status,
              checkedAt,
              probeVersion: READ_ONLY_SMOKE_PROBE_VERSION,
              ...(entry.readOnlySession.reason
                ? { reason: entry.readOnlySession.reason }
                : {}),
              ...(entry.readOnlySession.protocolVersion
                ? { protocolVersion: entry.readOnlySession.protocolVersion }
                : {}),
            },
          }
        : {}),
      ...(entry.capabilityEnforcement
        ? {
            capabilityEnforcement: {
              status: entry.capabilityEnforcement.status,
              probeVersion: CAPABILITY_ENFORCEMENT_SMOKE_PROBE_VERSION,
              checkedAt,
              ...(entry.capabilityEnforcement.reason
                ? { reason: entry.capabilityEnforcement.reason }
                : {}),
              ...(entry.capabilityEnforcement.protocolVersion
                ? {
                    protocolVersion:
                      entry.capabilityEnforcement.protocolVersion,
                  }
                : {}),
            },
          }
        : {}),
    };
  }

  await persistSmokeDocument(cachePath, { version: 2, adapters });
}

async function persistSmokeDocument(
  cachePath: string,
  document:
    | z.infer<typeof AdapterSmokeCacheV2Schema>
    | InstalledConversationProof
    | null,
): Promise<void> {
  await mkdir(dirname(cachePath), { recursive: true });

  const temporaryPath = `${cachePath}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporaryPath, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(document, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporaryPath, cachePath);
    if (process.platform !== "win32") {
      const parent = await open(dirname(cachePath), "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export async function invalidateAdapterReadOnlySmokeCache(
  cachePath: string,
  adapter: ExecutorAgent,
): Promise<void> {
  const existing = await readAdapterSmokeCache(cachePath);

  if (existing.error) {
    throw new Error(existing.error);
  }

  const current = existing.entries[adapter];

  if (!current) return;

  const checkedAt = new Date().toISOString();
  const adapters: Partial<Record<ExecutorAgent, AdapterSmokeCacheEntry>> = {
    ...existing.entries,
    [adapter]: {
      ...current,
      readOnlySession: {
        status: "error",
        reason: "read-only-session probe is in progress",
        checkedAt,
        probeVersion: READ_ONLY_SMOKE_PROBE_VERSION,
      },
    },
  };

  await persistSmokeDocument(cachePath, { version: 2, adapters });
}
