import { unifiedLineDiff } from "@/lib/flows/editor/text-diff";

/** Bound the quadratic line matcher, retaining all text on either side. */
export function boundedTextDiff(before: string, after: string): string {
  if (before.split("\n").length * after.split("\n").length > 1_000_000)
    return [unifiedLineDiff(before, ""), unifiedLineDiff("", after)].join("\n");

  return unifiedLineDiff(before, after);
}
