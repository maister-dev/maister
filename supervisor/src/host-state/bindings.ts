import type { DatabaseSync } from "node:sqlite";
import type {
  CompanyBindingOutcome,
  CompanyBindingRequest,
} from "../../../runtime/execution-host-company-binding";
import type {
  ProjectBindingOutcome,
  ProjectBindingUpdate,
} from "../../../runtime/execution-host-project-binding";
import type { HostStateContext } from "./context";
import type {
  ActiveProjectBinding,
  HostCompanyBindingRow,
  HostState,
} from "./types";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { withImmediateTransaction } from "./context";

type StoredCompanyBinding = {
  company_id: string;
  revision: number;
  digest: string;
  applied_at: string;
  removed_at: string | null;
};

export function workspaceProjectBindingDigest(
  repositoryId: string,
  binding: ActiveProjectBinding,
): string {
  return workspaceEvidenceDigest({
    version: 1,
    repositoryId,
    grantRevision: binding.grantRevision,
    sourceRevision: binding.sourceRevision,
    locator: binding.locator,
    digest: binding.digest,
  });
}

type StoredProjectBinding = {
  project_id: string;
  revision: string;
  digest: string;
  source_revision: string | null;
  locator: string | null;
  ref: string | null;
};

function toCompanyBindingRow(row: StoredCompanyBinding): HostCompanyBindingRow {
  return {
    companyId: row.company_id,
    revision: row.revision,
    digest: row.digest,
    appliedAt: row.applied_at,
    removedAt: row.removed_at,
  };
}

function applyHostCompanyBinding(
  db: DatabaseSync,
  request: CompanyBindingRequest,
  nowIso: string,
): CompanyBindingOutcome {
  return withImmediateTransaction(db, () => {
    const current = db
      .prepare(
        `
      SELECT company_id, revision, digest, applied_at, removed_at
      FROM host_company_bindings WHERE company_id = ?
    `,
      )
      .get(request.companyId) as StoredCompanyBinding | undefined;

    if (current) {
      if (current.revision > request.grantRevision) return "stale";
      if (current.revision === request.grantRevision) {
        if (current.digest !== request.bindingDigest) return "conflict";
        const currentlyActive = current.removed_at === null;

        if (!currentlyActive && request.action === "install") return "stale";
        if (currentlyActive === (request.action === "install"))
          return "replayed";
      }
    }
    const appliedAt =
      request.action === "remove" && current?.applied_at
        ? current.applied_at
        : nowIso;
    const removedAt = request.action === "remove" ? nowIso : null;

    db.prepare(
      `
      INSERT INTO host_company_bindings
        (company_id, revision, digest, applied_at, removed_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (company_id) DO UPDATE SET
        revision = excluded.revision,
        digest = excluded.digest,
        applied_at = excluded.applied_at,
        removed_at = excluded.removed_at
    `,
    ).run(
      request.companyId,
      request.grantRevision,
      request.bindingDigest,
      appliedAt,
      removedAt,
    );

    return "applied";
  });
}

function applyHostProjectBinding(
  db: DatabaseSync,
  update: ProjectBindingUpdate,
): ProjectBindingOutcome {
  return withImmediateTransaction(db, () => {
    const current = db
      .prepare(
        `
      SELECT project_id, CAST(revision AS TEXT) AS revision, digest, source_revision, locator, ref
      FROM host_project_bindings WHERE repository_id = ?
    `,
      )
      .get(update.repositoryId) as StoredProjectBinding | undefined;
    const revision = BigInt(update.revision);
    const sourceRevision =
      update.kind === "install" ? update.sourceRevision : null;
    const locator = update.kind === "install" ? update.locator : null;
    const ref = update.kind === "install" ? update.ref : null;

    if (current) {
      if (current.project_id !== update.projectId) return "conflict";
      const currentRevision = BigInt(current.revision);

      if (currentRevision > revision) return "stale";
      if (currentRevision === revision) {
        if (current.digest !== update.digest) return "conflict";
        if (current.locator === null && locator !== null) return "stale";
        if (current.locator === locator)
          return current.source_revision === sourceRevision &&
            current.ref === ref
            ? "replayed"
            : "conflict";
        if (locator !== null) return "conflict";
      }
    }
    db.prepare(
      `
      INSERT INTO host_project_bindings
        (repository_id, project_id, revision, digest, source_revision, locator, ref)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (repository_id) DO UPDATE SET
        revision = excluded.revision, digest = excluded.digest,
        source_revision = excluded.source_revision, locator = excluded.locator, ref = excluded.ref
    `,
    ).run(
      update.repositoryId,
      update.projectId,
      revision,
      update.digest,
      sourceRevision,
      locator,
      ref,
    );

    return "applied";
  });
}

