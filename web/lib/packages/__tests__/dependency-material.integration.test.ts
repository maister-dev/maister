import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  chmod,
  symlink,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  flows,
  flowRevisions,
  packageInstalls,
  projectDependencyAttempts as attempts,
  projectDependencyDeclarations as heads,
  projectPackageAttachments as attachments,
  projects,
  users,
} from "@/lib/db/schema";
import { prepareCapabilityRevision } from "@/lib/capabilities/import";
import { localDirectoryContentDigest } from "@/lib/project-dependencies/content-digest";
import {
  projectFlowSymlinkPath,
  systemCachePath,
  systemCapabilityCachePath,
} from "@/lib/flow-paths";
import { installOperatorPackage } from "@/lib/project-dependencies/operator";
import {
  attachPackage,
  detachPackage,
  installPackageRevision,
  trustPackageRevision,
  upgradeAttachment,
} from "@/lib/packages/attach";
import { resolvePinnedFlowRevisionForRefId } from "@/lib/packages/pin";
import { resolveFlowRef } from "@/lib/flows/resolve-flow-ref";
import { readAttachedPackageFlowIds } from "@/lib/packages/catalog";
import {
  readExportSnapshot,
  reviewPackageSources,
} from "@/lib/project-config-persistence/projection";
import { serviceDependency } from "@/lib/project-dependencies/worker";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const git = promisify(execFile);
const source = "https://packages.test.invalid/material.git";
const actor = randomUUID();
let origin: string,
  sandbox: string,
  home: string,
  database: StartedPostgresTestDb,
  originalHome: string | undefined;

async function gitOrigin(args: string[]): Promise<string> {
  return (await git("git", ["-C", origin, ...args])).stdout.trim();
}
async function writePackage(
  subpath: string,
  marker: string,
  name = "catalog-package",
  setup?: string,
): Promise<void> {
  const dir = join(origin, subpath);

  await mkdir(join(dir, "flow"), { recursive: true });
  await writeFile(
    join(dir, "maister-package.yaml"),
    `schemaVersion: 1\nname: ${name}\nmcps:\n  - {id: member-mcp, transport: http, url: https://mcp.example.invalid}\nflows:\n  - {id: material-flow, path: flow}\n${setup ? "capabilities:\n  - {id: late-bundle, path: bundle}\n" : ""}`,
  );
  await writeFile(
    join(dir, "flow", "flow.yaml"),
    `schemaVersion: 1\nname: material-flow\nmcps: [member-mcp]\ncompat: {engine_min: 3.0.0}\nnodes:\n  - id: step\n    type: cli\n    action: {command: echo ${marker}}\n    transitions: {success: done}\n`,
  );
  await writeFile(join(dir, "witness.txt"), marker);
  if (setup) {
    await mkdir(join(dir, "bundle"), { recursive: true });
    await writeFile(join(dir, "bundle/setup.sh"), setup);
  }
}
beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "dependency_material",
  });
  sandbox = await mkdtemp(join(tmpdir(), "dependency-material-"));
  home = join(sandbox, "home");
  origin = join(sandbox, "origin");
  await mkdir(home);
  await mkdir(origin);
  originalHome = process.env.HOME;
  process.env.HOME = home;
  await gitOrigin(["init", "--initial-branch=main"]);
  await gitOrigin(["config", "user.name", "Material test"]);
  await gitOrigin(["config", "user.email", "material@example.invalid"]);
  await git("git", [
    "config",
    "--global",
    `url.${pathToFileURL(origin).href}.insteadOf`,
    source,
  ]);
  await writePackage("first", "first");
  await writePackage("second", "second");
  await gitOrigin(["add", "."]);
  await gitOrigin(["commit", "-m", "Independent same-name package materials"]);
  await gitOrigin(["tag", "shared"]);
  await database.db.insert(users).values({
    id: actor,
    email: "material@example.invalid",
    role: "admin",
    accountStatus: "active",
  });
}, 180_000);
afterAll(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await database?.stop();
  if (sandbox) await rm(sandbox, { recursive: true, force: true });
});
async function project() {
  const id = randomUUID(),
    slug = "project-" + id.slice(0, 8),
    repoPath = join(sandbox, slug);

  await mkdir(repoPath);
  await database.db.insert(projects).values({
    id,
    slug,
    name: slug,
    taskKey: slug.slice(8).toUpperCase(),
    repoPath,
  });

  return {
    projectId: id,
    projectSlug: slug,
    workspaceRoot: repoPath,
    db: database.db,
  };
}
async function request(
  target: Awaited<ReturnType<typeof project>>,
  path: string,
  version: string,
) {
  const desired = {
    source,
    path,
    version,
    capabilityRefIds: { mcp: [], restriction: [], skill: [], setting: [] },
  };
  const [head] = await database.db
    .insert(heads)
    .values({
      projectId: target.projectId,
      logicalId: "manifest-alias",
      kind: "package",
      ordinal: 0,
      desired,
    })
    .returning();
  const [attempt] = await database.db
    .insert(attempts)
    .values({
      projectId: target.projectId,
      declarationId: head.id,
      generation: 1,
      attemptNo: 1,
      actorUserId: actor,
      desired,
    })
    .returning();

  return { head, attempt };
}
const tick = () => serviceDependency(database.db, new AbortController().signal);

