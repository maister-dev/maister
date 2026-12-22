import { randomUUID } from "node:crypto";

import { test, expect } from "@playwright/test";

import { chooseSelectOption } from "./_seed/select-field";
import { singleValue, withE2EDb } from "./_seed/db";
import { loadBrowserBase, loadReviewBoard } from "./_seed/fixtures";
import { createScenarioMember } from "./_seed/scenario-member";
import { scenarioNamespace } from "./_seed/scenario-namespace";

async function establishMembership(
  projectId: string,
  userId: string,
  role: "admin" | "member",
): Promise<void> {
  const admin = loadBrowserBase().users.admin;

  await withE2EDb((pool) =>
    pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role,added_by) VALUES($1,$2,$3,$4,$5)",
      [randomUUID(), projectId, userId, role, admin.id],
    ),
  );
}

test("members panel renders on the members tab", async ({ page }) => {
  await page.goto(`/projects/${loadReviewBoard().projectSlug}?tab=members`);
  await expect(
    page.getByRole("heading", { name: "Team members" }),
  ).toBeVisible();
});

test.describe("member lifecycle", () => {
  test("add an existing user as a member", async ({ page }) => {
    const { projectId } = loadReviewBoard();

    await using member = await createScenarioMember(
      "project-" + scenarioNamespace(test.info()),
    );

    await page.goto(`/projects/${loadReviewBoard().projectSlug}?tab=members`);
    await expect(
      page.getByRole("heading", { name: "Team members" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Add member" }).click();

    const dialog = page.getByRole("dialog", {
      name: "Add member",
      exact: true,
    });

    await expect(dialog).toBeVisible();

    // Search for the candidate.
    await dialog
      .getByPlaceholder("Search by name or email…")
      .fill(member.email);

    // Wait for the candidate to appear and click it.
    await expect(dialog.getByText(member.email)).toBeVisible();
    await dialog.getByText(member.email).click();

    // Choose role member.
    await chooseSelectOption(dialog, /Role$/u, { value: "member" });

    // Save.
    await dialog.getByRole("button", { name: "Add member" }).click();
    await expect(dialog).toBeHidden();

    // DB assertion: project_members row exists with role member.
    const role = await singleValue<string>(
      `SELECT pm.role AS value
       FROM project_members pm
       JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = $1 AND u.email = $2`,
      [projectId, member.email],
    );
    const addedBy = await singleValue<string>(
      `SELECT pm.added_by AS value
       FROM project_members pm
       JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = $1 AND u.email = $2`,
      [projectId, member.email],
    );

    expect(role).toBe("member");
    expect(addedBy).toBe(loadBrowserBase().users.admin.id);
  });

  test("change a member's role", async ({ page }) => {
    const { projectId } = loadReviewBoard();

    await using member = await createScenarioMember(
      "project-" + scenarioNamespace(test.info()),
    );

    await establishMembership(projectId, member.id, "member");

    await page.goto(`/projects/${loadReviewBoard().projectSlug}?tab=members`);
    await expect(
      page.getByRole("heading", { name: "Team members" }),
    ).toBeVisible();

    // Open the Change role dialog for this member.
    await page
      .getByRole("button", {
        name: `Change role · ${member.name}`,
      })
      .click();

    const dialog = page.getByRole("dialog", {
      name: "Change role",
      exact: true,
    });

    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("heading", { name: "Change role" }),
    ).toBeVisible();

    await chooseSelectOption(dialog, /Role$/u, { value: "admin" });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();

    // DB assertion: role updated to admin.
    const role = await singleValue<string>(
      `SELECT pm.role AS value
       FROM project_members pm
       JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = $1 AND u.email = $2`,
      [projectId, member.email],
    );
    const updatedBy = await singleValue<string>(
      `SELECT pm.updated_by AS value
       FROM project_members pm
       JOIN users u ON u.id = pm.user_id
       WHERE pm.project_id = $1 AND u.email = $2`,
      [projectId, member.email],
    );

    expect(role).toBe("admin");
    expect(updatedBy).toBe(loadBrowserBase().users.admin.id);
  });

  test("remove a member", async ({ page }) => {
    const { projectId } = loadReviewBoard();

    await using member = await createScenarioMember(
      "project-" + scenarioNamespace(test.info()),
    );

    await establishMembership(projectId, member.id, "admin");

    await page.goto(`/projects/${loadReviewBoard().projectSlug}?tab=members`);
    await expect(
      page.getByRole("heading", { name: "Team members" }),
    ).toBeVisible();

    // Open the Remove dialog for this member.
    await page
      .getByRole("button", {
        name: `Remove · ${member.name}`,
      })
      .click();

    const dialog = page.getByRole("dialog", { name: "Remove", exact: true });

    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Remove" })).toBeVisible();

    await dialog.getByRole("button", { name: "Remove" }).click();
    await expect(dialog).toBeHidden();

    // DB assertion: no project_members row.
    const count = await singleValue<number>(
      "SELECT count(*)::integer AS value FROM project_members WHERE project_id=$1 AND user_id=$2",
      [projectId, member.id],
    );

    expect(count).toBe(0);
  });
});
