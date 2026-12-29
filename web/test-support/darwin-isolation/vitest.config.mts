import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import projects from "../../vitest.workspace.ts";

// Native qualification is explicit. Ordinary Web and supervisor test globs do not select this file.
const integration = projects.find(({ test }) => test.name === "integration");

if (!integration) throw new Error("The Web integration project is required");

export default defineConfig({
  resolve: {
    alias: {
      ...integration.resolve.alias,
      "#darwin-setup-host": fileURLToPath(new URL("./project-setup-host.mts", import.meta.url)),
      "#darwin-host": fileURLToPath(new URL("./host.mts", import.meta.url)),
    },
  },
  test: {
    ...integration.test,
    name: "darwin-isolation",
    globalSetup: [fileURLToPath(new URL("./global-setup.mts", import.meta.url))],
    include: ["test-support/darwin-isolation/*.native.mts"],
    maxWorkers: 1,
  },
});
