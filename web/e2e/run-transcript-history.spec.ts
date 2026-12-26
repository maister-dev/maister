import type { Locator, Page, Request } from "@playwright/test";

import { randomUUID } from "node:crypto";

import { expect } from "@playwright/test";

import { retireFixtureRuns, withE2EDb, withE2ETransaction } from "./_seed/db";
import { loadWorkbench } from "./_seed/fixtures";
import { test as base } from "./_seed/isolated-admin";
import { waitForRouteRefresh } from "./helpers/route-refresh";

type HistoryFixture = {
  agentRunId: string;
  flowRunId: string;
  nodeAttemptId: string;
};

async function seedHistory(): Promise<HistoryFixture> {
  const fixture = {
    agentRunId: randomUUID(),
    flowRunId: randomUUID(),
    nodeAttemptId: randomUUID(),
  };
  const source = loadWorkbench().runId;

  await withE2ETransaction(async (pool) => {
    await pool.query(
      "INSERT INTO runs(id,project_id,run_kind,status,flow_version,flow_revision,agent_workspace) SELECT $1,project_id,'agent','Running','v1','history','none' FROM runs WHERE id=$2",
      [fixture.agentRunId, source],
    );
    await pool.query(
      "INSERT INTO runs(id,project_id,task_id,flow_id,run_kind,status,flow_version,flow_revision,current_step_id) SELECT $1,project_id,task_id,flow_id,'flow','Running',flow_version,flow_revision,'implement' FROM runs WHERE id=$2",
      [fixture.flowRunId, source],
    );
    await pool.query(
      "INSERT INTO node_attempts(id,run_id,node_id,node_type,attempt,status,started_at) VALUES($1,$2,'implement','ai_coding',1,'Running',now())",
      [fixture.nodeAttemptId, fixture.flowRunId],
    );
    await pool.query(
      "INSERT INTO run_messages(id,run_id,node_attempt_id,sequence,role,content,supervisor_event_id) VALUES($1,$2,NULL,1,'assistant','First agent history','1'),($3,$4,$5,1,'assistant','First node history','1')",
      [
        randomUUID(),
        fixture.agentRunId,
        randomUUID(),
        fixture.flowRunId,
        fixture.nodeAttemptId,
      ],
    );
  });

  return fixture;
}

const test = base.extend<{ fixture: HistoryFixture }>({
  fixture: async ({ page }, provide, info) => {
    const fixture = await seedHistory();

    await using resources = new AsyncDisposableStack();
    resources.defer(() =>
      retireFixtureRuns(
        [fixture.agentRunId, fixture.flowRunId],
        (description) => {
          info.annotations.push({ type: "fixture-cleanup-retry", description });
        },
      ),
    );
    resources.defer(async () => {
      if (!page.isClosed()) await page.close();
    });
    await provide(fixture);
  },
});

function history(page: Page): Locator {
  return page
    .locator('[data-testid="run-shell"]:visible')
    .getByTestId("run-shell-main")
    .getByTestId("run-transcript-history");
}

test("restores the Product reading position after switching presentation @product-browser", async ({
  fixture,
  page,
}) => {
  await withE2EDb((pool) =>
    pool.query(
      `INSERT INTO run_messages(id,run_id,node_attempt_id,sequence,role,content,created_at)
     SELECT $1 || n::text,$2,$3,n,'assistant','Project discussion entry ' || n::text,
       '2026-05-06 10:00:00+00'::timestamptz + n * interval '1 second'
     FROM generate_series(2,145) AS n`,
      [randomUUID(), fixture.flowRunId, fixture.nodeAttemptId],
    ),
  );
  await page.goto(`/runs/${fixture.flowRunId}`);
  const mode = page.getByTestId("workspace-mode-desktop");
  const product = mode.getByRole("button", { name: "Product", exact: true });
  const engineering = mode.getByRole("button", {
    name: "Engineering",
    exact: true,
  });
  const transcript = page.getByTestId("product-run-transcript");

  await product.click();
  try {
    await expect(
      transcript.getByText("Project discussion entry 145", { exact: true }),
    ).toBeVisible();
    const anchor = transcript.getByText("Project discussion entry 20", {
      exact: true,
    });

    await expect
      .poll(async () => {
        if (await anchor.count()) return true;
        await transcript.evaluate((element) => {
          const earlier = element.querySelector<HTMLButtonElement>(
            '[data-testid="transcript-earlier"]',
          );

          if (earlier && !earlier.disabled) earlier.click();
        });

        return false;
      })
      .toBe(true);
    await scrollWithinDocument(anchor, 0.35);
    await expect(anchor).toBeInViewport();
    const before = (await anchor.boundingBox())?.y ?? -1;

    await engineering.click();
    await expect(transcript).toHaveCount(0);
    await product.click();
    await expect(anchor).toBeInViewport();
    await expect
      .poll(async () =>
        Math.abs(((await anchor.boundingBox())?.y ?? -1) - before),
      )
      .toBeLessThan(32);
  } finally {
    if (
      !page.isClosed() &&
      (await product.getAttribute("aria-pressed")) === "true"
    )
      await engineering.click();
  }
});

