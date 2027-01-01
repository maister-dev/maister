import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// =============================================================================
// ADR-140 (PR lifecycle tracking) Task 5 — provider PR-state reads.
//
// This is a UNIT test. The PROVIDER BOUNDARY is mocked, never invoked for real:
//   * `gh` / `glab` are shelled via `promisify(execFile)` from
//     `node:child_process` — mocked here so no real CLI is spawned.
//   * the Gitea/GitVerse REST API is reached via global `fetch` — stubbed here
//     so no network call is made.
//
// Contract under test (web/lib/runs/pr-adapter.ts):
//
//   export type PrStateReadResult =
//     | { kind: "state"; state: "open" | "merged" | "closed";
//         mergedAt: string | null; mergeCommitSha: string | null;
//         hasConflicts: boolean | null; headSha: string | null; baseRef: string | null }
//     | { kind: "skip"; transient: boolean; reason: string; rateLimited?: true }
//     | { kind: "unsupported" };
//
//   export async function getPrState(args: {
//     provider: Provider; remoteUrl: string; prNumber: number;
//   }): Promise<PrStateReadResult>;
//
// getPrState NEVER throws — every failure path returns a typed `skip`
// (transient=true retryable, transient=false deterministic terminal) and
// `generic` returns `unsupported` (mirrors selectPrAdapter's unsupported path).
// =============================================================================

// ---- node:child_process mock (gh / glab boundary) -------------------------

type ExecCall = { file: string; args: unknown; opts: unknown };

const execCalls: ExecCall[] = [];

type ExecImpl = (
  args: readonly string[],
  opts: unknown,
) => Promise<{ stdout: string; stderr: string }>;

const execImpls: Record<string, ExecImpl> = {};

