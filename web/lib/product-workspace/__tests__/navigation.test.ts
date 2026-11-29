import { expect, it } from "vitest";

import {
  parseSpaceOriginParam,
  productProjectHref,
  resolveSpaceBackNavigation,
  workspaceModeDestination,
  workspacePresentation,
} from "../navigation";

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

it("maps /product/spaces/[spaceId] <-> /spaces/[spaceId] and resolves space origin links", () => {
  const spaceIdA = "00000000-0000-4000-8000-00000000000a";
  const spaceIdB = "00000000-0000-4000-8000-00000000000b";

  expect(
    workspacePresentation(`/product/spaces/${spaceIdA}`, "engineering"),
  ).toBe("product");
  expect(workspacePresentation(`/spaces/${spaceIdA}`, "product")).toBe(
    "engineering",
  );
  expect(
    workspaceModeDestination(`/product/spaces/${spaceIdA}`, "engineering"),
  ).toBe(`/spaces/${spaceIdA}`);
  expect(workspaceModeDestination(`/spaces/${spaceIdA}`, "product")).toBe(
    `/product/spaces/${spaceIdA}`,
  );

  expect(parseSpaceOriginParam(spaceIdA.toUpperCase())).toBe(spaceIdA);
  expect(parseSpaceOriginParam(["not-a-uuid"])).toBeNull();
  expect(parseSpaceOriginParam(undefined)).toBeNull();

  expect(productProjectHref("maister", spaceIdA)).toBe(
    `/product/projects/maister?fromSpace=${spaceIdA}`,
  );
  expect(productProjectHref("maister", null)).toBe("/product/projects/maister");

  const spaceA = { id: spaceIdA, slug: "space-a", name: "Space A" };
  const spaceB = { id: spaceIdB, slug: "space-b", name: "Space B" };

  expect(resolveSpaceBackNavigation([], spaceIdA)).toEqual({ kind: "none" });
  expect(resolveSpaceBackNavigation([spaceA], null)).toEqual({
    kind: "direct",
    space: spaceA,
  });
  expect(resolveSpaceBackNavigation([spaceA, spaceB], spaceIdB)).toEqual({
    kind: "direct",
    space: spaceB,
  });
  expect(resolveSpaceBackNavigation([spaceA, spaceB], null)).toEqual({
    kind: "chooser",
    spaces: [spaceA, spaceB],
  });
  // Revoked or non-visible fromSpace falls back safely to chooser.
  expect(
    resolveSpaceBackNavigation(
      [spaceA, spaceB],
      "00000000-0000-4000-8000-0000000000ff",
    ),
  ).toEqual({
    kind: "chooser",
    spaces: [spaceA, spaceB],
  });
});
