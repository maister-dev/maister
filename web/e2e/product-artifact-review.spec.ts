import { createHash, randomUUID } from "node:crypto";

import { expect } from "@playwright/test";

import { withE2EDb } from "./_seed/db";
import { activeMemberForCase } from "./_seed/account";
import {
  loadProductArtifactReview,
  loadScratchDetailFixture,
} from "./_seed/fixtures";
import { test } from "./_seed/isolated-admin";

test("PW-08/PW-10 opens a pinned preview on demand and checks current reader authority @product-browser", async ({
  page,
  browser,
  baseURL,
}) => {
  const { runId, projectId, projectSlug } = loadProductArtifactReview();
  const colleague = await activeMemberForCase(test.info());
  const grantId = randomUUID();

  const id = randomUUID();
  const replyId = randomUUID();
  const html =
    "<h1>Pricing review</h1><button>Continue to checkout</button><img src='https://preview.invalid/counter.png'><script>document.title='Unexpected'</script>";
  const digest = createHash("sha256").update(html).digest("hex");

  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO project_members (id, project_id, user_id, role) VALUES ($1,$2,$3,'member')",
      [grantId, projectId, colleague.id],
    );
    await pool.query(
      "INSERT INTO artifact_instances (id,run_id,kind,producer,locator) VALUES ($1,$2,'preview','runner',$3)",
      [
        id,
        runId,
        JSON.stringify({ kind: "execution-object", objectId: randomUUID() }),
      ],
    );
    await pool.query(
      `INSERT INTO product_artifact_revisions (id,run_id,result_id,revision,intent_key,request_digest,content_digest,assignment_id,assignment_epoch,turn_id,title,object_id,artifact_id)
       VALUES ($1,$2,$1,1,$1,$3,$3,'test-host-receipt',1,'test-turn','Pricing prototype',$4,$1)`,
      [id, runId, digest, randomUUID()],
    );
    await pool.query(
      `INSERT INTO run_messages(id,run_id,sequence,role,content)
       SELECT $1,$2,coalesce(max(sequence),0)+1,'assistant',$3 FROM run_messages WHERE run_id=$2`,
      [replyId, runId, `[Open the pricing draft](?artifact=${id})`],
    );
  });
  let payloadReads = 0;
  const external: string[] = [];

  page.on("request", (request) => {
    if (request.url().includes("preview.invalid")) external.push(request.url());
  });
  await page.route(`**/artifacts/${id}/payload?view=preview`, async (route) => {
    payloadReads += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/octet-stream",
      body: html,
    });
  });
  const shared = `/product/shared/${runId}`;

  try {
    await page.goto(shared);
    await expect(
      page.getByRole("heading", { name: "Shared conversation" }),
    ).toBeVisible();
    expect(payloadReads).toBe(0);
    const detail = page.getByRole("main").getByText("Preview", { exact: true });

    await detail.click();
    const chip = page.getByRole("button", { name: "Pricing prototype · v1" });

    await chip.click();
    await expect(page).toHaveURL(`${shared}?artifact=${id}`);
    const frame = page.frameLocator("iframe[title='Pricing prototype']");

    await expect(
      frame.getByRole("heading", { name: "Pricing review" }),
    ).toBeVisible();
    await frame.getByRole("button", { name: "Continue to checkout" }).click();
    const targetList = page
      .getByRole("main")
      .getByRole("button", { name: /Element/ });

    await expect(targetList).toContainText("Continue to checkout");
    await targetList.press("Enter");
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await expect(targetList).toContainText("Pricing review");
    await expect(targetList).toHaveAttribute("aria-expanded", "false");
    await expect(frame.locator("img")).toHaveCount(0);
    await expect(external).toEqual([]);
    await expect(
      page.locator("iframe[title='Pricing prototype']"),
    ).toHaveAttribute("sandbox", "allow-scripts");
    await page.getByRole("button", { name: "Back to conversation" }).click();
    await expect(page).toHaveURL(shared);
    await expect(page.locator("iframe[title='Pricing prototype']")).toHaveCount(
      0,
    );
    await expect(chip).toBeFocused();
    expect(payloadReads).toBe(1);
    const reply = page.getByRole("button", {
      name: "Open the pricing draft",
      exact: true,
    });

    await reply.click();
    await expect(
      frame.getByRole("heading", { name: "Pricing review" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Back to conversation" }).click();
    await expect(reply).toBeFocused();
    expect(payloadReads).toBe(2);

    await page.evaluate(
      (href) => window.history.pushState(null, "", href),
      `${shared}?artifact=${id}`,
    );
    await expect(
      frame.getByRole("heading", { name: "Pricing review" }),
    ).toBeVisible();
    expect(payloadReads).toBe(3);

    const release = Promise.withResolvers<void>();
    const served = Promise.withResolvers<void>();

    await page.route(
      `**/artifacts/${id}/payload?view=preview`,
      async (route) => {
        await release.promise;
        try {
          await route.fulfill({ status: 200, body: html });
        } finally {
          served.resolve();
        }
      },
      { times: 1 },
    );
    try {
      await page.getByRole("button", { name: "Back to conversation" }).click();
      const read = page.waitForRequest((request) =>
        new URL(request.url()).pathname.endsWith(`/artifacts/${id}/payload`),
      );

      await reply.click();
      await read;
      const preview = page.getByRole("complementary", { name: "Preview" });

      await expect(preview.getByRole("status")).toHaveText("Loading preview…");
      await page.getByRole("button", { name: "Back to conversation" }).click();
      await expect(reply).toBeFocused();
    } finally {
      release.resolve();
    }
    await served.promise;
    await expect(page.locator("iframe[title='Pricing prototype']")).toHaveCount(
      0,
    );
    await expect(reply).toBeFocused();

    const recipient = await browser.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
      viewport: { width: 412, height: 820 },
      colorScheme: "dark",
    });

    try {
      const reader = await recipient.newPage();

      await reader.goto("/login");
      await reader.locator('input[name="email"]').fill(colleague.email);
      await reader.locator('input[name="password"]').fill(colleague.password);
      await reader.locator('form button[type="submit"]').click();
      await reader.waitForURL((url) => !url.pathname.startsWith("/login"));
      await reader.route(`**/artifacts/${id}/payload?view=preview`, (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/octet-stream",
          body: html,
        }),
      );
      await reader.goto(`${shared}?artifact=${id}`);
      await expect(
        reader
          .frameLocator("iframe[title='Pricing prototype']")
          .getByRole("heading", { name: "Pricing review" }),
      ).toBeVisible();
      await expect(
        reader.getByRole("button", { name: "Send feedback" }),
      ).toHaveCount(0);
      await expect(reader.getByTestId("run-stream-liveness")).toHaveText(
        "Live",
      );
      await withE2EDb((pool) =>
        pool.query("UPDATE project_members SET role='viewer' WHERE id=$1", [
          grantId,
        ]),
      );
      const forbidden = await reader.request.get(
        `/api/runs/${runId}/artifacts/${id}/payload?view=preview`,
      );

      expect(forbidden.status()).toBe(403);
      // The attention stream revalidates the page after a membership change.
      await expect(
        reader.getByRole("heading", { name: "404", exact: true }),
      ).toBeVisible();
      await expect(
        reader.getByRole("heading", { name: "Shared conversation" }),
      ).toHaveCount(0);
      await expect(
        reader.locator("iframe[title='Pricing prototype']"),
      ).toHaveCount(0);
    } finally {
      await recipient.close();
    }
    await page.goto(`/runs/${runId}`);
    const mode = page.getByTestId("workspace-mode-desktop");

    try {
      const product = mode.getByRole("button", {
        name: "Product",
        exact: true,
      });

      await product.click();
      await expect(product).toHaveAttribute("aria-pressed", "true");
      await expect(product).toBeEnabled();
      // Install the denial on the active document after the mode refresh.
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async () => {
              throw new DOMException("Denied", "NotAllowedError");
            },
          },
        });
      });
      const share = page.getByTestId("product-run-transcript");

      await share.getByText("Share", { exact: true }).click();
      await share
        .getByRole("button", { name: "Copy link", exact: true })
        .click();
      await expect(
        share.getByRole("textbox", { name: "Copy link" }),
      ).toHaveValue(new URL(shared, page.url()).href);
      await expect(share.getByText("Link copied", { exact: true })).toHaveCount(
        0,
      );
      await share
        .locator("summary")
        .getByText("Preview", { exact: true })
        .click();
      await share
        .getByRole("button", { name: "Pricing prototype · v1" })
        .click();
      await expect(page).toHaveURL(`/runs/${runId}?artifact=${id}`);
      await expect(
        frame.getByRole("heading", { name: "Pricing review" }),
      ).toBeVisible();
      await expect(share.getByText("Share", { exact: true })).toHaveCount(1);
      await share.getByText("Share", { exact: true }).click();
      await expect(
        share.getByRole("textbox", { name: "Copy link" }),
      ).toHaveCount(0);
      await share
        .getByRole("button", { name: "Copy link", exact: true })
        .click();
      await expect(
        share.getByRole("textbox", { name: "Copy link" }),
      ).toHaveValue(new URL(`${shared}?artifact=${id}`, page.url()).href);
      await share
        .locator("summary")
        .getByText("Send to task", { exact: true })
        .click();
      const taskTitle = "Review the pricing prototype";
      const taskDescription = "Check the labels before publishing.";

      await share.getByRole("textbox", { name: "Task title" }).fill(taskTitle);
      await share
        .getByRole("textbox", { name: "Description (optional)" })
        .fill(taskDescription);
      await share.getByRole("checkbox", { name: /Recent discussion/ }).check();
      await withE2EDb((pool) =>
        pool.query("UPDATE run_messages SET content=$2 WHERE id=$1", [
          replyId,
          "Review the latest labels.",
        ]),
      );
      await share
        .getByRole("button", { name: "Send to task", exact: true })
        .click();
      await expect(share.getByRole("alert")).toContainText(
        "The selected messages changed",
      );
      await share
        .getByRole("button", { name: "Refresh discussion selection" })
        .click();
      await expect(share.getByRole("alert")).toHaveCount(0);
      await expect(
        share.getByRole("textbox", { name: "Task title" }),
      ).toHaveValue(taskTitle);
      await expect(
        share.getByRole("textbox", { name: "Description (optional)" }),
      ).toHaveValue(taskDescription);
      const receipt = page.waitForResponse(
        (response) =>
          response.url().endsWith("/task-material") &&
          response.request().method() === "POST",
      );

      await share
        .getByRole("button", { name: "Send to task", exact: true })
        .click();
      const response = await receipt;

      expect(response.status()).toBe(201);
      const { taskId, number } = await response.json();

      try {
        await expect(page).toHaveURL(
          `/projects/${projectSlug}/tasks/${number}`,
        );
        await expect(
          page.getByRole("link", { name: "Pricing prototype · v1" }),
        ).toHaveAttribute("href", `${shared}?artifact=${id}`);
        const { rows } = await withE2EDb((pool) =>
          pool.query(
            "SELECT title, prompt AS description FROM tasks WHERE id=$1",
            [taskId],
          ),
        );

        expect(rows).toEqual([
          { title: taskTitle, description: taskDescription },
        ]);
      } finally {
        await withE2EDb((pool) =>
          pool.query("DELETE FROM tasks WHERE id=$1", [taskId]),
        );
      }
      await withE2EDb((pool) =>
        pool.query("UPDATE projects SET archived_at=now() WHERE id=$1", [
          projectId,
        ]),
      );
      try {
        await page.goto(`/runs/${runId}?artifact=${id}`);
        await expect(
          page.getByRole("main").getByTestId("product-run-transcript"),
        ).toBeVisible();
        await expect(
          frame.getByRole("heading", { name: "Pricing review" }),
        ).toBeVisible();
        await expect(
          page.getByText("Send to task", { exact: true }),
        ).toHaveCount(0);
      } finally {
        await withE2EDb((pool) =>
          pool.query("UPDATE projects SET archived_at=NULL WHERE id=$1", [
            projectId,
          ]),
        );
      }
    } finally {
      await mode
        .getByRole("button", { name: "Engineering", exact: true })
        .click();
    }
  } finally {
    await withE2EDb(async (pool) => {
      await pool.query("DELETE FROM project_members WHERE id=$1", [grantId]);
      await pool.query("DELETE FROM run_messages WHERE id=$1", [replyId]);
      await pool.query("DELETE FROM product_artifact_revisions WHERE id=$1", [
        id,
      ]);
      await pool.query("DELETE FROM artifact_instances WHERE id=$1", [id]);
    });
  }
});