async function scrollWithinDocument(
  message: Locator,
  viewportFraction: number,
): Promise<void> {
  await message.evaluate((element, fraction) => {
    const bounds = element.getBoundingClientRect();

    window.scrollBy(
      0,
      bounds.top - (window.innerHeight - bounds.height) * fraction,
    );
  }, viewportFraction);
}

async function observeRunChanges(page: Page, runId: string): Promise<void> {
  await page.addInitScript((id) => {
    const state = { changes: 0, ready: false };
    const NativeEventSource = window.EventSource;

    Object.assign(window, { transcriptRunChanges: state });
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url).includes(`/api/runs/${id}/peek/stream`)) {
          this.addEventListener("message", (event: MessageEvent<string>) => {
            const frame = JSON.parse(event.data) as {
              type: string;
              runId?: string;
              kind?: string;
            };

            if (frame.type === "peek.ready") state.ready = true;
            if (
              frame.type === "run.changed" &&
              frame.runId === id &&
              frame.kind === "transcript"
            )
              state.changes++;
          });
        }
      }
    };
  }, runId);
}

async function expectRunStreamReady(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const state = window as typeof window & {
          transcriptRunChanges: { ready: boolean };
        };

        return state.transcriptRunChanges.ready;
      }),
    )
    .toBe(true);
}

test("an empty agent transcript follows its first live message", async ({
  fixture,
  page,
}) => {
  const { agentRunId } = fixture;

  await withE2EDb((pool) =>
    pool.query("DELETE FROM run_messages WHERE run_id=$1", [agentRunId]),
  );
  await observeRunChanges(page, agentRunId);
  await page.goto(`/runs/${agentRunId}`);
  await expect(history(page)).toContainText("No conversation has been recorded.");
  await expectRunStreamReady(page);
  await withE2EDb((pool) =>
    pool.query(
      "INSERT INTO run_messages(id,run_id,sequence,role,content) VALUES($1,$2,1,'assistant','First live message')",
      [randomUUID(), agentRunId],
    ),
  );
  await expect(
    history(page).getByText("First live message", { exact: true }),
  ).toBeInViewport();
});

for (const surface of ["agent", "node"] as const) {
  test(`${surface} history publishes a slow initial response during live updates without concurrent reloads`, async ({
    fixture,
    page,
  }) => {
    const runId = surface === "agent" ? fixture.agentRunId : fixture.flowRunId;
    const initial = `First ${surface} history`;
    const updated = `Updated ${surface} history`;
    let firstRelease: () => void = () => {};
    let refreshRelease: () => void = () => {};
    let firstCaptured: () => void = () => {};
    let refreshCaptured: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      firstRelease = resolve;
    });
    const refreshHeld = new Promise<void>((resolve) => {
      refreshRelease = resolve;
    });
    const firstReady = new Promise<void>((resolve) => {
      firstCaptured = resolve;
    });
    const refreshReady = new Promise<void>((resolve) => {
      refreshCaptured = resolve;
    });
    const initialRequests: Request[] = [];
    let initialReleased = false;

    await observeRunChanges(page, runId);
    await page.route(`**/api/runs/${runId}/transcript*`, async (route) => {
      const isInitial = !initialReleased;

      if (isInitial) initialRequests.push(route.request());
      const response = await route.fetch();

      if (isInitial) {
        firstCaptured();
        await firstHeld;
      } else {
        refreshCaptured();
        await refreshHeld;
      }
      await route.fulfill({ response });
    });
    try {
      await page.goto(`/runs/${runId}`);
      await firstReady;
      await expect(history(page).getByRole("status")).toContainText(/Loading/);
      await expect(history(page)).not.toContainText(
        "No conversation has been recorded.",
      );
      await expectRunStreamReady(page);
      await withE2EDb((pool) =>
        pool.query("UPDATE run_messages SET content=$1 WHERE run_id=$2", [
          updated,
          runId,
        ]),
      );
      await expect
        .poll(() =>
          page.evaluate(() => {
            const state = window as typeof window & {
              transcriptRunChanges: { changes: number };
            };

            return state.transcriptRunChanges.changes;
          }),
        )
        .toBeGreaterThan(0);
      // Keep the first real response slower than the former 400 ms refresh debounce.
      await new Promise<void>((resolve) => setTimeout(resolve, 700));
      // Hydration may cancel an initial mount; only its surviving request owns the read.
      expect(
        initialRequests.filter((request) => request.failure() === null),
      ).toHaveLength(1);
      initialReleased = true;
      firstRelease();
      await expect(history(page)).toContainText(initial);
      await refreshReady;
      await expect(history(page)).toContainText(initial);
      refreshRelease();
      await expect(history(page)).toContainText(updated);
      await expect(history(page)).not.toContainText(initial);
    } finally {
      firstRelease();
      refreshRelease();
      await page.unrouteAll({ behavior: "wait" });
    }
  });
}

