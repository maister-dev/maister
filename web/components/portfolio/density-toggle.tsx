"use client";

import type { ReactElement } from "react";

import {
  Bars3Icon,
  Squares2X2Icon,
  TableCellsIcon,
} from "@heroicons/react/24/outline";
import { useState } from "react";

import { Tabs, type TabItem } from "@/components/navigation/tabs";

type Density = "comfy" | "compact" | "list";

export interface DensityToggleProps {
  comfyLabel: string;
  compactLabel: string;
  listLabel: string;
}

const ICONS: Record<Density, ReactElement> = {
  comfy: <Squares2X2Icon aria-hidden="true" className="h-3.5 w-3.5" />,
  compact: <TableCellsIcon aria-hidden="true" className="h-3.5 w-3.5" />,
  list: <Bars3Icon aria-hidden="true" className="h-3.5 w-3.5" />,
};

function setDensity(density: Density): void {
  const shell = document.querySelector<HTMLElement>("[data-shell]");

  if (shell) shell.dataset.density = density;
}

export function DensityToggle({
  comfyLabel,
  compactLabel,
  listLabel,
}: DensityToggleProps): ReactElement {
  const [active, setActive] = useState<Density>("comfy");

  const items: TabItem[] = (
    [
      { id: "comfy", label: comfyLabel },
      { id: "compact", label: compactLabel },
      { id: "list", label: listLabel },
    ] as const
  ).map(({ id, label }) => ({
    key: id,
    label,
    icon: ICONS[id],
  }));

  return (
    <Tabs
      activeKey={active}
      ariaLabel="Density"
      items={items}
      onSelect={(key) => {
        setActive(key as Density);
        setDensity(key as Density);
      }}
    />
  );
}
