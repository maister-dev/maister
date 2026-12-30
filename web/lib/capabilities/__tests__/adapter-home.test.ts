import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  materializeAdapterCapabilityHome,
  materializeFlowAuthoringSkill,
  materializeOperationalAdapterCapabilityHome,
  materializeSubagentDefinition,
} from "@/lib/capabilities/adapter-home";
import { workspacePackageSkillsPrompt } from "@/lib/capabilities/package-skills";
import { releaseAgentMaterialization } from "@/lib/agents/materialization-manifest";

let base: string;
let work: string; // worktree
let pkg: string; // installed bundle dir
let codexGlobal: string; // fake ~/.codex

beforeEach(async () => {
  // realpath so the macOS /var -> /private/var tmp symlink does not trip the
  // in-worktree path-safety checks (production worktrees are not symlinked).
  base = await realpath(await mkdtemp(path.join(tmpdir(), "adapter-home-")));
  work = path.join(base, "worktree");
  pkg = path.join(base, "pkg");
  codexGlobal = path.join(base, "codex-global");

  await mkdir(work, { recursive: true });
  await mkdir(path.join(pkg, "skills", "aif-plan"), { recursive: true });
  await writeFile(
    path.join(pkg, "skills", "aif-plan", "SKILL.md"),
    "PROJECT aif-plan",
  );
  await mkdir(path.join(pkg, "agents"), { recursive: true });
  await writeFile(path.join(pkg, "agents", "helper.md"), "PROJECT helper");

  await mkdir(path.join(codexGlobal, "skills", "coding-style"), {
    recursive: true,
  });
  await writeFile(
    path.join(codexGlobal, "skills", "coding-style", "SKILL.md"),
    "GLOBAL coding-style",
  );
  await writeFile(path.join(codexGlobal, "auth.json"), "{}");
  await writeFile(path.join(codexGlobal, "config.toml"), "x = 1");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("materializeAdapterCapabilityHome — per-adapter target (FR-C1/C2)", () => {
  it("projects both owners into the same Codex home without changing installed skills", async () => {
    const second = path.join(base, "other");
    const source = "---\nname: aif-plan\ndescription: Plan\n---\nRead plan";
    const skill = path.join("skills", "aif-plan", "SKILL.md");

    await mkdir(path.join(second, "skills", "aif-plan"), { recursive: true });
    await writeFile(path.join(pkg, skill), source);
    await writeFile(path.join(second, skill), source + " (second)");
    const result = await materializeAdapterCapabilityHome({
      agent: "codex",
      worktreePath: work,
      runId: "owners",
      installedPaths: [pkg, second],
      skillPackages: new Map([
        [pkg, "aif"],
        [second, "other"],
      ]),
      codexGlobalHome: codexGlobal,
    });
    const prompt = await workspacePackageSkillsPrompt(work, "owners");

    for (const owner of ["aif", "other"]) {
      const alias = `${owner}-s-aif-plan`;
      const native = path.join(
        result.env.CODEX_HOME,
        "skills",
        alias,
        "SKILL.md",
      );
      const relative = `.maister/capabilities/owners/package-skills/${alias}/SKILL.md`;
      const content = await readFile(native, "utf8");

      expect(content).toContain(`name: ${alias}`);
      expect(content).toContain(
        owner === "other" ? "Read plan (second)" : "Read plan",
      );
      expect(prompt).toContain(relative);
      expect(await readFile(path.join(work, relative), "utf8")).toBe(content);
    }
    expect(await readFile(path.join(pkg, skill), "utf8")).toBe(source);
    await expect(
      lstat(path.join(result.env.CODEX_HOME, "skills", "aif-plan")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["claude", "codex", "gemini", "opencode", "mimo", "agy"] as const)(
    "%s exposes the pinned skill and its references inside the operational checkout",
    async (agent) => {
      const runtime = path.join(base, "private-runtime");
      const references = path.join(pkg, "skills", "aif-plan", "references");

      await mkdir(runtime);
      await mkdir(references);
      await writeFile(path.join(references, "checks.md"), "PACKAGE checks");
      await mkdir(path.join(pkg, "skills", "other"));
      await writeFile(path.join(pkg, "skills", "other", "SKILL.md"), "PRIVATE");
      const result = await materializeOperationalAdapterCapabilityHome({
        agent,
        worktreePath: work,
        runtimePath: runtime,
        runId: "run",
        installedPaths: [pkg],
        skillPackages: new Map([[pkg, "core"]]),
        selectedSkills: ["aif-plan"],
        inlineSkill: "aif-plan",
        codexGlobalHome: codexGlobal,
      });
      expect(result.inlineInstructions).toBe("PROJECT aif-plan");
      const relative =
        ".maister/capabilities/run/package-skills/core-s-aif-plan";

      expect(result.packageSkills).toEqual([
        { packageName: "core", slug: "aif-plan", alias: "core-s-aif-plan" },
      ]);
      await expect(
        lstat(path.join(work, path.dirname(relative), "core-s-other")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(await workspacePackageSkillsPrompt(work, "run")).toContain(
        `${relative}/SKILL.md`,
      );
      expect(
        await readFile(path.join(work, relative, "SKILL.md"), "utf8"),
      ).toBe("PROJECT aif-plan");
      expect(
        await readFile(
          path.join(work, relative, "references/checks.md"),
          "utf8",
        ),
      ).toBe("PACKAGE checks");
      for (const redirect of Object.values(result.env)) {
        expect(path.relative(runtime, redirect)).not.toMatch(/^\.\./);
      }
      await expect(
        lstat(path.join(work, relative, "auth.json")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      await releaseAgentMaterialization(work, "run");
      await expect(lstat(path.join(work, relative))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("claude (cwd-dir): copies bundle skills and subagents into worktree .claude/, no redirect env", async () => {
    const res = await materializeAdapterCapabilityHome({
      agent: "claude",
      worktreePath: work,
      runId: "r1",
      installedPaths: [pkg],
    });

    expect(res.env).toEqual({});
    expect(
      await readFile(
        path.join(work, ".claude", "skills", "aif-plan", "SKILL.md"),
        "utf8",
      ),
    ).toBe("PROJECT aif-plan");
    expect(
      await readFile(path.join(work, ".claude", "agents", "helper.md"), "utf8"),
    ).toBe("PROJECT helper");
    const gitignore = await readFile(path.join(work, ".gitignore"), "utf8");

    expect(gitignore).toContain("/.claude/skills/aif-plan");
    expect(gitignore).toContain("/.claude/agents/helper.md");
    expect(gitignore).not.toContain("/.claude/skills/\n");
  });

  it("claude package capability roots materialize capability subagents", async () => {
    const capRoot = path.join(pkg, "capability", "review");

    await mkdir(path.join(capRoot, "skills", "aif-review"), {
      recursive: true,
    });
    await writeFile(
      path.join(capRoot, "skills", "aif-review", "SKILL.md"),
      "PROJECT aif-review",
    );
    await mkdir(path.join(capRoot, "agents"), { recursive: true });
    await writeFile(
      path.join(capRoot, "agents", "reviewer.md"),
      "capability subagent",
    );

    const res = await materializeAdapterCapabilityHome({
      agent: "claude",
      worktreePath: work,
      runId: "r1",
      installedPaths: [capRoot],
    });

    expect(res.env).toEqual({});
    expect(
      await readFile(
        path.join(work, ".claude", "skills", "aif-review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("PROJECT aif-review");
    expect(
      await readFile(
        path.join(work, ".claude", "agents", "reviewer.md"),
        "utf8",
      ),
    ).toBe("capability subagent");
  });

  it("claude preserves user-owned same-name skills and subagents", async () => {
    await mkdir(path.join(work, ".claude", "skills", "aif-plan"), {
      recursive: true,
    });
    await writeFile(
      path.join(work, ".claude", "skills", "aif-plan", "SKILL.md"),
      "USER aif-plan",
    );
    await mkdir(path.join(work, ".claude", "agents"), { recursive: true });
    await writeFile(
      path.join(work, ".claude", "agents", "helper.md"),
      "USER helper",
    );

    await materializeAdapterCapabilityHome({
      agent: "claude",
      worktreePath: work,
      runId: "r1",
      installedPaths: [pkg],
    });

    expect(
      await readFile(
        path.join(work, ".claude", "skills", "aif-plan", "SKILL.md"),
        "utf8",
      ),
    ).toBe("USER aif-plan");
    expect(
      await readFile(path.join(work, ".claude", "agents", "helper.md"), "utf8"),
    ).toBe("USER helper");
    await expect(
      readFile(
        path.join(
          work,
          ".maister/capabilities/r1/package-skills/aif-plan/SKILL.md",
        ),
        "utf8",
      ),
    ).resolves.toBe("PROJECT aif-plan");
  });

  it("refuses to substitute a repository skill for a selected package alias", async () => {
    const target = path.join(work, ".claude", "skills", "aif-s-aif-plan");

    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "SKILL.md"), "USER");
    await expect(
      materializeAdapterCapabilityHome({
        agent: "claude",
        worktreePath: work,
        runId: "conflict",
        installedPaths: [pkg],
        skillPackages: new Map([[pkg, "aif"]]),
      }),
    ).rejects.toThrow(/conflicts with a repository skill/);
    expect(await readFile(path.join(target, "SKILL.md"), "utf8")).toBe("USER");
  });

  it("refuses an escaping companion link before advertising the package skill", async () => {
    const secret = path.join(codexGlobal, "auth.json");

    await symlink(secret, path.join(pkg, "skills", "aif-plan", "reference.md"));
    await expect(
      materializeAdapterCapabilityHome({
        agent: "codex",
        worktreePath: work,
        runId: "r1",
        installedPaths: [pkg],
        codexGlobalHome: codexGlobal,
      }),
    ).rejects.toThrow(/symlink or special file/);
    await releaseAgentMaterialization(work, "r1");
    await expect(workspacePackageSkillsPrompt(work, "r1")).resolves.toBe("");
  });

  it("codex (home-redirect): composes CODEX_HOME with symlinked global auth/config + global skills + project skills", async () => {
    const res = await materializeAdapterCapabilityHome({
      agent: "codex",
      worktreePath: work,
      runId: "r1",
      installedPaths: [pkg],
      codexGlobalHome: codexGlobal,
    });

    const home = res.env.CODEX_HOME;

    expect(home).toBeTruthy();
    expect((await lstat(path.join(home, "auth.json"))).isSymbolicLink()).toBe(
      true,
    );
    expect((await lstat(path.join(home, "config.toml"))).isSymbolicLink()).toBe(
      true,
    );
    // global skill restored via symlink
    expect(
      (await lstat(path.join(home, "skills", "coding-style"))).isSymbolicLink(),
    ).toBe(true);
    // project skill materialized
    expect(
      await readFile(path.join(home, "skills", "aif-plan", "SKILL.md"), "utf8"),
    ).toBe("PROJECT aif-plan");
  });

  it("codex: a project skill WINS over a same-named global skill", async () => {
    await mkdir(path.join(codexGlobal, "skills", "aif-plan"), {
      recursive: true,
    });
    await writeFile(
      path.join(codexGlobal, "skills", "aif-plan", "SKILL.md"),
      "GLOBAL aif-plan",
    );

    const res = await materializeAdapterCapabilityHome({
      agent: "codex",
      worktreePath: work,
      runId: "r1",
      installedPaths: [pkg],
      codexGlobalHome: codexGlobal,
    });
    const dest = path.join(res.env.CODEX_HOME, "skills", "aif-plan");

    // project wins → a real dir (not the global symlink), with project content
    expect((await lstat(dest)).isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(dest, "SKILL.md"), "utf8")).toBe(
      "PROJECT aif-plan",
    );
  });

  it.each([
    ["codex", "codex-home", "CODEX_HOME"],
    ["opencode", "opencode-home", "OPENCODE_CONFIG_DIR"],
    ["mimo", "mimo-home", "XDG_CONFIG_HOME"],
  ] as const)(
    "%s leaves an interrupted unleased legacy home untouched",
    async (agent, legacyDirectory, envKey) => {
      const runId = `interrupted-${agent}`;
      const legacyHome = path.join(
        work,
        ".maister",
        "capabilities",
        runId,
        legacyDirectory,
      );
      const recordPath = path.join(
        work,
        ".maister",
        "agent-materialization",
        "runs",
        `${runId}.json`,
      );

      await mkdir(legacyHome, { recursive: true });
      await writeFile(path.join(legacyHome, "keep.txt"), "user-content");
      await mkdir(path.dirname(recordPath), { recursive: true });
      await writeFile(
        recordPath,
        JSON.stringify({
          version: 1,
          runId,
          state: "preparing",
          paths: [`.maister/capabilities/${runId}/${legacyDirectory}`],
        }),
      );

      const result = await materializeAdapterCapabilityHome({
        agent,
        worktreePath: work,
        runId,
        installedPaths: [pkg],
        codexGlobalHome: codexGlobal,
      });
      const ownedHome = result.env[envKey];

      expect(ownedHome).toContain(`${legacyDirectory}-`);
      expect(ownedHome).not.toBe(legacyHome);
      await expect(
        readFile(path.join(legacyHome, "keep.txt"), "utf8"),
      ).resolves.toBe("user-content");

      await releaseAgentMaterialization(work, runId);

      await expect(lstat(ownedHome)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        readFile(path.join(legacyHome, "keep.txt"), "utf8"),
      ).resolves.toBe("user-content");
    },
  );

  it("gemini (cwd-dir): materializes project skills into worktree .gemini without redirecting native auth", async () => {
    const res = await materializeAdapterCapabilityHome({
      agent: "gemini",
      worktreePath: work,
      runId: "r1",
      installedPaths: [pkg],
    });

    expect(res.env).toEqual({});
    expect(
      await readFile(
        path.join(work, ".gemini", "skills", "aif-plan", "SKILL.md"),
        "utf8",
      ),
    ).toBe("PROJECT aif-plan");
    expect(await readFile(path.join(work, ".gitignore"), "utf8")).toContain(
      "/.gemini/skills/aif-plan",
    );
    await expect(
      lstat(path.join(work, ".gemini", "agents", "helper.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("agy (cwd-dir): materializes leased skills into .agents/skills/ and preserves repo-tracked .agents/skills/*", async () => {
    const repoSkill = path.join(
      work,
      ".agents",
      "skills",
      "repo-tracked-skill",
      "SKILL.md",
    );

    await mkdir(path.dirname(repoSkill), { recursive: true });
    await writeFile(repoSkill, "REPO TRACKED SKILL");

    const res = await materializeAdapterCapabilityHome({
      agent: "agy",
      worktreePath: work,
      runId: "r-agy",
      installedPaths: [pkg],
    });

    expect(res.env).toEqual({});
    expect(
      await readFile(
        path.join(work, ".agents", "skills", "aif-plan", "SKILL.md"),
        "utf8",
      ),
    ).toBe("PROJECT aif-plan");
    const gitignore = await readFile(path.join(work, ".gitignore"), "utf8");

    expect(gitignore).toContain("/.agents/skills/aif-plan");
    expect(gitignore).not.toContain("/.agents/skills/repo-tracked-skill");
    await expect(
      lstat(path.join(work, ".agents", "agents", "helper.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    await releaseAgentMaterialization(work, "r-agy");
    await expect(
      lstat(path.join(work, ".agents", "skills", "aif-plan")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(repoSkill, "utf8")).toBe("REPO TRACKED SKILL");
  });

  it("agy (cwd-dir): preserves a same-name repo-tracked .agents/skills/aif-plan, refuses symlinked .agents/skills, and materializes Studio flow-authoring", async () => {
    const existingSameName = path.join(
      work,
      ".agents",
      "skills",
      "aif-plan",
      "SKILL.md",
    );

    await mkdir(path.dirname(existingSameName), { recursive: true });
    await writeFile(existingSameName, "USER OWNED aif-plan");

    await materializeAdapterCapabilityHome({
      agent: "agy",
      worktreePath: work,
      runId: "r-agy-same",
      installedPaths: [pkg],
    });
    expect(await readFile(existingSameName, "utf8")).toBe(
      "USER OWNED aif-plan",
    );
    await releaseAgentMaterialization(work, "r-agy-same");
    expect(await readFile(existingSameName, "utf8")).toBe(
      "USER OWNED aif-plan",
    );

    const symWork = path.join(base, "agy-sym-worktree");
    const outside = path.join(base, "agy-outside");

    await mkdir(path.join(symWork, ".agents"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(symWork, ".agents", "skills"));

    await expect(
      materializeAdapterCapabilityHome({
        agent: "agy",
        worktreePath: symWork,
        runId: "r-agy-sym",
        installedPaths: [pkg],
      }),
    ).rejects.toThrow(/symlinked path component/);
    await expect(lstat(path.join(outside, "aif-plan"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const studioWork = path.join(base, "agy-studio-pkg");

    await mkdir(studioWork, { recursive: true });
    const authoring = await materializeFlowAuthoringSkill({
      agent: "agy",
      worktreePath: studioWork,
      runId: "r-agy-studio",
    });

    expect(authoring.env).toEqual({});
    expect(
      await readFile(
        path.join(
          studioWork,
          ".agents",
          "skills",
          "flow-authoring",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toContain("flow-authoring");
    // Studio local packages rely on `.git/info/exclude`; never mutate `.gitignore`.
    await expect(
      lstat(path.join(studioWork, ".gitignore")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    await releaseAgentMaterialization(studioWork, "r-agy-studio");
    await expect(
      lstat(path.join(studioWork, ".agents", "skills", "flow-authoring")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to materialize through a symlinked adapter root", async () => {
    const outside = path.join(base, "outside");

    await mkdir(outside, { recursive: true });
    await mkdir(path.join(work, ".claude"), { recursive: true });
    await symlink(outside, path.join(work, ".claude", "skills"));

    await expect(
      materializeAdapterCapabilityHome({
        agent: "claude",
        worktreePath: work,
        runId: "r1",
        installedPaths: [pkg],
      }),
    ).rejects.toThrow(/symlinked path component/);
    await expect(lstat(path.join(outside, "aif-plan"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("materializeSubagentDefinition (FR-C4)", () => {
  it("writes .claude/agents/<stem>.md from a package-qualified id", async () => {
    const target = await materializeSubagentDefinition({
      worktreePath: work,
      runId: "subagent-run",
      agentId: "test-pkg:reviewer",
      source: "AGENT BODY",
    });

    expect(target).toBe(path.join(work, ".claude", "agents", "reviewer.md"));
    expect(await readFile(target, "utf8")).toBe("AGENT BODY");
    expect(await readFile(path.join(work, ".gitignore"), "utf8")).toContain(
      "/.claude/agents/reviewer.md",
    );
  });

  it("refuses a symlinked .claude path before writing a subagent definition", async () => {
    const outside = path.join(base, "outside");

    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(work, ".claude"));

    await expect(
      materializeSubagentDefinition({
        worktreePath: work,
        runId: "subagent-run",
        agentId: "test-pkg:reviewer",
        source: "AGENT BODY",
      }),
    ).rejects.toThrow(/symlinked path component/);
    await expect(
      readFile(path.join(outside, "agents", "reviewer.md")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("records an owned definition for terminal cleanup", async () => {
    const target = await materializeSubagentDefinition({
      worktreePath: work,
      runId: "subagent-run",
      agentId: "test-pkg:reviewer",
      source: "AGENT BODY",
    });

    await releaseAgentMaterialization(work, "subagent-run");

    await expect(readFile(target, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("preserves a user-owned definition with the same stem", async () => {
    const target = path.join(work, ".claude", "agents", "reviewer.md");

    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "USER BODY");

    await expect(
      materializeSubagentDefinition({
        worktreePath: work,
        runId: "subagent-run",
        agentId: "test-pkg:reviewer",
        source: "AGENT BODY",
      }),
    ).rejects.toThrow(/user-owned subagent definition/);
    await expect(readFile(target, "utf8")).resolves.toBe("USER BODY");
  });
});

describe("selected skill byte integrity and collision refusal (F18)", () => {
  it("refuses repo-native and peer-leased skill collisions on cwd-dir adapters and replaces stale bytes in reused opencode homes", async () => {
    const { packageSkillTreeDigest } = await import(
      "../../../../runtime/package-skill-tree"
    );
    const pinnedDir = path.join(base, "pinned-skill-src", "review-skill");

    await mkdir(pinnedDir, { recursive: true });
    await writeFile(
      path.join(pinnedDir, "SKILL.md"),
      "---\nname: review-skill\n---\nPINNED-V1\n",
    );
    const pinnedDigest = await packageSkillTreeDigest(pinnedDir);
    const selectedSkill = {
      packageName: "ops-pkg",
      attachmentId: "att-1",
      packageInstallId: "inst-1",
      resolvedRevision: "rev-1",
      bundleId: "cap-1",
      bundleImportId: "imp-1",
      slug: "review-skill",
      sourceDir: pinnedDir,
      treeDigest: pinnedDigest,
    };

    // 1. Repo-native skill at .claude/skills/review-skill must NOT silently shadow the pinned digest.
    const repoCollisionWork = path.join(base, "f18-repo-collision");

    await mkdir(path.join(repoCollisionWork, ".claude", "skills", "review-skill"), {
      recursive: true,
    });
    await writeFile(
      path.join(repoCollisionWork, ".claude", "skills", "review-skill", "SKILL.md"),
      "REPO-NATIVE-SHADOW\n",
    );

    await expect(
      materializeAdapterCapabilityHome({
        agent: "claude",
        worktreePath: repoCollisionWork,
        runId: "run-f18-1",
        installedPaths: [],
        resolvedSelectedSkills: [selectedSkill],
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "selected_skill_collision", slug: "review-skill" },
    });

    // 2. Peer-run leased skill at .claude/skills/review-skill with different bytes must also fail closed.
    const peerWork = path.join(base, "f18-peer-lease");
    const peerSkillSrc = path.join(base, "peer-skill-src", "review-skill");

    await mkdir(peerWork, { recursive: true });
    await mkdir(peerSkillSrc, { recursive: true });
    await writeFile(
      path.join(peerSkillSrc, "SKILL.md"),
      "---\nname: review-skill\n---\nPEER-BYTES\n",
    );
    const peerDigest = await packageSkillTreeDigest(peerSkillSrc);

    await materializeAdapterCapabilityHome({
      agent: "claude",
      worktreePath: peerWork,
      runId: "run-peer-a",
      installedPaths: [],
      resolvedSelectedSkills: [
        { ...selectedSkill, sourceDir: peerSkillSrc, treeDigest: peerDigest },
      ],
    });
    await expect(
      materializeAdapterCapabilityHome({
        agent: "claude",
        worktreePath: peerWork,
        runId: "run-peer-b",
        installedPaths: [],
        resolvedSelectedSkills: [selectedSkill],
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "selected_skill_collision", slug: "review-skill" },
    });

    // 3. Reused opencode private home replaces stale bytes and verifies exact digest.
    const opencodeWork = path.join(base, "f18-opencode");

    await mkdir(opencodeWork, { recursive: true });
    const first = await materializeAdapterCapabilityHome({
      agent: "opencode",
      worktreePath: opencodeWork,
      runId: "run-opencode-1",
      installedPaths: [],
      resolvedSelectedSkills: [selectedSkill],
    });
    const homeDir = first.env.OPENCODE_CONFIG_DIR!;

    // Tamper with the reused home's skill bytes, then re-materialize on the same run.
    await writeFile(
      path.join(homeDir, "skills", "review-skill", "SKILL.md"),
      "STALE-BYTES\n",
    );
    await materializeAdapterCapabilityHome({
      agent: "opencode",
      worktreePath: opencodeWork,
      runId: "run-opencode-1",
      installedPaths: [],
      resolvedSelectedSkills: [selectedSkill],
    });
    expect(
      await readFile(
        path.join(homeDir, "skills", "review-skill", "SKILL.md"),
        "utf8",
      ),
    ).toContain("PINNED-V1");
  });
});