test("PW-09 preserves an annotation while changing preview targets and after a refused send @product-browser", async ({
  page,
}) => {
  const { scratchRunId: runId } = loadScratchDetailFixture();
  const id = randomUUID();
  const html = "<h1>Payment draft</h1><button>Apply change</button>";
  const digest = createHash("sha256").update(html).digest("hex");

  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO artifact_instances (id,run_id,kind,producer,locator) VALUES ($1,$2,'preview','runner',$3)",
      [
        id,
        runId,
        JSON.stringify({ kind: "execution-object", objectId: randomUUID() }),
      ],
    );
    await pool.query(
      `INSERT INTO product_artifact_revisions (id,run_id,result_id,revision,intent_key,request_digest,content_digest,assignment_id,assignment_epoch,turn_id,title,object_id,artifact_id)
       VALUES ($1,$2,$1,1,$1,$3,$3,'test-host-receipt',1,'test-turn','Payment preview',$4,$1)`,
      [id, runId, digest, randomUUID()],
    );
  });
  await page.route(`**/artifacts/${id}/payload?view=preview`, (route) =>
    route.fulfill({ status: 200, body: html }),
  );
  const mode = page.getByTestId("workspace-mode-desktop");

  try {
    await page.goto(`/scratch-runs/${runId}`);
    await mode.getByRole("button", { name: "Product", exact: true }).click();
    await expect(page.getByTestId("run-workbench")).toHaveCount(0);
    await page.locator("summary").getByText("Preview", { exact: true }).click();
    await page.getByRole("button", { name: "Payment preview · v1" }).click();
    const frame = page.frameLocator("iframe[title='Payment preview']");

    await frame.getByRole("heading", { name: "Payment draft" }).click();
    const draft = "Use the updated payment label.";
    const editor = page.getByRole("textbox", { name: /Payment draft/ });

    await editor.click();
    await editor.pressSequentially(draft);
    await expect(editor).toHaveValue(draft);
    await frame.getByRole("button", { name: "Apply change" }).click();
    const comment = page.getByRole("textbox", { name: /Apply change/ });

    await expect(comment).toHaveValue(draft);
    await page.getByRole("button", { name: "Send feedback" }).click();
    await expect(
      page.getByText("Could not send feedback. Your comment is still here."),
    ).toBeVisible();
    await expect(comment).toHaveValue(draft);
    const previous = await withE2EDb(async (pool) => {
      const { rows } = await pool.query<{ dialog_status: string }>(
        "SELECT dialog_status FROM scratch_runs WHERE run_id=$1",
        [runId],
      );

      await pool.query(
        "UPDATE scratch_runs SET dialog_status='Done' WHERE run_id=$1",
        [runId],
      );

      return rows[0].dialog_status;
    });

    try {
      await page.reload();
      await frame.getByRole("button", { name: "Apply change" }).click();
      await expect(
        page.getByRole("textbox", { name: /Apply change/ }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("link", { name: "Start a follow-up conversation" }),
      ).toHaveAttribute(
        "href",
        new RegExp(`/new\\?basedOn=${id}&target=\\d+$`),
      );
    } finally {
      await withE2EDb((pool) =>
        pool.query("UPDATE scratch_runs SET dialog_status=$2 WHERE run_id=$1", [
          runId,
          previous,
        ]),
      );
    }
  } finally {
    try {
      await mode
        .getByRole("button", { name: "Engineering", exact: true })
        .click();
    } finally {
      await withE2EDb(async (pool) => {
        await pool.query("DELETE FROM product_artifact_revisions WHERE id=$1", [
          id,
        ]);
        await pool.query("DELETE FROM artifact_instances WHERE id=$1", [id]);
      });
    }
  }
});
