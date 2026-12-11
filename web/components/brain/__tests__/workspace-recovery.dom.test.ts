// @vitest-environment jsdom

import type { ReactElement } from "react";
import type { WorkspaceFolderPage } from "../workspace-folder-tree";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { LessonExtraction } from "../lesson-extraction";
import { WorkspaceFolderTree } from "../workspace-folder-tree";
import { WorkspaceSnapshot } from "../workspace-snapshot";

import { PersonalMemoryPageEditor } from "@/components/librarian/personal-memory-page-editor";
import { MemoryAuthoringSettingsPanel } from "@/components/settings/memory-authoring-settings";

const fetchMock = vi.fn<typeof fetch>();
const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  fetchMock.mockReset();
  refresh.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(element: ReactElement): Promise<void> {
  await act(async () => root.render(element));
}

function button(
  label: string,
  scope: ParentNode = document,
): HTMLButtonElement {
  const match = [...scope.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );

  if (!match) throw new Error("Missing button " + label);

  return match;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click());
}

it("reconciles refreshed folder props and replaces the cached contents of expanded branches", async () => {
  const folder = { path: "Delivery", label: "Delivery" };
  const item = (id: string, label: string) => ({
    id,
    label,
    kind: "knowledge" as const,
  });
  const page = (
    folders: WorkspaceFolderPage["folders"],
    items: WorkspaceFolderPage["items"],
  ) => ({
    folders,
    items,
    nextCursor: null,
  });
  const tree = (data: WorkspaceFolderPage) =>
    createElement(WorkspaceFolderTree, {
      endpoint: "/api/knowledge/folders",
      noteRoot: "/knowledge",
      root: data,
    });
  const branch = (text: string) =>
    [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
      (element) => element.textContent?.trim() === text,
    );

  fetchMock
    .mockResolvedValueOnce(
      Response.json(page([], [item("before", "Old child")])),
    )
    .mockResolvedValueOnce(
      Response.json(page([], [item("after", "Updated child")])),
    );
  await render(tree(page([folder], [item("original", "Old note")])));
  await click(branch("Delivery")!);
  expect(branch("Old child")).toBeDefined();

  await render(tree(page([folder], [item("new", "Current note")])));
  expect(branch("Current note")).toBeDefined();
  expect(branch("Updated child")).toBeDefined();
  expect(branch("Old child")).toBeUndefined();
  expect(branch("Old note")).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("requires another snapshot preview on a stale apply without discarding the archive", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ previewToken: "old", entries: [] }))
    .mockResolvedValueOnce(
      Response.json(
        {
          code: "CONFLICT",
          details: { reason: "stale_snapshot_preview" },
        },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({ previewToken: "fresh", entries: [] }),
    )
    .mockResolvedValueOnce(
      Response.json({ created: 0, revised: 1, unchanged: 0 }),
    );
  await render(
    createElement(WorkspaceSnapshot, {
      canImport: true,
      folders: [],
      items: [],
      projectId: "project",
    }),
  );
  await click(button("workspace.snapshot.title"));
  const dialog = document.querySelector('[role="dialog"]')!;
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
  const archive = new File(["snapshot"], "knowledge.zip");

  Object.defineProperty(input, "files", { value: [archive] });
  act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  await click(button("workspace.snapshot.preview", dialog));
  await click(button("workspace.snapshot.apply", dialog));

  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
    "workspace.snapshot.previewExpired",
  );
  expect(() => button("workspace.snapshot.apply", dialog)).toThrow();
  await click(button("workspace.snapshot.preview", dialog));
  expect(button("workspace.snapshot.apply", dialog).disabled).toBe(false);
  const [, init] = fetchMock.mock.calls[2]!;

  expect((init?.body as FormData).get("archive")).toBe(archive);
  await click(button("workspace.snapshot.apply", dialog));
  expect(dialog.querySelector('[role="status"]')).not.toBeNull();
  expect(refresh).not.toHaveBeenCalled();
  await click(
    dialog.querySelector<HTMLElement>(
      '[aria-label="workspace.snapshot.close"]',
    )!,
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(refresh).toHaveBeenCalledOnce();
});

