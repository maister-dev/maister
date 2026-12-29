import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, inArray } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  forkElementToDefault,
  forkElementToNewLocal,
  forkPackageToLocal,
} from "@/lib/local-packages/fork";
import { gitCommitWorkingDir } from "@/lib/local-packages/git";
import {
  parsePackageManifest,
  validatePackageManifestYaml,
} from "@/lib/local-packages/manifest";
import { localPackageWorkingDir } from "@/lib/local-packages/paths";
import {
  ensureDefaultLocalPackage,
  exportWorkingDir,
  getDefaultLocalPackage,
  getLocalPackage,
  listFiles,
  readFileContent,
  stampLastCutInstall,
  writeWorkingDirFile,
} from "@/lib/local-packages/service";
import { installPackageRevision } from "@/lib/packages/attach";
import { getAccessibleProjects } from "@/lib/queries/platform-flows";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

// FIXME(any): dual drizzle peer-dep variants (matches service.integration.test.ts).
const schema = schemaModule as unknown as Record<string, any>;

let container: StartedPostgresTestDb["container"];
let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schemaModule>;
let homeDir: string;
let originalHome: string | undefined;
let originalDbUrl: string | undefined;
let userId: string;
let sourceInstallId: string;
let sourcePkgDir: string;

const FLOW_YAML = (name: string, marker = "hi"): string =>
  `schemaVersion: 1\nname: ${name}\ncompat:\n  engine_min: 1.1.0\nnodes:\n  - id: s1\n    type: cli\n    action:\n      command: echo ${marker}\n    transitions:\n      success: done\n`;

// A fixture package on disk: two flows, a skill bundle, an agent .md, a rule.
async function buildSourcePackage(root: string): Promise<void> {
  for (const f of ["flow-a", "flow-b"]) {
    await mkdir(join(root, `flows/${f}`), { recursive: true });
    await writeFile(join(root, `flows/${f}/flow.yaml`), FLOW_YAML(f));
  }
  // A flow whose flow.yaml `name` ("aif-dev") differs from its directory
  // basename ("dev") — the common `id: aif-dev, path: flows/dev` case the
  // installer's id===flow.yaml.name check enforces.
  await mkdir(join(root, "flows/dev"), { recursive: true });
  await writeFile(join(root, "flows/dev/flow.yaml"), FLOW_YAML("aif-dev"));
  await mkdir(join(root, "skills/skill-one"), { recursive: true });
  // A SKILL.md and an agent `.md` are both content-gated at cut time
  // (validatePackageArtifacts), so the bodies carry the required frontmatter.
  // `rules/` stays freeform — no commit-time content contract.
  await writeFile(
    join(root, "skills/skill-one/SKILL.md"),
    `---
name: skill-one
description: A skill
---
skill body
`,
  );
  await mkdir(join(root, "agents"), { recursive: true });
  await writeFile(
    join(root, "agents/agent-one.md"),
    `---
name: agent-one
description: An agent
workspace: repo_read
mode: session
triggers: [manual]
risk_tier: read_only
---
agent body
`,
  );
  await mkdir(join(root, "rules"), { recursive: true });
  await writeFile(join(root, "rules/rule-one.md"), "rule body\n");
  await writeFile(
    join(root, "maister-package.yaml"),
    `schemaVersion: 1
name: srcpkg
flows:
  - { id: flow-a, path: flows/flow-a }
  - { id: flow-b, path: flows/flow-b }
  - { id: aif-dev, path: flows/dev }
capabilities: []
`,
  );
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "forkcut_test",
  });
  container = testDatabase.container;
  db = testDatabase.db;

  // Working dirs + the package cache resolve under ~/.maister — point HOME at a
  // temp dir. getAccessibleProjects uses the global getDb() → point DB_URL at
  // the same container (closeDb() in afterAll before stopping it).
  homeDir = await mkdtemp(join(tmpdir(), "forkcut-int-home-"));
  originalHome = process.env.HOME;
  process.env.HOME = homeDir;
  originalDbUrl = process.env.DB_URL;
  process.env.DB_URL = container.getConnectionUri();

  userId = randomUUID();
  await db
    .insert(schema.users)
    .values({ id: userId, email: `u-${userId}@x.test`, name: "Fork Author" });

  sourcePkgDir = await mkdtemp(join(tmpdir(), "forkcut-int-src-"));
  await buildSourcePackage(sourcePkgDir);
  const installed = await installPackageRevision({
    source: sourcePkgDir,
    version: "srcpkg/v1.0.0",
    trustStatus: "trusted_by_policy",
    db,
  });

  sourceInstallId = installed.id;
}, 180_000);