test("agent history distinguishes a failed load from empty history and retries", async ({
  fixture,
  page,
}) => {
  let fail = true;

  await page.route(
    `**/api/runs/${fixture.agentRunId}/transcript*`,
    async (route) => {
      if (fail) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ reason: "transport" }),
        });

        return;
      }
      await route.continue();
    },
  );
  await page.goto(`/runs/${fixture.agentRunId}`);
  await expect(history(page)).toContainText("Run content could not be loaded.");
  await expect(history(page)).not.toContainText(
    "No conversation has been recorded.",
  );
  fail = false;
  await history(page)
    .getByRole("button", { name: "Retry", exact: true })
    .click();
  await expect(history(page)).toContainText("First agent history");
  await expect(history(page)).not.toContainText(
    "Run content could not be loaded.",
  );
});

test("main history loads the latest portion, retries an automatic earlier load and respects live reading position", async ({
  fixture,
  page,
}) => {
  await withE2EDb(async (pool) => {
    await pool.query("DELETE FROM run_messages WHERE run_id=$1", [
      fixture.agentRunId,
    ]);
    await pool.query(
      "INSERT INTO run_messages(id,run_id,sequence,role,content,created_at) SELECT gen_random_uuid()::text,$1,n,'assistant','Parent history ' || n::text,'2026-01-01T00:00:00.000123Z' FROM generate_series(1,250)n",
      [fixture.agentRunId],
    );
  });
  const requests: URL[] = [];
  let failEarlier = true;
  const boundaries: string[] = [];
  let releaseFailure: () => void = () => {};
  let captureEarlier: () => void = () => {};
  const failureHeld = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });
  const earlierRequested = new Promise<void>((resolve) => {
    captureEarlier = resolve;
  });

  await page.route(
    `**/api/runs/${fixture.agentRunId}/transcript?*`,
    async (route) => {
      const url = new URL(route.request().url());
      const before = url.searchParams.get("before");

      requests.push(url);
      if (before) {
        boundaries.push(before);
        if (failEarlier) {
          captureEarlier();
          await failureHeld;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ reason: "transport" }),
          });

          return;
        }
      }
      await route.continue();
    },
  );
  try {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto(`/runs/${fixture.agentRunId}`);
    const transcript = history(page);
    const messages = transcript.getByText(
      /^Parent history \d+(?: \(continued\))?$/,
    );
    const reading = transcript.getByText("Parent history 151", { exact: true });

    await expect(messages).toHaveCount(100);
    await expect(
      transcript.getByText("Parent history 250", { exact: true }),
    ).toBeInViewport();
    await expect(
      transcript.getByText("Parent history 150", { exact: true }),
    ).toHaveCount(0);
    expect(
      requests.every((url) => url.searchParams.get("limit") === "100"),
    ).toBe(true);
    await expect
      .poll(async () => {
        // The live initial load may still restore the tail after the first scroll.
        if (boundaries.length === 0) await scrollWithinDocument(reading, 0);

        return boundaries.length;
      })
      .toBe(1);
    await earlierRequested;
    await expect(
      transcript.getByTestId("transcript-history-loading"),
    ).toContainText("Loading earlier messages");
    await expect(
      transcript.getByRole("button", { name: "Load earlier messages" }),
    ).toBeDisabled();
    await transcript
      .getByRole("button", { name: "Load earlier messages" })
      .evaluate((element: HTMLButtonElement) => element.click());
    expect(boundaries).toHaveLength(1);
    releaseFailure();
    await expect(
      transcript.getByRole("button", { name: "Retry earlier messages" }),
    ).toBeVisible();
    await expect(messages).toHaveCount(100);
    expect(boundaries).toHaveLength(1);
    await page.evaluate(async () => {
      window.scrollBy(0, 10);
      window.scrollBy(0, -10);
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    expect(boundaries).toHaveLength(1);
    const top = (await reading.boundingBox())!.y;

    failEarlier = false;
    await transcript
      .getByRole("button", { name: "Retry earlier messages" })
      .evaluate((element: HTMLButtonElement) => element.click());
    await expect(messages).toHaveCount(200);
    expect(boundaries).toHaveLength(2);
    expect(boundaries[0]).toBe(boundaries[1]);
    await expect
      .poll(async () => Math.abs((await reading.boundingBox())!.y - top))
      .toBeLessThan(2);
    // Activate the top button without moving the reading anchor to it first.
    await transcript
      .getByRole("button", { name: "Load earlier messages" })
      .evaluate((element: HTMLButtonElement) => element.click());
    await expect(messages).toHaveCount(250);
    await expect(
      transcript.getByRole("button", { name: "Load earlier messages" }),
    ).toHaveCount(0);
    await expect
      .poll(async () => Math.abs((await reading.boundingBox())!.y - top))
      .toBeLessThan(2);
    const displayed = await messages.allTextContents();

    expect(displayed).toEqual(
      Array.from({ length: 250 }, (_, index) => `Parent history ${index + 1}`),
    );
    const jump = transcript.getByRole("button", { name: "Jump to latest" });

    await expect(jump).not.toHaveAttribute("data-new-messages", "true");
    await withE2EDb((pool) =>
      pool.query(
        "UPDATE run_messages SET content='Parent history 250 (continued)' WHERE run_id=$1 AND sequence=250",
        [fixture.agentRunId],
      ),
    );
    await expect(transcript).toContainText("Newer messages are available");
    await expect(
      transcript.getByTestId("transcript-jump-latest"),
    ).toHaveAttribute("data-new-messages", "true");
    await expect
      .poll(async () => Math.abs((await reading.boundingBox())!.y - top))
      .toBeLessThan(2);
    await withE2EDb((pool) =>
      pool.query(
        "INSERT INTO run_messages(id,run_id,sequence,role,content,created_at) VALUES($1,$2,251,'assistant','Parent history 251','2026-01-01T00:00:00.000123Z')",
        [randomUUID(), fixture.agentRunId],
      ),
    );
    await expect(transcript).toContainText("Newer messages are available");
    await expect(
      transcript.getByText("Parent history 251", { exact: true }),
    ).toHaveCount(1);
    await expect
      .poll(async () => Math.abs((await reading.boundingBox())!.y - top))
      .toBeLessThan(2);
    await page.getByTestId("librarian-trigger").click();
    await expect(page.getByTestId("librarian-panel")).toHaveAttribute(
      "data-mode",
      "docked",
    );
    const jumpIsContained = (): Promise<boolean> =>
      jump.evaluate((button) => {
        const bounds = button.getBoundingClientRect();
        const owner = button
          .closest('[data-testid="run-transcript-history"]')!
          .getBoundingClientRect();
        const hit = document.elementFromPoint(
          bounds.x + bounds.width / 2,
          bounds.y + bounds.height / 2,
        );

        return (
          bounds.left >= owner.left &&
          bounds.right <= owner.right &&
          bounds.top >= owner.top &&
          bounds.bottom <= owner.bottom &&
          button.contains(hit)
        );
      });

    await expect.poll(jumpIsContained).toBe(true);
    const shortHeight = await transcript.evaluate((element) =>
      Math.min(
        window.innerHeight,
        Math.ceil(element.getBoundingClientRect().top + window.scrollY + 60),
      ),
    );

    await page.setViewportSize({ width: 1600, height: shortHeight });
    await transcript.evaluate((element) =>
      window.scrollBy(
        0,
        element.getBoundingClientRect().top - window.innerHeight + 60,
      ),
    );
    await expect
      .poll(() =>
        transcript.evaluate((element) =>
          Math.abs(
            window.innerHeight - element.getBoundingClientRect().top - 60,
          ),
        ),
      )
      .toBeLessThan(2);
    await expect.poll(jumpIsContained).toBe(true);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await jump.click();
    await page.getByTestId("librarian-close").click();
    await expect(messages).toHaveCount(100);
    await expect(
      transcript.getByText("Parent history 251", { exact: true }),
    ).toBeInViewport();
    await withE2EDb((pool) =>
      pool.query(
        "INSERT INTO run_messages(id,run_id,sequence,role,content,created_at) VALUES($1,$2,252,'assistant','Parent history 252','2026-01-01T00:00:00.000123Z')",
        [randomUUID(), fixture.agentRunId],
      ),
    );
    await expect(
      transcript.getByText("Parent history 252", { exact: true }),
    ).toBeInViewport();
    await expect(
      transcript.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0);
    const middle = transcript.getByText("Parent history 200", { exact: true });

    await scrollWithinDocument(middle, 0.5);
    await expect(
      transcript.getByTestId("transcript-jump-latest"),
    ).toBeVisible();
    const middleTop = (await middle.boundingBox())!.y;

    await withE2EDb((pool) =>
      pool.query(
        "UPDATE run_messages SET content='Parent history 252 (continued)' WHERE run_id=$1 AND sequence=252",
        [fixture.agentRunId],
      ),
    );
    await expect(transcript).toContainText("Newer messages are available");
    await expect
      .poll(async () => Math.abs((await middle.boundingBox())!.y - middleTop))
      .toBeLessThan(2);
    await scrollWithinDocument(
      transcript.getByText("Parent history 252 (continued)", { exact: true }),
      1,
    );
    await expect(
      transcript.getByText(/Newer messages are available/),
    ).toHaveCount(0);
    await withE2EDb((pool) =>
      pool.query(
        "INSERT INTO run_messages(id,run_id,sequence,role,content,created_at) SELECT gen_random_uuid()::text,$1,n,'assistant','Parent history ' || n::text,'2026-01-01T00:00:00.000123Z' FROM generate_series(253,453)n",
        [fixture.agentRunId],
      ),
    );
    await expect(
      transcript.getByText("Parent history 453", { exact: true }),
    ).toBeInViewport();
    const anchors = transcript.locator("[data-transcript-message-id]");
    const uniqueIds = async (): Promise<string[]> =>
      anchors.evaluateAll((elements) =>
        elements.map((element) =>
          element.getAttribute("data-transcript-message-id")!,
        ),
      );
    const afterBurst = await uniqueIds();

    expect(afterBurst.length).toBe(new Set(afterBurst).size);
    expect(afterBurst.length).toBeLessThanOrEqual(500);
    await scrollWithinDocument(
      transcript.getByText("Parent history 152", { exact: true }),
      0,
    );
    await expect(
      transcript.getByText("Parent history 151", { exact: true }),
    ).toHaveCount(1);
    const afterEarlier = await uniqueIds();

    expect(afterEarlier.length).toBe(new Set(afterEarlier).size);
    expect(afterEarlier.length).toBeLessThanOrEqual(500);
    await transcript
      .getByRole("button", { name: "Jump to latest", exact: true })
      .click();
    await expect(
      transcript.getByText("Parent history 453", { exact: true }),
    ).toBeInViewport();
  } finally {
    releaseFailure();
  }
});

