import { afterEach, describe, expect, it, vi } from "vitest";

const getSessionUserMock = vi.hoisted(() => vi.fn());
const getProjectRoleMock = vi.hoisted(() => vi.fn());
const getProjectBySlugMock = vi.hoisted(() => vi.fn());

vi.mock("next-intl/server", () => ({
  getFormatter: async () => ({ dateTime: () => "" }),
  getLocale: async () => "en",
  getTranslations: async (ns: string) => (key: string) => `${ns}.${key}`,
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    getProjectRole: getProjectRoleMock,
    getSessionUser: getSessionUserMock,
  };
});

vi.mock("@/lib/queries/project", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queries/project")>();

  return {
    ...actual,
    getProjectBySlug: getProjectBySlugMock,
    getProjectBySlugCached: getProjectBySlugMock,
  };
});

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

const PRIVATE_PROJECT = {
  archivedAt: null,
  id: "proj-secret-1",
  name: "Top Secret Nuclear Repo",
  slug: "secret-repo",
};

afterEach(() => {
  getSessionUserMock.mockReset();
  getProjectRoleMock.mockReset();
  getProjectBySlugMock.mockReset();
});

describe("UIA-14 route generateMetadata coverage & auth-first non-leakage", () => {
  it("never leaks private project name on /projects/[slug] when unauthenticated, inactive, unauthorized, or missing", async () => {
    const generateMetadata = (
      projectBoardRoute as {
        generateMetadata?: (ctx: {
          params: Promise<{ slug: string }>;
        }) => Promise<{ title?: unknown }>;
      }
    ).generateMetadata;

    expect(typeof generateMetadata).toBe("function");

    // 1. Unauthenticated — must not even query the project table
    getSessionUserMock.mockResolvedValueOnce(null);
    const unauth = await generateMetadata!({
      params: Promise.resolve({ slug: "secret-repo" }),
    });

    expect(unauth.title).toBe("portfolio.heading");
    expect(getProjectBySlugMock).not.toHaveBeenCalled();

    // 2. Inactive account or mustChangePassword — must not query project table
    getSessionUserMock.mockResolvedValueOnce({
      accountStatus: "active",
      id: "u1",
      mustChangePassword: true,
      role: "admin",
    });
    const mustChange = await generateMetadata!({
      params: Promise.resolve({ slug: "secret-repo" }),
    });

    expect(mustChange.title).toBe("portfolio.heading");
    expect(getProjectBySlugMock).not.toHaveBeenCalled();

    // 3. Authenticated non-member — must NOT leak private project name
    getSessionUserMock.mockResolvedValueOnce({
      accountStatus: "active",
      id: "u-outsider",
      mustChangePassword: false,
      role: "member",
    });
    getProjectBySlugMock.mockResolvedValueOnce(PRIVATE_PROJECT);
    getProjectRoleMock.mockResolvedValueOnce(null);
    const unauthorized = await generateMetadata!({
      params: Promise.resolve({ slug: "secret-repo" }),
    });

    expect(unauthorized.title).toBe("portfolio.heading");
    expect(String(unauthorized.title)).not.toContain("Top Secret");

    // 4. Archived project — must NOT leak archived project name
    getSessionUserMock.mockResolvedValueOnce({
      accountStatus: "active",
      id: "u-admin",
      mustChangePassword: false,
      role: "admin",
    });
    getProjectBySlugMock.mockResolvedValueOnce({
      ...PRIVATE_PROJECT,
      archivedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const archived = await generateMetadata!({
      params: Promise.resolve({ slug: "secret-repo" }),
    });

    expect(archived.title).toBe("portfolio.heading");
    expect(String(archived.title)).not.toContain("Top Secret");
  });

  it("returns the project name on /projects/[slug] when authorized (member or admin)", async () => {
    const generateMetadata = (
      projectBoardRoute as {
        generateMetadata?: (ctx: {
          params: Promise<{ slug: string }>;
        }) => Promise<{ title?: unknown }>;
      }
    ).generateMetadata!;

    getSessionUserMock.mockResolvedValueOnce({
      accountStatus: "active",
      id: "u-member",
      mustChangePassword: false,
      role: "member",
    });
    getProjectBySlugMock.mockResolvedValueOnce(PRIVATE_PROJECT);
    getProjectRoleMock.mockResolvedValueOnce("member");

    const memberMeta = await generateMetadata({
      params: Promise.resolve({ slug: "secret-repo" }),
    });

    expect(memberMeta.title).toBe("Top Secret Nuclear Repo");

    getSessionUserMock.mockResolvedValueOnce({
      accountStatus: "active",
      id: "u-admin",
      mustChangePassword: false,
      role: "admin",
    });
    getProjectBySlugMock.mockResolvedValueOnce(PRIVATE_PROJECT);

    const adminMeta = await generateMetadata({
      params: Promise.resolve({ slug: "secret-repo" }),
    });

    expect(adminMeta.title).toBe("Top Secret Nuclear Repo");
    expect(getProjectRoleMock).toHaveBeenCalledTimes(1);
  });

  it("exports non-empty, non-leaking localized titles for all remaining 14 audited routes", async () => {
    const routes: Array<[string, Record<string, unknown>, string]> = [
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
      [
        "/knowledge/reviews",
        knowledgeReviewsRoute,
        "knowledge.reviewWorkspace",
      ],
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
    ];

    for (const [label, mod, expectedTitle] of routes) {
      const fn = mod.generateMetadata as
        (() => Promise<{ title?: unknown }>) | undefined;

      expect(typeof fn, `${label} must export generateMetadata`).toBe(
        "function",
      );
      const meta = await fn!();

      expect(meta.title, `${label} title`).toBe(expectedTitle);
    }
  });
});
