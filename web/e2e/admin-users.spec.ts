import { test, expect, type TestInfo } from "@playwright/test";

import { singleValue, withE2EDb } from "./_seed/db";
import { loadBrowserBase, type E2EUserFixture } from "./_seed/fixtures";
import { scenarioNamespace } from "./_seed/scenario-namespace";
import { chooseSelectOption } from "./_seed/select-field";
import { insertUser } from "./_seed/users";

function accountForCase(
  info: TestInfo,
  access: Pick<Parameters<typeof insertUser>[1], "role" | "accountStatus">,
): Promise<E2EUserFixture> {
  const suffix = scenarioNamespace(info);

  return withE2EDb((pool) =>
    insertUser(pool, {
      name: `E2E ${access.role} ${suffix}`,
      email: `e2e-${suffix}@maister.local`,
      password: `E2e!${suffix}`,
      mustChangePassword: false,
      ...access,
    }),
  );
}

test("C16 clears a viewer deep link while retaining page size", async ({
  page,
}, info) => {
  const { users } = loadBrowserBase();
  const viewer = await accountForCase(info, {
    role: "viewer",
    accountStatus: "active",
  });
  const table = page.getByRole("table");

  await page.goto("/admin/users?role=viewer&perPage=100");
  await expect(table.getByText(users.admin.email, { exact: true })).toHaveCount(
    0,
  );
  await expect(
    table
      .getByRole("row")
      .filter({ hasText: viewer.email })
      .getByText("viewer", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Clear filters", exact: true })
    .click();
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("perPage") === "100" &&
      !url.searchParams.has("role") &&
      !url.searchParams.has("page"),
  );
  await expect(
    table.getByText(users.admin.email, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Clear filters", exact: true }),
  ).toHaveCount(0);
});

test("E2E-UIB-04 admin can filter and edit a user account", async ({
  page,
}, info) => {
  const editTarget = await accountForCase(info, {
    role: "member",
    accountStatus: "active",
  });

  await page.goto("/admin/users");
  await expect(
    page.getByRole("heading", { name: "User management" }),
  ).toBeVisible();

  await page
    .getByRole("searchbox", { name: "Search by name or email…" })
    .fill(editTarget.email);
  await expect(
    page.getByRole("table").getByText(editTarget.email),
  ).toBeVisible();

  await page.getByRole("button", { name: `Edit · ${editTarget.name}` }).click();
  const dialog = page.getByRole("dialog", { name: "Edit user" });

  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-slot="modal-header"]')).toHaveCSS(
    "flex-direction",
    "row",
  );
  await chooseSelectOption(dialog, /\bRole$/, "admin");
  await chooseSelectOption(dialog, /\bStatus$/, "disabled");
  await dialog.getByLabel("Reset password").fill("E2eResetTarget!pass1");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();

  const role = await singleValue<string>(
    "SELECT role AS value FROM users WHERE id = $1",
    [editTarget.id],
  );
  const status = await singleValue<string>(
    "SELECT account_status AS value FROM users WHERE id = $1",
    [editTarget.id],
  );
  const mustChange = await singleValue<boolean>(
    "SELECT must_change_password AS value FROM users WHERE id = $1",
    [editTarget.id],
  );

  expect(role).toBe("admin");
  expect(status).toBe("disabled");
  expect(mustChange).toBe(true);
});

