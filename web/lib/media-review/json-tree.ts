const entryLimit = 4_096;
const depthLimit = 64;

export type JsonTree =
  | {
      key: string;
      children: JsonTree[];
    }
  | {
      key: string;
      text: string;
    };

type TreeResult =
  { state: "ready"; root: JsonTree } | { state: "malformed" | "too_large" };

export function readJsonTree(input: string): TreeResult {
  let source: unknown;
  try {
    source = JSON.parse(input);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;

    return { state: "malformed" };
  }

  let remaining = entryLimit;
  function read(key: string, value: unknown, depth: number): JsonTree | null {
    if (remaining-- <= 0 || depth > depthLimit) return null;
    if (value === null || typeof value !== "object") {
      return {
        key,
        text: typeof value === "number" ? String(value) : JSON.stringify(value),
      };
    }
    const children: JsonTree[] = [];
    for (const [entryKey, entryValue] of Object.entries(value)) {
      const child = read(entryKey, entryValue, depth + 1);
      if (!child) return null;
      children.push(child);
    }

    return { key, children };
  }
  const root = read("$", source, 1);

  return root ? { state: "ready", root } : { state: "too_large" };
}

export function searchJsonTree(
  root: JsonTree,
  target: string,
): JsonTree | null {
  if (root.key.toLowerCase().includes(target)) return root;
  if ("text" in root)
    return root.text.toLowerCase().includes(target) ? root : null;
  const children = root.children.flatMap((node) => {
    const match = searchJsonTree(node, target);

    return match ? [match] : [];
  });

  return children.length ? { ...root, children } : null;
}
