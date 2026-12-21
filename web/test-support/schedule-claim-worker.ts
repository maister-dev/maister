import { claimScheduledLaunch } from "@/lib/scheduled-launches/service";

async function main(): Promise<void> {
  const [, , projectId, scheduledLaunchId] = process.argv;
  const claim = await claimScheduledLaunch({
    projectId,
    scheduledLaunchId,
    source: "tick",
  });

  if (!process.send) throw new Error("Missing test IPC");
  process.send(claim.reservation.id);
  // The parent terminates this owner at the committed reservation boundary.
  process.on("message", () => {
    throw new Error("Unexpected worker command");
  });
}
void main();
