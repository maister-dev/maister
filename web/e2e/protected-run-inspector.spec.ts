import type { ProtectedInspectorSeedState } from "./_seed/protected-run-inspector";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import {
  test as base,
  expect,
  type Page,
  type Request,
} from "@playwright/test";
import { z } from "zod";

import { singleValue, withE2EDb } from "./_seed/db";
import { loadBrowserBase } from "./_seed/fixtures";
import { scenarioNamespace } from "./_seed/scenario-namespace";
import { withSystemSweep } from "./_seed/system-sweep";

const seedResult = z.object({
  projectSlug: z.string().min(1),
  cases: z.array(
    z.object({
      status: z.enum(["requested", "verified", "unavailable", "held"]),
      runId: z.string().uuid(),
    }),
  ),
});

const test = base.extend<{ history: ProtectedInspectorSeedState }>({
  history: async ({}, use, info) => {
    // A real scheduler sweep must not claim the held owner during this journey.
    await withSystemSweep(async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--import",
        "tsx",
        "e2e/_seed/protected-run-inspector.ts",
        scenarioNamespace(info),
        loadBrowserBase().users.admin.id,
      ]);
      const prefix = "protected-inspector-state=";
      const result = stdout.split("\n").find((line) => line.startsWith(prefix));

      if (!result)
        throw new Error("Protected inspector fixture returned no state");
      await use(seedResult.parse(JSON.parse(result.slice(prefix.length))));
    });
  },
});

function visibleMain(page: Page) {
  return page.locator("main:visible").first();
}

