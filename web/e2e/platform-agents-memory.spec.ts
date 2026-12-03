import { randomUUID } from "node:crypto";

import { expect, test as base } from "@playwright/test";

import { withE2EDb } from "./_seed/db";

type VaultLocation = Readonly<{ slug: string; agentId: string; href: string }>;

const test = base.extend<{ vaultLocation: VaultLocation }>({
  vaultLocation: async ({}, provide) => {
    const projectId = randomUUID();
    const slug = `vault-${projectId.slice(0, 8)}`;
    const agentId = `fixture:${slug}`;

    await withE2EDb(async (pool) => {
      await pool.query(
        "INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING",
      );
      await pool.query(
        "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES ($1,$2,'Vault E2E',$3,$4)",
        [
          projectId,
          slug,
          `/tmp/${slug}`,
          `MV${projectId.slice(0, 7).toUpperCase()}`,
        ],
      );
      await pool.query(
        `INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
       VALUES ($1,'fixture','v1','git','Vault keeper','Vault fixture','none','session','[]','read_only','/unused/keeper.md')`,
        [agentId],
      );
      await pool.query(
        "INSERT INTO agent_project_links(id,project_id,agent_id,memory_enabled) VALUES ($1,$2,$3,true)",
        [randomUUID(), projectId, agentId],
      );
    });
    await provide({
      slug,
      agentId,
      href: `/projects/${slug}/agents/${encodeURIComponent(agentId)}?tab=memory`,
    });
  },
});

test("AV-17 edits Markdown through Memory and restores a revision on a narrow screen", async ({
  page,
  context,
  baseURL,
  vaultLocation: { slug, agentId, href },
}) => {
  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL! },
  ]);
  await page.goto(href);
  const memory = page.getByRole("region", { name: "Memory vault" });

  await memory.getByRole("button", { name: "New note" }).click();
  let dialog = page.getByRole("dialog", { name: "New note" });

  await dialog
    .getByRole("textbox", { name: "Vault path" })
    .fill("/memories/index.md");
  await dialog
    .getByRole("textbox", { name: "Note Markdown" })
    .fill(
      "---\ntags: [reference]\n---\n# Initial note\nReference facts. [[unfiled]]",
    );
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    memory.getByText("Reference facts.", { exact: false }),
  ).toBeVisible();
  const notes = await page.request.get(
    `/api/projects/${slug}/agents/${encodeURIComponent(agentId)}/memory/notes?path=%2Fmemories%2Findex.md`,
  );

  expect(notes.ok(), await notes.text()).toBe(true);
  const { noteId } = (await notes.json()) as { noteId: string };

  await page.goto(`${href}&memoryNoteId=${encodeURIComponent(noteId)}`);
  await memory.getByRole("link", { name: "reference (1)" }).click();
  const results = memory.getByRole("region", { name: "Search results" });

  await expect(
    results.getByRole("link", { name: "/memories/index.md" }),
  ).toBeVisible();
  await expect(
    memory.getByText("Unresolved: unfiled", { exact: true }),
  ).toBeVisible();
  const search = memory.getByRole("searchbox", { name: "Search notes" });

  await search.fill("facts");
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("memorySearch") === "facts" &&
      url.searchParams.get("memoryTag") === "reference" &&
      url.searchParams.get("memoryNoteId") === noteId &&
      url.searchParams.get("memoryPath") === "/memories/index.md",
  );
  await expect(
    results.getByRole("link", { name: "/memories/index.md" }),
  ).toBeVisible();
  await page.goto(`${page.url()}&memorySearchCursor=stale`);
  await expect(
    memory.getByText("This page link is no longer valid."),
  ).toBeVisible();
  await expect(
    memory.getByRole("link", { name: "reference (1)" }),
  ).toBeVisible();
  await memory.getByRole("link", { name: "First page" }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("memoryNoteId") === noteId &&
      !url.searchParams.has("memorySearchCursor"),
  );
  await expect(
    results.getByRole("link", { name: "/memories/index.md" }),
  ).toBeVisible();
  await memory.getByRole("link", { name: "Clear filters" }).click();
  await memory.getByRole("button", { name: "Edit note" }).click();
  dialog = page.getByRole("dialog", { name: "Edit note" });
  const source = dialog.getByRole("textbox", { name: "Note Markdown" });

  await expect(source).toBeFocused();
  await source.fill("# Updated note");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    memory.getByRole("heading", { name: "Updated note", exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await context.addCookies([
    { name: "NEXT_LOCALE", value: "ru", url: baseURL! },
  ]);
  await page.reload();
  const history = page.getByRole("region", { name: "История ревизий" });

  await expect(history.getByRole("link")).toHaveCount(2);
  await history.getByRole("link").last().click();
  await expect(
    page.getByText("Reference facts.", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Восстановить ревизию" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Сохранить", exact: true })
    .click();
  await expect(history.getByRole("link")).toHaveCount(3);
  await expect(
    page.getByText("Reference facts.", { exact: false }),
  ).toBeVisible();
});

