import type { RuntimeObjectMetadata } from "./contracts";

import { MaisterError } from "@/lib/errors";
import { parseRuntimeObjectWireMetadata } from "@/lib/supervisor-client";

import {
  RUNTIME_OBJECT_KINDS,
  RUNTIME_OBJECT_RETENTION_CLASSES,
  RUNTIME_OBJECT_STATES,
} from "./types";

export function readRuntimeObjectMetadata(
  value: unknown,
): RuntimeObjectMetadata {
  const metadata = parseRuntimeObjectWireMetadata(value);
  const kind = RUNTIME_OBJECT_KINDS.find((entry) => entry === metadata.kind);
  const state = RUNTIME_OBJECT_STATES.find((entry) => entry === metadata.state);
  const retentionClass = RUNTIME_OBJECT_RETENTION_CLASSES.find(
    (entry) => entry === metadata.retentionClass,
  );
  if (!kind || !state || !retentionClass)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The runtime object metadata uses unsupported values",
    );
  return { ...metadata, kind, state, retentionClass };
}
