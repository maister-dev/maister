import type { Page } from "@playwright/test";

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";
import bcrypt from "bcryptjs";
import { z } from "zod";

import { prepareLessonAgents } from "./_seed/verified-lesson";
import { withPrivateReceipt } from "./_seed/with-private-receipt";

const disposition = z.strictObject({
  destination: z.enum(["project_instructions", "vault", "knowledge_add"]),
  state: z.enum(["pending", "applied"]),
  id: z.string().min(1),
  revision: z.string().nullable(),
});
const replacement =
  "Check the signed release manifest and cite the verified revision.";
const wording = "Verify the release signature against the deployment manifest.";
const rationale = "Use the private review to clarify our release procedure.";
const note = "/memories/deployment.md";

function change(page: Page, suffix: string) {
  return page.getByRole("main").filter({ visible: true }).getByTestId("conversation-change-" + suffix);
}

async function openChange(
  page: Page,
  href: string,
  action: "prompt" | "vault" | "promote",
) {
  await page.goto(href);
  await change(page, "open").click();
  await change(page, "action").getByRole("button").first().click();
  await page
    .getByRole("option", {
      name:
        action === "prompt"
          ? "Replace project instructions"
          : action === "vault"
            ? "Create a memory note"
            : "Promote a reviewed note",
      exact: true,
    })
    .click();
  if (action !== "prompt")
    await change(page, "path").locator("input").fill(note);
  if (action !== "promote")
    await change(page, "body")
      .locator("textarea")
      .fill(action === "vault" ? wording : replacement);
  await change(page, "rationale").locator("textarea").fill(rationale);
  await change(page, "preview").click();
  await expect(change(page, "diff")).toContainText(
    action === "prompt" ? replacement : wording,
  );
}

async function confirm(page: Page) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.url().endsWith("/changes/confirm") &&
        res.request().method() === "POST",
    ),
    change(page, "confirm").click(),
  ]);
  expect(response.status(), await response.text()).toBe(200);
  const receipt = disposition.parse(await response.json());
  await expect(change(page, "receipt")).toBeVisible();
  return receipt;
}

async function review(page: Page, href: string, id: string, hidden: string[]) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/" + id) &&
        res.url().includes("/api/inbox/reviews/"),
    ),
    page.goto(href),
  ]);
  expect(response.status()).toBe(200);
  const detail = await response.text();
  const panel = page
    .getByRole("main").filter({ visible: true })
    .getByRole("group", { name: "View proposal", exact: true });
  await expect(panel).toContainText(wording);
  for (const text of hidden) {
    expect(detail).not.toContain(text);
    await expect(panel).not.toContainText(text);
  }
  const actions = panel.getByTestId("knowledge-proposal-decision-bar");
  await actions
    .getByRole("textbox")
    .fill("Reviewed the standalone release rule.");
  const [decision] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.url().endsWith("/" + id + "/decision") &&
        res.request().method() === "POST",
    ),
    actions.getByTestId(/^accept(-without-confirming)?-btn$/u).click(),
  ]);
  expect(decision.status(), await decision.text()).toBe(200);
}

