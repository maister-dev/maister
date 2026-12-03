import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { z } from "zod";

import en from "../messages/en.json" with { type: "json" };
import ru from "../messages/ru.json" with { type: "json" };

import { withE2EDb } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";
import "./helpers/memory-foundation-disclosure";

const locales = { en, ru };

for (const locale of ["en", "ru"] as const) {
  test(`authors, edits and finds a multilingual project note in ${locale}`, async ({
    page,
    context,
    baseURL,
  }, testInfo) => {
    test.setTimeout(120_000);
    const projectId = randomUUID();
    const slug = `knowledge-${projectId}`;
    const projectName = `Search project ${projectId.slice(0, 8)}`;
    const title = `Release checkpoint ${projectId.slice(0, 8)}`;
    const copy = locales[locale].knowledge;
    const main = page.getByRole("main");
    const ownerQuery = new URLSearchParams({ owner: `p:${projectId}` });

    testInfo.annotations.push({ type: "projectId", description: projectId });
    await withE2EDb(async (pool) => {
      await pool.query(
        `INSERT INTO projects(id,slug,name,repo_path,task_key,brain_enabled)
         VALUES ($1,$2,$3,$4,$5,true)`,
        [
          projectId,
          slug,
          projectName,
          `/tmp/${slug}`,
          `MK${projectId.slice(0, 7).toUpperCase()}`,
        ],
      );
      await pool.query(
        `INSERT INTO brain_sources (id,project_id,kind,path,chunker_id,chunker_version)
         VALUES ($1,$2,'markdown','README.md','markdown','1')`,
        [randomUUID(), projectId],
      );
    });
    await context.addCookies([
      { name: "NEXT_LOCALE", value: locale, url: baseURL! },
    ]);
    await page.goto(`/knowledge?${ownerQuery}`);
    await main.getByRole("button", { name: copy.addNote, exact: true }).click();
    const editor = page.getByRole("dialog");

    await editor
      .getByRole("textbox", { name: copy.directEditor.titleLabel })
      .fill(title);
    await editor
      .getByRole("textbox", { name: copy.directEditor.contentLabel })
      .fill("Original checkpoint.");
    await editor
      .getByRole("button", { name: copy.directEditor.submitCreate })
      .click();
    await expect(editor).toBeHidden();

    const result = main
      .getByRole("row")
      .filter({ has: page.getByRole("link", { name: title, exact: true }) });

    await expect(result.getByTestId("knowledge-status-badge")).toHaveText(
      copy.disclosure.badge.note,
    );
    await expect(result.getByTestId("knowledge-owner")).toHaveText(projectName);
    await result.getByRole("link", { name: title }).click();
    await main
      .getByRole("button", { name: copy.editRecord, exact: true })
      .click();
    const body =
      "После перезапуска проверьте соединения. Check the renewal checkpoint with refreshLeaseState.";

    await editor
      .getByRole("textbox", { name: copy.directEditor.contentLabel })
      .fill(body);
    await editor
      .getByRole("textbox", { name: copy.directEditor.reasonLabel })
      .fill("Add the bilingual verification procedure.");
    await editor
      .getByRole("button", { name: copy.directEditor.submitEdit })
      .click();
    await expect(editor).toBeHidden();
    await expect(main.getByText(body, { exact: true })).toBeVisible();

    for (const surface of ["knowledge", "project"] as const) {
      await page.goto(
        surface === "knowledge"
          ? `/knowledge?${ownerQuery}`
          : `/projects/${slug}?tab=brain`,
      );
      const strip = main.getByTestId("brain-status-strip");

      await expect(
        strip
          .getByText(copy.statusStrip.modeLexical, { exact: true })
          .or(strip.getByText(copy.statusStrip.modeHybrid, { exact: true })),
      ).toBeVisible();
      const search =
        surface === "knowledge"
          ? main.getByRole("searchbox", { name: copy.search })
          : main.locator('input[name="brain_query"]');
      const resultCard =
        surface === "knowledge"
          ? result
          : main.getByRole("article").filter({
              has: page.getByRole("link", { name: title, exact: true }),
            });

      for (const [query, marked] of [
        ["перезапуски соединений", /перезапуск|соединени/i],
        ["renewal checkpoint", /renewal|checkpoint/i],
        ["проверьте checkpoint refreshLeaseState", /refreshLeaseState/i],
      ] as const) {
        await search.fill(query);
        await expect(page).toHaveURL(
          (url) =>
            url.searchParams.get(
              surface === "knowledge" ? "q" : "brain_query",
            ) === query,
        );
        await expect(
          resultCard.locator("mark").filter({ hasText: marked }).first(),
        ).toBeVisible();
      }
      if (surface === "project") {
        const queued = page.waitForResponse(
          (response) =>
            response
              .url()
              .endsWith(`/api/projects/${slug}/brain/sources/reindex`) &&
            response.request().method() === "POST",
        );

        await strip
          .getByRole("button", { name: copy.statusStrip.reindexNow })
          .click();
        const response = await queued;

        expect(response.status()).toBe(202);
        expect(await response.json()).toMatchObject({
          jobIds: [expect.any(String)],
        });
        await expect(
          page
            .getByText(copy.statusStrip.reindexStarted, { exact: true })
            .first(),
        ).toBeVisible();
      }
    }
  });
}

