"use client";

import type { ReactElement, ReactNode } from "react";

import { useEffect, useRef, useState } from "react";

import { Tabs } from "@/components/navigation/tabs";

type Layout = "board" | "swimlanes" | "list";

export interface BoardToolsLabels {
  layout: string;
  layoutBoard: string;
  layoutSwimlanes: string;
  layoutList: string;
  asOf: string;
  justNow: string;
}

export interface BoardToolsProps {
  labels: BoardToolsLabels;
  children: ReactNode;
}

export function BoardTools({
  labels,
  children,
}: BoardToolsProps): ReactElement {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<Layout>("board");

  useEffect(() => {
    const board = wrapRef.current?.querySelector<HTMLElement>("[data-board]");

    if (board) board.dataset.layout = layout;
  }, [layout]);

  const layouts: { id: Layout; label: string }[] = [
    { id: "board", label: labels.layoutBoard },
    { id: "swimlanes", label: labels.layoutSwimlanes },
    { id: "list", label: labels.layoutList },
  ];

  return (
    <div ref={wrapRef}>
      <div className="mb-3.5 flex flex-wrap items-center justify-end gap-4">
        <div className="flex items-center gap-2.5 font-mono text-[10.5px] tracking-[0.02em] text-mute">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-transparent px-2 py-1 hover:border-line hover:text-ink-2">
            <span className="h-1.5 w-1.5 rounded-full bg-accent-4 animate-[pulse-dot_2.6s_ease-out_infinite]" />
            {labels.asOf}{" "}
            <b className="font-semibold text-ink-2">{labels.justNow}</b>
          </span>
          <span className="h-[18px] w-px bg-line" />
          <span className="font-semibold uppercase tracking-[0.12em]">
            {labels.layout}
          </span>
          <Tabs
            activeKey={layout}
            ariaLabel={labels.layout}
            items={layouts.map((l) => ({ key: l.id, label: l.label }))}
            mode="group"
            size="sm"
            onSelect={(key) => setLayout(key as Layout)}
          />
        </div>
      </div>
      {children}
    </div>
  );
}