test("E2E-PAI-06 rejects a stale instruction preview, applies the fresh override and shares only an approved lesson with a second reviewer", async ({
  page,
  browser,
}) => {
  const main = page.getByRole("main").filter({ visible: true });
  test.setTimeout(180_000);
  const reviewer = {
    email: randomUUID() + "@example.test",
    password: randomUUID(),
  };
  await withPrivateReceipt(
    page,
    async ({ pool, web, base, conversationId, reason }) => {
      const thread = web.url + base + "/conversations/" + conversationId;
      const [agent] = (
        await pool.query<{
          link_id: string;
          source_path: string;
          slug: string;
          name: string;
        }>(
          `SELECT c.agent_link_id link_id,a.source_path,p.slug,a.name FROM project_agent_conversations c
       JOIN projects p ON p.id=c.project_id JOIN agents a ON a.id=c.source_agent_id WHERE c.id=$1`,
          [conversationId],
        )
      ).rows;
      const original = await readFile(agent.source_path, "utf8");
      await openChange(page, thread, "prompt");
      await pool.query(
        "UPDATE agent_project_links SET memory_write_policy='auto' WHERE id=$1",
        [agent.link_id],
      );
      const [stale] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.url().endsWith("/changes/confirm") &&
            response.request().method() === "POST",
        ),
        change(page, "confirm").click(),
      ]);
      expect(stale.status()).toBe(409);
      await expect(change(page, "error")).toHaveText(
        "The preview expired or the source changed. Review the current version again.",
      );
      await expect(change(page, "confirm")).toHaveCount(0);
      expect(
        (
          await pool.query(
            "SELECT prompt_override FROM agent_project_links WHERE id=$1",
            [agent.link_id],
          )
        ).rows,
      ).toEqual([{ prompt_override: null }]);
      await change(page, "preview").click();
      await expect(change(page, "diff")).toContainText(replacement);
      const prompt = await confirm(page);
      expect(prompt).toMatchObject({
        destination: "project_instructions",
        state: "applied",
        id: agent.link_id,
      });
      await change(page, "receipt").getByRole("link").click();
      await expect(page).toHaveURL(web.url + base + "?tab=definition");
      await expect(
        main.locator("pre").filter({ hasText: replacement }),
      ).toBeVisible();
      expect(await readFile(agent.source_path, "utf8")).toBe(original);
      const reviewerPage = await browser.newPage();
      try {
        await reviewerPage.context().clearCookies();
        await reviewerPage.goto(web.url + "/login");
        await reviewerPage.locator('input[name="email"]').fill(reviewer.email);
        await reviewerPage
          .locator('input[name="password"]')
          .fill(reviewer.password);
        await reviewerPage.locator('form button[type="submit"]').click();
        await reviewerPage.waitForURL(
          (url) => url.origin === web.url && url.pathname !== "/login",
        );
        const privateRead = await reviewerPage.request.get(
          web.url + "/api" + base + "/conversations/" + conversationId,
        );
        expect(privateRead.status()).toBe(404);
        const hidden = [
          conversationId,
          rationale,
          reason,
          "Why keep this abstraction?",
        ];
        for (const destination of ["vault", "knowledge_add"] as const) {
          await openChange(
            page,
            thread,
            destination === "vault" ? "vault" : "promote",
          );
          const receipt = await confirm(page);
          expect(receipt).toMatchObject({
            destination,
            state: "pending",
            revision: null,
          });
          const link = change(page, "receipt").getByRole("link");
          await expect(link).toHaveAttribute(
            "href",
            new RegExp("proposalId=" + receipt.id),
          );
          const reviewUrl = new URL(
            (await link.getAttribute("href"))!,
            web.url,
          );
          expect(reviewUrl.href).not.toContain(conversationId);
          await review(reviewerPage, reviewUrl.href, receipt.id, hidden);
          if (destination === "knowledge_add") {
            const [{ record_id, revision }] = (
              await pool.query<{ record_id: string; revision: number }>(
                "SELECT record_id,revision FROM brain_record_revisions WHERE proposal_id=$1",
                [receipt.id],
              )
            ).rows;
            expect(revision).toBe(1);
            await page.goto(
              web.url +
                "/projects/" +
                agent.slug +
                "?tab=brain&brainItem=" +
                record_id +
                "#brain-item",
            );
            await expect(main.locator("#brain-item")).toContainText(wording);
            // PAI-06: project Agents tab exposes the updated project agent without private leakage.
            await page.goto(
              web.url + "/projects/" + agent.slug + "?tab=agents",
            );
            await expect(main).toContainText(agent.name);
            for (const text of hidden) {
              await expect(main).not.toContainText(text);
            }
          }
        }
      } finally {
        await reviewerPage.close();
      }
    },
    {
      async prepare(session) {
        await prepareLessonAgents(session);
        await session.pool.query(
          "UPDATE projects SET brain_enabled=true WHERE id=(SELECT project_id FROM project_agent_conversations WHERE id=$1)",
          [session.conversationId],
        );
        const id = randomUUID();
        await session.pool.query(
          `INSERT INTO users(id,email,name,password_hash,role,account_status,must_change_password)
        VALUES($1,$2,'Independent Reviewer',$3,'member','active',false)`,
          [id, reviewer.email, await bcrypt.hash(reviewer.password, 12)],
        );
        await session.pool.query(
          `INSERT INTO project_members(id,user_id,project_id,role)
        SELECT $3,$1,project_id,'admin' FROM project_agent_conversations WHERE id=$2`,
          [id, session.conversationId, randomUUID()],
        );
      },
    },
  );
});
