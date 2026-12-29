import "server-only";

import type { Logger } from "pino";
import type {
  CapabilityAgent,
  CapabilityKind,
  MaisterCapabilitiesConfig,
} from "@/lib/config.schema";
import type {
  CapabilityMaterial,
  CapabilityRecordInput,
  LaunchCapabilitySource,
  PlatformMcpCapability,
  ProjectCapabilitiesInput,
  ProjectCapabilityConfig,
} from "@/lib/capabilities/types";

import { randomUUID } from "node:crypto";

import { and, eq, notInArray, sql } from "drizzle-orm";
import pino from "pino";

import { packageSkillAlias } from "../../../runtime/package-names";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { getProjectAgentsView } from "@/lib/agents/project-links";
import { loadSelectableCapabilities } from "@/lib/capabilities/resolver";
import {
  type CapabilityAgentsMask,
  type ProjectCapabilityCatalogEntry,
  skillCatalogEntry,
  subagentCatalogEntry,
} from "@/lib/capabilities/project-catalog";
import { splitFrontmatter } from "@/lib/flows/artifact-frontmatter";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { capabilityRecords } = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "capabilities",
  level: process.env.LOG_LEVEL ?? "info",
});

const selectableKinds = [
  "mcp",
  "skill",
  "rule",
  "setting",
  "restriction",
  "tool",
  "agent_definition",
  "env_profile",
] as const satisfies readonly CapabilityKind[];

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function sourceForLaunch(
  source: ProjectCapabilityConfig["source"],
): LaunchCapabilitySource {
  if (source === "platform" || source === "system") return "platform";
  if (source === "flow" || source === "flow-package") return "flow-package";

  return "project";
}

// FR-B1: capture a skill's `description` + `argument-hint` from its SKILL.md
// frontmatter into material. Rebuilt wholesale per upsert, so dropping the
// frontmatter on reinstall clears these (SET/CLEAR symmetry).
function skillFrontmatterMaterial(content: string | null | undefined): {
  description?: string;
  argHint?: string;
} {
  if (!content) return {};

  const split = splitFrontmatter(content);

  if (!split.ok || !split.frontmatter) return {};

  const out: { description?: string; argHint?: string } = {};
  const description = split.frontmatter.description;
  const argHint = split.frontmatter["argument-hint"];

  if (typeof description === "string" && description.trim().length > 0) {
    out.description = description;
  }
  if (typeof argHint === "string" && argHint.trim().length > 0) {
    out.argHint = argHint;
  }

  return out;
}

function baseMaterial(c: ProjectCapabilityConfig): CapabilityMaterial {
  switch (c.kind) {
    case "mcp":
      // NEVER store `config` — it is arbitrary user YAML
      // (z.record(z.string(), z.unknown())) that nothing downstream reads, so
      // there is no reason to keep it (ISSUE 2).
      //
      // ADR-179 (D31): `env`/`headers` VALUES are carried as declared under the
      // shared grammar. Rebuilt wholesale per upsert, so removing a key from
      // `maister.yaml` removes it from material (SET/CLEAR symmetry).
      return {
        transport: c.transport ?? "stdio",
        command: c.command ?? null,
        args: c.args ?? [],
        env: { ...(c.env ?? {}) },
        url: c.url ?? null,
        headers: { ...(c.headers ?? {}) },
        bearerTokenEnv: c.bearerTokenEnv ?? null,
      };
    case "skill":
      return {
        url: c.url ?? null,
        path: c.path ?? null,
        hasContent: !!c.content,
        ...skillFrontmatterMaterial(c.content),
      };
    case "rule":
      return { path: c.path ?? null, hasContent: !!c.content };
    case "restriction":
      // M29 (ADR-074): `paths` is the machine-readable subset the mutation
      // sensor checks — it must survive into capability_records.material.
      return {
        path: c.path ?? null,
        hasContent: !!c.content,
        paths: c.paths ?? null,
      };
    case "setting":
      return { agent: c.agent, path: c.path };
    case "tool":
      return {};
    case "agent_definition":
      return {};
    case "env_profile":
      // NEVER store env values — only key names. Unlike MCP values (ADR-179),
      // an env-profile value is not an operator-declared configuration value:
      // there is no form surface behind it and no reason to carry one.
      return {
        envKeys: Object.keys(c.env ?? {}).sort(),
      };
    default:
      return {};
  }
}

function normalizeCapability(
  c: ProjectCapabilityConfig,
): CapabilityRecordInput {
  return {
    capabilityRefId: c.id,
    kind: c.kind,
    label: c.label ?? c.id,
    source: sourceForLaunch(c.source),
    version: c.version ?? null,
    revision: c.revision ?? null,
    agents: c.agents as
      CapabilityAgent[] | Partial<Record<CapabilityAgent, string>>,
    enforceability: c.enforceability,
    selectedByDefault: c.selected_by_default,
    selectable: c.enforceability !== "unsupported",
    material: baseMaterial(c),
  };
}

