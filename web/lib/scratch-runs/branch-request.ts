import { createHash } from "node:crypto";

export type ScratchBranchRequest = {
  runId: string;
  messageId: string;
  content: string;
  attachmentIds: readonly string[];
};

/** The user's submitted intent stays stable if the source Run is later renamed or archived. */
export function scratchBranchRequestDigest(
  input: ScratchBranchRequest,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "scratch.branch.v1",
        input.runId,
        input.messageId,
        input.content,
        input.attachmentIds,
      ]),
    )
    .digest("hex");
}
