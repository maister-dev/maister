import type {
  AdapterReadinessCause,
  AdapterReadinessSummary,
  RailRunnerDTO,
} from "@/lib/acp-runners/readiness-summary";
import type { ReactElement } from "react";

import {
  ArrowTurnDownRightIcon,
  CheckCircleIcon,
  NoSymbolIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";

import { RunnerReadinessPopover } from "@/components/chrome/runner-readiness-popover";

// Resolved (already-translated) strings the async LeftRail passes down so this
// view stays a pure, sync, renderToStaticMarkup-testable Server Component.
export type RunnersReadinessLabels = {
  readonly heading: string;
  readonly none: string;
  readonly noneConfigured: string;
  readonly enabledLabel: string;
  readonly disabledLabel: string;
  readonly configureCta: string;
  readonly readiness: Record<RailRunnerDTO["readinessStatus"], string>;
  // ADR-182: read-only glyph shown when the adapter family advertises steering.
  readonly steering: string;
  readonly steeringHint: string;
};

export interface RunnersReadinessRailViewProps {
  readonly adapters: readonly AdapterReadinessSummary[];
  readonly causeLabels: Record<AdapterReadinessCause, string>;
  readonly isAdmin: boolean;
  readonly labels: RunnersReadinessLabels;
}

function readinessDotClass(status: RailRunnerDTO["readinessStatus"]): string {
  if (status === "Ready") return "bg-good";
  if (status === "NotReady") return "bg-attention";

  return "bg-mute";
}

// One configured runner. `enabled` + `readiness` are icon/colour indicators
// (each aria-labelled) to keep the footprint minimal; identity stays as text.
function RunnerRow({
  labels,
  runner,
}: {
  labels: RunnersReadinessLabels;
  runner: RailRunnerDTO;
}): ReactElement {
  const readinessLabel = labels.readiness[runner.readinessStatus];
  const enabledLabel = runner.enabled
    ? labels.enabledLabel
    : labels.disabledLabel;

  return (
    <li className="flex flex-col gap-0.5">
      <div className="flex items-center gap-1.5">
        <span
          aria-label={readinessLabel}
          className={clsx(
            "h-[6px] w-[6px] shrink-0 rounded-full",
            readinessDotClass(runner.readinessStatus),
          )}
          title={readinessLabel}
        />
        <span
          aria-label={enabledLabel}
          className="inline-flex shrink-0"
          title={enabledLabel}
        >
          {runner.enabled ? (
            <CheckCircleIcon
              aria-hidden="true"
              className="h-3 w-3 text-accent-4"
            />
          ) : (
            <NoSymbolIcon aria-hidden="true" className="h-3 w-3 text-mute-2" />
          )}
        </span>
        <span
          className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-2"
          title={runner.model}
        >
          {runner.model}
        </span>
        <span className="shrink-0 font-mono text-[9px] uppercase tracking-[0.04em] text-mute">
          {runner.providerKind}
        </span>
      </div>
      {runner.firstReason ? (
        <span className="pl-[20px] font-mono text-[9.5px] leading-tight text-amber">
          {runner.firstReason}
        </span>
      ) : null}
    </li>
  );
}

function RunnerPopoverContent({
  adapter,
  causeLabel,
  labels,
}: {
  adapter: AdapterReadinessSummary;
  causeLabel: string;
  labels: RunnersReadinessLabels;
}): ReactElement {
  return (
    <>
      <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-line pb-1.5">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-2">
          {adapter.adapter}
        </span>
        <span className="truncate font-mono text-[9.5px] text-mute">
          {causeLabel}
        </span>
      </div>
      {adapter.steering === true ? (
        <div
          className="mb-1.5 flex items-center gap-1 font-mono text-[9.5px] text-ink-2"
          data-testid={`runner-steering-${adapter.adapter}`}
          title={labels.steeringHint}
        >
          <ArrowTurnDownRightIcon
            aria-hidden="true"
            className="h-3 w-3 text-accent-4"
          />
          {labels.steering}
        </div>
      ) : null}
      {adapter.runners.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {adapter.runners.map((runner) => (
            <RunnerRow key={runner.id} labels={labels} runner={runner} />
          ))}
        </ul>
      ) : (
        <p className="m-0 font-mono text-[10px] text-mute-2">
          {labels.noneConfigured}
        </p>
      )}
    </>
  );
}

function RunnerChip({
  adapter,
  causeLabel,
  isAdmin,
  labels,
}: {
  adapter: AdapterReadinessSummary;
  causeLabel: string;
  isAdmin: boolean;
  labels: RunnersReadinessLabels;
}): ReactElement {
  const title = adapter.detail
    ? `${causeLabel}: ${adapter.detail}`
    : causeLabel;
  const accessibleName = `${adapter.adapter}: ${title}`;

  return (
    <RunnerReadinessPopover
      adapter={adapter.adapter}
      ariaLabel={accessibleName}
      configureLabel={isAdmin ? labels.configureCta : undefined}
      isReady={adapter.state === "green"}
      title={title}
    >
      <RunnerPopoverContent
        adapter={adapter}
        causeLabel={causeLabel}
        labels={labels}
      />
    </RunnerReadinessPopover>
  );
}

export function RunnersReadinessRailView({
  adapters,
  causeLabels,
  isAdmin,
  labels,
}: RunnersReadinessRailViewProps): ReactElement {
  return (
    <div className="flex flex-col gap-1.5 px-0.5 pb-0.5">
      <div className="font-mono text-[9.5px] font-semibold uppercase tracking-[0.12em] text-mute">
        {labels.heading}
      </div>
      <div className="relative flex flex-wrap gap-1">
        {adapters.length > 0 ? (
          adapters.map((adapter) => (
            <RunnerChip
              key={adapter.adapter}
              adapter={adapter}
              causeLabel={causeLabels[adapter.cause]}
              isAdmin={isAdmin}
              labels={labels}
            />
          ))
        ) : (
          <span className="font-mono text-[10.5px] text-mute-2">
            {labels.none}
          </span>
        )}
      </div>
    </div>
  );
}