for (const surface of ["agent", "node"] as const) {
  test(`${surface} transcript renders a large complete tool and its following message without empty preview cards`, async ({
    fixture,
    page,
  }) => {
    const runId = surface === "agent" ? fixture.agentRunId : fixture.flowRunId;
    const attemptId = surface === "agent" ? null : fixture.nodeAttemptId;
    const tool = {
      v: 1,
      kind: "tool",
      name: "Read",
      toolKind: "read",
      status: "completed",
      arg: "src/large.ts",
      rawInput: { file_path: "src/large.ts" },
      result: '界\n"'.repeat(30_000),
    };

    await withE2EDb(async (pool) => {
      await pool.query("DELETE FROM run_messages WHERE run_id=$1", [runId]);
      await pool.query(
        "INSERT INTO run_messages(id,run_id,node_attempt_id,sequence,role,content,created_at,supervisor_event_id) SELECT gen_random_uuid()::text,$1,$2,n,'assistant','Mixed history ' || n::text,'2026-01-01T00:00:00.000123Z',n::text FROM generate_series(1,105)n",
        [runId, attemptId],
      );
      await pool.query(
        "UPDATE run_messages SET role='tool',content=$1 WHERE run_id=$2 AND sequence=104",
        [JSON.stringify(tool), runId],
      );
      for (const [sequence, label] of [
        [5, "first"],
        [6, "second"],
      ] as const) {
        await pool.query(
          "UPDATE run_messages SET role='tool',content=$1 WHERE run_id=$2 AND sequence=$3",
          [
            JSON.stringify({
              ...tool,
              name: "Bash",
              toolKind: "execute",
              arg: `${label} command`,
              rawInput: { command: `echo ${label}` },
              result: `${label} boundary result`,
            }),
            runId,
            sequence,
          ],
        );
      }
      await pool.query(
        "UPDATE run_messages SET role='user',content='Mixed user prompt' WHERE run_id=$1 AND sequence=101",
        [runId],
      );
      await pool.query(
        "UPDATE run_messages SET role='system',content=$1 WHERE run_id=$2 AND sequence=102",
        [JSON.stringify({ v: 1, kind: "usage", used: 123, size: 456 }), runId],
      );
      await pool.query(
        "UPDATE run_messages SET role='system',content=$1 WHERE run_id=$2 AND sequence=103",
        [
          JSON.stringify({
            v: 1,
            kind: "thought",
            text: "Inspect the large file carefully",
          }),
          runId,
        ],
      );
    });
    await page.goto(`/runs/${runId}`);
    const transcript = history(page);

    await expect(
      transcript.getByText("Mixed history 105", { exact: true }),
    ).toBeInViewport();
    await expect(transcript.getByTestId("peek-bounded-preview")).toHaveCount(0);
    await expect(
      transcript.getByText("Mixed user prompt", { exact: true }),
    ).toHaveCount(1);
    // The seeded legacy transcript row has no canonically attributed reading.
    // Its tool and message neighbors must still render in the same order.
    await expect(transcript.getByTestId("context-usage")).toContainText(
      "Not reported",
    );
    await transcript
      .getByRole("button", { name: /Thinking/ })
      .evaluate((element: HTMLButtonElement) => element.click());
    await expect(transcript).toContainText("Inspect the large file carefully");
    await expect(
      transcript.getByRole("button", { name: /Read.*src\/large.ts/ }),
    ).toHaveCount(1);
    await transcript
      .getByRole("button", { name: /Read.*src\/large.ts/ })
      .click();
    await expect(transcript).toContainText(tool.result.slice(0, 40));
    await expect(transcript).not.toContainText('"rawInput"');
    await transcript
      .getByRole("button", { name: "Load earlier messages" })
      .evaluate((element: HTMLButtonElement) => element.click());
    await expect(
      transcript.getByText("Mixed history 1", { exact: true }),
    ).toHaveCount(1);
    await expect(
      transcript.getByRole("button", { name: /Bash ×2/ }),
    ).toHaveAttribute("aria-expanded", "true");
    for (const label of ["first", "second"]) {
      await transcript
        .getByRole("button", { name: new RegExp(`Bash.*${label} command`) })
        .evaluate((element: HTMLButtonElement) => element.click());
      await expect(transcript).toContainText(`${label} boundary result`);
    }
    await expect(
      transcript.getByRole("button", { name: /Read.*src\/large.ts/ }),
    ).toHaveCount(1);

    const reading = transcript.getByText("Mixed history 70", { exact: true });
    const compact = transcript.getByRole("button", {
      name: "Compact",
      exact: true,
    });

    await scrollWithinDocument(reading, 0.35);
    await expect(reading).toBeInViewport();
    const before = (await reading.boundingBox())!.y;
    const documentStart = await page.evaluate(() => performance.timeOrigin);

    await compact.evaluate((button: HTMLButtonElement) =>
      button.focus({ preventScroll: true }),
    );
    await page.keyboard.press("Enter");
    await expect(compact).toHaveAttribute("aria-pressed", "true");
    await expect(
      transcript.getByRole("button", { name: /Bash.*first command/ }),
    ).toHaveCount(0);
    await expect
      .poll(async () => Math.abs((await reading.boundingBox())!.y - before))
      .toBeLessThan(3);
    await page.keyboard.press("Tab");
    const detailed = transcript.getByRole("button", {
      name: "Detailed",
      exact: true,
    });

    await expect(detailed).toBeFocused();
    await detailed.press("Space");
    await expect(detailed).toHaveAttribute("aria-pressed", "true");
    await expect(transcript).toContainText("first boundary result");
    expect(new URL(page.url()).searchParams.get("transcriptView")).toBe(
      "detailed",
    );
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(
      documentStart,
    );
  });
}