test("admin creates a user with a one-time temp password", async ({
  page,
}, info) => {
  const uniqueEmail = `e2e-created-${scenarioNamespace(info)}@maister.local`;

  await page.goto("/admin/users");
  await expect(
    page.getByRole("heading", { name: "User management" }),
  ).toBeVisible();

  // Click the table "New user" button (not inside a dialog yet).
  await page.getByRole("button", { name: "New user" }).click();

  const dialog = page.getByRole("dialog", { name: "Create user" });

  await expect(dialog).toBeVisible();

  await dialog.getByLabel("Name").fill("E2E Created User");
  await dialog.getByLabel("Email").fill(uniqueEmail);
  await chooseSelectOption(dialog, /\bRole$/, "member");
  await chooseSelectOption(dialog, /\bStatus$/, "active");

  // Submit via the dialog's own "New user" button.
  await dialog.getByRole("button", { name: "New user" }).click();

  // The once-shown temp password banner and Copy button.
  await expect(
    dialog.getByText(
      "This password is shown once — store it securely before closing.",
    ),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Copy" })).toBeVisible();

  // DB assertions.
  const dbStatus = await singleValue<string>(
    "SELECT account_status AS value FROM users WHERE email = $1",
    [uniqueEmail.toLowerCase()],
  );
  const dbMustChange = await singleValue<boolean>(
    "SELECT must_change_password AS value FROM users WHERE email = $1",
    [uniqueEmail.toLowerCase()],
  );

  expect(dbStatus).toBe("active");
  expect(dbMustChange).toBe(true);
});

test("admin edits a user's name and email", async ({ page, request }, info) => {
  const tag = scenarioNamespace(info);
  const originalName = "E2E Rename Target";
  const originalEmail = `e2e-rename-${tag}@maister.local`;
  const created = await request.post("/api/admin/users", {
    data: {
      name: originalName,
      email: originalEmail,
      role: "member",
      status: "active",
    },
  });

  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const newName = "E2E Renamed Member";
  const newEmail = `e2e-renamed-${tag}@maister.local`;

  await page.goto("/admin/users");
  await expect(
    page.getByRole("heading", { name: "User management" }),
  ).toBeVisible();

  await page
    .getByRole("searchbox", { name: "Search by name or email…" })
    .fill(originalEmail);
  await expect(page.getByRole("table").getByText(originalEmail)).toBeVisible();

  await page
    .getByRole("button", { name: `Edit · ${originalName}`, exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Edit user" });

  await expect(dialog).toBeVisible();

  // Clear and fill Name.
  const nameInput = dialog.getByLabel("Name");

  await nameInput.clear();
  await nameInput.fill(newName);

  // Clear and fill Email.
  const emailInput = dialog.getByLabel("Email");

  await emailInput.clear();
  await emailInput.fill(newEmail);

  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();

  const dbName = await singleValue<string>(
    "SELECT name AS value FROM users WHERE id = $1",
    [id],
  );
  const dbEmail = await singleValue<string>(
    "SELECT email AS value FROM users WHERE id = $1",
    [id],
  );

  expect(dbName).toBe(newName);
  expect(dbEmail).toBe(newEmail.toLowerCase());
});

test("E2E-UIB-05 admin hard-deletes an unused pending user", async ({
  page,
}, info) => {
  const deletable = await accountForCase(info, {
    role: "member",
    accountStatus: "pending",
  });

  await page.goto("/admin/users");
  await expect(
    page.getByRole("heading", { name: "User management" }),
  ).toBeVisible();

  await page
    .getByRole("searchbox", { name: "Search by name or email…" })
    .fill(deletable.email);
  await expect(
    page.getByRole("table").getByText(deletable.email),
  ).toBeVisible();

  await page.getByRole("button", { name: `Edit · ${deletable.name}` }).click();

  const dialog = page.getByRole("dialog", { name: "Edit user" });

  await expect(dialog).toBeVisible();

  // The Delete button should be enabled (pending + never logged in).
  const deleteBtn = dialog.getByRole("button", { name: "Delete" });

  await expect(deleteBtn).toBeEnabled();
  await deleteBtn.click();
  const confirm = page.getByRole("dialog", { name: "Delete user?" });

  await expect(confirm).toContainText(deletable.email);
  await confirm
    .getByRole("button", { name: "Cancel" })
    .filter({ hasText: "Cancel" })
    .click();
  await expect(confirm).toBeHidden();
  await expect(deleteBtn).toBeFocused();
  await deleteBtn.click();
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(dialog).toBeHidden();

  const count = await singleValue<string>(
    "SELECT count(*)::text AS value FROM users WHERE id = $1",
    [deletable.id],
  );

  expect(count).toBe("0");
});

test("hard-delete is blocked for an active user", async ({
  page,
  request,
}, info) => {
  const email = `e2e-active-${scenarioNamespace(info)}@maister.local`;
  const name = "E2E Active User";
  const created = await request.post("/api/admin/users", {
    data: { email, name, role: "member", status: "active" },
  });

  expect(created.status()).toBe(201);
  await page.goto("/admin/users");
  await page
    .getByRole("searchbox", { name: "Search by name or email…" })
    .fill(email);
  await expect(page.getByRole("table").getByText(email)).toBeVisible();
  await page
    .getByRole("button", { name: `Edit · ${name}`, exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Edit user" });

  await expect(
    dialog.getByRole("button", { name: "Delete", exact: true }),
  ).toBeDisabled();
  await expect(dialog.getByText(/Only unused pending accounts/)).toBeVisible();
});
