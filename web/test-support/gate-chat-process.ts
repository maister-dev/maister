import { sendGateChatTurn } from "@/lib/services/gate-chat";
import { startCanonicalProjectionWorker } from "@/lib/execution-host/events/projection-runtime";

async function main(): Promise<void> {
  const [runId, hitlRequestId, actorUserId] = process.argv.slice(2);
  if (!process.send || !runId || !hitlRequestId || !actorUserId)
    throw new Error("The Gate Chat interruption fixture requires its parent and review identity");
  startCanonicalProjectionWorker();
  await sendGateChatTurn({ runId, hitlRequestId, actorUserId, message: "Give me an example" });
  throw new Error("Gate Chat completed before the interrupted restore");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