export function capabilityInputsFromConfig(
  config: ProjectCapabilitiesInput,
): CapabilityRecordInput[] {
  const projectCapabilities: readonly ProjectCapabilityConfig[] = [
    ...config.mcps,
    ...config.skills,
    ...config.rules,
    ...config.restrictions,
    ...config.settings,
    ...config.tools,
    ...config.agent_definitions,
    ...config.env_profiles,
  ];
  const platformCapabilities: readonly ProjectCapabilityConfig[] =
    config.platformMcps ?? [];
  const records = [...platformCapabilities, ...projectCapabilities].map(
    normalizeCapability,
  );
  const seen = new Set<string>();

  for (const record of records) {
    const key = `${record.source}:${record.kind}:${record.capabilityRefId}`;

    if (seen.has(key)) {
      throw new MaisterError(
        "CONFIG",
        `Duplicate capability id "${record.capabilityRefId}" for ${record.source}/${record.kind}`,
      );
    }
    seen.add(key);
  }

  return records;
}

export type UpsertCapabilitiesFromConfigArgs = {
  projectId: string;
  config: MaisterCapabilitiesConfig;
  platformMcps?: PlatformMcpCapability[];
  db?: any;
  logger?: Logger;
};

export type UpsertCapabilitiesFromConfigResult = {
  capabilityIdByRef: Record<string, string>;
  upsertedCount: number;
  disabledScopes: number;
};

function refsByScope(records: readonly CapabilityRecordInput[]) {
  const scopes = new Map<string, Set<string>>();

  for (const record of records) {
    const key = `${record.source}:${record.kind}`;
    const refs = scopes.get(key) ?? new Set<string>();

    refs.add(record.capabilityRefId);
    scopes.set(key, refs);
  }

  return scopes;
}

