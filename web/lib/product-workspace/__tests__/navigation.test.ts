import { expect, it } from "vitest";

import { workspaceModeDestination, workspacePresentation } from "../navigation";

it("distinguishes explicit project presentations from shared routes and drafts", () => {
  expect(workspacePresentation("/projects/new", "product")).toBe("product");
  expect(workspacePresentation("/projects/billing", "product")).toBe(
    "engineering",
  );
  expect(
    workspacePresentation(
      "/product/projects/billing/requests/one",
      "engineering",
    ),
  ).toBe("product");
  expect(
    workspaceModeDestination(
      "/product/projects/billing/requests/one",
      "engineering",
    ),
  ).toBe("/projects/billing");

  for (const path of ["/product/projects/billing/new", "/product/shared/one"]) {
    expect(workspacePresentation(path, "engineering")).toBe("engineering");
    expect(workspacePresentation(path, "product")).toBe("product");
    expect(workspaceModeDestination(path, "engineering")).toBeNull();
  }
});
