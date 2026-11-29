import { defineConfig, devices } from "@playwright/test";

import base from "./playwright.config";

const authenticated = base.projects?.find(
  (project) => project.name === "authed",
);

if (!authenticated)
  throw new Error("Product qualification requires the authenticated fixture");

export default defineConfig({
  ...base,
  projects: [
    ...(base.projects ?? []),
    {
      ...authenticated,
      name: "product-firefox",
      testMatch:
        /(?:product-(workspace|artifact-review)|run-transcript-history|spaces-delivery)\.spec\.ts$/,
      grep: /@product-browser\b/,
      use: { ...authenticated.use, ...devices["Desktop Firefox"] },
    },
  ],
});