export async function upsertCapabilitiesFromConfig(
  args: UpsertCapabilitiesFromConfigArgs,
): Promise<UpsertCapabilitiesFromConfigResult> {
  const db = args.db ?? getDb();
  const lg = args.logger ?? log;
  const desired = capabilityInputsFromConfig({
    ...args.config,
    platformMcps: args.platformMcps ?? [],
  });

  lg.info(
    {
      projectId: args.projectId,
      capabilityCount: desired.length,
      mcpCount: desired.filter((c) => c.kind === "mcp").length,
      skillCount: desired.filter((c) => c.kind === "skill").length,
      ruleCount: desired.filter((c) => c.kind === "rule").length,
    },
    "upsertCapabilitiesFromConfig start",
  );

  try {
    return await (db as { transaction: any }).transaction(async (tx: any) => {
      const capabilityIdByRef: Record<string, string> = {};

      const configOwned = sql`coalesce(${capabilityRecords.material}->>'origin','') NOT IN ('authored','package-attachment','dependency-import')`;
      for (const record of desired) {
        await assertConfigDoesNotOverwriteAuthoredRecord(
          tx,
          args.projectId,
          record,
        );

        const rows = await tx
          .insert(capabilityRecords)
          .values({
            id: randomUUID(),
            projectId: args.projectId,
            capabilityRefId: record.capabilityRefId,
            kind: record.kind,
            label: record.label,
            source: record.source,
            version: record.version,
            revision: record.revision,
            agents: record.agents,
            enforceability: record.enforceability,
            selectedByDefault: record.selectedByDefault,
            selectable: record.selectable,
            material: record.material,
            disabledAt: null,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [
              capabilityRecords.projectId,
              capabilityRecords.source,
              capabilityRecords.kind,
              capabilityRecords.capabilityRefId,
            ],
            set: {
              label: record.label,
              source: record.source,
              version: record.version,
              revision: record.revision,
              agents: record.agents,
              enforceability: record.enforceability,
              selectedByDefault: record.selectedByDefault,
              selectable: record.selectable,
              material: record.material,
              disabledAt: null,
              updatedAt: new Date(),
            },
            setWhere: configOwned,
          })
          .returning({ id: capabilityRecords.id });

        const rowId = rows[0]?.id;

        if (!rowId) {
          throw new MaisterError(
            "CONFLICT",
            `Another catalog owner claimed ${record.kind}/${record.capabilityRefId} during configuration update.`,
          );
        }

        capabilityIdByRef[
          `${record.source}:${record.kind}:${record.capabilityRefId}`
        ] = rowId;
        lg.debug(
          {
            projectId: args.projectId,
            source: record.source,
            kind: record.kind,
            capabilityRefId: record.capabilityRefId,
            enforceability: record.enforceability,
            selectedByDefault: record.selectedByDefault,
          },
          "capability upserted",
        );
      }

      // CLEAR exemptions: authored projections (M25) and package-attachment
      // records (ADR-088 — owned by attach/detach, not by config upserts).
      const scopes = refsByScope(desired);
      let disabledScopes = 0;

      for (const source of ["platform", "project", "flow-package"] as const) {
        for (const kind of selectableKinds) {
          const key = `${source}:${kind}`;
          const refs = [...(scopes.get(key) ?? [])];
          const where =
            refs.length > 0
              ? and(
                  eq(capabilityRecords.projectId, args.projectId),
                  eq(capabilityRecords.source, source),
                  eq(capabilityRecords.kind, kind),
                  notInArray(capabilityRecords.capabilityRefId, refs),
                  configOwned,
                )
              : and(
                  eq(capabilityRecords.projectId, args.projectId),
                  eq(capabilityRecords.source, source),
                  eq(capabilityRecords.kind, kind),
                  configOwned,
                );

          await tx
            .update(capabilityRecords)
            .set({
              selectable: false,
              disabledAt: new Date(),
              updatedAt: new Date(),
            })
            .where(where);
          disabledScopes += 1;
        }
      }

      lg.info(
        {
          projectId: args.projectId,
          upsertedCount: desired.length,
          disabledScopes,
        },
        "upsertCapabilitiesFromConfig done",
      );

      return {
        capabilityIdByRef,
        upsertedCount: desired.length,
        disabledScopes,
      };
    });
  } catch (err) {
    if (err instanceof MaisterError) throw err;
    throw new MaisterError(
      "CONFIG",
      `upsertCapabilitiesFromConfig failed: ${asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

async function assertConfigDoesNotOverwriteAuthoredRecord(
  tx: any,
  projectId: string,
  record: CapabilityRecordInput,
): Promise<void> {
  const rows = await tx
    .select({ id: capabilityRecords.id, material: capabilityRecords.material })
    .from(capabilityRecords)
    .where(
      and(
        eq(capabilityRecords.projectId, projectId),
        eq(capabilityRecords.source, record.source),
        eq(capabilityRecords.kind, record.kind),
        eq(capabilityRecords.capabilityRefId, record.capabilityRefId),
      ),
    )
    .limit(1);
  const existing = rows[0] as
    { id: string; material: Record<string, unknown> } | undefined;

  if (
    existing &&
    ["authored", "package-attachment", "dependency-import"].includes(
      String(existing.material.origin),
    )
  ) {
    throw new MaisterError(
      "CONFLICT",
      `config capability ${record.source}/${record.kind}/${record.capabilityRefId} would overwrite authored capability projection ${existing.id}`,
    );
  }
}

/**
 * Unified composer read model (FR-B2/B3): a project's selectable skills (each
 * with its per-runner wire form + install-captured description/argHint) plus
 * claude-only coder subagents. Switching `capabilityAgent` flips skill surface
 * forms and toggles subagent inclusion with NO other change. The per-entry
 * mapping is pure (project-catalog.ts); this loads from the DB.
 */
export async function getProjectCapabilityCatalog(
  projectId: string,
  capabilityAgent: CapabilityAgent,
  db: any = getDb(),
): Promise<ProjectCapabilityCatalogEntry[]> {
  const records = await loadSelectableCapabilities(projectId, db);
  const skills = records
    .filter((r) => r.kind === "skill")
    .map((r) => {
      const [owner, member] = r.capabilityRefId.split(":");
      const alias =
        r.material?.origin === "package-attachment" && member
          ? packageSkillAlias(owner, member)
          : undefined;

      return skillCatalogEntry(
        {
          refId: r.capabilityRefId,
          label: r.label,
          alias,
          agents: r.agents as CapabilityAgentsMask,
          material: r.material,
        },
        capabilityAgent,
      );
    });

  const entries: ProjectCapabilityCatalogEntry[] = [...skills];

  // Subagents are claude-only (FR-B3): excluded entirely for other runners.
  if (capabilityAgent === "claude") {
    const { attached } = await getProjectAgentsView(projectId, db);

    for (const view of attached) {
      const row = view.agent as Record<string, unknown>;

      if (row.mode !== "subagent" || !view.enabled) continue;

      entries.push(
        subagentCatalogEntry({
          refId: String(row.id),
          slug: subagentSlug(row),
          displayName: String(row.name ?? row.id),
          description:
            typeof row.description === "string" ? row.description : null,
        }),
      );
    }
  }

  log.debug(
    {
      projectId,
      runner: capabilityAgent,
      skillCount: skills.length,
      subagentCount: entries.length - skills.length,
    },
    "getProjectCapabilityCatalog",
  );

  return entries;
}

// Coder subagents are invoked as `@<stem>` where stem is the `.md` filename
// (e.g. `agents/reviewer.md` → `@reviewer`); fall back to name/id.
function subagentSlug(row: Record<string, unknown>): string {
  const sourcePath = typeof row.sourcePath === "string" ? row.sourcePath : "";
  const stem = sourcePath.split("/").at(-1)?.replace(/\.md$/i, "") ?? "";

  return stem || String(row.name ?? row.id);
}