it("rejects inconsistent local member names before publishing a package revision", async () => {
  const db = database.db;
  const name = "inconsistent-member";
  const source = join(origin, name);

  await writePackage(name, "bad-name", name);
  const yaml = join(source, "flow", "flow.yaml");

  await writeFile(
    yaml,
    (await readFile(yaml, "utf8")).replace(
      "name: material-flow",
      "name: another-flow",
    ),
  );
  await expect(
    installPackageRevision({ db, source, version: "v1" }),
  ).rejects.toMatchObject({
    code: "CONFIG",
    message: expect.stringContaining(
      'flow id "material-flow" does not match flow.yaml name "another-flow"',
    ),
  });
  expect(
    await db
      .select()
      .from(packageInstalls)
      .where(eq(packageInstalls.name, name)),
  ).toEqual([]);
});

it("isolates same-named package Flows at one Git SHA through trust, pin, upgrade and detach", async () => {
  const target = await project();
  const { db, projectId, projectSlug, workspaceRoot } = target;
  const names = ["alpha", "beta"];
  for (const name of names) {
    const dir = join(origin, name);
    await mkdir(join(dir, "flow"), { recursive: true });
    await writeFile(
      join(dir, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${name}\nflows: [{id: review, path: flow}]\n`,
    );
    await writeFile(
      join(dir, "flow", "flow.yaml"),
      `schemaVersion: 1\nname: review\ncompat: {engine_min: 3.0.0}\nnodes:\n  - id: step\n    type: cli\n    action: {command: echo ${name}}\n    transitions: {success: done}\n`,
    );
  }
  await gitOrigin(["add", ...names]);
  await gitOrigin(["commit", "-m", "Publish two independent review Flows"]);
  await gitOrigin(["tag", "namespaced"]);
  const [alpha, beta] = await Promise.all(
    names.map((path) =>
      installPackageRevision({ source, version: "namespaced", path, db }),
    ),
  );
  expect(alpha.resolvedRevision).toBe(beta.resolvedRevision);
  // A standalone declaration reserves its physical ref only.
  const blocked = await project();
  const standalone = {
    kind: "flow" as const,
    ordinal: 0,
    desired: { source: join(origin, "alpha/flow"), version: "v1" },
  };
  await db.insert(heads).values([
    {
      ...standalone,
      projectId: blocked.projectId,
      logicalId: "alpha-f-review",
    },
    { ...standalone, projectId, logicalId: "review" },
  ]);
  await expect(
    attachPackage({ ...blocked, packageInstallId: alpha.id }),
  ).rejects.toMatchObject({
    details: { reason: "flow_member_conflict", flowRef: "alpha-f-review" },
  });
  const first = await attachPackage({ ...target, packageInstallId: alpha.id });
  await attachPackage({ ...target, packageInstallId: beta.id });
  await trustPackageRevision({ db, packageInstallId: alpha.id });
  const members = await db
    .select()
    .from(flows)
    .where(eq(flows.projectId, projectId))
    .orderBy(flows.flowRefId);
  expect(members.map((row) => row.flowRefId)).toEqual([
    "alpha-f-review",
    "beta-f-review",
  ]);
  expect(members[0].trustStatus).toBe("trusted");
  expect(members[1].trustStatus).toBe("untrusted");
  expect(await resolveFlowRef(projectId, "review", db)).toMatchObject({
    ok: false,
  });
  for (const member of members) {
    expect(member.enabledRevisionId).toBeTruthy();
    expect(
      await resolveFlowRef(
        projectId,
        "review",
        db,
        null,
        member.enabledRevisionId!,
      ),
    ).toEqual({ ok: true, flowId: member.id });
  }
  expect(
    await db
      .select({ ref: flowRevisions.flowRefId, trust: flowRevisions.execTrust })
      .from(flowRevisions)
      .where(eq(flowRevisions.resolvedRevision, alpha.resolvedRevision))
      .orderBy(flowRevisions.flowRefId),
  ).toEqual([
    { ref: "alpha-f-review", trust: "trusted" },
    { ref: "beta-f-review", trust: "untrusted" },
  ]);
  for (const [index, member] of members.entries()) {
    const cache = systemCachePath(member.flowRefId, alpha.resolvedRevision);
    const link = projectFlowSymlinkPath(
      workspaceRoot,
      projectSlug,
      member.flowRefId,
    );
    expect(member.installedPath).toBe(cache);
    expect(await readlink(link)).toBe(cache);
    expect(await readFile(join(cache, "flow.yaml"), "utf8")).toContain(
      "echo " + names[index],
    );
    expect(member.manifest).toMatchObject({ name: "review" });
  }
  await trustPackageRevision({ db, packageInstallId: beta.id });
  await expect(
    resolvePinnedFlowRevisionForRefId(db, {
      packageInstallId: beta.id,
      flowRowId: members[0].id,
      flowRefId: "alpha-f-review",
    }),
  ).rejects.toMatchObject({ code: "CONFIG" });
  const second = await installPackageRevision({
    source: join(origin, "alpha"),
    version: "v2",
    db,
  });
  const change = { ...target, attachmentId: first!.attachmentId };
  await upgradeAttachment({ ...change, packageInstallId: second.id });
  const [upgraded] = await db
    .select()
    .from(flows)
    .where(eq(flows.id, members[0].id));
  expect(upgraded.packageInstallId).toBe(second.id);
  await detachPackage(change);
  const [remaining] = await db
    .select()
    .from(flows)
    .where(eq(flows.projectId, projectId));
  expect(remaining.id).toBe(members[1].id);
  await expect(
    readlink(
      projectFlowSymlinkPath(workspaceRoot, projectSlug, "alpha-f-review"),
    ),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    await readlink(
      projectFlowSymlinkPath(workspaceRoot, projectSlug, "beta-f-review"),
    ),
  ).toBe(remaining.installedPath);
});

it("upgrades a bare enablement in place without moving its pinned historical revision", async () => {
  const target = await project();
  const { db, projectId, projectSlug, workspaceRoot } = target;
  const name = "legacy-member";
  const local = "material-flow";
  const alias = "legacy-member-f-material-flow";
  const link = (ref: string) =>
    projectFlowSymlinkPath(workspaceRoot, projectSlug, ref);

  await writePackage("legacy-first", "legacy", name);
  await writePackage("legacy-next", "next", name);
  const previous = await installPackageRevision({
    db,
    source: join(origin, "legacy-first"),
    version: "v1",
  });
  const attached = await attachPackage({
    ...target,
    packageInstallId: previous.id,
  });
  const [row] = await db
    .select()
    .from(flows)
    .where(eq(flows.projectId, projectId));

  // Recreate the previous storage layout, including its immutable cache path.
  const legacyCache = systemCachePath(local, previous.resolvedRevision);
  await rename(row.installedPath, legacyCache);
  await rm(link(alias));
  await symlink(legacyCache, link(local));
  const legacy = {
    flowRefId: local,
    installedPath: legacyCache,
    manifest: { ...(row.manifest as object), name: "historical-name" },
  };
  await db
    .update(flowRevisions)
    .set(legacy)
    .where(eq(flowRevisions.id, row.enabledRevisionId!));
  await db.update(flows).set(legacy).where(eq(flows.id, row.id));
  await trustPackageRevision({ db, packageInstallId: previous.id });
  // A foreign package can have both the old local name and a local name
  // which looks exactly like the upgraded member's physical ref.
  const foreignPath = join(origin, "foreign");
  await writePackage("foreign", "foreign", "foreign");
  await mkdir(join(foreignPath, "shadow"));
  await writeFile(
    join(foreignPath, "shadow", "flow.yaml"),
    (await readFile(join(foreignPath, "flow", "flow.yaml"), "utf8")).replace(
      local,
      alias,
    ),
  );
  const manifest = join(foreignPath, "maister-package.yaml");
  await writeFile(
    manifest,
    (await readFile(manifest, "utf8")) + `  - {id: ${alias}, path: shadow}\n`,
  );
  const foreign = await installPackageRevision({
    db,
    source: foreignPath,
    version: "v1",
    trustStatus: "trusted_by_policy",
  });
  const foreignPin = (flowRefId: string) =>
    resolvePinnedFlowRevisionForRefId(db, {
      flowRefId,
      flowRowId: row.id,
      packageInstallId: foreign.id,
    });
  await expect(foreignPin(local)).rejects.toMatchObject({ code: "CONFIG" });
  expect(
    (await readAttachedPackageFlowIds(db, projectId, [previous])).get(
      previous.id,
    ),
  ).toEqual([local]);

  const next = await installPackageRevision({
    db,
    source: join(origin, "legacy-next"),
    version: "v2",
  });
  await upgradeAttachment({
    ...target,
    attachmentId: attached!.attachmentId,
    packageInstallId: next.id,
  });
  const [changed] = await db.select().from(flows).where(eq(flows.id, row.id));
  expect(changed).toMatchObject({
    packageInstallId: next.id,
    flowRefId: alias,
  });
  expect(
    (await readAttachedPackageFlowIds(db, projectId, [next])).get(next.id),
  ).toEqual([alias]);
  expect(await readlink(link(alias))).toBe(changed.installedPath);
  await expect(readlink(link(local))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(foreignPin(alias)).rejects.toMatchObject({ code: "CONFIG" });
  const pinned = await resolvePinnedFlowRevisionForRefId(db, {
    flowRefId: alias,
    flowRowId: row.id,
    packageInstallId: previous.id,
  });
  expect(pinned).toMatchObject({
    id: row.enabledRevisionId,
    flowRefId: local,
    installedPath: legacyCache,
    execTrust: "trusted",
  });
  expect(
    await readFile(join(pinned.installedPath, "flow.yaml"), "utf8"),
  ).toContain("echo legacy");
});

it("serializes a shared cache across projects, refuses a different subpath's bytes and recovers an existing attachment at its exact cached revision after a tag moves", async () => {
  const db = database.db;
  const left = await project(),
    right = await project(),
    other = await project();
  const first = await request(left, "first", "shared");

  await request(right, "first", "shared");
  await Promise.all([tick(), tick()]);
  const saved = await db
    .select()
    .from(packageInstalls)
    .where(eq(packageInstalls.name, "catalog-package"));

  expect(saved).toHaveLength(1);
  const immutable = saved[0]!;

  expect(
    await readFile(join(immutable.installedPath, "witness.txt"), "utf8"),
  ).toBe("first");
  for (const target of [left, right]) {
    const [attached] = await db
      .select()
      .from(attachments)
      .where(eq(attachments.projectId, target.projectId));

    expect(attached?.packageInstallId).toBe(immutable.id);
    const [flow] = await db
      .select()
      .from(flows)
      .where(eq(flows.projectId, target.projectId));

    expect(
      await readlink(
        projectFlowSymlinkPath(
          target.workspaceRoot,
          target.projectSlug,
          "catalog-package-f-material-flow",
        ),
      ),
    ).toBe(flow?.installedPath);
  }
  const failed = await request(other, "second", "shared");

  await tick();
  expect(
    await db.select().from(attempts).where(eq(attempts.id, failed.attempt.id)),
  ).toMatchObject([{ status: "failed", reason: "install_identity_conflict" }]);
  expect(
    await db
      .select()
      .from(attachments)
      .where(eq(attachments.projectId, other.projectId)),
  ).toEqual([]);
  expect(
    await readFile(join(immutable.installedPath, "witness.txt"), "utf8"),
  ).toBe("first");
  const [original] = await db
    .select()
    .from(attachments)
    .where(eq(attachments.projectId, left.projectId));
  const yetToPublish = projectFlowSymlinkPath(
    left.workspaceRoot,
    left.projectSlug,
    "catalog-package-f-material-flow",
  );
  const originalLink = await readlink(yetToPublish);

  await rm(yetToPublish);
  const newTarget = await project();
  const onlyCached = await request(newTarget, "first", "shared");

  await writePackage("first", "moved");
  await gitOrigin(["add", "."]);
  await gitOrigin(["commit", "-m", "Move source tag"]);
  await gitOrigin(["tag", "-f", "shared"]);
  // Simulate the durable windows on both sides of the project transaction.
  for (const id of [first.attempt.id, onlyCached.attempt.id]) {
    await db
      .update(attempts)
      .set({
        status: "running",
        claimToken: randomUUID(),
        leaseExpiresAt: new Date(0),
        resolvedRevision: immutable.resolvedRevision,
        checkpoint: { installId: immutable.id },
      })
      .where(eq(attempts.id, id));
  }
  await Promise.all([tick(), tick()]);
  expect(
    await db
      .select()
      .from(attachments)
      .where(eq(attachments.projectId, left.projectId)),
  ).toEqual([original]);
  const [reused] = await db
    .select()
    .from(attachments)
    .where(eq(attachments.projectId, newTarget.projectId));

  expect(reused?.packageInstallId).toBe(immutable.id);
  expect(await readlink(yetToPublish)).toBe(originalLink);
  expect(
    await readlink(
      projectFlowSymlinkPath(
        newTarget.workspaceRoot,
        newTarget.projectSlug,
        "catalog-package-f-material-flow",
      ),
    ),
  ).toBe(originalLink);
  expect(
    await db
      .select()
      .from(packageInstalls)
      .where(eq(packageInstalls.name, "catalog-package")),
  ).toHaveLength(1);
  for (const item of [first, onlyCached]) {
    expect(
      await db.select().from(attempts).where(eq(attempts.id, item.attempt.id)),
    ).toMatchObject([
      { status: "succeeded", resolvedRevision: immutable.resolvedRevision },
    ]);
  }

  const damagedTarget = await project();
  const damaged = await request(damagedTarget, "first", "shared");

  await db
    .update(attempts)
    .set({
      status: "running",
      claimToken: randomUUID(),
      leaseExpiresAt: new Date(0),
      resolvedRevision: immutable.resolvedRevision,
      checkpoint: { installId: immutable.id },
    })
    .where(eq(attempts.id, damaged.attempt.id));
  await writeFile(
    join(immutable.installedPath, "witness.txt"),
    "damaged after install",
  );
  await tick();
  expect(
    await db.select().from(attempts).where(eq(attempts.id, damaged.attempt.id)),
  ).toMatchObject([{ status: "failed", reason: "install_identity_conflict" }]);
  expect(
    await db
      .select()
      .from(attachments)
      .where(eq(attachments.projectId, damagedTarget.projectId)),
  ).toEqual([]);
});
it.each([
  "manual-capability",
  "manual-flow",
  "cli-flow",
  "cli-capability",
  "manual-revoked",
  "manual-stale",
] as const)(
  "preserves the effective project attachment and link when %s setup rejects a replacement",
  async (mode) => {
    const target = await project();
    const { db, projectId } = target;

    const stableDir = "stable-" + mode;
    const brokenDir = "broken-" + mode;
    const name = "rollback-" + mode;
    const started = join(sandbox, mode + "-started");
    const release = join(sandbox, mode + "-release");
    const success = mode === "manual-stale" || mode === "manual-revoked";
    const cli = mode.startsWith("cli-");
    const capability = mode.endsWith("-capability");
    const setup = `#!/bin/sh\ntouch '${started}'\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\nexit ${success ? "0" : "17"}\n`;

    await writePackage(stableDir, "before", name);
    await writePackage(
      brokenDir,
      "after",
      name,
      capability ? setup : undefined,
    );
    if (!capability)
      await writeFile(join(origin, brokenDir, "flow", "setup.sh"), setup);
    const stable = await installPackageRevision({
      source: join(origin, stableDir),
      version: "v1",
      trustStatus: "trusted_by_policy",
      db,
    });
    const broken = await installPackageRevision({
      source: join(origin, brokenDir),
      version: "v2",
      trustStatus: "trusted_by_policy",
      db,
    });
    const attached = await attachPackage({
      ...target,
      packageInstallId: stable.id,
    });
    const link = projectFlowSymlinkPath(
        target.workspaceRoot,
        target.projectSlug,
        `${name}-f-material-flow`,
      ),
      before = await readlink(link);

    const pin = { source: join(origin, brokenDir), version: "v2" };

    if (cli)
      await db
        .update(heads)
        .set({ desired: pin, generation: 2 })
        .where(eq(heads.projectId, projectId));
    const operation = cli
      ? installOperatorPackage(target, pin)
      : upgradeAttachment({
          ...target,
          attachmentId: attached!.attachmentId,
          packageInstallId: broken.id,
          actorGrant: { userId: actor, action: "managePackages" },
        });
    const outcome = operation.then(
      () => null,
      (error: unknown) => error,
    );

    try {
      await vi.waitFor(() => access(started), { timeout: 8000, interval: 25 });
      await db.transaction(async (tx) => {
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, projectId))
          .for("update", { noWait: true });
        if (mode === "manual-revoked")
          await tx
            .update(users)
            .set({ role: "member" })
            .where(eq(users.id, actor));
        if (mode === "manual-stale")
          await tx
            .update(heads)
            .set({ generation: 2, desired: { ...pin, version: "corrected" } })
            .where(eq(heads.projectId, projectId));
      });
    } finally {
      await writeFile(release, "");
      await outcome;
      if (mode === "manual-revoked")
        await db
          .update(users)
          .set({ role: "admin" })
          .where(eq(users.id, actor));
    }
    expect(await outcome).toMatchObject({
      details: {
        reason:
          mode === "manual-stale"
            ? "stale_generation"
            : mode === "manual-revoked"
              ? "authority_revoked"
              : "setup_failed",
      },
    });
    expect(
      await db
        .select()
        .from(attachments)
        .where(eq(attachments.projectId, projectId)),
    ).toMatchObject([
      { id: attached!.attachmentId, packageInstallId: stable.id },
    ]);
    const [current] = await db
      .select()
      .from(flows)
      .where(
        and(
          eq(flows.projectId, projectId),
          eq(flows.flowRefId, `${name}-f-material-flow`),
        ),
      );

    expect(current!.installedPath).toBe(before);
    expect(await readlink(link)).toBe(before);
  },
);

it("publishes only the local package bytes whose immutable revision was recorded", async () => {
  await writePackage("changing", "original", "changing-package");
  const dir = join(origin, "changing");
  const revision = (await localDirectoryContentDigest(dir)).slice(0, 40);
  const installed = await installPackageRevision({
    source: dir,
    version: "v1",
    db: database.db,
    onResolve: async (resolved) => {
      expect(resolved).toBe(revision);
      await writeFile(join(dir, "witness.txt"), "after resolution");
    },
  });
  const [row] = await database.db
    .select()
    .from(packageInstalls)
    .where(eq(packageInstalls.id, installed.id));

  expect(await readFile(join(row.installedPath, "witness.txt"), "utf8")).toBe(
    "original",
  );
  expect(row.resolvedRevision).toBe(revision);
});

it("resolves local file URLs with localhost and encoded spaces for package and capability material", async () => {
  await writePackage("with space", "encoded", "encoded-package");
  const file = pathToFileURL(join(origin, "with space")).href.replace(
    "file:///",
    "file://localhost/",
  );
  const pkg = await installPackageRevision({
    source: file,
    version: "v1",
    db: database.db,
  });
  const target = await project();
  const cap = await prepareCapabilityRevision({
    source: file,
    version: "v1",
    capabilityRefId: "encoded-capability",
    ...target,
  });

  expect(pkg.resolvedRevision).toBe(
    (await localDirectoryContentDigest(join(origin, "with space"))).slice(
      0,
      40,
    ),
  );
  expect(await readFile(join(cap.installedPath, "witness.txt"), "utf8")).toBe(
    "encoded",
  );
});

it("refuses a sealed capability cache that lost an original file while allowing generated outputs", async () => {
  const target = await project();
  const dir = join(origin, "sealed-cap");

  await mkdir(dir);
  await writeFile(join(dir, "setup.sh"), "exit 0\n");
  const opts = {
    source: dir,
    version: "v1",
    capabilityRefId: "sealed-cap",
    ...target,
  };
  const material = await prepareCapabilityRevision(opts);

  // A pre-layout v2 seal upgrades only after the retained physical bytes match.
  const seal = material.installedPath + ".material";
  const originalSeal = JSON.parse(await readFile(seal, "utf8")) as string[];

  await writeFile(seal, JSON.stringify(originalSeal.slice(0, 3)));
  await writeFile(join(material.installedPath, "generated"), "setup output");
  expect((await prepareCapabilityRevision(opts)).hasSetup).toBe(true);
  expect(JSON.parse(await readFile(seal, "utf8"))).toEqual(originalSeal);
  await rm(join(material.installedPath, "setup.sh"));
  await expect(prepareCapabilityRevision(opts)).rejects.toMatchObject({
    details: { reason: "install_identity_conflict" },
  });
  await rm(material.installedPath, { recursive: true });
  await expect(prepareCapabilityRevision(opts)).rejects.toMatchObject({
    details: { reason: "install_identity_conflict" },
  });
});

it.each([
  "package",
  "flow",
  "capability_import",
  "expired-lease",
  "blocked-cache",
] as const)(
  "fences %s publication after a principal or lease change during a real Git fetch",
  async (mode) => {
    const target = await project();
    const { db, projectId } = target;
    const expires = mode === "expired-lease" || mode === "blocked-cache";
    const kind = expires ? "package" : mode;
    const name = "fenced-" + mode.replaceAll("_", "-");
    const originDir = join(sandbox, name);

    await mkdir(originDir);
    await git("git", ["-C", originDir, "init", "--initial-branch=main"]);
    await writeFile(
      join(originDir, "flow.yaml"),
      `schemaVersion: 1\nname: ${name}\ncompat: {engine_min: 3.0.0}\nnodes:\n  - id: step\n    type: cli\n    action: {command: echo ready}\n    transitions: {success: done}\n`,
    );
    await writeFile(
      join(originDir, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${name}\n`,
    );
    await git("git", ["-C", originDir, "add", "."]);
    await git("git", [
      "-C",
      originDir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "Publication guard",
    ]);
    const revision = (
      await git("git", ["-C", originDir, "rev-parse", "HEAD"])
    ).stdout.trim();
    const url = "https://fence.example.invalid/" + name + ".git";

    await git("git", [
      "config",
      "--global",
      `url.${pathToFileURL(originDir).href}.insteadOf`,
      url,
    ]);
    const { stdout: executable } = await git("which", ["git"]);
    const shim = join(sandbox, "gate-" + name);
    const started = join(shim, "started"),
      release = join(shim, "release");

    await mkdir(shim);
    await writeFile(
      join(shim, "git"),
      '#!/bin/sh\nif [ "$1" = clone ]; then touch "$FENCE_STARTED"; while [ ! -f "$FENCE_RELEASE" ]; do sleep 0.05; done; fi\nexec "$REAL_TEST_GIT" "$@"\n',
      { mode: 0o755 },
    );
    const desired = { source: url, version: "main" };
    const [head] = await db
      .insert(heads)
      .values({ projectId, logicalId: name, kind, ordinal: 0, desired })
      .returning();
    const [work] = await db
      .insert(attempts)
      .values({
        projectId,
        declarationId: head.id,
        generation: 1,
        attemptNo: 1,
        actorUserId: actor,
        desired,
      })
      .returning();

    vi.stubEnv("PATH", shim + ":" + process.env.PATH);
    vi.stubEnv("REAL_TEST_GIT", executable.trim());
    vi.stubEnv("FENCE_STARTED", started);
    vi.stubEnv("FENCE_RELEASE", release);
    const path =
      kind === "package"
        ? join(home, ".maister", "packages", name + "@" + revision.slice(0, 12))
        : kind === "flow"
          ? systemCachePath(name, revision)
          : systemCapabilityCachePath(name, revision);

    const locked = Promise.withResolvers<void>();
    const releaseCache = Promise.withResolvers<void>();
    const locker =
      mode === "blocked-cache"
        ? db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtextextended(${path},0))`,
            );
            locked.resolve();
            await releaseCache.promise;
          })
        : null;

    if (locker) await locked.promise;
    const running = tick();

    try {
      await vi.waitFor(() => access(started), { timeout: 8000, interval: 25 });
      if (locker) {
        await writeFile(release, "");
        await vi.waitFor(
          async () => {
            const { rows } = await db.execute(
              sql`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`,
            );

            expect(rows.length).toBeGreaterThan(0);
          },
          { timeout: 8000, interval: 25 },
        );
      }
      if (expires)
        await db
          .update(attempts)
          .set({ leaseExpiresAt: new Date(0) })
          .where(eq(attempts.id, work.id));
      else
        await db
          .update(users)
          .set({ role: "member" })
          .where(eq(users.id, actor));
      releaseCache.resolve();
      await writeFile(release, "");
      await running;
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
      const [state] = await db
        .select()
        .from(attempts)
        .where(eq(attempts.id, work.id));

      if (expires) {
        expect(state).toMatchObject({
          status: "running",
          leaseExpiresAt: new Date(0),
        });
        expect(await tick()).toBe(true);
        expect(
          await db.select().from(attempts).where(eq(attempts.id, work.id)),
        ).toMatchObject([{ status: "succeeded" }]);
      } else
        expect(state).toMatchObject({
          status: "failed",
          reason: "authority_revoked",
        });
    } finally {
      releaseCache.resolve();
      await locker;
      await writeFile(release, "");
      await running;
      await db.update(users).set({ role: "admin" }).where(eq(users.id, actor));
      vi.unstubAllEnvs();
    }
  },
);

