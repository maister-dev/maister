import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { BrainSettings } from "@/lib/brain/settings";
import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";
import type { Db } from "@/lib/execution-host/db";
import type { PersonalHostInventory } from "@/lib/execution-host/personal-inventory";
import type { MemoryAuthoringSettings } from "@/lib/memory-authoring/settings";

import { reconcilePlatformRunners } from "@/lib/acp-runners/native-defaults";
import { platformRunnerPresetRows } from "@/lib/acp-runners/presets";
import { getAdapterSupport } from "@/lib/acp-runners/schema";
import { hasActiveGlobalRole } from "@/lib/authz";
import { getBrainSettings } from "@/lib/brain/settings";
import { getDb } from "@/lib/db/client";
import { platformAcpRunners, platformRuntimeSettings } from "@/lib/db/schema";
import { readPersonalRegistrationPolicy } from "@/lib/execution-host/enrollment/personal-registration-policy";
import { readPersonalHostInventory } from "@/lib/execution-host/personal-inventory";
import { librarianSettingsView } from "@/lib/librarian/settings-view";
import { readMemoryAuthoringSettings } from "@/lib/memory-authoring/settings";
import { integritySettingsPageView } from "@/lib/workspace-integrity/settings";

export type SettingsPersonalHostContext = {
  personalHosts: PersonalHostInventory | null;
  canSelfRegister: boolean;
};

export type PlatformRuntimeSettingsView = {
  integrity: ReturnType<typeof integritySettingsPageView>;
  adapters: ReturnType<typeof getAdapterSupport>;
  defaultRunnerId: string | null;
  presets: ReturnType<typeof platformRunnerPresetRows>;
  runners: Array<typeof platformAcpRunners.$inferSelect>;
  brainSettings: BrainSettings;
  memoryAuthoring: MemoryAuthoringSettings;
  librarian: ReturnType<typeof librarianSettingsView>;
  completion: { enabled: boolean; revision: number } | null;
};

export async function loadSettingsPersonalHostContext(
  user: SessionUser | null,
  origin: string | null,
  db?: Db,
): Promise<SettingsPersonalHostContext> {
  if (user?.accountStatus !== "active") {
    return { personalHosts: null, canSelfRegister: false };
  }

  const handle = db ?? getDb();
  const personalHosts = await readPersonalHostInventory(handle, user);
  const policy =
    hasActiveGlobalRole(user, "member") &&
    personalHosts.hosts.length === 0 &&
    origin?.startsWith("https://") &&
    !new URL(origin).port
      ? await readPersonalRegistrationPolicy(handle)
      : null;

  return {
    personalHosts,
    canSelfRegister:
      policy?.enabled === true && policy.instanceOrigin === origin,
  };
}

export async function loadPlatformRuntimeSettingsView(
  diagnostics: SupervisorDiagnosticsStatus | null,
  db: Db = getDb(),
): Promise<PlatformRuntimeSettingsView> {
  // ADR-094: reconcile materializes native defaults + honest readiness from
  // live supervisor diagnostics before the catalog is read. Single writer of
  // readiness_status; an unavailable/null diagnostics is a no-op.
  await reconcilePlatformRunners({
    db,
    diagnostics: diagnostics?.kind === "ready" ? diagnostics.diagnostics : null,
  });

  const [runners, settingsRows, brainSettings, memoryAuthoring] =
    await Promise.all([
      db.select().from(platformAcpRunners),
      db.select().from(platformRuntimeSettings),
      getBrainSettings(db),
      readMemoryAuthoringSettings(db),
    ]);

  const settingsRow = settingsRows.find(({ id }) => id === "singleton");
  const integrity = integritySettingsPageView(
    settingsRow && {
      maxSizeMiB: settingsRow.workspaceIntegrityMaxSizeMiB,
      maxDurationSeconds: settingsRow.workspaceIntegrityMaxDurationSeconds,
      maxEntries: settingsRow.workspaceIntegrityMaxEntries,
    },
  );

  return {
    integrity,
    adapters: getAdapterSupport(),
    defaultRunnerId: settingsRows[0]?.defaultRunnerId ?? null,
    presets: platformRunnerPresetRows(),
    runners,
    brainSettings,
    memoryAuthoring,
    librarian: librarianSettingsView(settingsRows[0] ?? null, runners),
    completion: settingsRows[0]
      ? {
          enabled: Boolean(settingsRows[0].autonomousCompletionEnabled),
          revision: Number(settingsRows[0].autonomousCompletionRevision),
        }
      : null,
  };
}
