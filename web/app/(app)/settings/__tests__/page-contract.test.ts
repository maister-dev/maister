import type { ComponentProps } from "react";
import type { PersonalExecutionHosts } from "@/components/settings/personal-execution-hosts";

import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getSessionUserMock = vi.hoisted(() => vi.fn());
const getDbMock = vi.hoisted(() => vi.fn());
const hostToolStatusMock = vi.hoisted(() => vi.fn());
const checkSupervisorDiagnosticsMock = vi.hoisted(() => vi.fn());
const readPersonalHostInventoryMock = vi.hoisted(() =>
  vi.fn<
    typeof import("@/lib/execution-host/personal-inventory").readPersonalHostInventory
  >(),
);
const personalExecutionHostsMock = vi.hoisted(() =>
  vi.fn(
    (_props: ComponentProps<typeof PersonalExecutionHosts>) =>
      PERSONAL_HOSTS_LABEL,
  ),
);
const mcpServersPanelMock = vi.hoisted(() => vi.fn(() => null));
const selectedTables = vi.hoisted(() => [] as unknown[]);
const schemaTables = vi.hoisted(() => ({
  platformAcpRunners: { name: "platform_acp_runners" },
  platformMcpServers: { name: "platform_mcp_servers" },
  platformRuntimeSettings: { name: "platform_runtime_settings" },
}));

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => translate(key),
}));

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  getSessionUser: getSessionUserMock,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: getDbMock,
}));
vi.mock("@/lib/memory-authoring/settings", () => ({
  readMemoryAuthoringSettings: async () => ({
    knowledgeLanguage: "en",
    authoringGuide: null,
  }),
}));

vi.mock("@/lib/db/schema", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/schema")>()),
  ...schemaTables,
}));

vi.mock("@/lib/instance-config", () => ({
  hostToolStatus: hostToolStatusMock,
  reposRoot: () => "/repos",
  worktreesRoot: () => "/worktrees",
}));

// ADR-166 T4.6 + ADR-224: the settings page reads fresh host diagnostics
// through the execution-host platform-status seam (`getFreshPlatformDiagnostics`).
vi.mock("@/lib/execution-host/platform-status", () => ({
  getFreshPlatformDiagnostics: checkSupervisorDiagnosticsMock,
}));

vi.mock("@/lib/execution-host/enrollment/personal-registration-policy", () => ({
  readPersonalRegistrationPolicy: async () => ({
    enabled: true,
    instanceOrigin: "https://example.test",
  }),
}));

vi.mock("@/lib/execution-host/personal-inventory", () => ({
  readPersonalHostInventory: readPersonalHostInventoryMock,
}));

vi.mock("@/components/settings/personal-execution-hosts", () => ({
  PersonalExecutionHosts: personalExecutionHostsMock,
}));

// The admin branch renders heavy client panels; stub them so this test asserts
// the authorization gate, not panel internals.
vi.mock("@/components/settings/acp-runners-panel", () => ({
  AcpRunnersPanel: () => null,
}));
vi.mock("@/components/settings/agents-panel", () => ({
  AgentsPanel: () => null,
}));
vi.mock("@/components/settings/execution-isolation-settings", () => ({
  PlatformIsolationSettings: () => "platform-isolation-policy",
}));
vi.mock("@/components/settings/adapter-support-panel", () => ({
  AdapterSupportPanel: () => null,
}));
vi.mock("@/components/settings/mcp-servers-panel", () => ({
  McpServersPanel: mcpServersPanelMock,
}));
vi.mock("@/components/settings/brain-settings-panel", () => ({
  BrainSettingsPanel: () => null,
}));
vi.mock("@/components/settings/librarian-settings-card", () => ({
  LibrarianSettingsCard: () => null,
}));
vi.mock("@/lib/workspace-integrity/settings", () => ({
  integritySettingsPageView: () => ({ settings: null, invalidFields: [] }),
}));
vi.mock("@/components/settings/workspace-integrity-settings-card", () => ({
  WorkspaceIntegritySettingsCard: () => null,
}));
vi.mock("@/components/settings/webhooks-panel", () => ({
  WebhooksPanel: () => null,
}));

const PERSONAL_HOSTS_LABEL = "Personal execution hosts";
const FORBIDDEN = "Access restricted to admins";
const ADMIN_ONLY_LABEL = "Repo home";

