// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const { refreshMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

import {
  PlatformIsolationSettings,
  ProjectIsolationSettings,
} from "@/components/settings/execution-isolation-settings";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("Isolation settings", () => {
  const initial = {
    version: 1,
    revision: 7,
    value: { network: "none", toolIds: [] },
  } as const;

  it.each([
    {
      name: "platform",
      editor: createElement(PlatformIsolationSettings, { initial }),
      url: "/api/admin/execution-isolation",
      wrap: (isolation: unknown) => isolation,
    },
    {
      name: "project",
      editor: createElement(ProjectIsolationSettings, {
        initial,
        slug: "example",
      }),
      url: "/api/projects/example/settings",
      wrap: (isolation: unknown) => ({ isolation }),
    },
  ])(
    "blocks $name resubmission after a stale revision and uses semantic danger token",
    async ({ editor, url, wrap }) => {
      const host = document.createElement("div");

      document.body.append(host);
      const root = createRoot(host);

      function conflict(reason: string): Response {
        return Response.json(
          { code: "CONFLICT", details: { reason } },
          { status: 409 },
        );
      }

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(conflict("isolation_settings_unavailable"))
        .mockResolvedValueOnce(conflict("isolation_settings_revision_changed"));

      vi.stubGlobal("fetch", fetchMock);

      try {
        await act(async () => root.render(editor));
        const textarea = host.querySelector("textarea");
        const form = host.querySelector("form");

        if (!textarea || !form)
          throw new Error("Isolation policy form is missing");

        const submit = async (value: string): Promise<void> => {
          await act(async () => {
            Object.getOwnPropertyDescriptor(
              HTMLTextAreaElement.prototype,
              "value",
            )?.set?.call(textarea, value);
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
          });
          expect(
            form?.querySelector("button[type=submit]:disabled"),
          ).toBeNull();
          await act(async () =>
            form.dispatchEvent(
              new Event("submit", { bubbles: true, cancelable: true }),
            ),
          );
        };

        await submit('{"required":true,"network":"allowlist","toolIds":[]}');
        expect(host.querySelector("[role=alert]")?.textContent).toBe(
          "isolationRequiredUnavailable",
        );
        await submit('{"network":"allowlist","toolIds":[]}');

        const [endpoint, request] = fetchMock.mock.calls[1] ?? [];

        expect(endpoint).toBe(url);
        expect(JSON.parse(request.body)).toEqual(
          wrap({
            expectedRevision: 7,
            value: { network: "allowlist", toolIds: [] },
          }),
        );
        const alert = host.querySelector("[role=alert]");

        expect(alert?.textContent).toBe("isolation_settings_revision_changed");
        expect(alert?.className).toContain("text-danger");
        expect(alert?.className).not.toContain("text-amber-2");
        expect(
          form.querySelector("button[type=submit]:disabled"),
        ).not.toBeNull();
        expect(
          Array.from(form.querySelectorAll("button")).find((button) =>
            button.textContent?.includes("isolationReload"),
          ),
        ).toBeDefined();
      } finally {
        vi.unstubAllGlobals();
        await act(async () => root.unmount());
        host.remove();
      }
    },
  );

  it("reloads fresh platform settings after 409 and preserves dirty drafts across same-revision rerenders", async () => {
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          {
            code: "CONFLICT",
            details: { reason: "isolation_settings_revision_changed" },
          },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          version: 1,
          revision: 9,
          value: { network: "allowlist" },
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    try {
      await act(async () =>
        root.render(createElement(PlatformIsolationSettings, { initial })),
      );
      expect(host.textContent).toContain("isolationNoRestriction");

      const textarea = host.querySelector("textarea")!;
      const form = host.querySelector("form")!;

      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )?.set?.call(textarea, '{"workspace":"repo_read"}');
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });

      // Unrelated parent re-render with the same revision preserves dirty draft.
      await act(async () =>
        root.render(
          createElement(PlatformIsolationSettings, {
            initial: { ...initial },
          }),
        ),
      );
      expect(host.querySelector("textarea")?.value).toBe(
        '{"workspace":"repo_read"}',
      );

      await act(async () =>
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
      );

      const reloadButton = Array.from(form.querySelectorAll("button")).find(
        (button) => button.textContent?.includes("isolationReload"),
      );

      expect(reloadButton).toBeDefined();
      await act(async () => reloadButton?.click());

      expect(fetchMock.mock.calls[1]?.[0]).toBe(
        "/api/admin/execution-isolation",
      );
      expect(host.textContent).toContain('"revision":9');
      expect(host.querySelector("textarea")?.value).toBe(
        JSON.stringify({ network: "allowlist" }, null, 2),
      );
      expect(host.querySelector("[role=alert]")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("refreshes project isolation settings via router.refresh() on Reload", async () => {
    refreshMock.mockClear();
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    const fetchMock = vi.fn().mockResolvedValueOnce(
      Response.json(
        {
          code: "CONFLICT",
          details: { reason: "isolation_settings_revision_changed" },
        },
        { status: 409 },
      ),
    );

    vi.stubGlobal("fetch", fetchMock);

    try {
      await act(async () =>
        root.render(
          createElement(ProjectIsolationSettings, {
            initial,
            slug: "example",
          }),
        ),
      );
      const textarea = host.querySelector("textarea")!;
      const form = host.querySelector("form")!;

      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )?.set?.call(textarea, '{"workspace":"repo_read"}');
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () =>
        form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
      );

      const reloadButton = Array.from(form.querySelectorAll("button")).find(
        (button) => button.textContent?.includes("isolationReload"),
      );

      await act(async () => reloadButton?.click());
      expect(refreshMock).toHaveBeenCalledOnce();

      await act(async () =>
        root.render(
          createElement(ProjectIsolationSettings, {
            initial: {
              version: 1,
              revision: 8,
              value: { workspace: "repo_read" },
            },
            slug: "example",
          }),
        ),
      );

      expect(host.textContent).toContain('"revision":8');
      expect(host.querySelector("[role=alert]")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
