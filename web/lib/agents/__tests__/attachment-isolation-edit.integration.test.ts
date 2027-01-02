import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it, vi } from "vitest";

import { readBindingImpact } from "@/lib/agents/binding-review";
import { inspectBinding } from "@/lib/agents/external-binding";
import { updateAgentLink } from "@/lib/agents/project-links";
import * as schema from "@/lib/db/schema";
import { seedReviewSkillPins } from "@/test-support/agent-grants";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";
import { declareCurrentTestDatabaseWriter } from "@/test-support/pg-container";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

it("previews and saves the same proposed attachment under required offline isolation", async () => {
  await withSelectedHostCase("attachment_edit", async ({ database, root }) => {
    await declareCurrentTestDatabaseWriter(database);
    const { pool } = database;
    const db = drizzle(pool, { schema });
    const { agentProjectLinks, agentProjectMcpAdditions, capabilityRecords } = schema;
    const { host, fixture: { projectId, agentId, runnerId, userId } } = await seedOwnedCreate(database, root);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    await db.execute(sql`UPDATE execution_hosts SET capabilities = capabilities || '{"workspaceProtocol":[1]}'::jsonb
      WHERE id = ${host.id}`);
    const target = { projectId, agentId };
    const { guard } = await readBindingImpact(db, target);
    const { linkId, expectedRevision, schedulesRevision, installRevision } = guard;
    if (!linkId || !installRevision || !expectedRevision || !schedulesRevision)
      throw new Error("Expected an attached offline agent");
    const pins = await seedReviewSkillPins(database, projectId, root);
    const settings = { taskParticipation: "manual" as const, runnerOverrideId: runnerId };
    const preview = async (selectedSkillPins: typeof pins) => {
      const { guard: current } = await readBindingImpact(db, target);
      return db.transaction((tx) => inspectBinding(tx, target, "review-token", {
        action: "update", linkId, installRevision, schedulesRevision,
        expectedRevision: current.expectedRevision!, ...settings, selectedSkillPins,
      }));
    };
    expect((await preview([])).blockers).toEqual([]);
    expect((await preview(pins)).blockers).toContain("isolation_unsupported");
    await expect(updateAgentLink({
      ...target, patch: { ...settings, selectedSkillPins: pins },
    }, db)).rejects.toMatchObject({ details: { reason: "target_ineligible" } });

    // Reproduce a pin saved before isolation became mandatory.
    await db.update(agentProjectLinks).set({ selectedSkillPins: pins }).where(eq(agentProjectLinks.id, linkId));
    expect((await preview([])).blockers).toEqual([]);
    await updateAgentLink({ ...target, patch: { ...settings, selectedSkillPins: [] } }, db);
    await expect(updateAgentLink({
      ...target, patch: { selectedSkillPins: pins },
    }, db)).rejects.toMatchObject({ details: { reason: "target_ineligible" } });

    await db.insert(capabilityRecords).values({
      id: randomUUID(), projectId, capabilityRefId: "design", kind: "mcp",
      source: "project", label: "Design", agents: ["codex"], enforceability: "enforced",
      material: { transport: "http", url: "https://example.test/mcp" },
    });
    await expect(updateAgentLink({
      ...target,
      actorUserId: userId,
      patch: { additionalMcpRefs: ["design"], expectedInstallId: installRevision, schedulesRevision },
    }, db)).rejects.toMatchObject({ details: { reason: "target_ineligible" } });
    await db.insert(agentProjectMcpAdditions).values({ linkId, refId: "design" });
    const withheld = { withheldOptionalMcps: ["design"] };
    await updateAgentLink({ ...target, patch: { toolAuthorityOverride: withheld } }, db);
    await expect(updateAgentLink({ ...target, patch: { toolAuthorityOverride: null } }, db))
      .rejects.toMatchObject({ details: { reason: "target_ineligible" } });
    const [saved] = await db.select().from(agentProjectLinks).where(eq(agentProjectLinks.id, linkId));
    expect(saved).toMatchObject({ selectedSkillPins: [], toolAuthorityOverride: withheld });
  });
});