afterAll(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalDbUrl === undefined) delete process.env.DB_URL;
  else process.env.DB_URL = originalDbUrl;
  await closeDb();
  await testDatabase?.stop();
  await rm(homeDir, { recursive: true, force: true });
  await rm(sourcePkgDir, { recursive: true, force: true });
});

describe("fork to local (integration)", () => {
  it("package-level fork copies ALL source elements, records lineage, executes nothing", async () => {
    const { localPackageId } = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      // Fork dedup (A3): this test needs an isolated fork to edit/cut, so it
      // bypasses dedup — otherwise the second+ fork of one install returns the
      // shared existing fork.
      forceNew: true,
      db,
    });

    const pkg = await getLocalPackage(localPackageId, db);

    expect(pkg).not.toBeNull();
    expect(pkg!.name).toBe("srcpkg-local");
    expect(pkg!.sourceInstallId).toBe(sourceInstallId);
    expect(pkg!.sourceRef).toBe("srcpkg");
    expect(pkg!.isDefault).toBe(false);
    expect(pkg!.projectId).toBeNull();

    const files = await listFiles(pkg!);
    const paths = files.map((f) => f.path);

    // ALL source elements present.
    expect(paths).toContain("maister-package.yaml");
    expect(paths).toContain("flows/flow-a/flow.yaml");
    expect(paths).toContain("flows/flow-b/flow.yaml");
    expect(paths).toContain("skills/skill-one/SKILL.md");
    expect(paths).toContain("agents/agent-one.md");
    expect(paths).toContain("rules/rule-one.md");

    // Fresh git history (re-init'd), source `.git` not copied.
    expect((await stat(join(pkg!.workingDir, ".git"))).isDirectory()).toBe(
      true,
    );
    await expect(
      stat(join(pkg!.workingDir, "skills/skill-one/.git")),
    ).rejects.toBeTruthy();
  });

  it("dedups a second whole-package fork of one install (alreadyExists, same id); forceNew makes a fresh copy", async () => {
    // Test 1 already forked srcpkg (forceNew), so a PLAIN re-fork must return
    // an existing active fork — never a duplicate.
    const a = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      db,
    });

    expect(a.alreadyExists).toBe(true);

    const b = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      db,
    });

    expect(b.alreadyExists).toBe(true);
    expect(b.localPackageId).toBe(a.localPackageId);

    // forceNew bypasses dedup → a fresh, distinct local package.
    const fresh = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      forceNew: true,
      db,
    });

    expect(fresh.alreadyExists).toBe(false);
    expect(fresh.localPackageId).not.toBe(a.localPackageId);
  });

  it("a named (customize) fork uses the override name", async () => {
    const custom = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      forceNew: true,
      name: "srcpkg (custom)",
      db,
    });
    const pkg = await getLocalPackage(custom.localPackageId, db);

    expect(pkg).not.toBeNull();
    expect(pkg!.name).toBe("srcpkg (custom)");
    expect(pkg!.sourceInstallId).toBe(sourceInstallId);
  });

  // The user-facing shape of the DB/disk skew: a fresh DB over a persisted
  // ~/.maister/local (reinstall, a second install sharing HOME) still holds a
  // stale `<ref>-local` dir, and "Rework" answered CONFLICT for the package.
  it("forks past a stale `<ref>-local` working dir the DB does not know about", async () => {
    const staleDir = localPackageWorkingDir("stale-local");

    await mkdir(staleDir, { recursive: true });
    await writeFile(join(staleDir, "marker"), "stale fork");

    const { localPackageId } = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "stale",
      createdBy: userId,
      forceNew: true,
      db,
    });
    const pkg = await getLocalPackage(localPackageId, db);

    expect(pkg?.name).toBe("stale-local");
    expect(pkg?.slug).toBe("stale-local-2");
    await expect(readFile(join(staleDir, "marker"), "utf8")).resolves.toBe(
      "stale fork",
    );
  });

  it("element fork to a NEW local package copies just that element, no source lineage", async () => {
    const result = await forkElementToNewLocal({
      sourceInstallId,
      elementPath: "flows/flow-a",
      elementName: "flow-a",
      createdBy: userId,
      db,
    });
    const pkg = await getLocalPackage(result.localPackageId, db);

    expect(pkg).not.toBeNull();
    expect(pkg!.name).toBe("flow-a (local)");
    // A partial copy → NO whole-package lineage (fork dedup never conflates it).
    expect(pkg!.sourceInstallId).toBeNull();

    const paths = (await listFiles(pkg!)).map((f) => f.path);

    expect(paths).toContain("flows/flow-a/flow.yaml");
    expect(paths).not.toContain("flows/flow-b/flow.yaml");
    expect(paths).not.toContain("skills/skill-one/SKILL.md");
    expect(paths).not.toContain("agents/agent-one.md");

    // F2.a/F2.b: the scaffold manifest has a slug-safe `name` + display title,
    // and the copied FLOW is registered in flows[] — so the manifest is valid
    // (the forked flow is not dead weight at install time).
    const manifest = await readFileContent(pkg!, "maister-package.yaml");

    expect(validatePackageManifestYaml(manifest.content)).toEqual([]);
    const parsed = parsePackageManifest(manifest.content);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.model.name).toBe(pkg!.slug);
    expect(parsed.model.title).toBe("flow-a (local)");
    expect(parsed.model.flows).toEqual([
      { id: "flow-a", path: "flows/flow-a" },
    ]);
  });

  it("element fork derives the flow id from flow.yaml name (not the dir basename) so the package is cuttable", async () => {
    // The source flow at flows/dev has flow.yaml `name: aif-dev`. The installer
    // requires manifest id === flow.yaml.name, so a basename-derived id ("dev")
    // would fork an UNCUTTABLE package (CONFIG mismatch at cut/install).
    const result = await forkElementToNewLocal({
      sourceInstallId,
      elementPath: "flows/dev",
      elementName: "dev",
      createdBy: userId,
      db,
    });
    const pkg = await getLocalPackage(result.localPackageId, db);
    const manifest = await readFileContent(pkg!, "maister-package.yaml");

    expect(validatePackageManifestYaml(manifest.content)).toEqual([]);
    const parsed = parsePackageManifest(manifest.content);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // id MUST equal flow.yaml `name` ("aif-dev"), NOT the dir basename ("dev").
    expect(parsed.model.flows).toEqual([{ id: "aif-dev", path: "flows/dev" }]);
  });

  it("element fork rejects an escaping element path, no package created", async () => {
    await expect(
      forkElementToNewLocal({
        sourceInstallId,
        elementPath: "../escape",
        elementName: "evil",
        createdBy: userId,
        db,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  });

  it("element-level fork copies EXACTLY one element into the project default (created on first use)", async () => {
    const projectId = randomUUID();

    await db.insert(schema.projects).values({
      taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
      id: projectId,
      slug: `fork-el-${projectId.slice(0, 8)}`,
      name: "Fork Element Proj",
      repoPath: join(homeDir, `repo-${projectId.slice(0, 8)}`),
    });

    // No default package exists yet.
    expect(await getDefaultLocalPackage(projectId, db)).toBeNull();

    const { localPackageId } = await forkElementToDefault({
      projectId,
      projectName: "Fork Element Proj",
      sourceInstallId,
      elementPath: "flows/flow-a",
      createdBy: userId,
      db,
    });

    const def = await getDefaultLocalPackage(projectId, db);

    expect(def).not.toBeNull();
    expect(def!.id).toBe(localPackageId);
    expect(def!.isDefault).toBe(true);
    expect(def!.projectId).toBe(projectId);

    const paths1 = (await listFiles(def!)).map((f) => f.path);

    // EXACTLY the one element (plus the scaffold), NOT flow-b/skills/agents.
    expect(paths1).toContain("flows/flow-a/flow.yaml");
    expect(paths1).not.toContain("flows/flow-b/flow.yaml");
    expect(paths1).not.toContain("skills/skill-one/SKILL.md");
    expect(paths1).not.toContain("agents/agent-one.md");

    // A second element-fork REUSES the same default (race-safe ensure).
    const second = await forkElementToDefault({
      projectId,
      projectName: "Fork Element Proj",
      sourceInstallId,
      elementPath: "agents/agent-one.md",
      createdBy: userId,
      db,
    });

    expect(second.localPackageId).toBe(localPackageId);
    const paths2 = (await listFiles(def!)).map((f) => f.path);

    expect(paths2).toContain("flows/flow-a/flow.yaml");
    expect(paths2).toContain("agents/agent-one.md");
    // still no unrelated source content
    expect(paths2).not.toContain("flows/flow-b/flow.yaml");
  });

  it("CONCURRENT first ensureDefault converges to ONE default package; the winner's repo survives (two-racer)", async () => {
    const projectId = randomUUID();
    const projectName = "Ensure Race Proj";

    await db.insert(schema.projects).values({
      taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
      id: projectId,
      slug: `ensure-race-${projectId.slice(0, 8)}`,
      name: projectName,
      repoPath: join(homeDir, `repo-ensure-${projectId.slice(0, 8)}`),
    });

    // No default exists — BOTH racers try to CREATE it. The hardest path: the
    // insert loser must roll back ITS OWN scaffold without deleting the winner's
    // working dir (the impl comment flags exactly this data-loss hazard). Genuine
    // race: db is Pool-backed, so the two run on separate connections.
    const [a, b] = await Promise.all([
      ensureDefaultLocalPackage({
        projectId,
        projectName,
        createdBy: userId,
        db,
      }),
      ensureDefaultLocalPackage({
        projectId,
        projectName,
        createdBy: userId,
        db,
      }),
    ]);

    // Both observe the SAME single default package.
    expect(a.id).toBe(b.id);
    expect(a.isDefault).toBe(true);

    // Exactly ONE default row for the project (the (project_id) WHERE is_default
    // partial-unique arbiter held).
    const rows = (await db
      .select()
      .from(schema.localPackages)
      .where(eq(schema.localPackages.projectId, projectId))) as Array<{
      id: string;
      isDefault: boolean;
    }>;
    const defaults = rows.filter((r) => r.isDefault);

    expect(defaults).toHaveLength(1);
    expect(defaults[0].id).toBe(a.id);

    // The winner's working dir survives on disk — the loser's rollback `rm` must
    // NOT have deleted it (the data-loss hazard the per-attempt-uuid slug avoids).
    const def = await getDefaultLocalPackage(projectId, db);

    expect(def).not.toBeNull();
    await expect(stat(def!.workingDir)).resolves.toBeDefined();
  });

  it("element-fork rejects a path that escapes the source bundle, no write", async () => {
    const projectId = randomUUID();

    await db.insert(schema.projects).values({
      taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
      id: projectId,
      slug: `fork-esc-${projectId.slice(0, 8)}`,
      name: "Fork Escape Proj",
      repoPath: join(homeDir, `repo-esc-${projectId.slice(0, 8)}`),
    });

    await expect(
      forkElementToDefault({
        projectId,
        projectName: "Fork Escape Proj",
        sourceInstallId,
        elementPath: "../../etc/passwd",
        createdBy: userId,
        db,
      }),
    ).rejects.toSatisfy(
      (e: unknown) => isMaisterError(e) && e.code === "PRECONDITION",
    );

    // No default package created — the guard fired before ensureDefault.
    expect(await getDefaultLocalPackage(projectId, db)).toBeNull();
  });

  it("project validation (route guard): a non-member's getAccessibleProjects excludes the project — no write", async () => {
    const projectId = randomUUID();

    await db.insert(schema.projects).values({
      taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
      id: projectId,
      slug: `fork-priv-${projectId.slice(0, 8)}`,
      name: "Private Proj",
      repoPath: join(homeDir, `repo-priv-${projectId.slice(0, 8)}`),
    });

    const outsiderId = randomUUID();

    await db.insert(schema.users).values({
      id: outsiderId,
      email: `out-${outsiderId}@x.test`,
      name: "Outsider",
    });

    // The exact guard the route applies: the body projectId is not in the
    // caller's accessible set → the route returns 404 before forkElementToDefault.
    const accessible = await getAccessibleProjects(outsiderId, "member");

    expect(accessible.some((p) => p.id === projectId)).toBe(false);

    // Because the route never invokes the fork for an inaccessible project, no
    // default local package is ever created for it.
    expect(await getDefaultLocalPackage(projectId, db)).toBeNull();
  });
});

describe("cut version (integration)", () => {
  it("produces an immutable local-<digest> install; a later edit does NOT change it", async () => {
    // A named local package forked from the source (carries flows → installable).
    const { localPackageId } = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      // Fork dedup (A3): this test needs an isolated fork to edit/cut, so it
      // bypasses dedup — otherwise the second+ fork of one install returns the
      // shared existing fork.
      forceNew: true,
      db,
    });
    const pkg = await getLocalPackage(localPackageId, db);

    expect(pkg).not.toBeNull();

    // First cut.
    const exportDir1 = await exportWorkingDir(pkg!);
    let install1;

    try {
      install1 = await installPackageRevision({
        source: exportDir1,
        version: "local",
        trustStatus: "trusted_by_policy",
        db,
      });
    } finally {
      await rm(exportDir1, { recursive: true, force: true });
    }

    await stampLastCutInstall(pkg!.id, install1.id, db);

    expect(install1.versionLabel).toMatch(/^local-[0-9a-f]{12}$/);
    const [stamped] = await db
      .select()
      .from(schema.localPackages)
      .where(eq(schema.localPackages.id, pkg!.id));

    expect(stamped.lastCutInstallId).toBe(install1.id);

    const [row1] = await db
      .select()
      .from(schema.packageInstalls)
      .where(eq(schema.packageInstalls.id, install1.id));

    expect(row1.packageStatus).toBe("Installed");
    const cutInstalledPath = row1.installedPath as string;
    const flowABefore = await stat(
      join(cutInstalledPath, "flows/flow-a/flow.yaml"),
    );

    expect(flowABefore.isFile()).toBe(true);

    // Edit the working dir AFTER the cut.
    await writeWorkingDirFile(
      pkg!,
      "flows/flow-a/flow.yaml",
      FLOW_YAML("flow-a", "edited"),
    );

    // The first cut install is content-addressed — unchanged on disk.
    const flowAAfter = await stat(
      join(cutInstalledPath, "flows/flow-a/flow.yaml"),
    );

    expect(flowAAfter.mtimeMs).toBe(flowABefore.mtimeMs);

    // A fresh cut of the edited working dir yields a DIFFERENT install.
    const exportDir2 = await exportWorkingDir(pkg!);
    let install2;

    try {
      install2 = await installPackageRevision({
        source: exportDir2,
        version: "local",
        trustStatus: "trusted_by_policy",
        db,
      });
    } finally {
      await rm(exportDir2, { recursive: true, force: true });
    }

    expect(install2.id).not.toBe(install1.id);
    expect(install2.versionLabel).not.toBe(install1.versionLabel);
  });

  it("optional attach wires the cut install into a project", async () => {
    const { localPackageId } = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      // Fork dedup (A3): this test needs an isolated fork to edit/cut, so it
      // bypasses dedup — otherwise the second+ fork of one install returns the
      // shared existing fork.
      forceNew: true,
      db,
    });
    const pkg = await getLocalPackage(localPackageId, db);
    const exportDir = await exportWorkingDir(pkg!);
    let install;

    try {
      install = await installPackageRevision({
        source: exportDir,
        version: "local",
        trustStatus: "trusted_by_policy",
        db,
      });
    } finally {
      await rm(exportDir, { recursive: true, force: true });
    }

    const projectId = randomUUID();
    const slug = `cut-attach-${projectId.slice(0, 8)}`;

    await db.insert(schema.projects).values({
      taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
      id: projectId,
      slug,
      name: "Cut Attach Proj",
      repoPath: join(homeDir, `repo-cut-${projectId.slice(0, 8)}`),
    });

    const { attachPackage } = await import("@/lib/packages/attach");
    const attached = await attachPackage({
      projectId,
      projectSlug: slug,
      packageInstallId: install.id,
      workspaceRoot: join(homeDir, `repo-cut-${projectId.slice(0, 8)}`),
      db,
    });

    expect(attached).not.toBeNull();

    const flowRows = await db
      .select()
      .from(schema.flows)
      .where(eq(schema.flows.projectId, projectId));

    // The source carries three flows incl. `aif-dev` (flow.yaml name ≠ dir
    // basename `dev`) — a clean package-level cut + install of all three.
    expect(flowRows.map((f: any) => f.flowRefId).sort()).toEqual([
      "srcpkg-f-aif-dev",
      "srcpkg-f-flow-a",
      "srcpkg-f-flow-b",
    ]);
    for (const f of flowRows) expect(f.packageInstallId).toBe(install.id);
  });

  // ADR-132 §c (T16): "adopt in attached projects now" — eligibility is the
  // back-edge (attachment's install has source_local_package_id = this
  // package), NEVER the package name: a project attached to the UPSTREAM
  // install of the same name is not offered and stays untouched.
  it("cut + adopt advances every cut-pinned project; an upstream-pinned project is not offered and untouched", async () => {
    const { cutLocalPackageVersion, listAdoptTargetProjects } =
      await import("@/lib/local-packages/versions");
    const { attachPackage, upgradeAttachment } =
      await import("@/lib/packages/attach");

    const { localPackageId } = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      forceNew: true,
      db,
    });
    const pkg = await getLocalPackage(localPackageId, db);
    const cut1 = await cutLocalPackageVersion(pkg!, { db });

    async function makeProject(
      label: string,
      installId: string,
    ): Promise<{ projectId: string; slug: string; repoPath: string }> {
      const projectId = randomUUID();
      const slug = `${label}-${projectId.slice(0, 8)}`;
      const repoPath = join(homeDir, `repo-${slug}`);

      await db.insert(schema.projects).values({
        taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
        id: projectId,
        slug,
        name: `Adopt ${label}`,
        repoPath,
      });
      const attached = await attachPackage({
        projectId,
        projectSlug: slug,
        packageInstallId: installId,
        workspaceRoot: repoPath,
        db,
      });

      expect(attached).not.toBeNull();

      return { projectId, slug, repoPath };
    }

    const projA = await makeProject("adopt-a", cut1.installId);
    const projB = await makeProject("adopt-b", cut1.installId);
    // Same package NAME ("srcpkg") but pinned to the upstream install.
    const projC = await makeProject("upstream-c", sourceInstallId);

    const eligible = await listAdoptTargetProjects([localPackageId], db);
    const eligibleProjectIds = eligible.map((t) => t.projectId).sort();

    expect(eligibleProjectIds).toEqual(
      [projA.projectId, projB.projectId].sort(),
    );

    // A fresh cut of edited content, then the route's adopt loop.
    await writeWorkingDirFile(
      pkg!,
      "flows/flow-a/flow.yaml",
      FLOW_YAML("flow-a", "adopt-round"),
    );
    await gitCommitWorkingDir(pkg!.workingDir, "adopt round");
    const cut2 = await cutLocalPackageVersion(pkg!, { db });

    expect(cut2.installId).not.toBe(cut1.installId);

    for (const target of eligible) {
      if (!target.repoPath) throw new Error("Expected a local attachment fixture");
      const result = await upgradeAttachment({
        projectId: target.projectId,
        projectSlug: target.slug,
        attachmentId: target.attachmentId,
        packageInstallId: cut2.installId,
        workspaceRoot: target.repoPath,
        db,
      });

      expect(result).toEqual({ upgraded: true });
    }

    const pins = await db
      .select({
        projectId: schema.projectPackageAttachments.projectId,
        packageInstallId: schema.projectPackageAttachments.packageInstallId,
      })
      .from(schema.projectPackageAttachments)
      .where(
        inArray(schema.projectPackageAttachments.projectId, [
          projA.projectId,
          projB.projectId,
          projC.projectId,
        ]),
      );
    const pinByProject = new Map(
      pins.map((p: any) => [p.projectId, p.packageInstallId]),
    );

    expect(pinByProject.get(projA.projectId)).toBe(cut2.installId);
    expect(pinByProject.get(projB.projectId)).toBe(cut2.installId);
    expect(pinByProject.get(projC.projectId)).toBe(sourceInstallId);
  });

  // ADR-132 (T17): divergence = fork bytes (INCLUDING uncommitted edits) vs
  // the lineage source install — package-relative paths, no absolute leaks.
  it("divergence shows the fork's uncommitted delta against the source install", async () => {
    const { computeUpstreamDivergence } =
      await import("@/lib/local-packages/divergence");

    const { localPackageId } = await forkPackageToLocal({
      sourceInstallId,
      sourceRef: "srcpkg",
      createdBy: userId,
      forceNew: true,
      db,
    });
    const pkg = await getLocalPackage(localPackageId, db);

    // Uncommitted: one modified flow + one added file.
    await writeWorkingDirFile(
      pkg!,
      "flows/flow-a/flow.yaml",
      FLOW_YAML("flow-a", "diverged"),
    );
    await writeWorkingDirFile(pkg!, "notes/DIVERGED.md", "fork-only\n");

    const divergence = await computeUpstreamDivergence({
      localPackageId,
      db,
    });
    const paths = divergence.files.map((f) => f.path).sort();

    expect(paths).toEqual(["flows/flow-a/flow.yaml", "notes/DIVERGED.md"]);
    expect(divergence.changedCount).toBe(2);
    expect(divergence.base.installId).toBe(sourceInstallId);
    expect(divergence.compared).toEqual({ kind: "working_dir" });
    for (const p of paths) expect(p.startsWith("/")).toBe(false);
  });
});
