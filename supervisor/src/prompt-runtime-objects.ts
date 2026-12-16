import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { ReserveRuntimeObjectPayload } from "./types";

import { pathToFileURL } from "node:url";

// The only object kind a prompt may reference by opaque id: a manager-side
// upload published for that session. Output, evidence and capability objects
// reach the adapter through their own env/materialization paths, never as a
// prompt resource, so the registry is told the exact kind to expect.
export const PROMPT_REFERENCE_KIND: ReserveRuntimeObjectPayload["kind"] =
  "attachment";

export type PromptRuntimeObjectBlock = {
  type: "runtime_object";
  objectId: string;
  name: string;
  mimeType?: string;
  description?: string;
};

export type PromptWorkspaceFileRefBlock = {
  type: "workspace_file_ref";
  relativePath: string;
  ordinal: number;
  name?: string;
  mimeType?: string;
  description?: string;
};

export type PromptObjectResolver = {
  resolvePromptReference(input: {
    objectId: string;
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    expectedKind: ReserveRuntimeObjectPayload["kind"];
    expectedGeneration?: number;
  }): Promise<{ metadata: { mimeType: string }; path: string }>;
};

export type PromptWorkspaceFileResolver = {
  resolveWorkspaceFileRef(input: {
    relativePath: string;
    ordinal: number;
    name?: string;
  }): Promise<{ path: string; name: string; mimeType?: string }>;
};

function isRuntimeObjectBlock(
  value: unknown,
): value is PromptRuntimeObjectBlock {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "runtime_object"
  );
}

function isWorkspaceFileRefBlock(
  value: unknown,
): value is PromptWorkspaceFileRefBlock {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "workspace_file_ref"
  );
}

// The object ID and workspace_file_ref are resolved at the host trust boundary
// sequentially in exact ordinal order. The manager never sees host-private
// paths and ACP never receives custom wrapper types. If any single block fails
// verification, the entire turn is aborted before any ACP call occurs.
export async function resolvePromptRuntimeObjects(input: {
  blocks: readonly unknown[] | undefined;
  resolver: PromptObjectResolver;
  workspaceFileResolver?: PromptWorkspaceFileResolver;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
}): Promise<acp.ContentBlock[] | undefined> {
  if (!input.blocks || input.blocks.length === 0) return undefined;

  const resolvedBlocks: acp.ContentBlock[] = [];

  for (const block of input.blocks) {
    if (isRuntimeObjectBlock(block)) {
      const resolved = await input.resolver.resolvePromptReference({
        objectId: block.objectId,
        runId: input.runId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
        expectedKind: PROMPT_REFERENCE_KIND,
      });

      resolvedBlocks.push({
        type: "resource_link",
        uri: pathToFileURL(resolved.path).href,
        name: block.name,
        mimeType: block.mimeType ?? resolved.metadata.mimeType,
        ...(block.description ? { description: block.description } : {}),
      } as acp.ContentBlock);
    } else if (isWorkspaceFileRefBlock(block)) {
      if (!input.workspaceFileResolver) {
        throw new Error(
          "workspace_file_ref block requires a host workspace file resolver",
        );
      }
      const resolved =
        await input.workspaceFileResolver.resolveWorkspaceFileRef({
          relativePath: block.relativePath,
          ordinal: block.ordinal,
          name: block.name,
        });

      resolvedBlocks.push({
        type: "resource_link",
        uri: pathToFileURL(resolved.path).href,
        name: block.name ?? resolved.name,
        ...((block.mimeType ?? resolved.mimeType)
          ? { mimeType: block.mimeType ?? resolved.mimeType }
          : {}),
        ...(block.description ? { description: block.description } : {}),
      } as acp.ContentBlock);
    } else {
      resolvedBlocks.push(block as acp.ContentBlock);
    }
  }

  return resolvedBlocks;
}
