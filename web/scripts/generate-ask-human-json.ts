import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { stringify } from "yaml";
import { z } from "zod";

import {
  askHumanToolInputSchema,
  privateHumanAskBodySchema,
  scopedHumanAskBodySchema,
  versionedScopedHumanAskBodySchema,
  versionedTaskAskHumanToolSchema,
} from "../lib/services/agent-question-contract";
import { versionedAssignmentQuestionInputSchema } from "../lib/specialist-assignments/question-types";
import { mediaStructuredAskDeclarationSchema } from "../lib/structured-ask";

const check = process.argv.includes("--check");

for (const [file, input] of [
  ["ask-human-input.schema.json", askHumanToolInputSchema],
  ["scoped-ask-human-input.schema.json", scopedHumanAskBodySchema],
  ["versioned-scoped-ask-human-input.schema.json", versionedScopedHumanAskBodySchema],
  ["versioned-private-ask-human-input.schema.json", privateHumanAskBodySchema],
  ["versioned-task-ask-human-input.schema.json", versionedTaskAskHumanToolSchema],
  ["versioned-assignment-question-input.schema.json", versionedAssignmentQuestionInputSchema.extend({
    assignmentId: z.string().min(1).max(128),
  })],
] as const) {
  const schema = z.toJSONSchema(input, {
    target: "draft-07",
    io: "input",
    unrepresentable: "any",
    ...(file.startsWith("versioned-") && { reused: "ref" as const }),
  }) as Record<string, unknown>;
  const props = schema.properties as
    | Record<string, Record<string, unknown>>
    | undefined;
  if (props?.continuationVersion) {
    props.continuationVersion = {
      ...(typeof props.continuationVersion.description === "string"
        ? { description: props.continuationVersion.description }
        : {}),
      type: "integer",
      enum: [1],
    };
  }
  const target = resolve(process.cwd(), "../runtime", file);
  const content = JSON.stringify(schema, null, 2) + "\n";

  if (check) {
    if ((await readFile(target, "utf8")) !== content)
      throw new Error("Human-ask schema is stale: " + file);
  } else await writeFile(target, content);
}

// The official OpenAPI validator resolves local component references. Embed the
// same generated v2 schema at both API boundaries without resolving remote files.
const media = z.toJSONSchema(mediaStructuredAskDeclarationSchema, {
  target: "openapi-3.0",
  io: "input",
  reused: "ref",
  unrepresentable: "any",
});
const { definitions = {}, ...schema } = media;
const referenced = z.record(z.string(), z.json()).parse(definitions);
const components = {
  StructuredAskMedia: schema,
  ...Object.fromEntries(
    Object.entries(referenced).map(([name, definition]) => [`StructuredAskMedia_${name}`, definition]),
  ),
};
const generated = stringify(components, { aliasDuplicateObjects: false })
  .trimEnd()
  .replaceAll("#/definitions/", "#/components/schemas/StructuredAskMedia_")
  .split("\n")
  .map((line) => `    ${line}`)
  .join("\n") + "\n";
const begin = "    # BEGIN GENERATED STRUCTURED ASK MEDIA\n";
const end = "    # END GENERATED STRUCTURED ASK MEDIA\n";

for (const name of ["web.openapi.yaml", "external/operations.openapi.yaml"]) {
  const path = resolve(process.cwd(), "../docs/api", name);
  const original = await readFile(path, "utf8");
  const start = original.indexOf(begin);
  const finish = original.indexOf(end, start + begin.length);
  if (start < 0 || finish < 0)
    throw new Error(`Missing generated Structured Ask markers: ${name}`);
  const content = original.slice(0, start + begin.length) + generated + original.slice(finish);
  if (check) {
    if (original !== content) throw new Error(`Structured Ask media OpenAPI is stale: ${name}`);
  } else await writeFile(path, content);
}
