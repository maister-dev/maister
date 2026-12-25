import { randomUUID } from "node:crypto";

import AdmZip from "adm-zip";
import { expect, test } from "@playwright/test";
import { z } from "zod";

import { generateToken } from "../lib/tokens/secret";
import en from "../messages/en.json" with { type: "json" };
import ru from "../messages/ru.json" with { type: "json" };

import { chooseSelectOption } from "./_seed/select-field";
import { withE2EDb } from "./_seed/db";
import { loadBrowserBase, loadPlatformAgents } from "./_seed/fixtures";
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
    const main = page.getByRole("main").filter({ visible: true });
    const ownerQuery = new URLSearchParams({ owner: `p:${projectId}` });

    testInfo.annotations.push({ type: "projectId", description: projectId });
    await withE2EDb(async (pool) => {
      await pool.query(
        `INSERT INTO projects(id,slug,name,repo_path,task_key,brain_enabled)
         VALUES ($1,$2,$3,$4,$5,false)`,
        [
          projectId,
          slug,
          projectName,
          `/tmp/${slug}`,
          `MK${projectId.slice(0, 7).toUpperCase()}`,
        ],
      );
    });
    await context.addCookies([
      { name: "NEXT_LOCALE", value: locale, url: baseURL! },
    ]);
    const releaseConfig = Promise.withResolvers<void>();

    if (locale === "ru") {
      await page.route(
        `**/api/projects/${slug}/persist-config?view=workflow`,
        async (route) => {
          await releaseConfig.promise;
          await route.continue();
        },
        { times: 1 },
      );
    }
    await page.goto(`/projects/${slug}?tab=brain`);
    if (locale === "ru") {
      // A late checkout observation must leave the first-opening action in place.
      const enable = main.getByTestId("brain-enable-cta-button");

      try {
        await expect(enable).toBeEnabled();
        const before = await enable.boundingBox();

        expect(before).not.toBeNull();
        releaseConfig.resolve();
        await expect(main.getByTestId("config-persist-status")).toBeVisible();
        expect(await enable.boundingBox()).toEqual(before);
      } finally {
        releaseConfig.resolve();
      }
    }
    const enabled = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/projects/${slug}/settings`) &&
        response.request().method() === "PATCH",
    );

    await main.getByTestId("brain-enable-cta-button").click();
    expect((await enabled).status()).toBe(200);
    await expect(main.getByTestId("brain-enable-cta")).toHaveCount(0);
    await page.goto(`/projects/${slug}?tab=settings#project-brain-settings`);
    const projectSettings = main.locator("#project-brain-settings");
    const settingsCopy = locales[locale].settings;

    for (const [value, label] of [
      ["off", settingsCopy.brainEnabledOff],
      ["on", settingsCopy.brainEnabledOn],
      ["inherit", settingsCopy.brainAmbientInherit],
    ] as const) {
      await chooseSelectOption(
        projectSettings,
        new RegExp(settingsCopy.brainAmbientLabel),
        { value },
      );
      await projectSettings
        .getByRole("button", { name: settingsCopy.save, exact: true })
        .click();
      await expect(
        projectSettings.getByRole("status", {
          name: settingsCopy.brainProjectSaved,
        }),
      ).toBeVisible();
      await page.reload();
      await expect(
        projectSettings.getByRole("button", {
          name: new RegExp(settingsCopy.brainAmbientLabel),
        }),
      ).toContainText(label);
    }
    await page.goto(`/knowledge?${ownerQuery}`);
    await main.getByRole("button", { name: copy.addNote, exact: true }).click();
    const editor = page.getByRole("dialog");

    await editor
      .getByRole("textbox", { name: copy.directEditor.titleLabel })
      .fill(title);
    await editor
      .getByRole("textbox", { name: copy.directEditor.contentLabel })
      .fill("Original checkpoint.");
    const tags = editor.getByRole("textbox", {
      name: copy.directEditor.tagsLabel,
    });
    const submitNote = editor.getByRole("button", {
      name: copy.directEditor.submitCreate,
    });
    const release = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<{
      status: number;
      body: string | null;
    }>();

    await tags.fill("release, checkpoint");
    await page.route(
      "**/api/knowledge/records",
      async (route) => {
        const response = await route.fetch();

        committed.resolve({
          status: response.status(),
          body: route.request().postData(),
        });
        await release.promise;
        await route.abort("failed");
      },
      { times: 1 },
    );
    try {
      await submitNote.click();
      expect((await committed.promise).status).toBe(201);
      await expect(editor).toHaveAttribute("aria-busy", "true");
      await page.keyboard.press("Escape");
      await page.mouse.click(4, 4);
      await expect(editor).toBeVisible();
    } finally {
      release.resolve();
    }
    await expect(editor.getByRole("alert")).toHaveText(copy.errorUnknown);
    await expect(tags).toHaveValue("release, checkpoint");
    const retry = page.waitForResponse("**/api/knowledge/records");

    await submitNote.click();
    const replay = await retry;

    expect(replay.status()).toBe(200);
    expect(replay.request().postData()).toBe((await committed.promise).body);
    await expect(editor).toBeHidden();

    const result = main
      .getByRole("row")
      .filter({ has: page.getByRole("link", { name: title, exact: true }) });

    await expect(result.getByTestId("knowledge-status-badge")).toHaveText(
      copy.disclosure.badge.note,
    );
    await expect(result.getByTestId("knowledge-owner")).toHaveText(projectName);
    if (locale === "en") {
      const tagQuery = new URLSearchParams(ownerQuery);

      tagQuery.append("tag", " # RELEASE ");
      tagQuery.append("tag", "release");
      tagQuery.append("tag", "checkpoint");
      await page.goto(`/knowledge?${tagQuery}`);
      const releaseTag = main.getByRole("link", { name: "Remove tag release" });

      await expect(releaseTag).toHaveCount(1);
      await expect(result).toBeVisible();
      await releaseTag.click();
      await expect(page).toHaveURL(
        (url) => url.searchParams.getAll("tag").join() === "checkpoint",
      );
    }
    await result.getByRole("link", { name: title }).click();
    await main
      .getByRole("button", { name: copy.editRecord, exact: true })
      .click();
    const body =
      "После перезапуска проверьте соединения. Check the renewal checkpoint with refreshLeaseState.";

    await expect(tags).toHaveValue("release, checkpoint");
    await tags.fill("");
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
    await expect(
      main.getByText("Add the bilingual verification procedure.", {
        exact: true,
      }),
    ).toBeVisible();
    await main
      .getByRole("button", { name: copy.editRecord, exact: true })
      .click();
    await expect(tags).toHaveValue("");
    await editor
      .getByRole("button", { name: copy.cancel, exact: true })
      .last()
      .click();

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
          : main.getByTestId("brain-memory-search").getByRole("searchbox");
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
        expect(
          z
            .object({ jobIds: z.array(z.string().min(1)).nonempty() })
            .safeParse(await response.json()).success,
        ).toBe(true);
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
  page: loginPage,
  context,
}, testInfo) => {
  test.setTimeout(90_000);
  const { adminEmail, adminPassword } = loadBrowserBase();
  const { projectId, helperAgentId: agentId } = loadPlatformAgents();
  const reviewerId = randomUUID();
  const runId = randomUUID();
  const agentToken = generateToken();
  const email = `reviewer-${reviewerId}@example.test`;
  const title = `Independent observation ${runId.slice(0, 8)}`;
  const copy = en.knowledge;

  testInfo.annotations.push({ type: "runId", description: runId });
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

    await pool.query(
      `INSERT INTO company_grants(company_id,principal_type,principal_id,action,created_by)
       SELECT $1,'agent',$2,action,$3 FROM unnest(ARRAY['knowledge:read','knowledge:propose']) action
       ON CONFLICT DO NOTHING`,
      [company.id, agentId, reviewerId],
    );
    const pin = z
      .object({
        id: z.string(),
        name: z.string(),
        version_label: z.string(),
        resolved_revision: z.string(),
      })
      .parse(
        (
          await pool.query(
            `SELECT pi.id,pi.name,pi.version_label,pi.resolved_revision
       FROM agents a JOIN project_package_attachments pa ON pa.package_name=a.package_name AND pa.project_id=$1
       JOIN package_installs pi ON pi.id=pa.package_install_id WHERE a.id=$2`,
            [projectId, agentId],
          )
        ).rows[0],
      );

    await pool.query(
      `INSERT INTO runs(id,project_id,run_kind,agent_id,source_agent_id,status,flow_version,agent_workspace,activity_sort_at,activity_timestamp_provenance,launched_at,agent_activity_snapshot,knowledge_access)
       VALUES ($1,$2,'agent',$3,$3,'Running','e2e','none',now(),'launch',now(),$4::jsonb,'{"schemaVersion":1,"state":"complete","generation":1,"restrictions":[]}')`,
      [
        runId,
        projectId,
        agentId,
        JSON.stringify({
          version: 1,
          agentId,
          displayName: "Knowledge reviewer fixture",
          definitionSha256: "a".repeat(64),
          packageInstallId: pin.id,
          packageName: pin.name,
          packageVersion: pin.version_label,
          packageRevision: pin.resolved_revision,
        }),
      ],
    );
    await pool.query(
      `INSERT INTO project_tokens(id,project_id,bound_run_id,origin_kind,name,token_kind,agent_id,prefix,token_hash,scopes,expires_at)
       VALUES($1,$2,$3,'agent_run',$4,'agent',$5,$6,$7,'["knowledge:read","knowledge:propose"]',now()+interval '1 hour')`,
      [
        randomUUID(),
        projectId,
        runId,
        `agent-run:${runId}`,
        agentId,
        agentToken.prefix,
        agentToken.hash,
      ],
    );

    return company.id;
  });

  await context.clearCookies();
  await loginPage.goto("/login");
  await loginPage.locator('input[name="email"]').fill(email);
  await loginPage.locator('input[name="password"]').fill(adminPassword);
  await loginPage.locator('form button[type="submit"]').click();
  await loginPage.waitForURL((url) => !url.pathname.startsWith("/login"), {
    waitUntil: "load",
  });
  await loginPage.close();
  const page = await context.newPage();
  const main = page.getByRole("main").filter({ visible: true });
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

  const cited = await page.request.post("/api/knowledge/records", {
    data: {
      owner: { kind: "company", companyId },
      kind: "observation",
      title: "Reference",
      content: `Reference for ${title}`,
      idempotencyKey: randomUUID(),
    },
  });

  expect(cited.status(), await cited.text()).toBe(201);
  const { id: citedId } = z
    .object({ id: z.string() })
    .parse(await cited.json());

  const draft = {
    title,
    kind: "observation",
    assertion: title,
    basis: "observed",
    evidence: [
      {
        relation: "supports",
        reference: { kind: "knowledge", id: citedId, revision: 1 },
      },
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

  const submitted = await page.request.post("/api/v1/ext/knowledge/proposals", {
    headers: { authorization: `Bearer ${agentToken.secret}` },
    data: {
      idempotencyKey: randomUUID(),
      content: {
        ...draft,
        change: "add",
        owner: { kind: "company", companyId },
      },
    },
  });

  expect(submitted.status(), await submitted.text()).toBe(201);
  const { id: proposalId } = z
    .object({ id: z.string() })
    .parse(await submitted.json());

  const correction = await page.request.patch(`/api/knowledge/${citedId}`, {
    data: {
      expectedRevision: 1,
      title: "Updated reference",
      content: `Updated reference for ${title}`,
      reason: "Replace outdated reference.",
      idempotencyKey: randomUUID(),
    },
  });

  expect(correction.status(), await correction.text()).toBe(200);

  testInfo.annotations.push({ type: "proposalId", description: proposalId });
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
  const recordPath = new URL(page.url()).pathname;
  const freshness = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api${recordPath}/freshness` &&
      response.request().method() === "POST",
  );

  await main.getByRole("button", { name: copy.markStale, exact: true }).click();
  const updated = await freshness;

  expect(updated.status()).toBe(200);
  expect(await updated.json()).toMatchObject({ freshness: { state: "stale" } });
  // Wait for the refreshed actions to reflect the accepted mutation.
  await main
    .getByRole("button", { name: copy.markCurrent, exact: true })
    .waitFor({ state: "visible" });
  await expect(badge).toHaveText(copy.disclosure.badge.stale);
  if ((await details.getAttribute("open")) === null) {
    await details.locator("summary").click();
  }
  await expect(
    details.getByText(witness.sha256, { exact: true }),
  ).toBeVisible();
  await expect(
    details.getByText(confirmationId, { exact: true }),
  ).toBeVisible();

  const inboxDraft = await page.request.post(
    "/api/v1/ext/knowledge/proposals",
    {
      headers: { authorization: `Bearer ${agentToken.secret}` },
      data: {
        idempotencyKey: randomUUID(),
        content: {
          ...draft,
          title: `Inbox ${title}`,
          assertion: `Inbox ${title}`,
          change: "add",
          owner: { kind: "company", companyId },
        },
      },
    },
  );

  expect(inboxDraft.status(), await inboxDraft.text()).toBe(201);
  const { id: inboxId } = z
    .object({ id: z.string() })
    .parse(await inboxDraft.json());

  const inboxPage = await context.newPage();

  await inboxPage.goto(
    `/knowledge/reviews?${new URLSearchParams({ kind: "knowledge", proposalKind: "knowledge", proposalId: inboxId })}`,
  );
  const inboxBar = inboxPage.getByTestId("knowledge-proposal-decision-bar");

  await inboxBar
    .getByRole("textbox")
    .fill("Checked the current supporting observation.");
  const inboxDecision = inboxPage.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(`/api/inbox/reviews/knowledge/${inboxId}/decision`) &&
      response.request().method() === "POST",
  );

  await inboxBar.getByTestId("accept-and-confirm-btn").click();
  const inboxReceipt = await inboxDecision;

  expect(inboxReceipt.status(), await inboxReceipt.text()).toBe(200);
  const { confirmationId: inboxConfirmationId } = z
    .object({
      confirmationId: z.string(),
      confirmationStatus: z.literal("confirmed"),
    })
    .parse(await inboxReceipt.json());
  const rows = await withE2EDb(
    async (pool) =>
      (
        await pool.query(
          "SELECT evidence_witnesses FROM brain_confirmations WHERE id = ANY($1::text[])",
          [[inboxConfirmationId, confirmationId]],
        )
      ).rows,
  );

  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(
      z.array(z.object({ id: z.string() })).parse(row.evidence_witnesses),
    ).toEqual([{ id: witness.id }]);
  }
  await inboxPage.close();

  const staleTitle = "Clarify the supporting observation";
  const staleDraft = await page.request.post(
    "/api/v1/ext/knowledge/proposals",
    {
      headers: { authorization: `Bearer ${agentToken.secret}` },
      data: {
        idempotencyKey: randomUUID(),
        content: {
          ...draft,
          change: "correct",
          title: staleTitle,
          recordId: citedId,
          expectedRevision: 2,
          assertion: "Proposed change to the supporting observation",
          evidence: [draft.evidence[1]],
        },
      },
    },
  );

  expect(staleDraft.status(), await staleDraft.text()).toBe(201);
  const { id: staleId } = z
    .object({ id: z.string() })
    .parse(await staleDraft.json());

  await page.goto(`/knowledge/proposals/${staleId}`);
  await expect(main.getByRole("heading", { name: staleTitle })).toBeVisible();
  const staleBar = main
    .getByTestId("knowledge-proposal-decision-bar")
    .filter({ visible: true });

  await staleBar.getByRole("textbox").fill("Compared the proposed evidence.");
  const intervening = await page.request.patch(`/api/knowledge/${citedId}`, {
    data: {
      expectedRevision: 2,
      content: "Intervening review note",
      reason: "Preserve a newly recorded detail.",
      idempotencyKey: randomUUID(),
    },
  });

  expect(intervening.status(), await intervening.text()).toBe(200);
  const staleDecision = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/knowledge/proposals/${staleId}/decision`) &&
      response.request().method() === "POST",
  );

  await staleBar
    .getByTestId("accept-without-confirming-btn")
    .click({ timeout: 10_000 });
  expect((await staleDecision).status()).toBe(409);
  await expect(main.getByTestId("knowledge-intervening-diff")).toContainText(
    "+Intervening review note",
  );
  await expect(
    main.getByTestId("knowledge-proposal-diff").filter({ visible: true }),
  ).toContainText("+Proposed change to the supporting observation");
  await expect(
    staleBar.getByTestId("accept-without-confirming-btn"),
  ).toHaveCount(0);
  await expect(staleBar.getByTestId("accept-and-confirm-btn")).toHaveCount(0);
  await expect(staleBar.getByTestId("reject-btn")).toBeEnabled();
  const currentRecord = main.getByRole("link", {
    name: new RegExp(en.knowledge.currentRecord),
  });

  await expect(currentRecord).toHaveAttribute("href", `/knowledge/${citedId}`);
  await currentRecord.click();
  await expect(
    main.getByRole("button", {
      name: en.knowledge.editRecord,
      exact: true,
    }),
  ).toBeVisible();
});

