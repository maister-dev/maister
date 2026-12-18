import { createHash } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

// Only the opted-in live supervisor imports this observer. Keep prompt data,
// file paths, model responses and the actual session ID out of the proof.
const root = process.env.MAISTER_RUNTIME_ROOT;
if (!root) throw new Error("Missing live supervisor runtime root");
subscribe("tracing:pino_asJson:start", ({ arguments: args }) => {
  const [fields, message] = args;

  if (message !== "acp prompt-sent" || typeof fields?.acpSessionId !== "string") return;
  const fingerprint = createHash("sha256").update(fields.acpSessionId).digest("hex").slice(0, 16);

  appendFileSync(join(root, `prompt-${fingerprint}.jsonl`),
    JSON.stringify({ images: fields.images }) + "\n", { mode: 0o600 });
});
