import { test, expect } from "@playwright/test";

test.describe("authentication and redirects", () => {
  test("visiting / unauthenticated redirects to /login", async ({ page }) => {
    await page.goto("/");

    await expect(page).toHaveURL(/\/login/);
  });

  test("login page is accessible", async ({ page }) => {
    await page.goto("/login");

    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole("heading", { name: /sign in/i })).toBeVisible();
  });

  test("login form has email and password fields", async ({ page }) => {
    await page.goto("/login");

    const emailInput = page.locator('input[type="email"]');
    const passwordInput = page.locator('input[type="password"]');

    await expect(emailInput).toBeVisible();
    await expect(passwordInput).toBeVisible();
  });

  test("password visibility and Remember me support keyboard activation", async ({
    page,
  }) => {
    await page.goto("/login");
    const password = page.locator('input[name="password"]');
    const visibility = page.getByRole("button", { name: /show password/i });
    const remember = page.getByRole("checkbox", {
      name: "Keep me signed in for 30 days on this device",
    });

    await password.press("Tab");
    await expect(visibility).toBeFocused();
    await visibility.press("Enter");
    await expect(password).toHaveAttribute("type", "text");
    await page.getByRole("button", { name: /hide password/i }).press("Space");
    await expect(password).toHaveAttribute("type", "password");

    await page.getByRole("button", { name: /forgot/i }).press("Tab");
    await expect(remember).toBeFocused();
    await expect(remember).toBeChecked();
    await remember.press("Space");
    await expect(remember).not.toBeChecked();
  });
});
