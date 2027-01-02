import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { readInstalledAgentDefinition, type EffectiveAgentDefinition } from "@/lib/agents/effective";
import { retryDigest } from "@/lib/agents/retry-digest";
import {
  loadAttachedPackagesAndReadyImports,
  resolveAgentSelectedSkills,
} from "@/lib/capabilities/selected-skills";
import { taskAgentPackageContentDigest } from "./agent-attachment-digest";
import { launchRefusal } from "./launch-refusal";

type SkillSelection = Omit<Parameters<typeof resolveAgentSelectedSkills>[1], "declaredSkills" | "mode">;
type SkillSources = Awaited<ReturnType<typeof loadAttachedPackagesAndReadyImports>>;

export type TaskAgentFiles = Readonly<{
  definition: typeof readInstalledAgentDefinition;
  digest: typeof taskAgentPackageContentDigest;
  validateSkills: (db: Db, selection: SkillSelection, sources: SkillSources) => Promise<void>;
}>;

export const taskAgentFiles: TaskAgentFiles = {
  definition: readInstalledAgentDefinition,
  digest: taskAgentPackageContentDigest,
  validateSkills: async (db, selection, sources) => {
    await resolveAgentSelectedSkills(db, {
      ...selection,
      declaredSkills: undefined,
      mode: "enforce",
    }, sources);
  },
};

/**
 * One launch resolves one definition, package and selected skill set. Re-read
 * their SQL identities under lock and refuse drift without touching disk.
 */
export function prepareTaskAgentFiles(): Readonly<{ prepare: TaskAgentFiles; recheck: TaskAgentFiles }> {
  let definition: { identity: string; value: EffectiveAgentDefinition } | undefined;
  let content: { path: string; digest: string } | undefined;
  let skills: string | undefined;

  return {
    prepare: {
      definition: async (agentId, pin) => {
        const value = await taskAgentFiles.definition(agentId, pin);
        definition = { identity: retryDigest({ agentId, pin }), value };
        return value;
      },
      digest: async (path) => {
        const digest = await taskAgentFiles.digest(path);
        content = { path, digest };
        return digest;
      },
      validateSkills: async (db, selection, sources) => {
        await taskAgentFiles.validateSkills(db, selection, sources);
        skills = retryDigest({ selection, sources });
      },
    },
    recheck: {
      definition: async (agentId, pin) => {
        if (definition?.identity !== retryDigest({ agentId, pin }))
          throw launchRefusal("launch_settings_changed");
        return definition.value;
      },
      digest: async (path) => {
        if (content?.path !== path) throw launchRefusal("launch_settings_changed");
        return content.digest;
      },
      validateSkills: async (_db, selection, sources) => {
        if (skills !== retryDigest({ selection, sources }))
          throw launchRefusal("launch_settings_changed");
      },
    },
  };
}
