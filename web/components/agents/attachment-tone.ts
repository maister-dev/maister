import type { StatusChipTone } from "@/components/ui/status-chip";

export function attachmentTone(state: string): StatusChipTone {
  if (state === "attached") return "good";
  if (state === "deleted") return "danger";

  return "attention";
}
