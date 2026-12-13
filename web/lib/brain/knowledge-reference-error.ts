import { MaisterError } from "@/lib/errors";

export function unavailableKnowledgeReference(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "Knowledge reference is unavailable",
    { details: { reason: "knowledge_reference_unavailable" } },
  );
}
