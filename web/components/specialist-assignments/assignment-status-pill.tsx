import type { StatusChipTone } from "@/components/ui/status-chip";
import type { ReactElement } from "react";
import type { SpecialistAssignmentStatus } from "@/lib/specialist-assignments/types";

import { statusChipClass } from "@/components/ui/status-chip";

const tone: Record<SpecialistAssignmentStatus, StatusChipTone> = {
  queued: "muted",
  active: "info",
  waiting_input: "attention",
  waiting_children: "info",
  waiting_resource: "attention",
  reconciling: "attention",
  awaiting_acceptance: "info",
  completed: "good",
  failed: "danger",
  cancelled: "muted",
};

export function AssignmentStatusPill({
  status,
  label,
}: {
  status: SpecialistAssignmentStatus;
  label: string;
}): ReactElement {
  return (
    <span
      className={statusChipClass({ casing: "normal", tone: tone[status] })}
      data-status={status}
    >
      {label}
    </span>
  );
}
