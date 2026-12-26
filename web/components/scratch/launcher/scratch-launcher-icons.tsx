"use client";

import type { RunnerOption } from "@/components/scratch/launcher/scratch-launcher-types";
import type { ReactElement } from "react";

import clsx from "clsx";

import { ADAPTER_UI } from "@/lib/acp-runners/adapter-ui";

export function PaperclipIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-[18px] w-[18px]"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      viewBox="0 0 24 24"
    >
      <path d="m21.4 11.4-9.7 9.7a5.8 5.8 0 0 1-8.2-8.2l10.4-10.4a3.9 3.9 0 0 1 5.5 5.5L9.7 17.7a2 2 0 1 1-2.8-2.8l8.9-8.9" />
    </svg>
  );
}

export function ArrowUpIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </svg>
  );
}

export function BranchIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <path d="M6 3v12" />
      <path d="M18 9a3 3 0 1 0-3-3" />
      <path d="M6 15a3 3 0 1 0 3 3" />
      <path d="M18 9c0 3.5-2.7 5-6 5H9" />
    </svg>
  );
}

export function ProjectIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H10l2 2h6.5A2.5 2.5 0 0 1 21 8.5v8A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z" />
    </svg>
  );
}

export function MachineIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <rect height="12" rx="2" width="18" x="3" y="4" />
      <path d="M8 20h8" />
      <path d="M12 16v4" />
    </svg>
  );
}

export function CapabilityIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <rect height="7" rx="1.5" width="7" x="3" y="3" />
      <rect height="7" rx="1.5" width="7" x="14" y="3" />
      <rect height="7" rx="1.5" width="7" x="3" y="14" />
      <rect height="7" rx="1.5" width="7" x="14" y="14" />
    </svg>
  );
}

export function AgentMark({
  agent,
}: {
  agent: RunnerOption["capabilityAgent"];
}): ReactElement {
  const ui = ADAPTER_UI[agent];

  return (
    <span
      aria-hidden="true"
      className={clsx(
        "inline-flex h-5 w-5 items-center justify-center rounded-full font-mono text-[11px] font-semibold",
        ui.markClass,
      )}
    >
      {ui.mark}
    </span>
  );
}
