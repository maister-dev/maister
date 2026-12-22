// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import {
  PlatformIsolationSettings,
  ProjectIsolationSettings,
} from "@/components/settings/execution-isolation-settings";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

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
    "blocks $name resubmission after a stale revision",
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
        expect(host.querySelector("[role=alert]")?.textContent).toBe(
          "isolation_settings_revision_changed",
        );
        expect(
          form.querySelector("button[type=submit]:disabled"),
        ).not.toBeNull();
      } finally {
        vi.unstubAllGlobals();
        await act(async () => root.unmount());
        host.remove();
      }
    },
  );
});
