import { readFileSync } from "node:fs";

import { Ajv } from "ajv";
import { expect } from "vitest";
import { parse } from "yaml";

import { normalizeOpenApiBounds } from "../../scripts/openapi-schema.mjs";

function normalizeSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeSchema);
  if (!value || typeof value !== "object") return value;

  const record = normalizeOpenApiBounds(
    Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "nullable")
        .map(([key, item]) => [key, normalizeSchema(item)]),
    ),
  );

  return "nullable" in value && value.nullable === true
    ? { anyOf: [record, { type: "null" }] }
    : record;
}

const validator = new Ajv({ strict: false, validateFormats: false });

type PostContract = {
  $ref?: string;
  content?: Record<string, { schema: { $ref?: string } }>;
};

function loadContract(file: string) {
  const document = parse(
    readFileSync(new URL(`../../docs/api/${file}.openapi.yaml`, import.meta.url), "utf8"),
  ) as {
    components: object;
    paths: Record<string, { post?: { responses: Record<string, PostContract> } }>;
  };

  validator.addSchema(normalizeSchema({ components: document.components }) as object, file);

  return document;
}

function expectContract(ref: string, value: unknown): void {
  const validate = validator.getSchema(ref);

  if (!validate) throw new Error(`OpenAPI schema is missing: ${ref}`);
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

let web: ReturnType<typeof loadContract> | undefined;

export function expectWebApiContract(name: string, value: unknown): void {
  web ??= loadContract("web");
  expectContract(`web#/components/schemas/${name}`, value);
}

export function expectWebPostReceipt(path: string, response: Response, value: unknown): void {
  web ??= loadContract("web");
  const media = response.headers.get("content-type")?.split(";")[0].trim();
  const contract = web.paths[path]?.post?.responses[response.status];
  const ref = media && contract?.content?.[media]?.schema.$ref;

  if (!ref) throw new Error(`Missing POST ${path} receipt for ${response.status} ${media}`);
  expectContract(`web${ref}`, value);
}

let external: ReturnType<typeof loadContract> | undefined;

export async function expectExternalPostResponse(path: string, response: Response): Promise<void> {
  const file = "external/operations";

  external ??= loadContract(file);
  const ref = external.paths[path]?.post?.responses[response.status]?.$ref;

  if (!ref) throw new Error(`Missing POST ${path} response ${response.status}`);
  expectContract(
    `${file}${ref}/content/application~1json/schema`,
    await response.clone().json(),
  );
}
