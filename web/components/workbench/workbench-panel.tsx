"use client";

import type { ReactNode } from "react";

import { useState } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { usePathname, useSearchParams } from "next/navigation";

import {
  buildRunHref,
  RUN_WORKBENCH_CHANGES_ID,
} from "@/lib/runs/run-query-state";
import {
  WorkbenchTabs,
  WORKBENCH_TABS,
  type WorkbenchTab,
  type WorkbenchTabsLabels,
} from "@/components/workbench/workbench-tabs";

type CollapsibleWorkbenchTab = "files" | "diff";

function tabFromSearch(
  raw: string | null,
  tabs: readonly WorkbenchTab[],
): WorkbenchTab | null {
  if (tabs.includes(raw as WorkbenchTab)) return raw as WorkbenchTab;

  return null;
}

function isCollapsibleWorkbenchTab(
  tab: WorkbenchTab,
): tab is CollapsibleWorkbenchTab {
  return tab === "files" || tab === "diff";
}

function regularWorkbenchTabs(
  tabs: readonly WorkbenchTab[],
): readonly WorkbenchTab[] {
  return tabs.filter((tab) => !isCollapsibleWorkbenchTab(tab));
}

function collapsibleWorkbenchTabs(
  tabs: readonly WorkbenchTab[],
): readonly CollapsibleWorkbenchTab[] {
  return tabs.filter(isCollapsibleWorkbenchTab);
}

function activeCollapsibleTabOrDefault(
  raw: string | null,
  tabs: readonly CollapsibleWorkbenchTab[],
): CollapsibleWorkbenchTab | null {
  const tab = tabFromSearch(raw, tabs);

  if (tab && isCollapsibleWorkbenchTab(tab)) return tab;

  return tabs[0] ?? null;
}

function activeRegularTab(
  raw: string | null,
  tabs: readonly WorkbenchTab[],
  activeCollapsible: CollapsibleWorkbenchTab | null,
): WorkbenchTab | null {
  if (activeCollapsible) return null;

  return tabFromSearch(raw, tabs) ?? tabs[0] ?? null;
}

function activeCollapsibleTab(
  raw: string | null,
  tabs: readonly WorkbenchTab[],
): CollapsibleWorkbenchTab | null {
  const tab = tabFromSearch(raw, tabs);

  return tab && isCollapsibleWorkbenchTab(tab) ? tab : null;
}

export interface WorkbenchPanelProps {
  runId: string;
  tabLabels: WorkbenchTabsLabels;
  filesTree: ReactNode;
  filesPane: ReactNode;
  diff: ReactNode;
  reviewLabel?: string;
  // Optional: scratch runs render only Files + Diff and omit these.
  evidence?: ReactNode;
  timeline?: ReactNode;
  tabs?: readonly WorkbenchTab[];
}

interface WorkbenchDisclosureProps {
  children: ReactNode;
  label: string;
  onClose: () => void;
  routeOpen: boolean;
  testId: string;
}

function WorkbenchDisclosure({
  children,
  label,
  onClose,
  routeOpen,
  testId,
}: WorkbenchDisclosureProps): ReactNode {
  const [open, setOpen] = useState(routeOpen);
  const Icon = open ? ChevronDownIcon : ChevronRightIcon;

  const [followedRoute, setFollowedRoute] = useState(routeOpen);

  if (followedRoute !== routeOpen) {
    setFollowedRoute(routeOpen);
    setOpen(routeOpen);
  }

  return (
    <details
      className="min-w-0 max-w-full scroll-mt-4 overflow-hidden rounded-[10px] border border-line bg-paper"
      data-testid={testId}
      id={RUN_WORKBENCH_CHANGES_ID}
      open={open}
      onToggle={(event) => {
        const nextOpen = event.currentTarget.open;

        setOpen(nextOpen);
        if (!nextOpen && routeOpen) onClose();
      }}
    >
      <summary
        aria-expanded={open}
        className="flex cursor-pointer list-none items-center justify-between gap-3 px-3 py-2.5 font-mono text-[11px] font-semibold uppercase leading-none tracking-[0.06em] text-ink marker:hidden [&::-webkit-details-marker]:hidden"
      >
        <span>{label}</span>
        <Icon aria-hidden="true" className="h-3.5 w-3.5 text-mute" />
      </summary>
      <div className="min-w-0 max-w-full border-t border-line p-3">
        {children}
      </div>
    </details>
  );
}

function workbenchDisclosureLabel(
  labels: WorkbenchTabsLabels,
  tabs: readonly CollapsibleWorkbenchTab[],
): string {
  return tabs.map((tab) => labels[tab]).join(" / ");
}

