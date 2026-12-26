import type { ReactElement } from "react";

import { QuestionMarkCircleIcon } from "@heroicons/react/24/outline";

export type TaskLaunchConfigItem = {
  label: string;
  value: string;
  help: string;
};

function LaunchConfigLabel({
  help,
  label,
}: {
  help: string;
  label: string;
}): ReactElement {
  return (
    <div className="flex items-center gap-1 font-mono text-[9.5px] font-bold uppercase tracking-[0.08em] text-mute">
      <span>{label}</span>
      <span className="group/help relative inline-flex">
        <button
          aria-label={help}
          className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-mute transition hover:text-amber focus:text-amber focus:outline-none"
          type="button"
        >
          <QuestionMarkCircleIcon aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
        <span
          className="pointer-events-none absolute left-1/2 top-full z-40 mt-1 hidden w-64 max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-md border border-line bg-paper px-2 py-1.5 text-left font-mono text-[10.5px] font-medium normal-case leading-snug tracking-normal text-ink shadow-lg group-hover/help:block group-focus-within/help:block"
          role="tooltip"
        >
          {help}
        </span>
      </span>
    </div>
  );
}

export function TaskLaunchConfigSection({
  title,
  hint,
  items,
}: {
  title: string;
  hint: string;
  items: TaskLaunchConfigItem[];
}): ReactElement {
  return (
    <details
      className="flex flex-col gap-2"
      data-testid="task-next-launch-settings"
    >
      <summary className="cursor-pointer text-[12px] font-semibold uppercase tracking-[0.08em] text-mute">
        {title}
        <span className="ml-2 font-normal normal-case tracking-normal">
          {hint}
        </span>
      </summary>
      <div
        className="grid gap-px rounded-lg border border-line bg-line sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5"
        data-testid="task-launch-config"
      >
        {items.map(({ help, label, value }) => (
          <div key={label} className="bg-paper px-3 py-2">
            <LaunchConfigLabel help={help} label={label} />
            <div className="mt-1 break-words font-mono text-[12px] font-semibold text-ink">
              {value}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}