describe("SettingsPage authorization contract", () => {
  beforeEach(() => {
    getSessionUserMock.mockReset();
    getDbMock.mockReset();
    hostToolStatusMock.mockReset();
    checkSupervisorDiagnosticsMock.mockReset();
    readPersonalHostInventoryMock.mockReset();
    personalExecutionHostsMock.mockClear();
    mcpServersPanelMock.mockClear();
    selectedTables.length = 0;
    hostToolStatusMock.mockResolvedValue([]);
    checkSupervisorDiagnosticsMock.mockResolvedValue(null);
    readPersonalHostInventoryMock.mockResolvedValue({
      hosts: [],
      projects: [],
      offers: [],
    });
    getDbMock.mockReturnValue({
      select: () => ({
        from: (table: unknown) => {
          selectedTables.push(table);

          return Promise.resolve([]);
        },
      }),
      // ADR-122: loadPlatformRuntimeView also reads the brain settings via a
      // raw execute — empty rows = unconfigured Brain.
      execute: async () => ({ rows: [] }),
    });
  });

  it("shows personal hosts without loading admin data for an active member", async () => {
    getSessionUserMock.mockResolvedValue({
      id: "u1",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });

    const { default: SettingsPage } = await import("../page");
    const html = renderToStaticMarkup(await SettingsPage());

    expect(html).toContain(PERSONAL_HOSTS_LABEL);
    expect(html).not.toContain(FORBIDDEN);
    expect(html).not.toContain(ADMIN_ONLY_LABEL);
    expect(html).not.toContain("platform-isolation-policy");

    expect(getDbMock).toHaveBeenCalledOnce();
    expect(readPersonalHostInventoryMock).toHaveBeenCalledExactlyOnceWith(
      getDbMock.mock.results[0].value,
      expect.objectContaining({ id: "u1", role: "member" }),
    );
    expect(selectedTables).toEqual([]);
    expect(hostToolStatusMock).not.toHaveBeenCalled();
    expect(checkSupervisorDiagnosticsMock).not.toHaveBeenCalled();
  });

  it("IT-EDGE-HBA-08 resolves a settings deep link only through the owner's visible inventory", async () => {
    getSessionUserMock.mockResolvedValue({
      id: "u1",
      role: "member",
      accountStatus: "active",
    });
    readPersonalHostInventoryMock.mockResolvedValue({
      hosts: [
        { id: "first", label: "First host", connected: true },
        { id: "preferred", label: "Preferred host", connected: false },
      ],
      projects: [],
      offers: [],
    });
    const { default: SettingsPage } = await import("../page");

    async function select(host: string | string[]) {
      renderToStaticMarkup(
        await SettingsPage({ searchParams: Promise.resolve({ host }) }),
      );

      return personalExecutionHostsMock.mock.lastCall?.[0];
    }
    expect(await select("preferred")).toMatchObject({
      initialHostId: "preferred",
      requestedHostMissing: false,
    });
    for (const unavailable of ["unavailable", ["preferred", "first"]]) {
      expect(await select(unavailable)).toMatchObject({
        initialHostId: null,
        requestedHostMissing: true,
      });
    }
  });

  it("renders admin content and loads admin data for an admin", async () => {
    getSessionUserMock.mockResolvedValue({
      id: "u2",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    });

    const { default: SettingsPage } = await import("../page");
    const html = renderToStaticMarkup(await SettingsPage());

    expect(html).toContain(PERSONAL_HOSTS_LABEL);
    expect(html).not.toContain(FORBIDDEN);
    expect(html).toContain(ADMIN_ONLY_LABEL);
    expect(html).toContain("platform-isolation-policy");

    expect(getDbMock).toHaveBeenCalled();
    expect(hostToolStatusMock).toHaveBeenCalled();
    expect(checkSupervisorDiagnosticsMock).toHaveBeenCalled();
    expect(mcpServersPanelMock).not.toHaveBeenCalled();
    expect(selectedTables).not.toContain(schemaTables.platformMcpServers);
  });
});

function translate(key: string): string {
  const messages: Record<string, string> = {
    forbidden: FORBIDDEN,
    repoHome: ADMIN_ONLY_LABEL,
  };

  return messages[key] ?? key;
}