test("an edit within the latest window renders with only the latest-page request", async ({
  fixture,
  page,
}) => {
  await page.goto(`/runs/${fixture.agentRunId}`);
  await expect(history(page)).toContainText("First agent history");
  const requests: URLSearchParams[] = [];

  page.on("request", (request) => {
    const url = new URL(request.url());

    if (url.pathname === `/api/runs/${fixture.agentRunId}/transcript`)
      requests.push(url.searchParams);
  });
  await withE2EDb((pool) =>
    pool.query("UPDATE run_messages SET content=$2 WHERE run_id=$1", [
      fixture.agentRunId,
      "Growing assistant response",
    ]),
  );
  await expect(history(page)).toContainText("Growing assistant response");
  expect(requests.length).toBeGreaterThan(0);
  expect(
    requests.some((query) => query.has("anchor") || query.has("windowBefore")),
  ).toBe(false);
});

test("a newer visible-window response wins over the older latest snapshot in the same refresh", async ({
  fixture,
  page,
}) => {
  await page.goto(`/runs/${fixture.agentRunId}`);
  await expect(history(page)).toContainText("First agent history");
  let injected = false;
  let afterRequests = 0;
  let releaseFollowing: () => void = () => {};
  const followingHeld = new Promise<void>((resolve) => {
    releaseFollowing = resolve;
  });

  await page.route(
    `**/api/runs/${fixture.agentRunId}/transcript?*`,
    async (route) => {
      const query = new URL(route.request().url()).searchParams;

      if ((query.has("windowBefore") || query.has("anchor")) && !injected) {
        injected = true;
        await withE2EDb(async (pool) => {
          await pool.query(
            "UPDATE run_messages SET content='Newest visible content' WHERE run_id=$1 AND sequence=1",
            [fixture.agentRunId],
          );
          await pool.query(
            "INSERT INTO run_messages(id,run_id,sequence,role,content) VALUES($1,$2,3,'assistant','Inserted during visible refresh')",
            [randomUUID(), fixture.agentRunId],
          );
        });
        const response = await route.fetch();

        await route.fulfill({ response });

        return;
      }
      if (query.has("after")) afterRequests++;
      if (injected && !query.has("windowBefore") && !query.has("anchor"))
        await followingHeld;
      await route.continue();
    },
  );
  try {
    await withE2EDb((pool) =>
      pool.query(
        `WITH edited AS (
           UPDATE run_messages SET content='Older latest snapshot' WHERE run_id=$1 AND sequence=1
         )
         INSERT INTO run_messages(id,run_id,sequence,role,content)
         VALUES($2,$1,2,'assistant','New window tail')`,
        [fixture.agentRunId, randomUUID()],
      ),
    );
    await expect(history(page)).toContainText("Newest visible content");
    expect(injected).toBe(true);
    await expect(history(page)).not.toContainText("Older latest snapshot");
    await expect(
      history(page).getByText("Inserted during visible refresh", {
        exact: true,
      }),
    ).toHaveCount(1);
    const anchors = await history(page)
      .locator("[data-transcript-message-id]")
      .evaluateAll((elements) =>
        elements.map((element) =>
          element.getAttribute("data-transcript-message-id"),
        ),
      );

    expect(anchors).toHaveLength(3);
    expect(new Set(anchors).size).toBe(3);
    expect(afterRequests).toBe(0);
  } finally {
    releaseFollowing();
    await page.unrouteAll({ behavior: "wait" });
  }
});