it("refuses a changed standalone Flow recovery before publishing its new revision", async () => {
  const target = await project();

  await writePackage("recover-flow", "moved", "unused-recovery");
  const pin = { source: join(origin, "recover-flow/flow"), version: "v1" };
  const [head] = await database.db
    .insert(heads)
    .values({
      projectId: target.projectId,
      kind: "flow",
      logicalId: "material-flow",
      ordinal: 0,
      desired: pin,
    })
    .returning();
  const [job] = await database.db
    .insert(attempts)
    .values({
      projectId: target.projectId,
      declarationId: head.id,
      generation: 1,
      attemptNo: 1,
      actorUserId: actor,
      status: "running",
      claimToken: randomUUID(),
      leaseExpiresAt: new Date(0),
      desired: pin,
      resolvedRevision: "1".repeat(40),
    })
    .returning();

  await serviceDependency(database.db, new AbortController().signal, job.id);
  expect(
    await database.db.select().from(attempts).where(eq(attempts.id, job.id)),
  ).toMatchObject([{ status: "failed", reason: "revision_mismatch" }]);
  expect(
    await database.db
      .select()
      .from(flowRevisions)
      .where(eq(flowRevisions.source, pin.source)),
  ).toEqual([]);
});

it("rejects an unowned nested setup file before direct attach or reinstall reads the package members", async () => {
  const dir = join(origin, "nested");

  await mkdir(join(dir, "bundle"), { recursive: true });
  await writeFile(
    join(dir, "maister-package.yaml"),
    "schemaVersion: 1\nname: nested-package\ncapabilities:\n  - {id: nested-cap, path: bundle}\n",
  );
  await writeFile(join(dir, "bundle/README"), "capability");
  const options = { source: dir, version: "v1", db: database.db };
  const installed = await installPackageRevision(options);
  const [row] = await database.db
    .select()
    .from(packageInstalls)
    .where(eq(packageInstalls.id, installed.id));

  await writeFile(join(row.installedPath, "bundle/setup.sh"), "exit 0\n");
  const target = await project();
  const conflict = { details: { reason: "install_identity_conflict" } };
  const attach = () => attachPackage({ ...target, packageInstallId: row.id });

  await expect(attach()).rejects.toMatchObject(conflict);
  await expect(installPackageRevision(options)).rejects.toMatchObject(conflict);
  // Pre-witness installations still have their source coordinates and immutable revision.
  await database.pool.query(
    "UPDATE package_installs SET manifest=manifest-'contentWitness' WHERE id=$1",
    [row.id],
  );
  await expect(attach()).rejects.toMatchObject(conflict);
  expect(
    await database.db
      .select()
      .from(attachments)
      .where(eq(attachments.projectId, target.projectId)),
  ).toEqual([]);
});