it("submits selected lesson evidence once when the action is activated twice before rerender", async () => {
  const intake = Promise.withResolvers<Response>();

  fetchMock
    .mockResolvedValueOnce(
      Response.json({
        outcome: "ready",
        previewToken: "preview",
        candidates: [
          {
            candidateId: "candidate",
            title: "Correct task status",
            diff: "+ Include evidence with the current task status.",
            evidence: [],
          },
        ],
      }),
    )
    .mockReturnValueOnce(intake.promise);
  await render(createElement(LessonExtraction, { runId: "run" }));
  await click(button("workspace.extractLessons"));
  await click(host.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  const submit = button("workspace.lessonSubmit");

  await act(async () => {
    submit.click();
    submit.click();
  });
  expect(submit.disabled).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/runs/run/lessons/submit");

  await act(async () => {
    intake.resolve(
      Response.json({
        items: [
          { candidateId: "candidate", reviewId: "review", reused: false },
        ],
      }),
    );
  });
  expect(
    host.querySelector('a[href="/knowledge/proposals/review"]'),
  ).not.toBeNull();
});

it("requires reloading the authoring settings after a stale write and retains the draft", async () => {
  const guide = {
    revision: "r1",
    digest: "digest",
    source: "builtin" as const,
    text: "Original guide",
  };
  const initial = {
    installationRevision: 1,
    knowledgeLanguage: "en" as const,
    authoringGuide: guide,
    builtinAuthoringGuide: guide,
  };

  fetchMock
    .mockResolvedValueOnce(
      Response.json(
        {
          code: "CONFLICT",
          message: "Unsafe to display",
          details: { reason: "stale_authoring_settings" },
        },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...initial,
        installationRevision: 2,
        authoringGuide: { ...guide, text: "Other author's update" },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...initial,
        installationRevision: 3,
        authoringGuide: { ...guide, text: "My replacement" },
      }),
    );
  await render(createElement(MemoryAuthoringSettingsPanel, { initial }));
  const textarea = host.querySelector("textarea")!;

  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(textarea, "My replacement");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button("memoryAuthoringPublish"));
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "memoryAuthoringStale",
  );
  expect(button("memoryAuthoringPublish").disabled).toBe(true);

  await click(button("retry"));
  expect(textarea.value).toBe("My replacement");
  await click(button("memoryAuthoringPublish"));
  expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toMatchObject({
    expectedInstallationRevision: 2,
    skillChange: { action: "publish", text: "My replacement" },
  });
});

it("shows a refused Forget request inside the active confirmation", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ code: "CONFLICT" }, { status: 409 }),
  );
  await render(
    createElement(PersonalMemoryPageEditor, {
      page: {
        itemId: "note",
        title: "Note",
        content: "Example",
        revision: 1,
        tags: [],
        path: null,
      },
    }),
  );
  await click(host.querySelector("summary")!);
  await click(button("memoryForget"));
  const dialog = document.querySelector('[role="dialog"]')!;

  await click(button("memoryForget", dialog));
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
    "memoryError",
  );
});

it("saves a personal folder change without writing its derived display title", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ itemId: "note", revision: 2 }),
  );
  await render(
    createElement(PersonalMemoryPageEditor, {
      page: {
        itemId: "note",
        title: "A legacy preference",
        content: "A legacy preference",
        revision: 1,
        tags: [],
        path: null,
      },
    }),
  );
  await click(host.querySelector("summary")!);
  const save = button("memorySave");

  expect(save.disabled).toBe(true);
  const path = host.querySelector<HTMLInputElement>('input[name="path"]')!;

  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(path, "Delivery/Review");
    path.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(save.disabled).toBe(false);
  await click(save);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
    path: "Delivery/Review",
    expectedRevision: 1,
  });
});