const packagedExplanation =
  "When the task or agent instructions require a packaged skill, read its SKILL.md using the workspace-relative path below. Use this copy for the packaged instructions and resolve its companion files relative to SKILL.md.";
const compactPrompt = `Task <unsafe>\n${"Describe the requested implementation precisely. ".repeat(60)}\n## Packaged skills\n${packagedExplanation}\n${Array.from({ length: 21 }, (_, i) => `- skill-${i}: \`workspace/skill-${i}/SKILL.md\``).join("\n")}\nEnd of original prompt.`;

async function seedUserPrompts(
  fixture: HistoryFixture,
  contents: readonly string[],
  node = false,
): Promise<string[]> {
  const ids = contents.map(() => randomUUID());

  await withE2EDb(async (pool) => {
    for (const [index, content] of contents.entries()) {
      await pool.query(
        "INSERT INTO run_messages(id,run_id,node_attempt_id,sequence,role,content,supervisor_event_id) VALUES($1,$2,$3,$4,'user',$5,$6)",
        [
          ids[index],
          node ? fixture.flowRunId : fixture.agentRunId,
          node ? fixture.nodeAttemptId : null,
          index + 2,
          content,
          String(index + 2),
        ],
      );
    }
  });

  return ids;
}

function userRow(page: Page, id: string): Locator {
  return history(page).locator(`[data-transcript-message-id="${id}"]`);
}

for (const surface of ["agent", "node"] as const) {
  test(`${surface} long USER disclosures preserve exact content, URL and keyboard access`, async ({
    fixture,
    page,
    context,
  }) => {
    const ids = await seedUserPrompts(
      fixture,
      [compactPrompt, "clarification", compactPrompt],
      surface === "node",
    );
    const runId = surface === "node" ? fixture.flowRunId : fixture.agentRunId;

    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const liveRefresh = waitForRouteRefresh(
      page,
      (url) => url.pathname === `/runs/${runId}`,
    );

    await page.goto(`/runs/${runId}?unrelated=value#anchor`);
    const first = userRow(page, ids[0]);
    const repeat = userRow(page, ids[2]);
    const preview = first.getByTestId("user-message-preview");

    await expect(preview).toBeVisible();
    await expect(preview).toContainText("21 skills");
    await expect(preview).not.toContainText("workspace/");
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const geometry = await preview.evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        lineHeight: parseFloat(getComputedStyle(element).lineHeight),
      }));

      expect(geometry.height).toBeLessThanOrEqual(geometry.lineHeight * 4 + 1);
      expect(geometry.height).toBeGreaterThan(geometry.lineHeight * 3);
      await expect(
        first.getByRole("button", { name: "Copy", exact: true }),
      ).toBeVisible();
    }
    await expect(repeat.locator("summary")).toHaveText("Sent again, unchanged");
    await expect(repeat.getByTestId("user-message-preview")).toHaveCount(0);
    await expect(userRow(page, ids[1]).locator("details")).toHaveCount(0);
    await first.getByRole("button", { name: "Copy", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      compactPrompt,
    );
    const summary = first.locator("summary").first();
    // Seed history once before toggling, without starting another router update.
    const entry = await page.evaluate(() => {
      window.history.replaceState({ ...window.history.state, retained: 7 }, "");

      return { origin: performance.timeOrigin, length: window.history.length };
    });

    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(first.locator("details").first()).toHaveAttribute("open", "");
    const skills = first.locator("details").nth(1);

    await skills.locator("summary").focus();
    await page.keyboard.press("Space");
    await expect(skills).toHaveAttribute("open", "");
    await expect(skills).toContainText("workspace/skill-20/SKILL.md");
    await expect(first).toContainText("Task <unsafe>");
    await expect(first.locator("unsafe")).toHaveCount(0);
    await liveRefresh;
    await expect(skills).toHaveAttribute("open", "");
    await summary.click();
    await expect(first.locator("details").first()).not.toHaveAttribute("open");
    expect(
      await page.evaluate(() => ({
        origin: performance.timeOrigin,
        length: window.history.length,
        retained: window.history.state.retained,
      })),
    ).toEqual({ ...entry, retained: 7 });
    expect(new URL(page.url()).searchParams.get("unrelated")).toBe("value");
    expect(new URL(page.url()).hash).toBe("#anchor");
    await summary.click();
    await expect(first.locator("details").nth(1)).toHaveAttribute("open", "");
    const shared = page.url();

    expect(shared).not.toContain("workspace");
    await page.reload();
    await expect(
      userRow(page, ids[0]).locator("details").nth(1),
    ).toHaveAttribute("open", "");
    await repeat.locator("summary").click();
    await expect(repeat).toContainText("End of original prompt.");
    await repeat.getByRole("button", { name: "Copy", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      compactPrompt,
    );
  });
}

