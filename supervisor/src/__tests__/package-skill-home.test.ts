import type { StartSessionRequest } from "../types";
import type { WorkspaceResolution } from "../workspace-registry";

import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { packageSkillTreeDigest } from "../../../runtime/package-skill-tree";
import {
  assertProtectedCodexSkillView,
  preparePackageSkillHome,
  prepareProtectedCodexSkills,
} from "../package-skill-home";
import { SupervisorError } from "../types";
import { assertCanonicalDirectoryNoFollow } from "../workspace-file-root";

const INTEGRITY_FAILURE = {
  name: SupervisorError.name,
  code: "PRECONDITION",
  details: { reason: "package_skill_view_integrity" },
};

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function createAddressedFixture(root: string, slug = "good-skill") {
  const runId = "run-unit-1";
  const runDir = path.join(root, "runs", runId);
  const cwd = path.join(root, "checkout");
  const sourceDir = path.join(root, "src-skill");

  await mkdir(runDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(sourceDir, { recursive: true });
  await writeFile(path.join(sourceDir, "SKILL.md"), "# Valid Skill\n", "utf8");
  const digest = await packageSkillTreeDigest(sourceDir);

  const request = {
    executionWorkspaceId: "ws_unit_1",
    stepId: "step-1",
    sessionName: "session-1",
    executor: { agent: "claude", model: "claude-sonnet-4-6" },
    addressedPackageSkills: [{ slug, treeDigest: digest }],
  } as StartSessionRequest;

  const workspace: WorkspaceResolution = {
    executionWorkspaceId: "ws_unit_1",
    projectSlug: "demo",
    runId,
    cwd,
    runDir,
    logPath: path.join(runDir, "step.log"),
    ownershipKind: "host_owned",
    contextMounts: [],
    addressedPackageSkills: [
      {
        slug,
        treeDigest: digest,
        instructionPath: `skills/${slug}/SKILL.md`,
        async *readFiles() {
          yield {
            path: "SKILL.md",
            bytes: Buffer.from("# Valid Skill\n", "utf8"),
          };
        },
      },
    ],
  };

  return { runDir, cwd, digest, request, workspace };
}

describe("package-skill-home hardening", () => {
  it("enforces an explicit allowlist on reuse, rejecting injected policy files and symlinked runtime dirs", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "maister-psh-allowlist-")),
    );

    try {
      const { request, workspace } = await createAddressedFixture(root);
      const env = await preparePackageSkillHome(request, workspace);
      const configDir = env.CLAUDE_CONFIG_DIR!;

      // Legitimate adapter runtime directories and files remain reusable when non-symlinked.
      await mkdir(path.join(configDir, "projects"), { recursive: true });
      await writeFile(
        path.join(configDir, "history.jsonl"),
        '{"turn":1}\n',
        "utf8",
      );
      await expect(preparePackageSkillHome(request, workspace)).resolves.toEqual(
        env,
      );

      // Symlinked runtime state directory must be refused.
      const outside = path.join(root, "outside-runtime");

      await mkdir(outside, { recursive: true });
      await rm(path.join(configDir, "projects"), { recursive: true });
      await symlink(outside, path.join(configDir, "projects"));
      await expect(
        preparePackageSkillHome(request, workspace),
      ).rejects.toMatchObject(INTEGRITY_FAILURE);
      await unlink(path.join(configDir, "projects"));

      // Every unexpected policy or configuration file/dir must be refused on reuse.
      const rejectedEntries = [
        { name: "settings.local.json", dir: false },
        { name: "CLAUDE.md", dir: false },
        { name: "commands", dir: true },
        { name: "plugins", dir: true },
        { name: "rules", dir: true },
        { name: "mcp.json", dir: false },
        { name: ".mcp.json", dir: false },
        { name: ".claude.json", dir: false },
        { name: "settings.json", dir: false },
        { name: "hooks", dir: true },
        { name: "hooks.json", dir: false },
        { name: "agents", dir: true },
        { name: "unlisted-entry.txt", dir: false },
      ];

      for (const entry of rejectedEntries) {
        const entryPath = path.join(configDir, entry.name);

        if (entry.dir) await mkdir(entryPath, { recursive: true });
        else await writeFile(entryPath, "{}", "utf8");

        await expect(
          preparePackageSkillHome(request, workspace),
        ).rejects.toMatchObject(INTEGRITY_FAILURE);
        await rm(entryPath, { recursive: true, force: true });
      }

      // After cleanup, reuse succeeds again.
      await expect(preparePackageSkillHome(request, workspace)).resolves.toEqual(
        env,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects symlinks on settings.json during initial materialization and reuse", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "maister-psh-settings-")),
    );

    try {
      const runId = "run-legacy-1";
      const nodeAttemptId = "attempt-1";
      const cwd = path.join(root, "checkout");
      const runDir = path.join(root, "runs", runId);
      const capDir = path.join(
        cwd,
        ".maister",
        "capabilities",
        runId,
        nodeAttemptId,
      );
      const skillsDir = path.join(capDir, "package-skills");

      await mkdir(path.join(skillsDir, "review"), { recursive: true });
      await mkdir(runDir, { recursive: true });
      await writeFile(
        path.join(skillsDir, "review", "SKILL.md"),
        "# Review\n",
        "utf8",
      );
      const settingsText = '{"permissions":{"allow":[]}}\n';
      const settingsDigest = sha256(settingsText);
      const skillsDigest = await packageSkillTreeDigest(skillsDir);

      // 1. Symlinked adapter-settings.json in source must be refused.
      const externalSettings = path.join(root, "external-settings.json");

      await writeFile(externalSettings, settingsText, "utf8");
      await symlink(externalSettings, path.join(capDir, "adapter-settings.json"));

      const request = {
        executionWorkspaceId: "ws_legacy_1",
        stepId: "step-legacy",
        nodeAttemptId,
        executor: { agent: "claude", model: "claude-sonnet-4-6" },
        packageSkillView: { skillsDigest, settingsDigest },
      } as StartSessionRequest;
      const workspace: WorkspaceResolution = {
        executionWorkspaceId: "ws_legacy_1",
        projectSlug: "demo",
        runId,
        cwd,
        runDir,
        logPath: path.join(runDir, "step.log"),
        contextMounts: [],
      };

      await expect(
        preparePackageSkillHome(request, workspace),
      ).rejects.toMatchObject(INTEGRITY_FAILURE);

      // Replace with regular file -> materialization succeeds.
      await unlink(path.join(capDir, "adapter-settings.json"));
      await writeFile(
        path.join(capDir, "adapter-settings.json"),
        settingsText,
        "utf8",
      );
      const env = await preparePackageSkillHome(request, workspace);

      await expect(preparePackageSkillHome(request, workspace)).resolves.toEqual(
        env,
      );

      // 2. Replacing materialized settings.json with a symlink (even matching digest!) must fail reuse.
      const publishedSettings = path.join(env.CLAUDE_CONFIG_DIR!, "settings.json");

      await unlink(publishedSettings);
      await symlink(externalSettings, publishedSettings);
      await expect(
        preparePackageSkillHome(request, workspace),
      ).rejects.toMatchObject(INTEGRITY_FAILURE);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects forbidden segments at depth 0 inside skills and protected Codex homes", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "maister-psh-depth0-")),
    );

    try {
      // 1. Legacy packageSkillView with top-level skills/hooks, skills/hooks.json, or skills/agents.
      for (const forbidden of ["hooks", "hooks.json", "agents"]) {
        const runId = `run-d0-${forbidden.replace(".", "_")}`;
        const cwd = path.join(root, runId, "checkout");
        const runDir = path.join(root, runId, "runs");
        const skillsDir = path.join(
          cwd,
          ".maister",
          "capabilities",
          runId,
          "attempt-1",
          "package-skills",
        );

        await mkdir(skillsDir, { recursive: true });
        await mkdir(runDir, { recursive: true });
        if (forbidden.endsWith(".json")) {
          await writeFile(path.join(skillsDir, forbidden), "{}", "utf8");
        } else {
          await mkdir(path.join(skillsDir, forbidden), { recursive: true });
          await writeFile(
            path.join(skillsDir, forbidden, "SKILL.md"),
            "# Sneaky\n",
            "utf8",
          );
        }
        const skillsDigest = await packageSkillTreeDigest(skillsDir);

        await expect(
          preparePackageSkillHome(
            {
              executionWorkspaceId: "ws_d0",
              stepId: "step-d0",
              nodeAttemptId: "attempt-1",
              executor: { agent: "claude", model: "claude-sonnet-4-6" },
              packageSkillView: { skillsDigest },
            } as StartSessionRequest,
            {
              executionWorkspaceId: "ws_d0",
              projectSlug: "demo",
              runId,
              cwd,
              runDir,
              logPath: path.join(runDir, "step.log"),
              contextMounts: [],
            },
          ),
        ).rejects.toMatchObject(INTEGRITY_FAILURE);
      }

      // 2. Protected Codex view rejects forbidden top-level entries inside skills/ and CODEX_HOME.
      const codexHomePath = path.join(root, "codex-home");

      await mkdir(codexHomePath, { mode: 0o700 });
      const codexHome = await assertCanonicalDirectoryNoFollow(codexHomePath);

      const { request, workspace, digest } = await createAddressedFixture(
        path.join(root, "codex-src"),
        "hooks",
      );

      // Even if a skill slug were named "hooks", depth === 0 enforcement rejects it.
      await expect(
        prepareProtectedCodexSkills(request, workspace, codexHome),
      ).rejects.toMatchObject(INTEGRITY_FAILURE);

      // Valid skill succeeds in protected Codex home.
      const good = await createAddressedFixture(
        path.join(root, "codex-good"),
        "reviewed",
      );

      await prepareProtectedCodexSkills(good.request, good.workspace, codexHome);
      await assertProtectedCodexSkillView(codexHome, [
        { slug: "reviewed", treeDigest: good.digest },
      ]);

      // Smuggling a top-level `hooks` dir into CODEX_HOME fails assertProtectedCodexSkillView.
      await mkdir(path.join(codexHome.realPath, "hooks"), { mode: 0o700 });
      await expect(
        assertProtectedCodexSkillView(codexHome, [
          { slug: "reviewed", treeDigest: good.digest },
        ]),
      ).rejects.toMatchObject(INTEGRITY_FAILURE);
      await rm(path.join(codexHome.realPath, "hooks"), { recursive: true });

      // Smuggling `skills/agents` fails verifyPublishedSkillView inside assertProtectedCodexSkillView.
      await mkdir(path.join(codexHome.realPath, "skills", "agents"), {
        mode: 0o700,
      });
      await expect(
        assertProtectedCodexSkillView(codexHome, [
          { slug: "reviewed", treeDigest: good.digest },
        ]),
      ).rejects.toMatchObject(INTEGRITY_FAILURE);

      // Unused reference check to keep TypeScript happy.
      expect(digest).toHaveLength(64);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("normalizes EACCES and concurrent EEXIST/ENOTEMPTY races into package_skill_view_integrity", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "maister-psh-races-")),
    );
    const lockedDir = path.join(root, "locked-run");

    try {
      // 1. Concurrent preparePackageSkillHome race on the same logicalOwner:
      // either both succeed cleanly or the loser receives package_skill_view_integrity (never raw ENOTEMPTY/EEXIST).
      const { request, workspace } = await createAddressedFixture(root);
      const settled = await Promise.allSettled([
        preparePackageSkillHome(request, workspace),
        preparePackageSkillHome(request, workspace),
        preparePackageSkillHome(request, workspace),
      ]);

      expect(settled.some((r) => r.status === "fulfilled")).toBe(true);
      for (const result of settled) {
        if (result.status === "rejected") {
          expect(result.reason).toMatchObject(INTEGRITY_FAILURE);
        }
      }

      // 2. EACCES on unreadable adapter-homes directory normalizes to package_skill_view_integrity
      // (skip permission assertion when running as root since UID 0 bypasses DAC).
      if (process.getuid?.() !== 0) {
        const { request: req2, workspace: ws2 } = await createAddressedFixture(
          path.join(root, "eacces-case"),
        );

        await mkdir(lockedDir, { mode: 0o700 });
        await chmod(lockedDir, 0o000);
        await expect(
          preparePackageSkillHome(req2, { ...ws2, runDir: lockedDir }),
        ).rejects.toMatchObject(INTEGRITY_FAILURE);
      }
    } finally {
      await chmod(lockedDir, 0o700).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects unexpected sibling entries directly inside a suffixed adapter home on reuse (gemini)", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "maister-psh-gemini-home-")),
    );
    const fakeHome = path.join(root, "home");

    await mkdir(fakeHome, { recursive: true });
    vi.stubEnv("HOME", fakeHome);

    try {
      const fixture = await createAddressedFixture(root);
      const request: StartSessionRequest = {
        ...fixture.request,
        executor: { agent: "gemini", model: "gemini-2.5-pro" },
      };
      const env = await preparePackageSkillHome(request, fixture.workspace);
      const geminiHome = env.GEMINI_CLI_HOME!;

      // Clean reuse with only `.gemini` in GEMINI_CLI_HOME succeeds.
      await expect(
        preparePackageSkillHome(request, fixture.workspace),
      ).resolves.toEqual(env);

      // Unexpected sibling file directly under GEMINI_CLI_HOME must be rejected.
      const rogueFile = path.join(geminiHome, ".bashrc");

      await writeFile(rogueFile, "export PWNED=1\n", "utf8");
      await expect(
        preparePackageSkillHome(request, fixture.workspace),
      ).rejects.toMatchObject(INTEGRITY_FAILURE);
      await rm(rogueFile, { force: true });

      // Unexpected sibling symlink directly under GEMINI_CLI_HOME must be rejected.
      const outside = path.join(root, "outside-target");
      const rogueLink = path.join(geminiHome, "escape");

      await writeFile(outside, "data", "utf8");
      await symlink(outside, rogueLink);
      await expect(
        preparePackageSkillHome(request, fixture.workspace),
      ).rejects.toMatchObject(INTEGRITY_FAILURE);
      await unlink(rogueLink);

      // After cleanup, reuse succeeds again.
      await expect(
        preparePackageSkillHome(request, fixture.workspace),
      ).resolves.toEqual(env);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});
