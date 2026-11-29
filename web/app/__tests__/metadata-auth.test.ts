import { afterEach, describe, expect, it, vi } from "vitest";

const getSessionUserMock = vi.hoisted(() => vi.fn());
const getProjectRoleCachedMock = vi.hoisted(() => vi.fn());
const getProjectRoleUncachedMock = vi.hoisted(() => vi.fn());
const getProjectBySlugCachedMock = vi.hoisted(() => vi.fn());
const getProjectBySlugUncachedMock = vi.hoisted(() => vi.fn());

vi.mock("next-intl/server", () => ({
  getFormatter: async () => ({ dateTime: () => "" }),
  getLocale: async () => "en",
  getTranslations: async (ns: string) => (key: string) => `${ns}.${key}`,
}));

// Some covered routes import server actions that load Auth.js; metadata never
// calls them, and next-auth cannot resolve `next/server` outside Next.
vi.mock("@/auth", () => ({
  auth: vi.fn(),
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

// `next/font` loaders only run under the Next compiler; the root layout is
// imported here for its static `metadata` export alone.
vi.mock("@/config/fonts", () => ({
  fontMono: { variable: "" },
  fontSans: { variable: "" },
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    // The uncached lookup must never be reached from the project board: the
    // page body and `generateMetadata` share one memoized role read.
    getProjectRole: getProjectRoleUncachedMock,
    getProjectRoleCached: getProjectRoleCachedMock,
    getSessionUser: getSessionUserMock,
  };
});

vi.mock("@/lib/queries/project", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queries/project")>();

  return {
    ...actual,
    getProjectBySlug: getProjectBySlugUncachedMock,
    getProjectBySlugCached: getProjectBySlugCachedMock,
  };
});

import * as rootLayout from "@/app/layout";
import * as projectBoardRoute from "@/app/(app)/projects/[slug]/page";
import * as projectsRoute from "@/app/(app)/projects/page";
import * as changePasswordRoute from "@/app/change-password/page";
import * as specialistAssignmentsRoute from "@/app/(app)/specialist-assignments/page";
import * as specialistAssignmentDetailRoute from "@/app/(app)/specialist-assignments/[assignmentId]/page";
import * as knowledgeRoute from "@/app/(app)/knowledge/page";
import * as knowledgeMemoryRoute from "@/app/(app)/knowledge/memory/page";
import * as knowledgeReviewsRoute from "@/app/(app)/knowledge/reviews/page";
import * as knowledgeProposalsRoute from "@/app/(app)/knowledge/proposals/page";
import * as knowledgeNewProposalRoute from "@/app/(app)/knowledge/proposals/new/page";
import * as knowledgeProposalDetailRoute from "@/app/(app)/knowledge/proposals/[proposalId]/page";
import * as knowledgeRecordRoute from "@/app/(app)/knowledge/[recordId]/page";
import * as knowledgeCorrectRoute from "@/app/(app)/knowledge/[recordId]/correct/page";
import * as knowledgeWitnessRoute from "@/app/(app)/knowledge/witnesses/[witnessId]/page";
import * as knowledgeResultRoute from "@/app/(app)/knowledge/results/[runId]/[revision]/page";
import * as observatoryRoute from "@/app/(app)/observatory/page";
import * as accountRoute from "@/app/(app)/account/page";
import * as accountPasswordRoute from "@/app/(app)/account/password/page";
import * as companyGrantsRoute from "@/app/(app)/settings/company-grants/page";
import * as companyGrantsNewRoute from "@/app/(app)/settings/company-grants/new/page";
import * as specialistsSettingsRoute from "@/app/(app)/settings/specialists/page";
import * as scratchNewRoute from "@/app/(app)/scratch-runs/new/page";
import * as executionHostDeniedRoute from "@/app/(app)/access-denied/execution-host/page";
import * as runDetailRoute from "@/app/(app)/runs/[runId]/page";
import * as scratchDetailRoute from "@/app/(app)/scratch-runs/[runId]/page";
import * as taskDetailRoute from "@/app/(app)/projects/[slug]/tasks/[number]/page";
import * as projectObservatoryRoute from "@/app/(app)/projects/[slug]/observatory/page";
import * as projectAgentRoute from "@/app/(app)/projects/[slug]/agents/[agentId]/page";
import * as evaluationsRoute from "@/app/(app)/projects/[slug]/evaluations/page";
import * as studyRoute from "@/app/(app)/projects/[slug]/evaluations/[studyId]/page";
import * as experimentsRoute from "@/app/(app)/projects/[slug]/experiments/page";
import * as experimentRoute from "@/app/(app)/projects/[slug]/experiments/[experimentId]/page";
import * as packageRoute from "@/app/(app)/projects/[slug]/packages/[flowRefId]/page";
import * as proposalDraftRoute from "@/app/(app)/projects/[slug]/brain/proposals/[proposalId]/draft/page";
import * as productHomeRoute from "@/app/(app)/product/page";
import * as productSharedRoute from "@/app/(app)/product/shared/[runId]/page";
import * as productProjectRoute from "@/app/(app)/product/projects/[slug]/page";
import * as productNewRoute from "@/app/(app)/product/projects/[slug]/new/page";
import * as productRequestRoute from "@/app/(app)/product/projects/[slug]/requests/[intentId]/page";

type ProjectMetadata = (ctx: {
  params: Promise<{ slug: string }>;
}) => Promise<{ title?: unknown }>;

const projectMetadata = (
  projectBoardRoute as { generateMetadata: ProjectMetadata }
).generateMetadata;

const PRIVATE_PROJECT = {
  archivedAt: null,
  id: "proj-secret-1",
  name: "Top Secret Nuclear Repo",
  slug: "secret-repo",
};

const SECRET_PARAMS = { params: Promise.resolve({ slug: "secret-repo" }) };

function activeUser(overrides: Record<string, unknown> = {}) {
  return {
    accountStatus: "active",
    id: "u1",
    mustChangePassword: false,
    role: "member",
    ...overrides,
  };
}

afterEach(() => {
  getSessionUserMock.mockReset();
  getProjectRoleCachedMock.mockReset();
  getProjectRoleUncachedMock.mockReset();
  getProjectBySlugCachedMock.mockReset();
  getProjectBySlugUncachedMock.mockReset();
});

function expectNoUncachedReads(): void {
  expect(getProjectBySlugUncachedMock).not.toHaveBeenCalled();
  expect(getProjectRoleUncachedMock).not.toHaveBeenCalled();
}

describe("UIA-14 /projects/[slug] auth-first metadata", () => {
  it.each([
    ["unauthenticated", null],
    ["disabled account", activeUser({ accountStatus: "disabled" })],
    ["pending account", activeUser({ accountStatus: "pending" })],
    ["password change required", activeUser({ mustChangePassword: true })],
  ])(
    "%s: falls back to the section title without touching the project table",
    async (_label, user) => {
      getSessionUserMock.mockResolvedValueOnce(user);

      const meta = await projectMetadata(SECRET_PARAMS);

      expect(meta.title).toBe("portfolio.heading");
      expect(getProjectBySlugCachedMock).not.toHaveBeenCalled();
      expect(getProjectRoleCachedMock).not.toHaveBeenCalled();
      expectNoUncachedReads();
    },
  );

  it.each([
    ["missing project", null, null],
    [
      "archived project",
      { ...PRIVATE_PROJECT, archivedAt: new Date("2026-01-01T00:00:00Z") },
      "member",
    ],
    ["non-member", PRIVATE_PROJECT, null],
  ])(
    "%s: never leaks the private project name",
    async (_label, project, role) => {
      getSessionUserMock.mockResolvedValueOnce(activeUser());
      getProjectBySlugCachedMock.mockResolvedValueOnce(project);
      getProjectRoleCachedMock.mockResolvedValueOnce(role);

      const meta = await projectMetadata(SECRET_PARAMS);

      expect(meta.title).toBe("portfolio.heading");
      expect(String(meta.title)).not.toContain("Top Secret");
      expectNoUncachedReads();
    },
  );

  it.each(["viewer", "member"])(
    "project %s sees the project name via the memoized role lookup",
    async (role) => {
      getSessionUserMock.mockResolvedValueOnce(activeUser());
      getProjectBySlugCachedMock.mockResolvedValueOnce(PRIVATE_PROJECT);
      getProjectRoleCachedMock.mockResolvedValueOnce(role);

      const meta = await projectMetadata(SECRET_PARAMS);

      expect(meta.title).toBe("Top Secret Nuclear Repo");
      expect(getProjectRoleCachedMock).toHaveBeenCalledWith(
        "u1",
        "proj-secret-1",
      );
      expectNoUncachedReads();
    },
  );

  it("global admin sees the project name without a membership query", async () => {
    getSessionUserMock.mockResolvedValueOnce(activeUser({ role: "admin" }));
    getProjectBySlugCachedMock.mockResolvedValueOnce(PRIVATE_PROJECT);

    const meta = await projectMetadata(SECRET_PARAMS);

    expect(meta.title).toBe("Top Secret Nuclear Repo");
    expect(getProjectRoleCachedMock).not.toHaveBeenCalled();
    expectNoUncachedReads();
  });
});

describe("UIA-14 static section titles on every production route", () => {
  const ROUTES: Array<[string, Record<string, unknown>, string]> = [
    ["/change-password", changePasswordRoute, "changePassword.title"],
    ["/projects", projectsRoute, "portfolio.heading"],
    [
      "/specialist-assignments",
      specialistAssignmentsRoute,
      "specialistAssignments.title",
    ],
    [
      "/specialist-assignments/[assignmentId]",
      specialistAssignmentDetailRoute,
      "specialistAssignments.title",
    ],
    ["/knowledge", knowledgeRoute, "knowledge.title"],
    ["/knowledge/memory", knowledgeMemoryRoute, "knowledge.agentMemory"],
    ["/knowledge/reviews", knowledgeReviewsRoute, "knowledge.reviewWorkspace"],
    ["/knowledge/proposals", knowledgeProposalsRoute, "knowledge.proposals"],
    [
      "/knowledge/proposals/new",
      knowledgeNewProposalRoute,
      "knowledge.newProposal",
    ],
    [
      "/knowledge/proposals/[proposalId]",
      knowledgeProposalDetailRoute,
      "knowledge.proposals",
    ],
    ["/knowledge/[recordId]", knowledgeRecordRoute, "knowledge.title"],
    [
      "/knowledge/[recordId]/correct",
      knowledgeCorrectRoute,
      "knowledge.correctionTitle",
    ],
    [
      "/knowledge/witnesses/[witnessId]",
      knowledgeWitnessRoute,
      "knowledge.inspectWitness",
    ],
    [
      "/knowledge/results/[runId]/[revision]",
      knowledgeResultRoute,
      "findings.history",
    ],
    ["/observatory", observatoryRoute, "observatory.title"],
    ["/account", accountRoute, "account.title"],
    ["/account/password", accountPasswordRoute, "account.passwordTitle"],
    ["/settings/company-grants", companyGrantsRoute, "knowledge.grantTitle"],
    [
      "/settings/company-grants/new",
      companyGrantsNewRoute,
      "knowledge.grantAccess",
    ],
    [
      "/settings/specialists",
      specialistsSettingsRoute,
      "specialistAssignments.settingsTitle",
    ],
    ["/scratch-runs/new", scratchNewRoute, "scratch.eyebrow"],
    [
      "/access-denied/execution-host",
      executionHostDeniedRoute,
      "adminExecutionHost.forbidden.title",
    ],
    ["/runs/[runId]", runDetailRoute, "runsList.title"],
    ["/scratch-runs/[runId]", scratchDetailRoute, "scratch.eyebrow"],
    ["/projects/[slug]/tasks/[number]", taskDetailRoute, "nav.board"],
    [
      "/projects/[slug]/observatory",
      projectObservatoryRoute,
      "observatory.title",
    ],
    ["/projects/[slug]/agents/[agentId]", projectAgentRoute, "nav.agents"],
    ["/projects/[slug]/evaluations", evaluationsRoute, "nav.evaluations"],
    ["/projects/[slug]/evaluations/[studyId]", studyRoute, "nav.evaluations"],
    ["/projects/[slug]/experiments", experimentsRoute, "nav.evaluations"],
    [
      "/projects/[slug]/experiments/[experimentId]",
      experimentRoute,
      "nav.evaluations",
    ],
    ["/projects/[slug]/packages/[flowRefId]", packageRoute, "nav.packages"],
    [
      "/projects/[slug]/brain/proposals/[proposalId]/draft",
      proposalDraftRoute,
      "brain.title",
    ],
    ["/product", productHomeRoute, "productWorkspace.product"],
    [
      "/product/shared/[runId]",
      productSharedRoute,
      "productWorkspace.sharedConversation",
    ],
    [
      "/product/projects/[slug]",
      productProjectRoute,
      "productWorkspace.projectWork",
    ],
    [
      "/product/projects/[slug]/new",
      productNewRoute,
      "productWorkspace.newChat",
    ],
    [
      "/product/projects/[slug]/requests/[intentId]",
      productRequestRoute,
      "productWorkspace.request",
    ],
  ];

  it.each(ROUTES)(
    "%s exports a static localized title with zero session or DB reads",
    async (_label, mod, expectedTitle) => {
      const fn = mod.generateMetadata as () => Promise<{ title?: unknown }>;

      expect(typeof fn).toBe("function");
      const meta = await fn();

      expect(meta.title).toBe(expectedTitle);
      expect(getSessionUserMock).not.toHaveBeenCalled();
      expect(getProjectBySlugCachedMock).not.toHaveBeenCalled();
      expectNoUncachedReads();
    },
  );

  it("root layout templates every page title as `<page> · MAIster`", () => {
    const title = rootLayout.metadata.title as {
      default: string;
      template: string;
    };

    expect(title.default).toBe("MAIster");
    expect(title.template.replace("%s", "Inbox")).toBe("Inbox · MAIster");
  });

  it("no production page.tsx ships without a metadata export", async () => {
    const { readFile, readdir } = await import("node:fs/promises");
    const { join, relative } = await import("node:path");
    const appDir = join(process.cwd(), "app");
    const entries = await readdir(appDir, { recursive: true });
    const pages = entries
      .map(String)
      .filter((path) => path.endsWith("page.tsx"))
      // `app/dev/**` is a development-only harness, never served in production.
      .filter((path) => !path.startsWith("dev/"));
    const missing: string[] = [];

    for (const page of pages) {
      const source = await readFile(join(appDir, page), "utf8");

      if (
        !/export (async function generateMetadata|const metadata)\b/.test(
          source,
        )
      )
        missing.push(relative(appDir, join(appDir, page)));
    }

    expect(pages.length).toBeGreaterThan(50);
    expect(missing).toEqual([]);
  });
});