export type BindingsStore = Pick<
  HostState,
  | "applyProjectBinding"
  | "getProjectRepository"
  | "boundRepository"
  | "getActiveProjectBinding"
  | "getProjectRepositoryRevision"
  | "countProjectRepositories"
  | "applyCompanyBinding"
  | "getActiveCompanyBinding"
  | "countActiveCompanyBindings"
>;

export function createBindingsStore(ctx: HostStateContext): BindingsStore {
  const { db, storage, now } = ctx;

  return {
    applyProjectBinding(update) {
      return storage.write(() => applyHostProjectBinding(db, update));
    },
    getProjectRepository(repositoryId) {
      const row = db
        .prepare(
          "SELECT locator FROM host_project_bindings WHERE repository_id = ? AND locator IS NOT NULL",
        )
        .get(repositoryId) as { locator: string } | undefined;

      return row?.locator;
    },
    boundRepository(projectId, grant, source) {
      const row = db
        .prepare(
          "SELECT locator FROM host_project_bindings WHERE project_id=? AND repository_id=? AND revision=? AND source_revision=? AND locator IS NOT NULL",
        )
        .get(projectId, projectId, BigInt(grant), source);

      return typeof row?.locator === "string" ? row.locator : undefined;
    },
    getActiveProjectBinding(repositoryId) {
      const row = db
        .prepare(
          "SELECT CAST(revision AS TEXT) AS revision, source_revision, locator, digest FROM host_project_bindings WHERE project_id=? AND repository_id=? AND locator IS NOT NULL",
        )
        .get(repositoryId, repositoryId);

      return typeof row?.revision === "string" &&
        typeof row.source_revision === "string" &&
        typeof row.locator === "string" &&
        typeof row.digest === "string"
        ? {
            grantRevision: row.revision,
            sourceRevision: row.source_revision,
            locator: row.locator,
            digest: row.digest,
          }
        : undefined;
    },
    getProjectRepositoryRevision(repositoryId) {
      const row = db
        .prepare(
          "SELECT CAST(revision AS TEXT) AS revision FROM host_project_bindings WHERE repository_id = ? AND locator IS NOT NULL",
        )
        .get(repositoryId) as { revision: string } | undefined;

      return row?.revision;
    },
    countProjectRepositories() {
      const row = db
        .prepare(
          "SELECT count(*) AS count FROM host_project_bindings WHERE locator IS NOT NULL",
        )
        .get() as { count: number };

      return row.count;
    },
    applyCompanyBinding(request) {
      return storage.write(() =>
        applyHostCompanyBinding(db, request, now().toISOString()),
      );
    },
    getActiveCompanyBinding(companyId) {
      const row = db
        .prepare(
          "SELECT company_id, revision, digest, applied_at, removed_at FROM host_company_bindings WHERE company_id = ? AND removed_at IS NULL",
        )
        .get(companyId) as StoredCompanyBinding | undefined;

      return row ? toCompanyBindingRow(row) : undefined;
    },
    countActiveCompanyBindings() {
      const row = db
        .prepare(
          "SELECT count(*) AS count FROM host_company_bindings WHERE removed_at IS NULL",
        )
        .get() as { count: number };

      return row.count;
    },
  };
}