test("a company reviewer can atomically confirm an agent proposal only after receiving confirm authority", async ({
  page,
  context,
}, testInfo) => {
  test.setTimeout(90_000);
  const { adminEmail, adminPassword } = loadFixtures();
  const reviewerId = randomUUID();
  const proposalId = randomUUID();
  const email = `reviewer-${reviewerId}@example.test`;
  const agentId = `maintenance:${proposalId}`;
  const title = `Independent observation ${proposalId.slice(0, 8)}`;
  const main = page.getByRole("main");
  const copy = en.knowledge;

  testInfo.annotations.push({ type: "proposalId", description: proposalId });
  const companyId = await withE2EDb(async (pool) => {
    const company = z
      .object({ id: z.string() })
      .parse((await pool.query("SELECT id FROM companies")).rows[0]);

    await pool.query(
      `INSERT INTO users(id,email,password_hash,role,account_status,must_change_password)
       SELECT $1,$2,password_hash,'member','active',false FROM users WHERE email=$3`,
      [reviewerId, email, adminEmail],
    );
    await pool.query(
      `INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by)
       SELECT $1,'user',$2,action,$2 FROM unnest(ARRAY['knowledge:read','knowledge:propose','knowledge:review']) action`,
      [company.id, reviewerId],
    );

    return company.id;
  });

  await context.clearCookies();
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(adminPassword);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  const source = await page.request.post("/api/knowledge/sources", {
    data: {
      owner: { kind: "company", companyId },
      title,
      content: title,
      idempotencyKey: randomUUID(),
    },
  });

  expect(source.status()).toBe(201);
  const witness = z
    .object({ id: z.string(), sourceVersion: z.string(), sha256: z.string() })
    .parse(await source.json());

  // Exercise the human review surface against a retained agent submission.
  const draft = {
    title,
    kind: "observation",
    assertion: title,
    basis: "observed",
    evidence: [
      {
        relation: "supports",
        reference: {
          kind: "witness",
          id: witness.id,
          version: witness.sourceVersion,
          sha256: witness.sha256,
        },
      },
    ],
    limitations: [],
    missingEvidence: [],
  };

  await withE2EDb((pool) =>
    pool.query(
      `INSERT INTO brain_proposals(id,company_id,kind,draft,actor,principal_key,submission_key,request_digest,knowledge_attribution,authority_snapshot,source_restrictions)
     VALUES ($1,$2,'knowledge_add',$3::jsonb,jsonb_build_object('type','agent','id',$4::text),'agent:'||$4,$1,
       encode(sha256(convert_to($3::text,'UTF8')),'hex'),jsonb_build_object('kind','agent','id',$4::text,'runId',NULL,'attemptId',NULL),'{}','[]')`,
      [proposalId, companyId, JSON.stringify(draft), agentId],
    ),
  );
  await page.goto(`/knowledge/proposals/${proposalId}`);
  await expect(main.getByText(agentId, { exact: true })).toBeVisible();
  await expect(main.getByTestId("accept-btn")).toBeVisible();
  await expect(main.getByTestId("accept-and-confirm-btn")).toHaveCount(0);

  await withE2EDb((pool) =>
    pool.query(
      "INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by) VALUES ($1,'user',$2,'knowledge:confirm',$2)",
      [companyId, reviewerId],
    ),
  );
  await page.reload();
  const bar = main.getByTestId("knowledge-proposal-decision-bar");

  await bar.getByRole("textbox").fill("Checked the independent observation.");
  const decision = page.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(`/api/knowledge/proposals/${proposalId}/decision`) &&
      response.request().method() === "POST",
  );

  await bar.getByRole("button", { name: copy.acceptAndConfirm }).click();
  const receipt = await decision;

  expect(receipt.status()).toBe(200);
  const { confirmationId } = z
    .object({
      confirmationId: z.string(),
      confirmationStatus: z.literal("confirmed"),
    })
    .parse(await receipt.json());

  await main.getByRole("link", { name: copy.publishedRecord }).click();
  await main.getByRole("link", { name: copy.currentRecord }).click();
  const badge = main.getByTestId("knowledge-status-badge");

  await expect(badge).toHaveText(copy.disclosure.badge.verified);
  const details = main.getByTestId("verification-details");

  await expect(details).not.toHaveAttribute("open", "");
  await details.locator("summary").click();
  await expect(
    details.getByText(confirmationId, { exact: true }),
  ).toBeVisible();
  await expect(
    details.getByText(witness.sha256, { exact: true }),
  ).toBeVisible();
  await main.getByRole("button", { name: copy.markStale, exact: true }).click();
  await expect(badge).toHaveText(copy.disclosure.badge.stale);
  await expect(
    details.getByText(witness.sha256, { exact: true }),
  ).toBeVisible();
  await expect(
    details.getByText(confirmationId, { exact: true }),
  ).toBeVisible();
});