test("E2E-ISO-11 protected history isolated invocation", async ({
  page,
  baseURL,
  history: seedState,
}) => {
  test.setTimeout(120_000);
  try {
    expect(seedState.cases.map(({ status }) => status)).toEqual([
      "requested",
      "verified",
      "unavailable",
      "held",
    ]);

    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);

    // Verify Project Board visible <main> and the Launch dialog's isolation preview.
    await page.goto(`/projects/${seedState.projectSlug}`);
    const boardMain = visibleMain(page);

    await expect(boardMain).toBeVisible();

    const boardLaunchControl = boardMain
      .getByRole("region", { name: "Task board", exact: true })
      .locator("article")
      .filter({ hasText: "Protected inspector board preview" })
      .getByRole("button", { name: "Launch", exact: true });

    await expect(boardLaunchControl).toBeVisible();
    await expect(boardLaunchControl).toBeEnabled();

    const launchOptionsLoaded = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/runs/launch-options" &&
        response.request().method() === "GET" &&
        response.ok(),
    );

    await boardLaunchControl.click();
    const launchDialog = page.getByTestId("task-launch-dialog");

    await expect(launchDialog).toBeVisible();
    await launchOptionsLoaded;

    const launchPreview = launchDialog.getByTestId("launch-isolation-preview");

    await expect(launchPreview).toBeVisible();
    await expect(
      launchPreview.getByText("Execution isolation", { exact: true }),
    ).toBeVisible();
    await expect(launchPreview.getByText(/Legacy execution/)).toBeVisible();
    await launchDialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(launchDialog).toBeHidden();

    const expected = {
      requested: {
        statusEn: "Requested",
        statusRu: "Запрошено",
        retirementEn: "Scope retirement pending",
        retirementRu: "Ожидается завершение изолированной среды",
        apiStatus: "requested",
        apiRetirement: "pending",
      },
      verified: {
        statusEn: "Applied and verified",
        statusRu: "Применено и подтверждено",
        retirementEn: "Scope retirement verified",
        retirementRu: "Завершение изолированной среды подтверждено",
        apiStatus: "verified",
        apiRetirement: "verified",
      },
      unavailable: {
        statusEn: "Protection unavailable",
        statusRu: "Защита недоступна",
        retirementEn: "Scope retirement verified",
        retirementRu: "Завершение изолированной среды подтверждено",
        apiStatus: "unavailable",
        apiRetirement: "verified",
      },
      held: {
        statusEn: "Applied and verified",
        statusRu: "Применено и подтверждено",
        retirementEn: "Scope held pending proof",
        retirementRu: "Среда удерживается до получения подтверждения",
        apiStatus: "verified",
        apiRetirement: "held",
      },
    } as const;

    for (const { status, runId } of seedState.cases) {
      const spec = expected[status];
      const url = `/runs/${runId}?inspector=open`;

      await page
        .context()
        .addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
      await page.goto(url);
      const englishMain = visibleMain(page);

      await expect(englishMain).toBeVisible();
      const english = englishMain.getByRole("region", {
        name: "Execution isolation",
      });

      await expect(
        english.getByText(`Protected execution · ${spec.statusEn}`, {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        english.getByText(spec.retirementEn, { exact: true }),
      ).toBeVisible();

      if (status === "verified" || status === "held") {
        await expect(english.getByText("macOS", { exact: true })).toBeVisible();
      }
      await expect(
        english.getByText("No repository access", { exact: true }),
      ).toBeVisible();

      if (status === "unavailable") {
        await expect(
          english.getByText("Limited by the assigned execution host", {
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          english.getByText(
            "Choose a host that supports the requested protection.",
            { exact: true },
          ),
        ).toBeVisible();
      }

      const response = await page.request.get(`/api/runs/${runId}/isolation`);

      expect(response.status(), await response.text()).toBe(200);
      const { isolation } = await response.json();

      expect(isolation.slots).toHaveLength(1);
      expect(isolation.slots[0]).toMatchObject({
        class: "isolated",
        status: spec.apiStatus,
        retirement: spec.apiRetirement,
        ...(status === "held"
          ? { limitingLayer: null, action: "retry_verification" }
          : status === "unavailable"
            ? { limitingLayer: "host", action: "choose_host" }
            : { limitingLayer: null, action: null }),
      });
      expect(await response.text()).not.toContain(
        "fixture-private-acp-session",
      );

      // Exercise SSE replay adding a legacy slot alongside the protected slot.
      if (status === "requested") {
        await withE2EDb(async (pool) => {
          await pool.query(
            `INSERT INTO run_sessions (id, run_id, session_name)
             VALUES ($1, $2, 'legacy-helper')`,
            [randomUUID(), runId],
          );
          await pool.query(
            `SELECT pg_notify('maister_run_inspector',
               jsonb_build_object('kind', 'isolation', 'runId', $1::text, 'sharedRoot', NULL)::text)`,
            [runId],
          );
        });
        await expect(
          english.getByText("Legacy execution · Unverified", { exact: true }),
        ).toBeVisible();
        await expect(
          english.getByText("Protected execution · Requested", { exact: true }),
        ).toBeVisible();
      }

      // Exercise interactive Retry verification on the held slot in EN.
      if (status === "held") {
        await expect(
          english.getByText("Retry verification on the assigned host.", {
            exact: true,
          }),
        ).toBeVisible();

        const retryButton = english.getByRole("button", {
          name: "Retry verification",
          exact: true,
        });

        await expect(retryButton).toBeVisible();
        await expect(retryButton).toBeEnabled();
        await retryButton.focus();

        const retryRoute = `**/api/runs/${runId}/isolation/retry-verification`;

        const releaseRequest = Promise.withResolvers<void>();

        await page.route(retryRoute, async (route) => {
          await releaseRequest.promise;
          await route.continue();
        });
        try {
          const retryResponsePromise = page.waitForResponse(
            (res) =>
              new URL(res.url()).pathname ===
                `/api/runs/${runId}/isolation/retry-verification` &&
              res.request().method() === "POST",
          );

          await retryButton.click();
          const busyButton = english.getByRole("button", {
            name: "Retrying verification…",
            exact: true,
          });

          await expect(busyButton).toBeDisabled();
          releaseRequest.resolve();

          const retryResponse = await retryResponsePromise;

          expect(retryResponse.status()).toBe(202);
          const retryBody = (await retryResponse.json()) as {
            isolation: {
              slots: Array<{ retirement: string; action: string | null }>;
            };
          };

          expect(retryBody.isolation.slots[0]).toMatchObject({
            retirement: "held",
            action: "retry_verification",
          });

          await expect(english.getByRole("status")).toHaveText(
            "Verification requested; waiting for host confirmation.",
          );
          await expect(retryButton).toBeEnabled();
          await expect(retryButton).toBeFocused();
          const scheduledRetryAt = await singleValue<string>(
            `SELECT next_retry_at::text AS value
               FROM execution_isolation_bindings
              WHERE run_id = $1`,
            [runId],
          );

          expect(scheduledRetryAt).toBeTruthy();
        } finally {
          releaseRequest.resolve();
          await page.unroute(retryRoute);
        }
      }

      await page
        .context()
        .addCookies([{ name: "NEXT_LOCALE", value: "ru", url: baseURL! }]);
      const streams: string[] = [];
      const trackStream = (request: Request): void => {
        if (
          request.resourceType() === "eventsource" &&
          new URL(request.url()).pathname.startsWith(`/api/runs/${runId}/`)
        )
          streams.push(request.url());
      };
      // A later projector hint can supersede a GET after its headers arrive.
      // Only a completed body can supply the browser's authorized snapshot.
      const readSnapshot = async () => {
        const request = await page.waitForEvent(
          "requestfinished",
          (req) =>
            new URL(req.url()).pathname === `/api/runs/${runId}/isolation` &&
            req.method() === "GET",
        );
        const response = await request.response();

        if (!response) throw new Error("Missing inspector snapshot response");
        expect(response.status()).toBe(200);

        return response.json();
      };
      const initialSnapshot = status === "held" ? readSnapshot() : null;

      if (status === "held") page.on("request", trackStream);
      await page.reload();
      const russianMain = visibleMain(page);

      await expect(russianMain).toBeVisible();
      const russian = russianMain.getByRole("region", {
        name: "Изоляция выполнения",
      });

      await expect(
        russian.getByText(`Защищённое выполнение · ${spec.statusRu}`, {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        russian.getByText(spec.retirementRu, { exact: true }),
      ).toBeVisible();

      if (status === "requested") {
        await expect(
          russian.getByText("Выполнение в прежнем режиме · Не подтверждено", {
            exact: true,
          }),
        ).toBeVisible();
      } else {
        const reloadedApi = await page.request.get(
          `/api/runs/${runId}/isolation`,
        );

        expect(reloadedApi.status()).toBe(200);
        const reloadedJson = await reloadedApi.json();

        if (status !== "held") {
          expect(reloadedJson).toEqual({ isolation, canRetryVerification: true });
        } else {
          expect(reloadedJson.isolation.slots[0]).toMatchObject({
            class: "isolated",
            status: "verified",
            retirement: "held",
            action: "retry_verification",
          });
        }
      }

      // Exercise RU retry click + SSE replay retiring the held binding live.
      if (status === "held") {
        await initialSnapshot;
        expect(streams).toHaveLength(1);
        expect(new URL(streams[0]!).searchParams.get("isolation")).toBe("1");
        const ruRetryButton = russian.getByRole("button", {
          name: "Повторить проверку",
          exact: true,
        });

        await expect(ruRetryButton).toBeVisible();
        await ruRetryButton.focus();

        const ruRetryResponsePromise = page.waitForResponse(
          (res) =>
            new URL(res.url()).pathname ===
              `/api/runs/${runId}/isolation/retry-verification` &&
            res.request().method() === "POST",
        );

        await ruRetryButton.click();
        const ruRetryResponse = await ruRetryResponsePromise;

        expect(ruRetryResponse.status()).toBe(202);
        await expect(russian.getByRole("status")).toHaveText(
          "Запрос на проверку отправлен; ожидается подтверждение хоста.",
        );
        await expect(ruRetryButton).toBeFocused();

        const settled = readSnapshot();

        await promisify(execFile)(process.execPath, [
          "--import",
          "tsx",
          "e2e/_seed/protected-run-inspector.ts",
          "--retire-agent",
          seedState.projectSlug,
          runId,
        ]);
        expect(await settled).toMatchObject({
          isolation: { slots: [{ retirement: "verified", action: null }] },
        });
        await expect(
          russian.getByText("Завершение изолированной среды подтверждено", {
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          russian.getByRole("button", { name: "Повторить проверку" }),
        ).toHaveCount(0);
        await expect(russian.getByRole("status")).toHaveCount(0);
        expect(streams).toHaveLength(1);
        page.off("request", trackStream);
      }
    }
  } finally {
    await page.close();
  }
});
