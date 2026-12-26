import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { runWebhookDeliveryJob } from "@/lib/scheduler/handlers/webhook-delivery";

describe("runWebhookDeliveryJob", () => {
  it("skip-passes with skipped:disabled when webhooksEnabled is false", async () => {
    const client = new Client();
    const db = drizzle(client, { schema });

    // Drizzle requests the settings projection in array mode. There are no
    // events for the skip pass or the internal specialist delivery passes.
    vi.spyOn(client, "query")
      .mockImplementation(async () => ({ rowCount: 0, rows: [] }))
      .mockImplementationOnce(async () => ({ rowCount: 1, rows: [[false]] }));
    const summary = await runWebhookDeliveryJob({ db });

    expect(client.query).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringMatching(/DELETE FROM webhook_events/i),
      }),
      expect.anything(),
    );
    expect(summary).toEqual({
      skipped: "disabled",
      skippedEvents: 0,
      fanout: 0,
      delivered: 0,
      failed: 0,
      dead: 0,
      pruned: 0,
    });
  });
});
