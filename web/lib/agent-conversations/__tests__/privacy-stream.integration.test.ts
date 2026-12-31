import type { Notification } from "pg";

import { expect, it } from "vitest";

import { addProjectMember } from "@/test-support/librarian-seed";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

it("IT-EDGE-PAC-04 publishes only committed private revision and authority hints without message content", async () => {
  await withSelectedHostCase(
    "conversation_private_wake",
    async ({ database, root, resources }) => {
      const fixture = await conversationFixture(database, root);
      await addProjectMember(database.db, {
        userId: fixture.userId,
        projectId: fixture.projectId,
        role: "member",
      });
      const listener = await database.pool.connect();
      const hints: unknown[] = [];
      const receive = (message: Notification) => {
        if (message.channel === "maister_conversation_wake")
          hints.push(JSON.parse(message.payload!));
      };
      resources.defer(async () => {
        listener.off("notification", receive);
        try {
          await listener.query("UNLISTEN *");
        } finally {
          listener.release();
        }
      });
      listener.on("notification", receive);
      await listener.query("LISTEN maister_conversation_wake");
      await commitConversationWrite(database, async (client) => {
        await writePair(client, fixture);
        expect(hints).toEqual([]);
      });
      await listener.query("SELECT 1");
      const { conversationId, userId, projectId, agentId } = fixture;
      expect(hints.splice(0)).toEqual([{ kind: "thread", conversationId }]);
      await expect(
        commitConversationWrite(database, async (client) => {
          await client.query(
            "UPDATE project_agent_conversations SET version=version+1 WHERE id=$1",
            [conversationId],
          );
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      await database.pool.query(
        "UPDATE agent_project_links SET enabled=enabled WHERE id=$1",
        [fixture.linkId],
      );
      await database.pool.query(
        "UPDATE agents SET enabled=enabled WHERE id=$1",
        [agentId],
      );
      await database.pool.query("UPDATE agents SET enabled=false WHERE id=$1", [
        agentId,
      ]);
      await database.pool.query(
        "UPDATE agent_project_links SET enabled=false WHERE id=$1",
        [fixture.linkId],
      );
      await database.pool.query(
        "UPDATE users SET must_change_password=true WHERE id=$1",
        [userId],
      );
      await database.pool.query(
        "UPDATE projects SET archived_at=now() WHERE id=$1",
        [projectId],
      );
      await database.pool.query(
        "DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",
        [userId, projectId],
      );
      await listener.query("SELECT 1");
      expect(hints).toEqual([
        { kind: "agent", agentId },
        { kind: "attachment", projectId, agentId },
        { kind: "viewer", userId },
        { kind: "project", projectId },
        { kind: "member", projectId, userId },
      ]);
    },
  );
});