it("binds a package member symlink to the package tree", async () => {
  await writePackage("member-link", "verified", "linked-material");
  const dir = join(origin, "member-link");

  await symlink("flow", join(dir, "member"));
  const manifest = join(dir, "maister-package.yaml");

  await writeFile(
    manifest,
    (await readFile(manifest, "utf8")).replace("path: flow", "path: member"),
  );
  const options = { source: dir, version: "v1", db: database.db };

  expect((await installPackageRevision(options)).name).toBe("linked-material");

  await writePackage("external-member", "outside", "other-material");
  const coordinates = await readFile(manifest, "utf8");

  await writeFile(
    manifest,
    coordinates.replace("path: member", "path: .git/metadata"),
  );
  await expect(installPackageRevision(options)).rejects.toMatchObject({
    details: { reason: "material_path_excluded" },
  });
  await writeFile(manifest, coordinates);
  await rm(join(dir, "member"));
  await symlink(join(origin, "external-member/flow"), join(dir, "member"));
  await expect(installPackageRevision(options)).rejects.toMatchObject({
    details: { reason: "material_link_outside_source" },
  });
});

it.each(["content", "mode"])(
  "checks %s before attaching an agent-only package",
  async (change) => {
    const dir = join(origin, "only-agents-" + change);

    await mkdir(join(dir, "maister-agents"), { recursive: true });
    await writeFile(
      join(dir, "maister-package.yaml"),
      "schemaVersion: 1\nname: only-agents-" + change + "\n",
    );
    await writeFile(join(dir, "maister-agents/research.md"), "Research.\n");
    const installed = await installPackageRevision({
      source: dir,
      version: "v1",
      db: database.db,
    });
    const [row] = await database.db
      .select()
      .from(packageInstalls)
      .where(eq(packageInstalls.id, installed.id));
    const cached = join(row.installedPath, "maister-agents/research.md");

    if (change === "mode") {
      const target = await project();

      await attachPackage({ ...target, packageInstallId: row.id });
      const snapshot = await readExportSnapshot(target.db, target.projectId);
      const input = join(dir, "maister-agents/research.md");

      await chmod(input, 0o755);
      await expect(
        reviewPackageSources(snapshot.projection),
      ).rejects.toMatchObject({
        details: { reason: "package_revision_mismatch" },
      });
      await chmod(input, 0o644);
    }
    if (change === "content") await writeFile(cached, "Different.\n");
    else await chmod(cached, 0o755);
    await expect(
      attachPackage({ ...(await project()), packageInstallId: row.id }),
    ).rejects.toMatchObject({
      details: { reason: "install_identity_conflict" },
    });
  },
);