test("C13 keeps independent vault index pages across both Memory entries", async ({
  page,
  context,
  baseURL,
  vaultLocation: { slug, agentId, href },
}) => {
  test.slow();
  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL! },
  ]);
  const source = "/memories/paging-anchor.md";
  const api = `/api/projects/${slug}/agents/${encodeURIComponent(agentId)}/memory`;
  const create = async (path: string, text: string): Promise<void> => {
    const response = await page.request.post(`${api}/commands`, {
      data: {
        command: "create",
        path,
        file_text: text,
        ifRevisionId: null,
        ifHash: null,
        requestKey: randomUUID(),
      },
    });

    expect(response.ok(), await response.text()).toBe(true);
  };

  await create(source, "# Paging anchor");
  for (let index = 0; index <= 20; index++) {
    const suffix = String(index).padStart(2, "0");

    await create(
      `/memories/paged-${suffix}.md`,
      `---\ntags: [e2e-witness-${suffix}]\n---\nCursorwitness links to [[paging-anchor]].`,
    );
  }

  await page.goto(
    `${href}&${new URLSearchParams({ memoryPath: source, memorySearch: "cursorwitness" })}`,
  );
  const vault = page.getByRole("region", { name: "Memory vault", exact: true });
  const tags = vault.getByRole("link", { name: /^e2e-witness-\d+ \(1\)$/u });
  const backlinks = vault
    .getByRole("region", { name: "Backlinks", exact: true })
    .getByRole("link");
  const results = vault
    .getByRole("region", { name: "Search results", exact: true })
    .getByRole("link");
  const alternate = await page
    .getByRole("link", { name: "Agent memory", exact: true })
    .getAttribute("href");

  if (!alternate) throw new Error("Missing vault catalog entry");
  await expect(tags).toHaveCount(20);
  await expect(backlinks).toHaveCount(20);
  await expect(results).toHaveCount(20);
  await vault.getByRole("link", { name: "More tags", exact: true }).click();
  await expect(tags).toHaveText(["e2e-witness-20 (1)"]);
  await vault
    .getByRole("link", { name: "More backlinks", exact: true })
    .click();
  await expect(backlinks).toHaveCount(1);
  await expect(tags).toHaveText(["e2e-witness-20 (1)"]);
  await vault.getByRole("link", { name: "More results", exact: true }).click();
  await expect(results).toHaveCount(1);
  await expect(backlinks).toHaveCount(1);
  const selection = new URL(page.url()).searchParams;

  expect(selection.get("memoryTagCursor")).toBeTruthy();
  expect(selection.get("memoryBacklinkCursor")).toBeTruthy();
  expect(selection.get("memorySearchCursor")).toBeTruthy();
  const alternateUrl = new URL(alternate, baseURL);

  selection.delete("tab");
  for (const [key, value] of selection)
    alternateUrl.searchParams.set(key, value);
  await page.goto(alternateUrl.href);
  await expect(tags).toHaveText(["e2e-witness-20 (1)"]);
  await expect(backlinks).toHaveCount(1);
  await expect(results).toHaveCount(1);

  for (const [label, key, rows] of [
    ["Search results", "memorySearchCursor", results],
    ["Memory tags", "memoryTagCursor", tags],
    ["Backlinks", "memoryBacklinkCursor", backlinks],
  ] as const) {
    await vault
      .getByRole("navigation", { name: label, exact: true })
      .getByRole("link", { name: "First page", exact: true })
      .click();
    selection.delete(key);
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === alternateUrl.pathname &&
        url.searchParams.get("locationId") ===
          alternateUrl.searchParams.get("locationId") &&
        !url.searchParams.has(key) &&
        [...selection].every(
          ([name, value]) => url.searchParams.get(name) === value,
        ),
    );
    await expect(rows).toHaveCount(20);
  }

  await create(
    "/memories/rebuilt-index.md",
    "---\ntags: [rebuilt-index]\n---\nCursorwitness links to [[paging-anchor]].",
  );
  await page.goto(alternateUrl.href);
  await expect(
    vault.getByText("This page link is no longer valid.", { exact: true }),
  ).toHaveCount(3);
  await expect(results).toHaveCount(0);
  await expect(backlinks).toHaveCount(0);
  await expect(tags).toHaveCount(0);
});
