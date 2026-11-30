// @vitest-environment jsdom

import type { AuthoredFlowPackageFile } from "@/lib/catalog/authored-types";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const router = vi.hoisted(() => ({ replace: vi.fn() }));
const nav = vi.hoisted(() => ({ search: "tab=files" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: router.replace,
    push: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => "/studio/edit/p1",
  useSearchParams: () => new URLSearchParams(nav.search),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

// Stub the heavy per-kind content editor — the navigator owns the left pane.
vi.mock("@/components/flows/package-files-editor", async (importActual) => {
  const actual =
    await importActual<
      typeof import("@/components/flows/package-files-editor")
    >();

  return {
    ...actual,
    ContentEditor: ({ file }: { file: AuthoredFlowPackageFile }) =>
      createElement("div", { "data-testid": "content-editor" }, file.path),
  };
});

import { PackageFileNavigator } from "@/components/studio/package-file-navigator";

const labels = {
  viewFinder: "Finder",
  viewTree: "Tree",
  newFile: "File",
  newFolder: "Folder",
  newFolderName: "Folder name",
  upload: "Upload",
  root: "Package",
  save: "Save",
  empty: "empty",
  selectHint: "select a file",
  rename: "Rename",
  remove: "Delete",
  confirmDelete: "Delete?",
  confirm: "Add",
  cancel: "Cancel",
  errorConflict: "conflict",
  errorPrecondition: "invalid",
  errorConfiguration: "invalid configuration",
};

const draftFiles: AuthoredFlowPackageFile[] = [
  { kind: "manifest", path: "maister-package.yaml", content: "m" },
  { kind: "rule", path: "rules/r1.md", content: "1" },
  { kind: "rule", path: "rules/sub/r2.md", content: "2" },
];

const roots: Root[] = [];

afterEach(() => {
  router.replace.mockClear();
  nav.search = "tab=files";
  for (const root of roots.splice(0)) act(() => root.unmount());
});

function mount(
  onDraftFilesChange = vi.fn(),
  files = draftFiles,
): HTMLDivElement {
  const container = document.createElement("div");

  document.body.appendChild(container);
  const root = createRoot(container);

  roots.push(root);
  act(() =>
    root.render(
      createElement(PackageFileNavigator, {
        packageId: "p1",
        draftFiles: files,
        readOnly: false,
        dirty: true,
        labels,
        filesLabels: {} as never,
        importLabels: {} as never,
        mcpCatalog: [],
        onDraftFilesChange,
        onSaveDraft: vi.fn(),
      } as never),
    ),
  );

  return container;
}

function fileRow(c: HTMLElement, path: string): HTMLElement {
  const el = [
    ...c.querySelectorAll<HTMLElement>('[data-testid="file-nav-file"]'),
  ].find((r) => r.dataset.path === path);

  if (!el) throw new Error(`file row not found: ${path}`);

  return el;
}

function folderRow(c: HTMLElement, folder: string): HTMLElement {
  const el = [
    ...c.querySelectorAll<HTMLElement>('[data-testid="file-nav-folder"]'),
  ].find((r) => r.dataset.folder === folder);

  if (!el) throw new Error(`folder row not found: ${folder}`);

  return el;
}

describe("PackageFileNavigator (ADR-116 file navigator)", () => {
  it("tree mode renders root files + folders and opens a file on click", () => {
    const c = mount();

    expect(folderRow(c, "rules")).toBeTruthy();
    expect(fileRow(c, "maister-package.yaml")).toBeTruthy();
    // The nested file is hidden until the folder is expanded.
    expect(
      [
        ...c.querySelectorAll<HTMLElement>('[data-testid="file-nav-file"]'),
      ].some((r) => r.dataset.path === "rules/r1.md"),
    ).toBe(false);

    act(() =>
      fileRow(c, "maister-package.yaml").querySelector("button")?.click(),
    );
    expect(c.querySelector('[data-testid="content-editor"]')?.textContent).toBe(
      "maister-package.yaml",
    );
  });

  it("expands a folder in tree mode to reveal nested files", () => {
    const c = mount();

    act(() =>
      folderRow(c, "rules")
        .querySelector<HTMLButtonElement>(
          '[data-testid="file-nav-folder-toggle"]',
        )
        ?.click(),
    );

    expect(fileRow(c, "rules/r1.md")).toBeTruthy();
    expect(folderRow(c, "rules/sub")).toBeTruthy();
  });

  it("creates a new file in the current folder", () => {
    const onChange = vi.fn();
    const c = mount(onChange);

    act(() =>
      c
        .querySelector<HTMLButtonElement>('[data-testid="file-nav-new-file"]')
        ?.click(),
    );

    const next = onChange.mock.calls[0][0] as AuthoredFlowPackageFile[];

    expect(next.some((f) => f.path === "new-file.md")).toBe(true);
  });

  it("renames a file via the inline editor", () => {
    const onChange = vi.fn();
    const c = mount(onChange);

    act(() =>
      folderRow(c, "rules")
        .querySelector<HTMLButtonElement>(
          '[data-testid="file-nav-folder-toggle"]',
        )
        ?.click(),
    );
    act(() =>
      fileRow(c, "rules/r1.md")
        .querySelector<HTMLButtonElement>('[data-testid="file-nav-rename"]')
        ?.click(),
    );

    const input = c.querySelector<HTMLInputElement>(
      '[data-testid="file-nav-rename-input"] input',
    )!;

    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    const desc = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    );

    desc?.set?.call(input, "renamed.md");
    act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    act(() =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      ),
    );

    const next = onChange.mock.calls.at(-1)?.[0] as AuthoredFlowPackageFile[];

    expect(next.some((f) => f.path === "rules/renamed.md")).toBe(true);
    expect(next.some((f) => f.path === "rules/r1.md")).toBe(false);
  });

  it("deletes a file only after a two-step confirmation", () => {
    const onChange = vi.fn();
    const c = mount(onChange);

    // First click only ARMS the confirmation — nothing is deleted yet.
    act(() =>
      fileRow(c, "maister-package.yaml")
        .querySelector<HTMLButtonElement>('[data-testid="file-nav-remove"]')
        ?.click(),
    );
    expect(onChange).not.toHaveBeenCalled();

    // Cancel disarms it.
    act(() =>
      fileRow(c, "maister-package.yaml")
        .querySelector<HTMLButtonElement>(
          '[data-testid="file-nav-remove-cancel"]',
        )
        ?.click(),
    );
    expect(
      fileRow(c, "maister-package.yaml").querySelector(
        '[data-testid="file-nav-remove-confirm"]',
      ),
    ).toBeNull();

    // Re-arm and confirm → deleted.
    act(() =>
      fileRow(c, "maister-package.yaml")
        .querySelector<HTMLButtonElement>('[data-testid="file-nav-remove"]')
        ?.click(),
    );
    act(() =>
      fileRow(c, "maister-package.yaml")
        .querySelector<HTMLButtonElement>(
          '[data-testid="file-nav-remove-confirm"]',
        )
        ?.click(),
    );

    const next = onChange.mock.calls.at(-1)?.[0] as AuthoredFlowPackageFile[];

    expect(next.some((f) => f.path === "maister-package.yaml")).toBe(false);
  });

  it("keeps an imported skill's update record and agent reference in sync through a folder rename and deletion", () => {
    const originPath = `catalog-origins/${"a".repeat(64)}.json`;
    const oldDestination = "capability/skills/design";
    const newDestination = "capability/skills/prototype";
    const newContent =
      "---\ncapability_profile: { skills: [design, common] }\n---\nDesign";
    const onChange = vi.fn();
    const c = mount(onChange, [
      { kind: "skill", path: `${oldDestination}/SKILL.md`, content: "skill" },
      {
        kind: "agent_definition",
        path: "maister-agents/designer.md",
        content: newContent,
      },
      {
        kind: "asset",
        path: originPath,
        content: JSON.stringify({
          kind: "skill",
          destination: oldDestination,
          files: { [`${oldDestination}/SKILL.md`]: "hash" },
        }),
      },
    ]);
    const expand = (container: HTMLElement, folder: string) =>
      act(() =>
        folderRow(container, folder)
          .querySelector<HTMLButtonElement>(
            '[data-testid="file-nav-folder-toggle"]',
          )!
          .click(),
      );
    const action = (container: HTMLElement, folder: string, button: string) =>
      act(() =>
        folderRow(container, folder)
          .querySelector<HTMLButtonElement>(`[data-testid="${button}"]`)!
          .click(),
      );

    expand(c, "capability");
    expand(c, "capability/skills");
    action(c, oldDestination, "file-nav-rename");
    const input = c.querySelector<HTMLInputElement>(
      '[data-testid="file-nav-rename-input"] input',
    )!;
    const setValue = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    )?.set;

    setValue?.call(input, "prototype");
    act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    act(() =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      ),
    );
    const renamed = onChange.mock.calls.at(
      -1,
    )?.[0] as AuthoredFlowPackageFile[];

    expect(
      renamed.find((file) => file.path === `${newDestination}/SKILL.md`)
        ?.content,
    ).toBe("skill");
    expect(
      JSON.parse(renamed.find((file) => file.path === originPath)!.content),
    ).toMatchObject({
      destination: newDestination,
      files: { [`${newDestination}/SKILL.md`]: "hash" },
    });
    expect(
      renamed.find((file) => file.kind === "agent_definition")?.content,
    ).toContain("skills: [ prototype, common ]");
    const removed = vi.fn();
    const afterRename = mount(removed, renamed);

    expand(afterRename, "capability");
    expand(afterRename, "capability/skills");
    action(afterRename, newDestination, "file-nav-remove");
    action(afterRename, newDestination, "file-nav-remove-confirm");
    const remaining = removed.mock.calls.at(
      -1,
    )?.[0] as AuthoredFlowPackageFile[];

    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.content).toContain("skills: [ common ]");
  });

  it("moves a file into a folder by drag-and-drop", () => {
    const onChange = vi.fn();
    const c = mount(onChange);

    act(() =>
      fileRow(c, "maister-package.yaml").dispatchEvent(
        new Event("dragstart", { bubbles: true }),
      ),
    );
    act(() =>
      folderRow(c, "rules").dispatchEvent(new Event("drop", { bubbles: true })),
    );

    const next = onChange.mock.calls.at(-1)?.[0] as AuthoredFlowPackageFile[];

    expect(next.some((f) => f.path === "rules/maister-package.yaml")).toBe(
      true,
    );
  });

  it("switches view mode via the URL", () => {
    const c = mount();

    act(() =>
      c
        .querySelector<HTMLButtonElement>(
          '[data-testid="file-nav-view-finder"]',
        )
        ?.click(),
    );

    expect(router.replace).toHaveBeenCalledWith(
      expect.stringContaining("fileview=finder"),
      { scroll: false },
    );
  });

  it("creates a virtual folder that appears in the tree", () => {
    const c = mount();

    act(() =>
      c
        .querySelector<HTMLButtonElement>('[data-testid="file-nav-new-folder"]')
        ?.click(),
    );
    const input = c.querySelector<HTMLInputElement>(
      '[data-testid="file-nav-new-folder-input"] input',
    )!;
    const desc = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    );

    desc?.set?.call(input, "vendor");
    act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
    act(() =>
      c
        .querySelector<HTMLButtonElement>(
          '[data-testid="file-nav-new-folder-confirm"]',
        )
        ?.click(),
    );

    expect(folderRow(c, "vendor")).toBeTruthy();
  });

  it("opens the import dialog from the upload button", () => {
    const c = mount();

    expect(c.querySelector('[data-testid="file-nav-upload"]')).toBeTruthy();
    act(() =>
      c
        .querySelector<HTMLButtonElement>('[data-testid="file-nav-upload"]')
        ?.click(),
    );

    // The ImportDialog renders into document.body (fixed overlay).
    expect(
      document.body.querySelector('[data-testid="import-folder-input"]'),
    ).toBeTruthy();
  });
});
