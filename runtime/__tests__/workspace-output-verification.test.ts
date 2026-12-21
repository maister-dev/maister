import assert from "node:assert/strict";
import test from "node:test";

import {
  isPublicWorkspaceFilePath,
  isSafeChangeGlob,
} from "../repository-path.ts";
import {
  deterministicRevisionObjectId,
  findMissingMarkdownSections,
  readWorkspaceOutputVerificationArguments,
  readWorkspaceOutputVerificationRequest,
  workspaceOutputVerificationRequestDigest,
} from "../workspace-output-verification.ts";

const VALID_HANDLE = "ws_0123456789abcdef0123456789abcdef";
const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const VALID_SHA64 = "a".repeat(64);

function buildValidRequest(
  overrides: Partial<{
    files: unknown[];
    mode: "baseline" | "verify";
  }> = {},
): Record<string, unknown> {
  return {
    commandId: VALID_UUID,
    runId: "run_test_1",
    assignmentId: "22222222-2222-4222-8222-222222222222",
    assignmentEpoch: 1,
    storeId: "33333333-3333-4333-8333-333333333333",
    payload: {
      mode: overrides.mode ?? "verify",
      workspaceGeneration: 1,
      nodeAttemptId: "attempt_1",
      promptOrdinal: 0,
      files: overrides.files ?? [
        {
          id: "plan",
          path: "docs/plan.md",
          allowEmpty: false,
          requiredSections: ["Summary", "Steps"],
          baselineSha256: null,
        },
      ],
    },
  };
}

test("isPublicWorkspaceFilePath rejects Windows device names, trailing dots/spaces, git aliases, and secrets", () => {
  assert.equal(isPublicWorkspaceFilePath("docs/plan.md"), true);
  assert.equal(isPublicWorkspaceFilePath("src/app/page.tsx"), true);

  for (const unsafe of [
    "CON.md",
    "docs/nul.txt",
    "com1.json",
    "docs/trailing.",
    "docs/trailing ",
    ".env",
    "config/.env.local",
    ".git/config",
    "git~1/HEAD",
    ".maister/state.json",
    ".claude/settings.local.json",
    "keys/id_ed25519",
    "certs/server.pem",
    "../escape.md",
    "/abs/path.md",
  ]) {
    assert.equal(
      isPublicWorkspaceFilePath(unsafe),
      false,
      `expected unsafe path to be rejected: ${unsafe}`,
    );
  }
});

test("isSafeChangeGlob rejects absolute, traversal, and control-character patterns while allowing repository globs", () => {
  assert.equal(isSafeChangeGlob("src/**/*.ts"), true);
  assert.equal(isSafeChangeGlob("docs/*.md"), true);
  for (const bad of ["", "/src/*.ts", "../a/*", "src/./a", "src\\a.ts", "a:b"]) {
    assert.equal(isSafeChangeGlob(bad), false, `expected bad glob rejected: ${bad}`);
  }
});

test("readWorkspaceOutputVerificationRequest validates paths, deduplicates case-insensitively, and rejects Windows-unsafe names", () => {
  const valid = readWorkspaceOutputVerificationRequest(buildValidRequest());
  assert.ok(valid);
  assert.equal(valid.payload.files[0]?.path, "docs/plan.md");

  for (const unsafePath of ["CON.md", "docs/foo.", "docs/bar ", ".env", ".git/HEAD"]) {
    const parsed = readWorkspaceOutputVerificationRequest(
      buildValidRequest({
        files: [{ id: "bad", path: unsafePath, allowEmpty: true }],
      }),
    );
    assert.equal(parsed, null, `expected path ${unsafePath} rejected at parse`);
  }

  // Case-insensitive duplicate path rejection
  assert.equal(
    readWorkspaceOutputVerificationRequest(
      buildValidRequest({
        files: [
          { id: "a", path: "docs/Plan.md", allowEmpty: true },
          { id: "b", path: "docs/plan.md", allowEmpty: true },
        ],
      }),
    ),
    null,
  );

  // Unknown extra key rejection
  const withExtra = buildValidRequest();
  withExtra.extra = true;
  assert.equal(readWorkspaceOutputVerificationRequest(withExtra), null);

  // Argument tuple reader
  const [handle, req] = readWorkspaceOutputVerificationArguments([
    VALID_HANDLE,
    buildValidRequest(),
  ]);
  assert.equal(handle, VALID_HANDLE);
  assert.equal(req.runId, "run_test_1");
  assert.throws(() =>
    readWorkspaceOutputVerificationArguments(["bad_handle", buildValidRequest()]),
  );
});

test("workspaceOutputVerificationRequestDigest is canonical across key order and deterministicRevisionObjectId is stable RFC-4122 UUIDv5-shaped", () => {
  const a = readWorkspaceOutputVerificationRequest(
    buildValidRequest({
      files: [
        {
          id: "plan",
          path: "docs/plan.md",
          allowEmpty: false,
          priorCandidate: { objectId: VALID_UUID, sha256: VALID_SHA64 },
        },
      ],
    }),
  );
  assert.ok(a);

  const reordered = readWorkspaceOutputVerificationRequest({
    payload: {
      files: [
        {
          priorCandidate: { sha256: VALID_SHA64, objectId: VALID_UUID },
          allowEmpty: false,
          path: "docs/plan.md",
          id: "plan",
        },
      ],
      promptOrdinal: 0,
      nodeAttemptId: "attempt_1",
      workspaceGeneration: 1,
      mode: "verify",
    },
    storeId: a.storeId,
    assignmentEpoch: a.assignmentEpoch,
    assignmentId: a.assignmentId,
    runId: a.runId,
    commandId: a.commandId,
  });
  assert.ok(reordered);

  assert.equal(
    workspaceOutputVerificationRequestDigest(VALID_HANDLE, a),
    workspaceOutputVerificationRequestDigest(VALID_HANDLE, reordered),
  );

  const rev1 = deterministicRevisionObjectId(VALID_UUID, "cmd-1");
  const rev1Again = deterministicRevisionObjectId(VALID_UUID, "cmd-1");
  const rev2 = deterministicRevisionObjectId(VALID_UUID, "cmd-2");
  assert.equal(rev1, rev1Again);
  assert.notEqual(rev1, rev2);
  assert.match(
    rev1,
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("findMissingMarkdownSections handles YAML frontmatter, fenced blocks, ATX, and Setext headings", () => {
  const md = [
    "---",
    "title: Plan",
    "Summary: fake-frontmatter-key",
    "---",
    "",
    "```md",
    "# Hidden In Code Fence",
    "```",
    "",
    "~~~markdown",
    "## Hidden In Tilde Fence",
    "~~~",
    "",
    "#   Executive   Summary  #",
    "",
    "Implementation Steps",
    "====================",
    "",
    "Verification",
    "------------",
  ].join("\n");

  assert.deepEqual(
    findMissingMarkdownSections(md, [
      "executive summary",
      "## Implementation Steps",
      "Verification",
      "Summary: fake-frontmatter-key",
      "Hidden In Code Fence",
      "Hidden In Tilde Fence",
      "Missing Section",
    ]),
    [
      "Summary: fake-frontmatter-key",
      "Hidden In Code Fence",
      "Hidden In Tilde Fence",
      "Missing Section",
    ],
  );
});
