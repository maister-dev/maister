import "server-only";

import { z } from "zod";

import {
  snapshotDeliveryKeySchema,
  snapshotResolutionSchema,
} from "./knowledge-snapshot";

import { MaisterError } from "@/lib/errors";
import { readBoundedFormData } from "@/lib/http/bounded-multipart";
import { importMaxBytes } from "@/lib/instance-config";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const projectId = z.string().min(1).max(128);
const applySchema = z.object({
  previewToken: z.string().min(1).max(2048),
  idempotencyKey: snapshotDeliveryKeySchema,
  resolutions: z.string().max(32000),
});

export async function readSnapshotUpload(
  request: Request,
  extraFields: readonly string[] = [],
) {
  assertInteractiveLaunchOrigin(request);
  const form = await readBoundedFormData(request, importMaxBytes() + 40 * 1024);
  const fields = [...form.keys()];
  const allowed = ["projectId", "archive", ...extraFields];

  if (
    new Set(fields).size !== fields.length ||
    fields.some((field) => !allowed.includes(field))
  ) {
    throw new MaisterError("CONFIG", "Invalid snapshot form fields");
  }
  const project = projectId.safeParse(form.get("projectId"));
  const file = form.get("archive");

  if (
    !project.success ||
    !(file instanceof File) ||
    !file.name.toLowerCase().endsWith(".zip")
  ) {
    throw new MaisterError(
      "CONFIG",
      "Select a project and a Markdown ZIP archive",
    );
  }
  if (file.size > importMaxBytes()) {
    throw new MaisterError(
      "PRECONDITION",
      "The archive exceeds the import limits.",
      { details: { reason: "payload_too_large" } },
    );
  }

  return {
    projectId: project.data,
    archive: new Uint8Array(await file.arrayBuffer()),
    form,
  };
}

export async function readSnapshotApply(request: Request) {
  const { form, ...input } = await readSnapshotUpload(request, [
    "previewToken",
    "idempotencyKey",
    "resolutions",
  ]);
  const options = applySchema.safeParse(Object.fromEntries(form));

  if (!options.success)
    throw new MaisterError(
      "CONFIG",
      "Review the snapshot preview before applying the import",
    );
  let parsed: unknown;

  try {
    parsed = JSON.parse(options.data.resolutions || "{}");
  } catch (error) {
    throw new MaisterError("CONFIG", "Invalid snapshot resolutions", {
      cause: error,
    });
  }
  const resolutions = snapshotResolutionSchema.safeParse(parsed);

  if (!resolutions.success)
    throw new MaisterError("CONFIG", "Invalid snapshot resolutions");

  return { ...input, ...options.data, resolutions: resolutions.data };
}