function enoent(file: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn ${file} ENOENT`), {
    code: "ENOENT",
    errno: -2,
    syscall: `spawn ${file}`,
    path: file,
  });
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");

  const impl = async (file: string, args: readonly string[], opts: unknown) => {
    execCalls.push({ file, args, opts });
    const handler = execImpls[file];

    if (!handler) throw enoent(file);

    return handler(args, opts);
  };

  const execFileMock = Object.assign(
    function execFile() {
      throw new Error("execFile callback form is not used by the adapter");
    },
    { [promisify.custom]: impl },
  );

  return { ...actual, execFile: execFileMock };
});

// ---- global fetch mock (Gitea REST boundary) ------------------------------

type FetchCall = { url: string; init: RequestInit | undefined };

const fetchCalls: FetchCall[] = [];

type FetchHandler = (
  url: string,
  init: RequestInit | undefined,
) => { status: number; json: unknown; headers?: HeadersInit };

let fetchHandler: FetchHandler = () => ({ status: 200, json: {} });

beforeEach(() => {
  execCalls.length = 0;
  fetchCalls.length = 0;
  for (const k of Object.keys(execImpls)) delete execImpls[k];
  fetchHandler = () => ({ status: 200, json: {} });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);

      fetchCalls.push({ url, init });
      const { status, json, headers } = fetchHandler(url, init);

      return Response.json(json, { status, headers });
    }),
  );

  delete process.env.GH_TOKEN;
  delete process.env.GITLAB_TOKEN;
  delete process.env.GITEA_TOKEN;
  delete process.env.GITVERSE_TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function loadAdapter() {
  return import("../pr-adapter");
}

const GH_REMOTE = "https://github.com/org/repo.git";
const GL_REMOTE = "https://gitlab.com/org/repo.git";
const GITEA_REMOTE = "https://gitea.example.com/org/repo.git";
const GITVERSE_REMOTE = "https://gitverse.ru/org/repo.git";

describe.each([
  { provider: "github", remoteUrl: GH_REMOTE, numberKey: "number", urlKey: "url", url: "https://github.com/org/repo/pull/7" },
  { provider: "gitlab", remoteUrl: GL_REMOTE, numberKey: "iid", urlKey: "web_url", url: "https://gitlab.com/org/repo/-/merge_requests/7" },
  { provider: "gitea", remoteUrl: GITEA_REMOTE, numberKey: "number", urlKey: "html_url", url: "https://gitea.example.com/org/repo/pulls/7" },
] as const)("getPrState — $provider response identity", ({ provider, remoteUrl, numberKey, urlKey, url }) => {
  it.each([
    ["redirected repository", 7, url.replace("/org/", "/different/")],
    ["different number", 8, url],
    ["different number in URL", 7, url.replace(/7$/, "8")],
    ["missing URL", 7, undefined],
    ["missing number", undefined, url],
  ] as const)("skips a merged response with %s", async (_, number, observedUrl) => {
    const identity = { [numberKey]: number, [urlKey]: observedUrl };

    if (provider === "gitea") {
      process.env.GITEA_TOKEN = "tkn-gitea";
      fetchHandler = () => ({ status: 200, json: { ...identity, state: "closed", merged: true } });
    } else {
      const cli = provider === "github" ? "gh" : "glab";

      execImpls[cli] = async () => ({
        stdout: JSON.stringify({ ...identity, state: provider === "github" ? "MERGED" : "merged" }),
        stderr: "",
      });
    }
    const { getPrState } = await loadAdapter();

    expect(await getPrState({ provider, remoteUrl, prNumber: 7 })).toMatchObject({
      kind: "skip",
      transient: false,
    });
  });
});

// =============================================================================
// github — gh pr view --json
// =============================================================================

describe("getPrState — github (gh CLI)", () => {
  it("open PR with unknown mergeability → state open, hasConflicts null", async () => {
    execImpls["gh"] = async () => ({
      stdout: JSON.stringify({
        number: 7,
        url: "https://github.com/org/repo/pull/7",
        state: "OPEN",
        mergedAt: null,
        mergeCommit: null,
        mergeable: "UNKNOWN",
        mergeStateStatus: "UNKNOWN",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 7,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: null,
    });
  });

  it("merged PR → state merged with mergeCommitSha + mergedAt", async () => {
    execImpls["gh"] = async () => ({
      stdout: JSON.stringify({
        number: 42,
        url: "https://github.com/org/repo/pull/42",
        state: "MERGED",
        mergedAt: "2026-07-14T10:00:00Z",
        mergeCommit: { oid: "abc123def456" },
        baseRefName: "develop",
        headRefName: "feature/work",
        isCrossRepository: false,
        headRefOid: "0123456789abcdef0123456789abcdef01234567",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 42,
    });

    expect(res).toEqual({
      kind: "state",
      state: "merged",
      mergedAt: "2026-07-14T10:00:00Z",
      mergeCommitSha: "abc123def456",
      baseRef: "refs/heads/develop",
      headRef: "refs/heads/feature/work",
      isCrossRepository: false,
      headSha: "0123456789abcdef0123456789abcdef01234567",
      hasConflicts: false,
    });
  });

  it("closed (unmerged) PR → state closed", async () => {
    execImpls["gh"] = async () => ({
      stdout: JSON.stringify({
        number: 8,
        url: "https://github.com/org/repo/pull/8",
        state: "CLOSED",
        mergedAt: null,
        mergeCommit: null,
        mergeable: "UNKNOWN",
        mergeStateStatus: "UNKNOWN",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 8,
    });

    expect(res).toEqual({
      kind: "state",
      state: "closed",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: null,
    });
  });

  it("conflicting PR (mergeable CONFLICTING / status DIRTY) → hasConflicts true", async () => {
    execImpls["gh"] = async () => ({
      stdout: JSON.stringify({
        number: 9,
        url: "https://github.com/org/repo/pull/9",
        state: "OPEN",
        mergedAt: null,
        mergeCommit: null,
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 9,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: true,
    });
  });

  it("reports cross-repository fork PRs and head branch name explicitly", async () => {
    execImpls["gh"] = async () => ({
      stdout: JSON.stringify({
        number: 11,
        url: "https://github.com/org/repo/pull/11",
        state: "OPEN",
        mergedAt: null,
        mergeCommit: null,
        baseRefName: "main",
        headRefName: "feature/fork-pr",
        isCrossRepository: true,
        headRefOid: "a".repeat(40),
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 11,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: "refs/heads/main",
      headRef: "refs/heads/feature/fork-pr",
      isCrossRepository: true,
      headSha: "a".repeat(40),
      hasConflicts: false,
    });
  });

  it("targets --repo host/owner/repo + pr number; token rides child env only, never argv", async () => {
    process.env.GH_TOKEN = "gh-secret-token";
    execImpls["gh"] = async () => ({
      stdout: JSON.stringify({
        number: 7,
        url: "https://github.com/org/repo/pull/7",
        state: "OPEN",
        mergedAt: null,
        mergeCommit: null,
        mergeable: "UNKNOWN",
        mergeStateStatus: "UNKNOWN",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();

    await getPrState({ provider: "github", remoteUrl: GH_REMOTE, prNumber: 7 });

    const call = execCalls.find((c) => c.file === "gh");

    expect(call).toBeDefined();
    const argv = call?.args as string[];

    expect(argv).toContain("--repo");
    expect(argv[argv.indexOf("--repo") + 1]).toBe("github.com/org/repo");
    expect(argv).toContain("7");
    expect(argv.join(" ")).not.toContain("gh-secret-token");
    // The field list IS the contract with gh: every one of these is read off the
    // payload, and `mergeStateStatus === "DIRTY"` is half of conflict detection
    // (`githubConflicts`). Asserting only `--repo`/`7` meant dropping a field
    // silently disabled PR-conflict detection with every test still green.
    expect(argv).toContain("--json");
    expect(argv[argv.indexOf("--json") + 1]).toBe(
      "state,mergedAt,mergeCommit,mergeable,mergeStateStatus,headRefOid,baseRefName,headRefName,isCrossRepository,url,number",
    );

    const env = (call?.opts as { env?: Record<string, string> }).env;

    expect(env?.GH_TOKEN).toBe("gh-secret-token");
  });

  it("malformed stdout → transient skip", async () => {
    execImpls["gh"] = async () => ({ stdout: "not-json{{{", stderr: "" });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 7,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });

  it("missing gh CLI (ENOENT) → transient skip", async () => {
    // No execImpls["gh"] registered → the mock throws ENOENT.
    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 7,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });

  // GitHub answers permission-denied with this SAME "could not resolve" it uses
  // for a deleted PR, deliberately — so it may never be read as "deleted". The
  // caller writes pr_state only from a successful read; classifying this as
  // terminal is what let one rotated GH_TOKEN mark every live PR closed.
  it("PR not found (gh could-not-resolve) → retryable skip (transient:true)", async () => {
    execImpls["gh"] = async () => {
      throw Object.assign(new Error("gh exited 1"), {
        stderr:
          "GraphQL: Could not resolve to a PullRequest with the number of 999.",
        code: 1,
      });
    };

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 999,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });

  it.each([
    ["HTTP 429: too many requests", true],
    ["GraphQL: API rate limit exceeded for user", true],
    ["You have exceeded a secondary rate limit.", true],
    [
      "GraphQL: Could not resolve pull request number 429 (NOT_FOUND)",
      undefined,
    ],
  ])(
    "recognizes shared quota only on an explicit CLI throttle: %s",
    async (stderr, expected) => {
      execImpls.gh = async () => {
        throw Object.assign(new Error("gh failed"), { stderr });
      };
      const { getPrState } = await loadAdapter();
      const result = await getPrState({
        provider: "github",
        remoteUrl: GH_REMOTE,
        prNumber: 429,
      });

      expect(result.kind).toBe("skip");
      expect(result.kind === "skip" && result.rateLimited).toBe(expected);
    },
  );

  it("unparseable remote URL → deterministic skip (transient:false)", async () => {
    execImpls["gh"] = async () => ({ stdout: "{}", stderr: "" });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: "not-a-url",
      prNumber: 7,
    });

    expect(res).toMatchObject({ kind: "skip", transient: false });
    // A bad remote is caught before any CLI is spawned.
    expect(execCalls).toHaveLength(0);
  });
});

// =============================================================================
// gitlab — glab mr view <n> -F json
// =============================================================================

describe("getPrState — gitlab (glab CLI)", () => {
  it("opened MR (has_conflicts false) → state open, hasConflicts false", async () => {
    execImpls["glab"] = async () => ({
      stdout: JSON.stringify({
        iid: 3,
        web_url: "https://gitlab.com/org/repo/-/merge_requests/3",
        state: "opened",
        merged_at: null,
        merge_commit_sha: null,
        has_conflicts: false,
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitlab",
      remoteUrl: GL_REMOTE,
      prNumber: 3,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: false,
    });
  });

  it("merged MR → state merged with mergeCommitSha + mergedAt", async () => {
    execImpls["glab"] = async () => ({
      stdout: JSON.stringify({
        iid: 4,
        web_url: "https://gitlab.com/org/repo/-/merge_requests/4",
        state: "merged",
        merged_at: "2026-07-14T09:00:00Z",
        merge_commit_sha: "cafebabe00",
        target_branch: "develop",
        source_branch: "feature/mr",
        source_project_id: 10,
        target_project_id: 10,
        sha: "1111111111111111111111111111111111111111",
        has_conflicts: false,
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitlab",
      remoteUrl: GL_REMOTE,
      prNumber: 4,
    });

    expect(res).toEqual({
      kind: "state",
      state: "merged",
      mergedAt: "2026-07-14T09:00:00Z",
      mergeCommitSha: "cafebabe00",
      baseRef: "refs/heads/develop",
      headRef: "refs/heads/feature/mr",
      isCrossRepository: false,
      headSha: "1111111111111111111111111111111111111111",
      hasConflicts: false,
    });
  });

  it("marks GitLab MRs from a fork project as isCrossRepository true", async () => {
    execImpls["glab"] = async () => ({
      stdout: JSON.stringify({
        iid: 14,
        web_url: "https://gitlab.com/org/repo/-/merge_requests/14",
        state: "opened",
        target_branch: "main",
        source_branch: "feature/fork",
        source_project_id: 99,
        target_project_id: 10,
        sha: "3".repeat(40),
        has_conflicts: false,
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitlab",
      remoteUrl: GL_REMOTE,
      prNumber: 14,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: "refs/heads/main",
      headRef: "refs/heads/feature/fork",
      isCrossRepository: true,
      headSha: "3".repeat(40),
      hasConflicts: false,
    });
  });

  it("closed MR → state closed, hasConflicts null when no conflict fields", async () => {
    execImpls["glab"] = async () => ({
      stdout: JSON.stringify({
        iid: 5,
        web_url: "https://gitlab.com/org/repo/-/merge_requests/5",
        state: "closed",
        merged_at: null,
        merge_commit_sha: null,
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitlab",
      remoteUrl: GL_REMOTE,
      prNumber: 5,
    });

    expect(res).toEqual({
      kind: "state",
      state: "closed",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: null,
    });
  });

  it("conflicting MR (detailed_merge_status conflict) → hasConflicts true", async () => {
    execImpls["glab"] = async () => ({
      stdout: JSON.stringify({
        iid: 6,
        web_url: "https://gitlab.com/org/repo/-/merge_requests/6",
        state: "opened",
        merged_at: null,
        merge_commit_sha: null,
        detailed_merge_status: "conflict",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitlab",
      remoteUrl: GL_REMOTE,
      prNumber: 6,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: true,
    });
  });

  it("reports cross-repository fork PRs and head branch name explicitly", async () => {
    execImpls["gh"] = async () => ({
      stdout: JSON.stringify({
        number: 11,
        url: "https://github.com/org/repo/pull/11",
        state: "OPEN",
        mergedAt: null,
        mergeCommit: null,
        baseRefName: "main",
        headRefName: "feature/fork-pr",
        isCrossRepository: true,
        headRefOid: "a".repeat(40),
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 11,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: "refs/heads/main",
      headRef: "refs/heads/feature/fork-pr",
      isCrossRepository: true,
      headSha: "a".repeat(40),
      hasConflicts: false,
    });
  });

  it("glab invoked with an args array + pr number; token rides child env only", async () => {
    process.env.GITLAB_TOKEN = "gl-secret-token";
    execImpls["glab"] = async () => ({
      stdout: JSON.stringify({
        iid: 3,
        web_url: "https://gitlab.com/group/org/repo/-/merge_requests/3",
        state: "opened",
        merged_at: null,
        merge_commit_sha: null,
        has_conflicts: false,
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();

    expect(await getPrState({ provider: "gitlab", remoteUrl: "https://gitlab.com/group/org/repo.git", prNumber: 3 }))
      .toMatchObject({ kind: "state", state: "open" });

    const call = execCalls.find((c) => c.file === "glab");

    expect(call).toBeDefined();
    const argv = call?.args as string[];

    // `Array.isArray(argv)` + "contains the number I passed in" asserted nothing
    // about the command. Pin the whole argv: `-R` with the FULL host URL is what
    // carries a self-hosted host that a bare owner/repo would lose, and `-F json`
    // is what makes the payload parseable at all.
    expect(argv).toEqual([
      "mr",
      "view",
      "3",
      "-R",
      "https://gitlab.com/group/org/repo",
      "-F",
      "json",
    ]);
    expect(argv.join(" ")).not.toContain("gl-secret-token");

    const env = (call?.opts as { env?: Record<string, string> }).env;

    expect(env?.GITLAB_TOKEN).toBe("gl-secret-token");
  });

  it("malformed stdout → transient skip", async () => {
    execImpls["glab"] = async () => ({ stdout: "nope", stderr: "" });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitlab",
      remoteUrl: GL_REMOTE,
      prNumber: 3,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });

  it("missing glab CLI (ENOENT) → transient skip", async () => {
    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitlab",
      remoteUrl: GL_REMOTE,
      prNumber: 3,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });

  // Same ambiguity as gh: GitLab returns 404 for a private/no-access project.
  it("MR not found (glab 404) → retryable skip (transient:true)", async () => {
    execImpls["glab"] = async () => {
      throw Object.assign(new Error("glab exited 1"), {
        stderr: "404 Not Found",
        code: 1,
      });
    };

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitlab",
      remoteUrl: GL_REMOTE,
      prNumber: 404,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });
});

// =============================================================================
// gitea / gitverse — REST GET /api/v1/repos/{owner}/{repo}/pulls/{n}
// =============================================================================

describe("getPrState — gitea / gitverse (REST)", () => {
  it("open PR (mergeable true) → state open, hasConflicts false; token in header not URL", async () => {
    process.env.GITEA_TOKEN = "tkn-gitea";
    fetchHandler = (url) => {
      expect(url).toBe("https://gitea.example.com:3000/api/v1/repos/org/repo/pulls/5");

      return {
        status: 200,
        json: {
          number: 5,
          html_url: "https://gitea.example.com:3000/org/repo/pulls/5",
          state: "open",
          merged: false,
          merged_at: null,
          merge_commit_sha: null,
          mergeable: true,
        },
      };
    };

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitea",
      remoteUrl: "https://gitea.example.com:3000/org/repo.git",
      prNumber: 5,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: false,
    });

    const get = fetchCalls[0];
    const headers = get.init?.headers as Record<string, string> | undefined;
    const authValue = headers?.Authorization ?? headers?.authorization ?? "";

    expect(authValue).toContain("tkn-gitea");
    // The token NEVER rides the URL query/path.
    expect(get.url).not.toContain("tkn-gitea");
  });

  it("merged PR (merged flag wins over closed state) → state merged with mergeCommitSha", async () => {
    process.env.GITEA_TOKEN = "tkn-gitea";
    fetchHandler = () => ({
      status: 200,
      json: {
        number: 6,
        html_url: "https://gitea.example.com/org/repo/pulls/6",
        state: "closed",
        merged: true,
        merged_at: "2026-07-14T08:00:00Z",
        merge_commit_sha: "feed1234ab",
        base: { ref: "develop", repo: { id: 42, full_name: "org/repo" } },
        head: {
          ref: "feature/gitea",
          sha: "2222222222222222222222222222222222222222",
          repo: { id: 42, full_name: "org/repo" },
        },
      },
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitea",
      remoteUrl: GITEA_REMOTE,
      prNumber: 6,
    });

    expect(res).toEqual({
      kind: "state",
      state: "merged",
      mergedAt: "2026-07-14T08:00:00Z",
      mergeCommitSha: "feed1234ab",
      baseRef: "refs/heads/develop",
      headRef: "refs/heads/feature/gitea",
      isCrossRepository: false,
      headSha: "2222222222222222222222222222222222222222",
      hasConflicts: null,
    });
  });

  it("marks Gitea fork PRs and deleted-fork PRs as isCrossRepository true", async () => {
    process.env.GITEA_TOKEN = "tkn-gitea";
    fetchHandler = () => ({
      status: 200,
      json: {
        number: 16,
        html_url: "https://gitea.example.com/org/repo/pulls/16",
        state: "open",
        merged: false,
        base: { ref: "main", repo: { id: 42, full_name: "org/repo" } },
        head: {
          ref: "feature/fork",
          sha: "4".repeat(40),
          repo: { id: 99, full_name: "forker/repo" },
        },
      },
    });

    const { getPrState } = await loadAdapter();

    expect(
      await getPrState({
        provider: "gitea",
        remoteUrl: GITEA_REMOTE,
        prNumber: 16,
      }),
    ).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: "refs/heads/main",
      headRef: "refs/heads/feature/fork",
      isCrossRepository: true,
      headSha: "4".repeat(40),
      hasConflicts: null,
    });

    fetchHandler = () => ({
      status: 200,
      json: {
        number: 17,
        html_url: "https://gitea.example.com/org/repo/pulls/17",
        state: "open",
        merged: false,
        base: { ref: "main", repo: { full_name: "org/repo" } },
        head: { ref: "feature/deleted-fork", sha: "5".repeat(40), repo: null },
      },
    });
    expect(
      await getPrState({
        provider: "gitea",
        remoteUrl: GITEA_REMOTE,
        prNumber: 17,
      }),
    ).toMatchObject({
      kind: "state",
      headRef: "refs/heads/feature/deleted-fork",
      isCrossRepository: true,
    });
  });

  it("closed (unmerged) PR → state closed", async () => {
    process.env.GITEA_TOKEN = "tkn-gitea";
    fetchHandler = () => ({
      status: 200,
      json: {
        number: 7,
        html_url: "https://gitea.example.com/org/repo/pulls/7",
        state: "closed",
        merged: false,
        merged_at: null,
        merge_commit_sha: null,
      },
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitea",
      remoteUrl: GITEA_REMOTE,
      prNumber: 7,
    });

    expect(res).toEqual({
      kind: "state",
      state: "closed",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: null,
    });
  });

  it("conflicting PR (mergeable false) → hasConflicts true", async () => {
    process.env.GITEA_TOKEN = "tkn-gitea";
    fetchHandler = () => ({
      status: 200,
      json: {
        number: 8,
        html_url: "https://gitea.example.com/org/repo/pulls/8",
        state: "open",
        merged: false,
        mergeable: false,
      },
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitea",
      remoteUrl: GITEA_REMOTE,
      prNumber: 8,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: null,
      headRef: null,
      isCrossRepository: null,
      headSha: null,
      hasConflicts: true,
    });
  });

  it("reports cross-repository fork PRs and head branch name explicitly", async () => {
    execImpls["gh"] = async () => ({
      stdout: JSON.stringify({
        number: 11,
        url: "https://github.com/org/repo/pull/11",
        state: "OPEN",
        mergedAt: null,
        mergeCommit: null,
        baseRefName: "main",
        headRefName: "feature/fork-pr",
        isCrossRepository: true,
        headRefOid: "a".repeat(40),
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      }),
      stderr: "",
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 11,
    });

    expect(res).toEqual({
      kind: "state",
      state: "open",
      mergedAt: null,
      mergeCommitSha: null,
      baseRef: "refs/heads/main",
      headRef: "refs/heads/feature/fork-pr",
      isCrossRepository: true,
      headSha: "a".repeat(40),
      hasConflicts: false,
    });
  });

  it("malformed payload (no state / merged) → transient skip", async () => {
    process.env.GITEA_TOKEN = "tkn-gitea";
    fetchHandler = () => ({
      status: 200,
      json: { number: 9, html_url: "https://gitea.example.com/org/repo/pulls/9" },
    });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitea",
      remoteUrl: GITEA_REMOTE,
      prNumber: 9,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });

  it("missing GITEA_TOKEN → transient skip, no fetch", async () => {
    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitea",
      remoteUrl: GITEA_REMOTE,
      prNumber: 5,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
    expect(fetchCalls).toHaveLength(0);
  });

  // Same ambiguity as gh/glab: Gitea 404s a repo the token cannot see.
  it("HTTP 404 → retryable skip (transient:true)", async () => {
    process.env.GITEA_TOKEN = "tkn-gitea";
    fetchHandler = () => ({ status: 404, json: { message: "Not Found" } });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitea",
      remoteUrl: GITEA_REMOTE,
      prNumber: 404,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });

  it.each<{
    status: number;
    headers: Record<string, string>;
    expected: true | undefined;
  }>([
    { status: 429, headers: {}, expected: true },
    { status: 403, headers: { "x-ratelimit-remaining": "0" }, expected: true },
    { status: 403, headers: { "retry-after": "15" }, expected: true },
    { status: 403, headers: {}, expected: undefined },
  ])(
    "distinguishes HTTP quotas from access refusal: $status $headers",
    async ({ status, headers, expected }) => {
      process.env.GITEA_TOKEN = "test-token";
      fetchHandler = () => ({ status, json: {}, headers });
      const { getPrState } = await loadAdapter();
      const result = await getPrState({
        provider: "gitea",
        remoteUrl: GITEA_REMOTE,
        prNumber: 1,
      });

      expect(result.kind).toBe("skip");
      expect(result.kind === "skip" && result.rateLimited).toBe(expected);
    },
  );

  it("HTTP 500 → transient skip", async () => {
    process.env.GITEA_TOKEN = "tkn-gitea";
    fetchHandler = () => ({ status: 500, json: { message: "boom" } });

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitea",
      remoteUrl: GITEA_REMOTE,
      prNumber: 5,
    });

    expect(res).toMatchObject({ kind: "skip", transient: true });
  });

  it("gitverse routes through GITVERSE_TOKEN + gitverse apiBase", async () => {
    process.env.GITVERSE_TOKEN = "tkn-gitverse";
    fetchHandler = (url) => {
      expect(url).toContain("gitverse.ru");
      expect(url).toContain("/api/v1/repos/org/repo/pulls/9");

      return {
        status: 200,
        json: {
          number: 9,
          html_url: "https://gitverse.ru/org/repo/pulls/9",
          state: "open",
          merged: false,
          mergeable: true,
        },
      };
    };

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "gitverse",
      remoteUrl: GITVERSE_REMOTE,
      prNumber: 9,
    });

    expect(res).toMatchObject({ kind: "state", state: "open" });

    const get = fetchCalls[0];
    const headers = get.init?.headers as Record<string, string> | undefined;
    const authValue = headers?.Authorization ?? headers?.authorization ?? "";

    expect(authValue).toContain("tkn-gitverse");
  });
});

// =============================================================================
// generic — unsupported (never throws; mirrors selectPrAdapter's unsupported path)
// =============================================================================

describe("getPrState — generic provider", () => {
  it("returns { kind: 'unsupported' } without spawning a CLI or fetch", async () => {
    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "generic",
      remoteUrl: "",
      prNumber: 1,
    });

    expect(res).toEqual({ kind: "unsupported" });
    expect(execCalls).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });
});

// =============================================================================
// secrets never leak into a skip reason
// =============================================================================

describe("getPrState — secret hygiene", () => {
  it("a gh failure reason redacts the token and credential URLs", async () => {
    process.env.GH_TOKEN = "GH-SECRET-zzz999";
    execImpls["gh"] = async () => {
      throw Object.assign(new Error("boom"), {
        stderr:
          "authentication failed for token GH-SECRET-zzz999 at https://user:pw@github.com/org/repo",
        code: 1,
      });
    };

    const { getPrState } = await loadAdapter();
    const res = await getPrState({
      provider: "github",
      remoteUrl: GH_REMOTE,
      prNumber: 7,
    });

    expect(res.kind).toBe("skip");
    const reason = (res as { reason: string }).reason;

    expect(reason).not.toContain("GH-SECRET-zzz999");
    expect(reason).not.toContain("user:pw@");
  });
});
