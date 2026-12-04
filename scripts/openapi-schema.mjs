/**
 * Convert OpenAPI 3.0 exclusive bounds to the JSON Schema syntax used by Ajv.
 * @param {unknown} value
 * @returns {unknown}
 */
export function normalizeOpenApiBounds(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return value;

  const schema = { ...value };
  for (const [keyword, bound] of [
    ["exclusiveMinimum", "minimum"],
    ["exclusiveMaximum", "maximum"],
  ]) {
    if (typeof schema[keyword] !== "boolean" || typeof schema[bound] !== "number")
      continue;
    if (schema[keyword]) schema[keyword] = schema[bound];
    else delete schema[keyword];
  }
  return schema;
}