// The diff/evidence/timeline bodies and the file tree carry server-fetched data
// hoisted into the persistent run-detail layout; the file-content pane
// (`filesPane`) is the `?file=`-driven server child that re-renders alone. The
// active Timeline/Evidence body and the Files/Diff disclosure default are
// chosen CLIENT-SIDE from `?wb` so navigation never re-runs the layout's heavy
// server loads, and all subtrees stay mounted so client state (file-tree
// `expandedDirs`, diff selection) survives navigation and collapsing.
export function WorkbenchPanel({
  runId,
  tabLabels,
  filesTree,
  filesPane,
  diff,
  reviewLabel,
  evidence,
  timeline,
  tabs = WORKBENCH_TABS,
}: WorkbenchPanelProps): ReactNode {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const rawTab = searchParams.get("wb");
  const activeCollapsible = activeCollapsibleTab(rawTab, tabs);
  const regularTabs = regularWorkbenchTabs(tabs);
  const collapsibleTabs = collapsibleWorkbenchTabs(tabs);
  const finalReview = reviewLabel && tabs.includes("diff");
  const activeRegular = finalReview
    ? (tabFromSearch(rawTab, tabs) ?? "diff")
    : activeRegularTab(rawTab, regularTabs, activeCollapsible);
  const activeWorkbenchTab = activeCollapsibleTabOrDefault(
    rawTab,
    collapsibleTabs,
  );

  function clearWorkbenchSelection(): void {
    const { hash } = window.location;
    const href = buildRunHref(pathname, searchParams, { wb: null });

    window.history.replaceState(
      null,
      "",
      hash === `#${RUN_WORKBENCH_CHANGES_ID}` ? href : `${href}${hash}`,
    );
  }

  const fileBrowser = collapsibleTabs.includes("files") ? (
    <div
      className="grid min-w-0 grid-cols-1 items-stretch gap-3 md:grid-cols-[minmax(220px,300px)_minmax(0,1fr)]"
      data-testid="files-pane"
      hidden={(finalReview ? activeRegular : activeWorkbenchTab) !== "files"}
    >
      <div className="min-h-[560px] min-w-0 [&>[data-testid=file-tree]]:h-full">
        {filesTree}
      </div>
      {/* `filesPane` is the layout `children` (an array node); rendering it
          as the sole child of its own wrapper keeps it out of a nested
          sibling array (which would trip React's missing-key warning). */}
      <div className="min-h-[560px] min-w-0 max-w-full [&_.markdown-rich-view]:!h-full [&_.markdown-rich-view]:!max-h-full [&_[data-testid=code-view]]:!h-full [&_[data-testid=code-view]]:!max-h-full">
        {filesPane}
      </div>
    </div>
  ) : null;

  const contentTabs = finalReview
    ? [...regularTabs, ...collapsibleTabs]
    : regularTabs;
  const diffPane = collapsibleTabs.includes("diff") ? (
    <div
      className="min-w-0 max-w-full"
      data-testid="diff-pane"
      hidden={(finalReview ? activeRegular : activeWorkbenchTab) !== "diff"}
    >
      {diff}
    </div>
  ) : null;

  return (
    <div
      className="grid min-w-0 max-w-full scroll-mt-4 gap-3"
      id={finalReview ? RUN_WORKBENCH_CHANGES_ID : undefined}
    >
      {contentTabs.length > 0 && activeRegular ? (
        <WorkbenchTabs
          active={activeRegular}
          labels={
            finalReview && reviewLabel
              ? { ...tabLabels, diff: reviewLabel }
              : tabLabels
          }
          pathname={pathname}
          runId={runId}
          scroll={finalReview ? false : undefined}
          searchParams={searchParams}
          tabs={contentTabs}
        />
      ) : null}
      {tabs.includes("timeline") ? (
        <div data-testid="timeline-pane" hidden={activeRegular !== "timeline"}>
          {timeline}
        </div>
      ) : null}
      {tabs.includes("evidence") && activeRegular === "evidence" ? (
        <div data-testid="evidence-pane">{evidence}</div>
      ) : null}
      {finalReview ? (
        <>
          {diffPane}
          {fileBrowser}
        </>
      ) : collapsibleTabs.length > 0 && activeWorkbenchTab ? (
        <WorkbenchDisclosure
          label={workbenchDisclosureLabel(tabLabels, collapsibleTabs)}
          routeOpen={activeCollapsible !== null}
          testId="workbench-disclosure"
          onClose={clearWorkbenchSelection}
        >
          <WorkbenchTabs
            active={activeWorkbenchTab}
            labels={tabLabels}
            pathname={pathname}
            runId={runId}
            searchParams={searchParams}
            tabs={collapsibleTabs}
          />
          {fileBrowser}
          {diffPane}
        </WorkbenchDisclosure>
      ) : null}
    </div>
  );
}
