import type { Page } from "@playwright/test";
import type {
  SpaceProposalConfirmReceipt,
  SpaceProposalPayload,
} from "@/lib/spaces/proposal-contract";
import type { SpaceDetail } from "@/lib/spaces/types";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

import { browserStatePath } from "./_seed/state";
import { chooseSelectOption } from "./_seed/select-field";
import { withE2EDb } from "./_seed/db";

const git = promisify(execFile);
const reportFile = "compatibility.txt";

type Repository = {
  id: string;
  name: string;
  slug: string;
  revision: string;
  report: string;
};

type Draft = Pick<
  SpaceProposalPayload,
  "coverageKind" | "criteria" | "items" | "edges"
> & {
  proposalId: string;
  revision: number;
  nativeTaskPublicationRequiredItemIds: string[];
};

async function seedRepository(
  root: string,
  name: string,
  taskKey: string,
): Promise<Repository> {
  const id = randomUUID();
  const slug = `${name}-${id.slice(0, 8)}`;
  const repo = path.join(root, name);
  const report = `${name}-diagnostic-${id.slice(9, 17)}`;

  await git("git", ["init", "-q", "-b", "main", repo]);
  await writeFile(path.join(repo, reportFile), `${report}\n`, "utf8");
  await git("git", ["-C", repo, "add", reportFile]);
  await git("git", [
    "-C",
    repo,
    "-c",
    "user.name=Space verification",
    "-c",
    "user.email=space-verification@example.test",
    "commit",
    "-qm",
    "Add synthetic diagnostic",
  ]);
  const revision = (
    await git("git", ["-C", repo, "rev-parse", "HEAD"])
  ).stdout.trim();

  await withE2EDb((pool) =>
    pool.query(
      "INSERT INTO projects (id, slug, name, repo_path, task_key) VALUES ($1, $2, $3, $4, $5)",
      [id, slug, name, repo, taskKey],
    ),
  );

  return { id, name, slug, revision, report };
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByTestId("discussion-composer").getByRole("textbox").fill(text);
  await page.getByTestId("discussion-send").click();
}

async function readDraft(page: Page, discussionId: string): Promise<Draft> {
  const base = `/api/space-discussions/${discussionId}`;
  const thread = await page.request.get(base);

  expect(thread.ok(), await thread.text()).toBe(true);
  const { currentProposalId } = (await thread.json()) as {
    currentProposalId: string;
  };

  expect(currentProposalId).toBeTruthy();
  const draft = await page.request.get(
    `${base}/proposals/${currentProposalId}`,
  );

  expect(draft.ok(), await draft.text()).toBe(true);

  return draft.json() as Promise<Draft>;
}

async function seedResult(
  receipt: SpaceProposalConfirmReceipt,
  projectId: string,
  sample: string,
): Promise<{ runId: string; artifactId: string }> {
  const task = receipt.tasks.find((item) => item.projectId === projectId);

  if (!task)
    throw new Error("The platform task is missing from the confirmation");
  const runId = randomUUID();
  const artifactId = randomUUID();
  const digest = createHash("sha256").update(sample).digest("hex");

  // The live model produces the plan. Simulate the teams completing it at the
  // native task and evidence boundary so the acceptance itself is exercised.
  await withE2EDb(async (pool) => {
    await pool.query("UPDATE tasks SET status='Done' WHERE id=ANY($1)", [
      receipt.tasks.map((item) => item.taskId),
    ]);
    await pool.query(
      `INSERT INTO runs(id,project_id,task_id,run_kind,status,flow_version,flow_revision)
       VALUES ($1,$2,$3,'scratch','Done','scratch','manual')`,
      [runId, projectId, task.taskId],
    );
    await pool.query(
      `INSERT INTO artifact_instances(id,run_id,kind,producer,locator,hash)
       VALUES ($1,$2,'preview','human',$3,$4)`,
      [
        artifactId,
        runId,
        JSON.stringify({ kind: "inline", text: sample }),
        digest,
      ],
    );
    await pool.query(
      `INSERT INTO product_artifact_revisions
         (id,run_id,result_id,revision,intent_key,request_digest,content_digest,
          assignment_id,assignment_epoch,turn_id,title,object_id,artifact_id)
       VALUES ($1,$2,$1,1,$1,$3,$3,'space-delivery-proof',1,'space-delivery',
               'Joint compatibility report',$4,$1)`,
      [artifactId, runId, digest, randomUUID()],
    );
    await pool.query(
      `INSERT INTO product_task_materials(id,task_id,run_id,revision_id,kind,fingerprint)
       VALUES ($1,$2,$3,$1,'artifact',$4)`,
      [artifactId, task.taskId, runId, digest],
    );
  });

  return { runId, artifactId };
}