// Drop exactly one commit acknowledgement while preserving the real native transaction.
function loseCommit(
  db: StartedPostgresTestDb["db"],
  decided: () => Promise<boolean>,
) {
  let dropped = false;

  return new Proxy(db, {
    get(connection, key, receiver) {
      if (key !== "transaction") return Reflect.get(connection, key, receiver);

      return async (work: Parameters<typeof db.transaction>[0]) => {
        const result = await connection.transaction(work);

        if (!dropped && (await decided())) {
          dropped = true;
          throw new Error("test: lost committed response");
        }

        return result;
      };
    },
  });
}
it("recovers committed manual attach, upgrade and detach projections without touching unrelated Flow links", async () => {
  const target = await project();
  const { db, projectId, projectSlug, workspaceRoot } = target;
  const pin = { source: join(origin, "manual-publication"), version: "v1" };

  await writePackage("manual-publication", "initial", "publication-package");
  const initial = await installPackageRevision({ ...pin, db });
  const link = projectFlowSymlinkPath(
    workspaceRoot,
    projectSlug,
    "publication-package-f-material-flow",
  );

  const current = async () =>
    (
      await db
        .select()
        .from(attachments)
        .where(eq(attachments.projectId, projectId))
    )[0];

  await expect(
    attachPackage({
      ...target,
      db: loseCommit(db, async () => Boolean(await current())),
      packageInstallId: initial.id,
    }),
  ).rejects.toThrow("lost committed response");
  await mkdir(dirname(link), { recursive: true });
  await writeFile(link, "keep local content");
  expect(await serviceDependency(db, new AbortController().signal)).toBe(true);
  const pending = await db.execute(
    sql`SELECT reason FROM project_flow_link_publications WHERE project_id=${projectId}`,
  );

  expect(pending.rows).toEqual([{ reason: "project_flow_link_conflict" }]);
  expect(await readFile(link, "utf8")).toBe("keep local content");
  await rm(link);
  await db.execute(
    sql`UPDATE project_flow_link_publications SET due_at=now() WHERE project_id=${projectId}`,
  );
  expect(await serviceDependency(db, new AbortController().signal)).toBe(true);
  const [flow] = await db
    .select()
    .from(flows)
    .where(eq(flows.projectId, projectId));

  expect(await readlink(link)).toBe(flow!.installedPath);

  const foreignRef = "unrelated-operator-flow";
  const foreignLink = projectFlowSymlinkPath(
    workspaceRoot,
    projectSlug,
    foreignRef,
  );

  await db.insert(flows).values({
    ...flow!,
    id: randomUUID(),
    flowRefId: foreignRef,
    installedPath: systemCachePath(foreignRef, flow!.revision),
    packageInstallId: null,
  });
  await writeFile(foreignLink, "operator-owned");

  await writePackage("manual-publication", "updated", "publication-package");
  const next = await installPackageRevision({ db, ...pin, version: "v2" });
  const attachment = (await current())!;

  await expect(
    upgradeAttachment({
      ...target,
      db: loseCommit(
        db,
        async () => (await current())?.packageInstallId === next.id,
      ),
      attachmentId: attachment.id,
      packageInstallId: next.id,
    }),
  ).rejects.toThrow("lost committed response");
  expect(await serviceDependency(db, new AbortController().signal)).toBe(true);
  expect(await readlink(link)).toBe(
    systemCachePath(
      "publication-package-f-material-flow",
      next.resolvedRevision,
    ),
  );
  await expect(
    detachPackage({
      ...target,
      db: loseCommit(db, async () => !(await current())),
      attachmentId: attachment.id,
    }),
  ).rejects.toThrow("lost committed response");
  expect(await serviceDependency(db, new AbortController().signal)).toBe(true);
  await expect(readlink(link)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(foreignLink, "utf8")).toBe("operator-owned");
});