test("E2E-KW-02 organizes existing lessons and exchanges the topic through the Obsidian ZIP controls", async ({
  page,
  context,
  baseURL,
  browser,
}) => {
  test.setTimeout(120_000);
  const projectId = randomUUID();
  const owner = { kind: "project", projectId };
  const query = new URLSearchParams({ owner: `p:${projectId}` });
  const copy = en.knowledge;
  const main = page.getByRole("main").filter({ visible: true });
  const sourceId = randomUUID();
  const readerId = randomUUID();
  const readerEmail = `knowledge-reader-${readerId}@example.test`;
  const { adminEmail, adminPassword } = loadBrowserBase();
  const sourceTitles = [
    "Task status depends on the current result",
    "Explain whether a status is pending",
  ];

  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL! },
  ]);
  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,task_key,brain_enabled,knowledge_language) VALUES ($1,$2,$3,$4,$5,true,'ru')",
      [
        projectId,
        "topic-" + projectId,
        "Workspace collection",
        "/tmp/topic-" + projectId,
        "KW" + projectId.slice(0, 7).toUpperCase(),
      ],
    );
    await pool.query(
      `INSERT INTO brain_sources(id,project_id,kind,path,chunker_id,chunker_version,source_hash)
       VALUES($1,$2,'repo_file','AGENTS.md','markdown','1',$3)`,
      [sourceId, projectId, "a".repeat(64)],
    );
    await pool.query(
      `INSERT INTO brain_chunks(id,source_id,project_id,stable_id,kind,title,path,content,metadata,source_range,content_hash)
       VALUES($1,$2,$3,'find-owner','markdown_section','Find the owner','AGENTS.md',$4,'{}','{"startLine":42,"endLine":54}',encode(sha256(convert_to($4,'UTF8')),'hex'))`,
      [
        randomUUID(),
        sourceId,
        projectId,
        "Use the task owner in the reviewer summary.",
      ],
    );
    await pool.query(
      `INSERT INTO users(id,email,password_hash,role,account_status,must_change_password)
       SELECT $1,$2,password_hash,'member','active',false FROM users WHERE email=$3`,
      [readerId, readerEmail, adminEmail],
    );
    await pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
      [randomUUID(), projectId, readerId],
    );
  });
  for (const title of sourceTitles) {
    const response = await page.request.post("/api/knowledge/records", {
      data: {
        owner,
        kind: "lesson",
        title,
        content: title + ".",
        idempotencyKey: randomUUID(),
      },
    });

    expect(response.status(), await response.text()).toBe(201);
  }
  await page.goto(`/knowledge?${query}`);
  const inventory = main.locator("details").filter({
    has: page.getByText(copy.workspace.unorganized, { exact: true }),
  });

  await inventory
    .getByText(copy.workspace.unorganized, { exact: true })
    .click();
  await inventory.getByText(sourceTitles[0], { exact: true }).click();
  await expect(
    inventory.getByRole("checkbox", { name: sourceTitles[0], exact: true }),
  ).toBeChecked();
  const search = inventory.getByRole("textbox", {
    name: copy.search,
    exact: true,
  });

  await search.fill("pending");
  await inventory
    .getByRole("button", { name: copy.search, exact: true })
    .click();
  await inventory.getByText(sourceTitles[1], { exact: true }).click();
  await expect(
    inventory.getByRole("checkbox", { name: sourceTitles[1], exact: true }),
  ).toBeChecked();
  await inventory
    .getByRole("button", { name: copy.workspace.createTopic })
    .click();
  await inventory
    .getByText(copy.workspace.authoringGuide, { exact: true })
    .click();
  await expect(
    inventory.getByTestId("knowledge-authoring-language"),
  ).toHaveText("Knowledge language · Russian");
  const topicTitle = "Task-status presentation";

  await inventory
    .getByRole("textbox", { name: copy.directEditor.titleLabel })
    .fill(topicTitle);
  const body = inventory.getByRole("textbox", {
    name: copy.directEditor.contentLabel,
  });

  await body.fill(
    "Present the current status with its evidence.\n\nSee [[Task status",
  );
  const suggestion = inventory.getByRole("option", {
    name: sourceTitles[0],
    exact: true,
  });

  await expect(suggestion).toBeVisible();
  await body.press("Escape");
  await expect(suggestion).toHaveCount(0);
  await expect(body).toHaveValue(
    "Present the current status with its evidence.\n\nSee [[Task status",
  );
  await body.press("End");
  await expect(suggestion).toBeVisible();
  await body.press("ArrowDown");
  await expect(body).toBeFocused();
  await expect(suggestion).toHaveAttribute("aria-selected", "true");
  await body.press("Enter");
  await expect(body).toHaveValue(
    `Present the current status with its evidence.\n\nSee [[${sourceTitles[0]}]]`,
  );
  await inventory
    .getByRole("textbox", { name: copy.workspace.path })
    .fill("Delivery/Task-status presentation");
  await inventory
    .getByRole("textbox", { name: copy.directEditor.tagsLabel })
    .fill("delivery, review");
  const creation = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/knowledge/records") &&
      response.request().method() === "POST",
  );

  await inventory
    .getByRole("button", { name: copy.directEditor.submitCreate })
    .click();
  const created = await creation;

  expect(created.status()).toBe(201);
  const { id } = z.object({ id: z.string() }).parse(await created.json());

  await page.waitForURL(`**/knowledge/${id}`, { waitUntil: "load" });
  await expect(
    main.getByRole("heading", { name: topicTitle, exact: true }),
  ).toBeVisible();
  await main
    .getByRole("button", { name: copy.editRecord, exact: true })
    .click();
  const editor = page.getByRole("dialog");

  const attachSources = editor.getByText(copy.workspace.attachSources, {
    exact: true,
  });

  await expect(attachSources).toBeVisible();
  await attachSources.click();
  await expect(
    editor.getByRole("checkbox", { name: sourceTitles[0], exact: true }),
  ).toBeVisible();
  await expect(
    editor.getByRole("checkbox", { name: topicTitle, exact: true }),
  ).toHaveCount(0);
  await chooseSelectOption(editor, copy.kind, { value: "repository_section" });
  const editSearch = editor.getByRole("textbox", {
    name: copy.search,
    exact: true,
  });

  await editor
    .getByRole("textbox", { name: copy.directEditor.reasonLabel })
    .fill("Attach the project’s indexed reviewer guidance.");
  await expect(editSearch).toBeEnabled();
  await editSearch.fill("reviewer summary");
  const sourceResults = page.waitForResponse((response) => {
    const url = new URL(response.url());

    return (
      url.pathname === "/api/knowledge/unorganized" &&
      url.searchParams.get("q") === "reviewer summary"
    );
  });

  await editSearch.press("Enter");
  const section = editor.getByRole("checkbox", { name: "AGENTS.md:42" });

  expect((await sourceResults).status()).toBe(200);
  await expect(section).toBeEnabled();
  await section.press("Space");
  await expect(section).toBeChecked();
  const edit = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/knowledge/${id}`) &&
      response.request().method() === "PATCH",
  );

  await editor
    .getByRole("button", { name: copy.directEditor.submitEdit })
    .click();
  const edited = await edit;

  expect(edited.status(), await edited.text()).toBe(200);
  const attached = z
    .object({
      id: z.string(),
      revision: z.number(),
      evidence: z.array(
        z.object({
          witness: z.object({ id: z.string(), sourceId: z.string() }),
        }),
      ),
    })
    .parse(await edited.json());

  expect(attached).toMatchObject({
    id,
    revision: 2,
    evidence: [{ witness: { sourceId } }],
  });
  await expect(editor).toBeHidden();
  await expect(
    main.getByRole("link", { name: copy.inspectEvidence, exact: true }),
  ).toHaveAttribute(
    "href",
    `/knowledge/witnesses/${attached.evidence[0]!.witness.id}`,
  );
  await page.goto(`/knowledge?${query}`);
  await main.getByRole("treeitem", { name: "Delivery", exact: true }).click();
  await expect(
    main.getByRole("treeitem", { name: topicTitle, exact: true }),
  ).toBeVisible();

  await main
    .getByRole("button", { name: copy.workspace.snapshot.title, exact: true })
    .click();
  const snapshot = page.getByRole("dialog", {
    name: copy.workspace.snapshot.title,
    exact: true,
  });

  await snapshot.getByText("Delivery", { exact: true }).click();
  await expect(
    snapshot.getByRole("checkbox", { name: "Delivery", exact: true }),
  ).toBeChecked();
  await snapshot
    .getByRole("button", { name: copy.workspace.snapshot.reviewExport })
    .click();
  await expect(
    snapshot.getByRole("button", { name: `Include ${sourceTitles[0]}` }),
  ).toBeVisible();
  const download = page.waitForEvent("download");

  await snapshot
    .getByRole("button", { name: copy.workspace.snapshot.export })
    .click();
  const zipped = await download;
  const bytes = new AdmZip((await zipped.path())!);
  const member = "Delivery/Task-status presentation.md";

  bytes.updateFile(
    member,
    Buffer.from(
      bytes
        .readAsText(member)
        .replace("Present the current status", "Present the verified status"),
    ),
  );
  await snapshot.getByLabel(copy.workspace.snapshot.archive).setInputFiles({
    name: "knowledge.zip",
    mimeType: "application/zip",
    buffer: bytes.toBuffer(),
  });
  await snapshot
    .getByRole("button", { name: copy.workspace.snapshot.preview })
    .click();
  await expect(
    snapshot.getByText(copy.workspace.snapshot.outcome.edit, { exact: true }),
  ).toBeVisible();
  await snapshot
    .getByRole("button", { name: copy.workspace.snapshot.apply })
    .click();
  await expect(snapshot.getByRole("status")).toContainText(
    "Created 0, revised 1, unchanged 0",
  );
  await snapshot
    .getByRole("button", { name: copy.workspace.snapshot.close, exact: true })
    .click();
  await expect(snapshot).toBeHidden();
  await main.getByRole("treeitem", { name: topicTitle, exact: true }).click();
  await expect(
    main.getByText("Present the verified status with its evidence.", {
      exact: true,
    }),
  ).toBeVisible();
  const inlineLink = main
    .getByRole("paragraph")
    .filter({
      hasText: "See " + sourceTitles[0],
    })
    .getByRole("link", { name: sourceTitles[0], exact: true });

  await expect(inlineLink).toHaveAttribute(
    "href",
    /\/knowledge\/[^?]+\?revision=1$/,
  );
  await expect(
    main.getByRole("link", { name: sourceTitles[1], exact: true }),
  ).toBeVisible();
  await page.goto(`/knowledge/${id}?outCursor=expired`);
  await expect(inlineLink).toHaveAttribute("href", /\?revision=1$/);
  const reread = await page.request.get(`/api/knowledge/${id}`);

  expect(reread.status()).toBe(200);
  expect(await reread.json()).toMatchObject({
    id,
    revision: 3,
    evidence: [{ witness: attached.evidence[0]!.witness }],
  });
  const readerContext = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });

  try {
    const reader = await readerContext.newPage();
    const readerMain = reader.getByRole("main").filter({ visible: true });

    await reader.goto("/login");
    await reader.locator('input[name="email"]').fill(readerEmail);
    await reader.locator('input[name="password"]').fill(adminPassword);
    await reader.locator('form button[type="submit"]').click();
    await reader.waitForURL((url) => !url.pathname.startsWith("/login"), {
      waitUntil: "load",
    });
    const readerSession = await reader.request.get("/api/auth/session");

    expect(readerSession.status()).toBe(200);
    expect(await readerSession.json()).toMatchObject({
      user: { id: readerId },
    });
    await reader.goto("/knowledge");
    await readerMain
      .getByRole("treeitem", { name: "Delivery", exact: true })
      .click();
    await readerMain
      .getByRole("treeitem", { name: topicTitle, exact: true })
      .click();
    await reader.waitForURL(`**/knowledge/${id}`);
    await expect(
      readerMain.getByRole("heading", { name: topicTitle, exact: true }),
    ).toBeVisible();
    await expect(
      readerMain.getByText("Present the verified status with its evidence.", {
        exact: true,
      }),
    ).toBeVisible();
  } finally {
    await readerContext.close();
  }
});

test("opens an owner page from My Memory and completes a link to a filed private page", async ({
  page,
  context,
  baseURL,
}) => {
  const marker = randomUUID().slice(0, 8);
  const root = "/knowledge/memory/personal";
  const target = "Deployment checklist " + marker;
  const main = page.getByRole("main").filter({ visible: true });

  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL! },
  ]);
  const seeded = await page.request.post("/api/librarian/memory", {
    data: {
      kind: "preference",
      scope: "general",
      title: target,
      path: "Delivery/" + target,
      content: "Review the exact deployment result before reporting status.",
    },
  });

  expect(seeded.status(), await seeded.text()).toBe(201);
  const { itemId } = z
    .object({ itemId: z.string() })
    .parse(await seeded.json());

  await page.goto(root);
  await expect(
    main.getByRole("heading", { name: en.knowledge.workspace.myMemory }),
  ).toBeVisible();
  await main
    .getByText(en.knowledge.workspace.addPersonal, { exact: true })
    .click();
  const title = main.getByRole("textbox", {
    name: en.knowledge.directEditor.titleLabel,
  });
  const body = main.getByRole("textbox", {
    name: en.knowledge.directEditor.contentLabel,
  });

  await title.fill("Release notes " + marker);
  await body.fill("Before delivery, read [[Deployment checklist");
  await main
    .getByRole("option", { name: target + " · Delivery/" + target })
    .click();
  await expect(body).toHaveValue(
    "Before delivery, read [[Delivery/" + target + "|" + target + "]]",
  );
  await main
    .getByRole("button", { name: en.librarian.memorySave, exact: true })
    .click();
  await page.waitForURL(new RegExp(root + "/[^/]+$"));
  const link = main
    .getByRole("paragraph")
    .getByRole("link", { name: target, exact: true });

  await expect(link).toHaveAttribute(
    "href",
    root + "/" + itemId + "?revision=1",
  );
  const ownerPage = page.url();

  await page.goto(ownerPage + "?outCursor=expired");
  await expect(link).toHaveAttribute(
    "href",
    root + "/" + itemId + "?revision=1",
  );
  await link.click();
  await expect(
    main.getByText(
      "Review the exact deployment result before reporting status.",
      { exact: true },
    ),
  ).toBeVisible();
  await page.goto(root + "/" + itemId + "?revision=-1");
  await expect(
    page.getByText("This page could not be found.", { exact: true }),
  ).toBeVisible();
});
