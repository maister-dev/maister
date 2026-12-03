// @vitest-environment jsdom

import type {
  ConversationPage,
  ProjectConversation,
} from "@/lib/product-workspace/conversations";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AttentionStreamProvider } from "@/components/attention/attention-stream-provider";
import { ProjectRail } from "@/components/product-workspace/project-rail";
import en from "@/messages/en.json";

const route = vi.hoisted(() => ({ pathname: "/product/projects/fixture" }));
const actions = vi.hoisted(() => ({
  changePersonalArchive: vi.fn(),
  readArchivedProjectConversations: vi.fn(),
  readProductRunProject: vi.fn(),
  readProjectConversations: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/product-workspace/actions", () => actions);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const project = {
  id: "fixture-project",
  slug: "fixture",
  name: "Fixture",
  canStart: false,
};
const mine: ProjectConversation[] = [
  {
    id: "mine-private",
    href: "/scratch-runs/mine-private",
    title: "My private run",
    task: null,
    isOwn: true,
    visibility: "private",
    authorName: "Me",
    authorInitials: "ME",
  },
  {
    id: "mine-shared",
    href: "/scratch-runs/mine-shared",
    title: "My project run",
    task: null,
    isOwn: true,
    visibility: "project",
    authorName: "Me",
    authorInitials: "ME",
  },
];
const teammate: ProjectConversation = {
  id: "team-run",
  href: "/scratch-runs/team-run",
  title: "Team run",
  task: null,
  isOwn: false,
  visibility: "project",
  authorName: "Ada Lovelace",
  authorInitials: "AL",
};

const host = document.createElement("div");
let root: ReturnType<typeof createRoot> | undefined;
const sources: EventTarget[] = [];

class AttentionSource extends EventTarget {
  constructor() {
    super();
    sources.push(this);
  }

  close(): void {}
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  sources.length = 0;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function mount(
  pathname = "/product/projects/fixture",
  page: ConversationPage = { items: [teammate, ...mine], next: null },
): Promise<void> {
  route.pathname = pathname;
  actions.readProductRunProject.mockResolvedValue({
    id: project.id,
    isOwn: false,
  });
  actions.readProjectConversations.mockResolvedValue(page);
  actions.readArchivedProjectConversations.mockResolvedValue([]);
  vi.stubGlobal("EventSource", AttentionSource);
  document.body.append(host);
  root = createRoot(host);
  const providerProps = {
    locale: "en",
    messages: en,
    children: createElement(
      AttentionStreamProvider,
      null,
      createElement(ProjectRail, { projects: [project] }),
    ),
  };

  await act(async () =>
    root?.render(createElement(NextIntlClientProvider, providerProps)),
  );
}

function row(href: string): HTMLLIElement | null {
  return host.querySelector(`a[href="${href}"]`)?.closest("li") ?? null;
}

describe("ProjectRail conversation visibility", () => {
  it("groups the user's conversations first and gives both groups personal archive actions", async () => {
    await mount();
    const teamToggle = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Team conversations"]',
    )!;

    expect(host.textContent).toContain("My conversations");
    expect(teamToggle).not.toBeNull();
    expect(teamToggle.getAttribute("aria-expanded")).toBe("false");
    expect(row(teammate.href)).toBeNull();
    expect(
      row(mine[0].href)?.querySelector('[aria-label="Private"]'),
    ).not.toBeNull();
    expect(
      row(mine[1].href)?.querySelector('[aria-label="Project team"]'),
    ).not.toBeNull();
    await act(async () => teamToggle.click());
    const teamRow = row(teammate.href)!;

    expect(teamRow.textContent).toContain("Ada Lovelace");
    expect(teamRow.textContent).toContain("AL");
    expect(row(mine[0].href)!.compareDocumentPosition(teamRow)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    for (const href of [mine[0].href, teammate.href]) {
      expect(
        row(href)?.querySelector(
          'button[aria-label="Move to my archive"][title="Move to my archive"]',
        ),
      ).not.toBeNull();
    }
  });

  it("expands the active teammate group even when the active row is on a later page", async () => {
    await mount(teammate.href, { items: mine, next: "second-page" });

    expect(
      host
        .querySelector('button[aria-label="Team conversations"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    actions.readProjectConversations.mockResolvedValueOnce({
      items: [teammate],
      next: null,
    });
    const more = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "Show more",
    )!;

    await act(async () => more.click());
    expect(
      row(teammate.href)?.querySelector('a[aria-current="page"]'),
    ).not.toBeNull();
  });

  it("drops hidden conversation rows from open lists on an attention tick", async () => {
    await mount(teammate.href);
    expect(row(teammate.href)).not.toBeNull();
    const archivedRun = {
      ...teammate,
      id: "archived",
      href: "/scratch-runs/archived",
    };

    actions.readArchivedProjectConversations.mockResolvedValueOnce([
      {
        projectId: project.id,
        projectName: project.name,
        projectSlug: project.slug,
        items: [archivedRun],
      },
    ]);
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-testid="product-discussions-archive"] button',
        )!
        .click();
    });
    expect(row(archivedRun.href)).not.toBeNull();
    actions.readProjectConversations.mockResolvedValueOnce({
      items: mine,
      next: null,
    });

    expect(sources).toHaveLength(1);
    await act(async () => {
      for (const changed of [["conversations"], ["activity"]]) {
        sources[0].dispatchEvent(
          new MessageEvent("attention.tick", {
            data: JSON.stringify({ changed }),
          }),
        );
      }
    });

    expect(row(teammate.href)).toBeNull();
    expect(row(archivedRun.href)).toBeNull();
    expect(
      host.querySelector('button[aria-label="Team conversations"]'),
    ).toBeNull();
  });
});