it("refuses cross-kind package-name ownership before executing setup for a differently named member", async () => {
  const target = await project();
  const marker = join(sandbox, "setup-before-collision");

  await writePackage(
    "name-collision",
    "member",
    "reserved-package",
    `echo ran > "${marker}"\n`,
  );
  await database.db.insert(heads).values({
    projectId: target.projectId,
    kind: "flow",
    logicalId: "reserved-package",
    ordinal: 0,
    desired: { source, version: "old" },
  });
  const install = await installPackageRevision({
    source: join(origin, "name-collision"),
    version: "v1",
    db: database.db,
    trustStatus: "trusted_by_policy",
  });

  await expect(
    attachPackage({ ...target, packageInstallId: install.id }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    await database.db
      .select()
      .from(attachments)
      .where(eq(attachments.projectId, target.projectId)),
  ).toEqual([]);
});

it.each(["flow", "capability_import"] as const)(
  "settles a committed standalone %s after the original source is gone",
  async (kind) => {
    const target = await project();
    const logicalId = "already-installed";
    const directory = join(target.workspaceRoot, "original");

    await mkdir(directory);
    await writeFile(
      join(directory, kind === "flow" ? "flow.yaml" : "bundle.txt"),
      kind === "flow"
        ? "schemaVersion: 1\nname: already-installed\ncompat: {engine_min: 3.0.0}\nnodes:\n  - {id: step, type: cli, action: {command: echo done}, transitions: {success: done}}\n"
        : "bundle contents",
    );
    const desired = { source: directory, version: "v1" };
    const [head] = await target.db
      .insert(heads)
      .values({
        projectId: target.projectId,
        kind,
        logicalId,
        ordinal: 0,
        desired,
      })
      .returning();
    const [attempt] = await target.db
      .insert(attempts)
      .values({
        projectId: target.projectId,
        declarationId: head!.id,
        generation: 1,
        attemptNo: 1,
        desired,
        actorUserId: actor,
      })
      .returning();
    const run = (db = target.db) =>
      serviceDependency(db, new AbortController().signal, attempt!.id);
    const read = async () =>
      (
        await target.db
          .select()
          .from(attempts)
          .where(eq(attempts.id, attempt!.id))
      )[0];

    await run(
      loseCommit(target.db, async () =>
        Boolean((await read()).checkpoint.applicationCommitted),
      ),
    );
    expect(await read()).toMatchObject({
      status: "pending",
      stage: "projection",
    });
    await rm(directory, { recursive: true });
    await target.db
      .update(attempts)
      .set({
        status: "running",
        claimToken: randomUUID(),
        leaseExpiresAt: new Date(0),
      })
      .where(eq(attempts.id, attempt!.id));
    await target.db
      .update(users)
      .set({ role: "member" })
      .where(eq(users.id, actor));
    try {
      await run();
      expect(await read()).toMatchObject({ status: "succeeded", reason: null });
    } finally {
      await target.db
        .update(users)
        .set({ role: "admin" })
        .where(eq(users.id, actor));
    }
  },
);
