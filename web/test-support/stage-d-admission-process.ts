import { closeDb, getDb } from "@/lib/db/client";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";

async function main(): Promise<void> {
  const [intentId, checkpoint] = process.argv.slice(2);
  if (!intentId || !process.send) throw new Error("A test intent and parent IPC channel are required");
  const db = getDb();
  try {
    if (checkpoint === "provisional") {
      const claim = await claimTaskLaunchIntent(db, intentId);
      if (!claim) throw new Error("The worker did not commit a provisional claim");
    } else if (checkpoint === "bound") {
      await prepareTaskLaunchIntent(db, intentId);
    } else throw new Error("The worker needs an admission checkpoint");
    // Keep the real worker and its DB client alive until the parent kills it.
    process.on("message", () => {});
    process.send({ checkpoint });
  } catch (error) {
    await closeDb();
    throw error;
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
