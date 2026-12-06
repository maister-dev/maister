"use client";

import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type { ReactElement } from "react";

import {
  AutomationScheduleModal,
  buildSchedulePatch,
  type ScheduleDraft,
  type SchedulePatch,
  type ScheduleTaskOption,
} from "@/components/schedules/automation-schedule-modal";

export { buildSchedulePatch };
export type { ScheduleDraft, SchedulePatch, ScheduleTaskOption };

export interface ScheduleEditModalProps {
  schedule: ScheduleDTO | null;
  slug: string;
  tasks: ScheduleTaskOption[];
  onClose: () => void;
  onSaved: () => void;
}

/**
 * Compatibility adapter over `AutomationScheduleModal` for recurring-only
 * callers.
 */
export function ScheduleEditModal({
  schedule,
  slug,
  tasks,
  onClose,
  onSaved,
}: ScheduleEditModalProps): ReactElement {
  return (
    <AutomationScheduleModal
      lockRecurringMode
      editingRecurring={schedule}
      initialMode="recurring"
      slug={slug}
      tasks={tasks}
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}
