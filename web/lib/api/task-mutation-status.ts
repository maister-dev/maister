import "server-only";

import type { MaisterError } from "@/lib/errors";

import { httpStatusForCode } from "@/lib/api/project-route-helpers";
import { isJsonBodyTooLargeError } from "@/lib/http/bounded-json";

/** Session task writes use 422 for invalid input and 413 for byte limit errors. */
export function taskMutationStatus(error: MaisterError): number {
  if (isJsonBodyTooLargeError(error)) return 413;
  if (error.code === "CONFIG") return 422;

  return httpStatusForCode(error.code);
}

/** Only an explicit target edit treats selection refusals as input errors. */
export function taskEditStatus(error: MaisterError): number {
  const reason = error.details?.reason;

  if (error.code === "PRECONDITION" &&
      (reason === "target_ineligible" || reason === "continuation_unsupported")) return 422;

  return taskMutationStatus(error);
}