test("QL-SPACES-01: real ACP grounds and refines a cross-repository Space outcome through acceptance", async ({
  page,
}) => {
  test.setTimeout(480_000);
  const root = await mkdtemp(
    browserStatePath("runtime-librarian-web/spaces-"),
  );

  try {
    const platform = await seedRepository(root, "maister", "LVC");
    const plugins = await seedRepository(root, "maister-plugins", "LVP");
    const spaceName = "MAIster Platform qualification";
    const spaceResponse = await page.request.post("/api/spaces", {
      headers: { "Idempotency-Key": randomUUID() },
      data: {
        name: spaceName,
        slug: `platform-${platform.id.slice(0, 8)}`,
        projectIds: [platform.id, plugins.id],
      },
    });

    expect(spaceResponse.status(), await spaceResponse.text()).toBe(201);
    const space = (await spaceResponse.json()) as SpaceDetail;
    const spacePath = `/product/spaces/${space.id}`;

    await page.goto(`/product/projects/${platform.slug}`);
    await page
      .getByRole("link", { name: spaceName, exact: true })
      .and(page.locator(`a[href="${spacePath}"]`))
      .first()
      .click();
    await page.getByRole("button", { name: "New space discussion" }).click();
    await expect(page).toHaveURL(/\/product\/discussions\/[^/?]+$/);
    const discussionUrl = page.url();
    const discussionId = new URL(discussionUrl).pathname.split("/").at(-1)!;
    const projectScope = page.getByTestId("discussion-scope-projects");

    for (const { name } of [platform, plugins]) {
      const project = projectScope.getByRole("button", { name, exact: true });

      await project.click();
      await expect(project).toHaveAttribute("aria-pressed", "true");
    }
    await send(
      page,
      [
        `Read ${reportFile} in both selected repositories, maister and maister-plugins, using the repository file tool.`,
        "What diagnostic identifier is recorded in each? Quote both identifiers exactly in your reply.",
        "Draft a deliverable-only initiative for a joint compatibility report with one task per repository,",
        "one dependency where the maister task blocks the maister-plugins task, and exactly one acceptance criterion.",
        "Do not create or launch any tasks yet.",
      ].join(" "),
    );

    const messages = page.getByTestId("discussion-messages");

    for (const { report } of [platform, plugins]) {
      await expect(messages).toContainText(report, { timeout: 150_000 });
    }
    const fileSources = await withE2EDb(
      async (pool) =>
        (
          await pool.query<{ project_id: string; source_revision: string }>(
            `SELECT DISTINCT s.project_id, s.source_revision
         FROM space_discussion_turn_sources s
         JOIN space_discussion_turns t ON t.id = s.turn_id
         WHERE t.discussion_id = $1 AND t.status = 'completed'
           AND s.source_kind = 'repo_file' AND s.source_id = $2 AND s.disclosed`,
            [discussionId, reportFile],
          )
        ).rows,
    );

    expect(fileSources).toHaveLength(2);
    expect(fileSources).toEqual(
      expect.arrayContaining(
        [platform, plugins].map(({ id, revision }) => ({
          project_id: id,
          source_revision: revision,
        })),
      ),
    );
    const proposal = page.getByTestId("space-proposal");

    await expect(proposal).toContainText("Librarian proposal · revision 1");
    const first = await readDraft(page, discussionId);

    expect(first.items.map((item) => item.projectId).sort()).toEqual(
      [platform.id, plugins.id].sort(),
    );
    expect(first.criteria).toHaveLength(1);
    await send(
      page,
      [
        "Please refine that same proposal so the shared acceptance criterion also says that legacy exports remain read-only.",
        "Keep both task IDs, the dependency, and the one acceptance criterion. Keep this as a deliverable-only initiative.",
        "Do not create or launch any tasks yet.",
      ].join(" "),
    );
    await expect(proposal).toContainText("Librarian proposal · revision 2", {
      timeout: 150_000,
    });
    await expect(page).toHaveURL(discussionUrl);
    const refined = await readDraft(page, discussionId);

    expect(refined.proposalId).toBe(first.proposalId);
    expect(refined.coverageKind).toBe("deliverable_only");
    expect(refined.criteria).toEqual([
      {
        criterionId: first.criteria[0].criterionId,
        summary: expect.stringMatching(/read[- ]only/i),
      },
    ]);
    expect(
      refined.items.map(({ itemId, projectId }) => [itemId, projectId]).sort(),
    ).toEqual(
      first.items.map(({ itemId, projectId }) => [itemId, projectId]).sort(),
    );
    const platformsItem = refined.items.find(
      (item) => item.projectId === platform.id,
    )!;
    const pluginsItem = refined.items.find(
      (item) => item.projectId === plugins.id,
    )!;

    expect(refined.edges).toEqual([
      expect.objectContaining({
        fromItemId: platformsItem.itemId,
        kind: "blocks",
        toItemId: pluginsItem.itemId,
      }),
    ]);
    expect(refined.nativeTaskPublicationRequiredItemIds.sort()).toEqual(
      refined.items.map((item) => item.itemId).sort(),
    );
    const preconfirmationTasks = await withE2EDb((pool) =>
      pool.query("SELECT id FROM tasks WHERE project_id = ANY($1)", [
        [platform.id, plugins.id],
      ]),
    );

    expect(preconfirmationTasks.rows).toHaveLength(0);

    for (const item of refined.items) {
      await proposal
        .getByTestId(`task-publication-title-${item.itemId}`)
        .locator("input")
        .fill(
          item.projectId === platform.id
            ? "Prepare platform report"
            : "Check package report",
        );
      await proposal
        .getByTestId(`task-publication-summary-${item.itemId}`)
        .locator("textarea")
        .fill(
          "Record a verified compatibility report for the native project team.",
        );
    }
    await proposal
      .getByRole("button", { name: "Review task publication" })
      .click();
    const confirmation = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname ===
          `/api/space-discussions/${discussionId}/proposals/${refined.proposalId}/confirm`,
    );

    await proposal
      .getByRole("button", { name: "Confirm and create tasks" })
      .click();
    const confirmed = await confirmation;

    expect(confirmed.status(), await confirmed.text()).toBe(201);
    const receipt = (await confirmed.json()) as SpaceProposalConfirmReceipt;
    const initiativePath = `${spacePath}/initiatives/${receipt.initiativeId}`;

    await expect(page).toHaveURL(new RegExp(`${initiativePath}$`));
    await expect(
      page.getByRole("link", { name: /Prepare platform report/ }),
    ).toHaveAttribute("href", new RegExp(`/projects/${platform.slug}/tasks/`));
    await expect(
      page.getByRole("link", { name: /Check package report/ }),
    ).toHaveAttribute("href", new RegExp(`/projects/${plugins.slug}/tasks/`));

    const sample = `${platform.report}\n${plugins.report}\nLegacy exports remain read-only.`;
    const proof = await seedResult(receipt, platform.id, sample);

    await page.reload();
    const review = page.getByRole("region", { name: "Outcome review" });

    await review
      .locator("summary")
      .filter({ hasText: "Attach evidence" })
      .click();
    await chooseSelectOption(review, "Artifact revision", {
      value: proof.artifactId,
    });
    await review.getByRole("button", { name: "Attach evidence" }).click();
    await expect(
      review.getByRole("link", { name: "View exact sample" }),
    ).toHaveAttribute(
      "href",
      `/product/shared/${proof.runId}?artifact=${proof.artifactId}`,
    );
    const observed = await page.request.get(
      `/api/runs/${proof.runId}/artifacts/${proof.artifactId}/payload?view=preview`,
    );

    expect(observed.status()).toBe(200);
    expect(await observed.text()).toContain(sample);
    await review.getByRole("button", { name: "Accept outcome" }).click();
    await expect(
      review.getByText("Outcome accepted", { exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      review.getByText("Outcome accepted", { exact: true }),
    ).toBeVisible();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
