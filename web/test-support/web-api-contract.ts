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

const apiDocument = parse(
  readFileSync(new URL("../../docs/api/web.openapi.yaml", import.meta.url), "utf8"),
) as { components: { schemas: Record<string, object> } };
const validator = new Ajv({ strict: false, validateFormats: false });

validator.addSchema(normalizeSchema({ components: apiDocument.components }) as object, "web");

export function expectWebApiContract(name: string, value: unknown): void {
  const validate = validator.getSchema(`web#/components/schemas/${name}`);

  if (!validate) throw new Error(`Web OpenAPI schema is missing: ${name}`);
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}
