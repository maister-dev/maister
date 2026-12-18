import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { ReserveRuntimeObjectPayload } from "./types";

import { pathToFileURL } from "node:url";

import { MAX_ACP_FRAME_BYTES } from "./bounded-acp-stream";
import { sniffRasterMediaType } from "../../runtime/passive-media-profile";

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
    imageByteBudget?: number;
  }): Promise<{
    metadata: { mimeType: string };
    path: string;
    imageBytes?: Buffer;
  }>;
};

type WorkspaceFileBlock =
  | PromptWorkspaceFileRefBlock
  | Extract<acp.ContentBlock, { type: "resource_link" }>;

export type PromptWorkspaceFileResolver = {
  resolveWorkspaceFileRef(
    block: WorkspaceFileBlock,
    index: number,
  ): Promise<{ path: string; name: string; mimeType?: string }>;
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

export function isWorkspaceFileBlock(
  value: unknown,
): value is WorkspaceFileBlock {
  const type = (value as { type?: unknown } | null)?.type;

  return type === "workspace_file_ref" || type === "resource_link";
}

// The object ID and workspace_file_ref are resolved at the host trust boundary
// sequentially in exact ordinal order. The manager never sees host-private
// paths and ACP never receives custom wrapper types. If any single block fails
// verification, the entire turn is aborted before any ACP call occurs.
export async function resolvePromptRuntimeObjects(input: {
  blocks: readonly unknown[] | undefined;
  resolver: PromptObjectResolver;
  promptImageSupported?: boolean;
  workspaceFileResolver?: PromptWorkspaceFileResolver;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
}): Promise<acp.ContentBlock[] | undefined> {
  if (!input.blocks || input.blocks.length === 0) return undefined;

  const resolvedBlocks: acp.ContentBlock[] = [];
  // Bound the total base64 contribution to half a frame, including padding.
  let imageBudget = input.promptImageSupported ? MAX_ACP_FRAME_BYTES / 2 : 0;

  for (const [index, block] of input.blocks.entries()) {
    if (isRuntimeObjectBlock(block)) {
      const imageByteBudget = 3 * Math.floor(imageBudget / 4);
      const resolved = await input.resolver.resolvePromptReference({
        objectId: block.objectId,
        runId: input.runId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.assignmentEpoch,
        expectedKind: PROMPT_REFERENCE_KIND,
        imageByteBudget,
      });
      const { imageBytes, metadata } = resolved;

      if (
        imageBytes &&
        imageBytes.length <= imageByteBudget &&
        block.mimeType === metadata.mimeType &&
        sniffRasterMediaType(imageBytes) === metadata.mimeType
      ) {
        const data = imageBytes.toString("base64");

        imageBudget -= data.length;
        resolvedBlocks.push({ type: "image", data, mimeType: metadata.mimeType });
        continue;
      }

      resolvedBlocks.push({
        type: "resource_link",
        uri: pathToFileURL(resolved.path).href,
        name: block.name,
        mimeType: block.mimeType ?? resolved.metadata.mimeType,
        ...(block.description ? { description: block.description } : {}),
      } as acp.ContentBlock);
    } else if (isWorkspaceFileBlock(block)) {
      if (!input.workspaceFileResolver) {
        throw new Error(
          "workspace_file_ref block requires a host workspace file resolver",
        );
      }
      const resolved =
        await input.workspaceFileResolver.resolveWorkspaceFileRef(block, index);

      if (block.type === "resource_link") {
        resolvedBlocks.push({
          ...block,
          uri: pathToFileURL(resolved.path).href,
        });
        continue;
      }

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
