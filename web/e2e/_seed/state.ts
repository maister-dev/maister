import path from "node:path";

// Keep storageState and runtime writes outside the checkout and evidence tree.
export function browserStatePath(...segments: string[]): string {
  const root = process.env.MAISTER_E2E_STATE_ROOT;

  if (!root || !path.isAbsolute(root))
    throw new Error("Browser state requires the e2e/run.ts invocation owner");
  const target = path.resolve(root, ...segments);

  if (!target.startsWith(root + path.sep))
    throw new Error("Browser state path escaped its invocation root");

  return target;
}