test("bounded USER expansion and copying use the real full-content endpoint once", async ({
  fixture,
  page,
  context,
}) => {
  const original =
    compactPrompt + "\n" + "Full retained content. ".repeat(30_000);
  const [id] = await seedUserPrompts(fixture, [original]);
  const requests: Request[] = [];

  page.on("request", (request) => {
    if (request.url().includes(`/transcript/messages/${id}`))
      requests.push(request);
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const url = new URL(`/runs/${fixture.agentRunId}`, "http://localhost");

  url.searchParams.append(
    "transcript-open",
    JSON.stringify([1, id, "message"]),
  );
  await page.goto(url.pathname + url.search);
  const row = userRow(page, id);

  await expect(
    row.getByRole("button", { name: "Load full content" }),
  ).toBeVisible();
  expect(requests).toHaveLength(0);
  await expect(row.getByText(/chars/)).toHaveCount(0);
  await expect(row.getByRole("link")).toHaveCount(1);
  await row.getByRole("button", { name: "Copy", exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(original);
  await expect(row).toContainText("Full retained content.");
  await row.getByRole("button", { name: "Copy", exact: true }).click();
  expect(requests).toHaveLength(1);
});

test("clipboard refusal stays retryable without false copied feedback", async ({
  fixture,
  page,
}) => {
  const [id] = await seedUserPrompts(fixture, [compactPrompt]);

  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new DOMException("Denied", "NotAllowedError");
        },
      },
    });
  });
  await page.goto(`/runs/${fixture.agentRunId}`);
  const row = userRow(page, id);

  await row.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(row.getByRole("alert")).toContainText("Could not copy");
  await expect(
    row.getByRole("button", { name: "Copy", exact: true }),
  ).toBeVisible();
  await page.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    }),
  );
  await row.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(row.getByRole("alert")).toContainText("Could not copy");
});
