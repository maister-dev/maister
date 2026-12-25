import "server-only";

import { createHash } from "node:crypto";

import { canonicalCommandJson } from "../../../runtime/command-json";

export function retryDigest(value: unknown): string {
  return createHash("sha256").update(canonicalCommandJson(value)).digest("hex");
}
