// @vitest-environment jsdom

import type { ReactElement } from "react";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/settings",
}));

import {
  McpServerModal,
  type McpServerRow,
} from "@/components/settings/mcp-server-modal";

const httpServer: McpServerRow = {
  id: "remote",
  description: "Vendor MCP",
  transport: "http",
  command: null,
  args: [],
  env: {},
  url: "https://mcp.example.com/sse",
  headers: { "X-Api-Key": "env:MCP_AUTH" },
  bearerTokenEnv: "env:MCP_TOKEN",
  supportedAgents: ["claude"],
  trustStatus: "untrusted",
  readinessStatus: "Unknown",
  readinessReasons: [],
  enabled: true,
};

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(element: ReactElement): Promise<string> {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => root.render(element));

    return document.body.innerHTML.replace("<div></div>", "");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

describe("McpServerModal", () => {
  it("renders the create form (stdio default) with id/command + agents", async () => {
    const markup = await render(
      createElement(McpServerModal, {
        mode: "create",
        onClose() {},
        onSaved() {},
      }),
    );

    expect(markup).toContain("createMcpTitle");
    expect(markup).toContain("fieldMcpId");
    expect(markup).toContain("fieldTransport");
    expect(markup).toContain("fieldDescription");
    // stdio default → command + env rows, not url/headers/bearer.
    expect(markup).toContain("fieldCommand");
    expect(markup).toContain("fieldEnv");
    expect(markup).not.toContain("fieldBearerTokenEnv");
    expect(markup).toContain("fieldSupportedAgents");
  });

  it("renders the edit form for an http server with url/headers + delete", async () => {
    const markup = await render(
      createElement(McpServerModal, {
        mode: "edit",
        server: httpServer,
        onClose() {},
        onSaved() {},
      }),
    );

    expect(markup).toContain("editMcpTitle");
    expect(markup).toContain("deleteMcp");
    expect(markup).toContain("fieldUrl");
    expect(markup).toContain("fieldHeaders");
    expect(markup).toContain("fieldBearerTokenEnv");
    expect(markup).toContain("https://mcp.example.com/sse");
    expect(markup).toContain("env:MCP_TOKEN");
    expect(markup).toContain("remote");
  });
});
