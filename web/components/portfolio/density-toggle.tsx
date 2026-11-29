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
  label: string;
  comfyLabel: string;
  compactLabel: string;
  listLabel: string;
}

const ICONS: Record<Density, ReactElement> = {
  comfy: <Squares2X2Icon aria-hidden="true" className="h-3 w-3" />,
  compact: <TableCellsIcon aria-hidden="true" className="h-3 w-3" />,
  list: <Bars3Icon aria-hidden="true" className="h-3 w-3" />,
};

function setDensity(density: Density): void {
  const shell = document.querySelector<HTMLElement>("[data-shell]");

  if (shell) shell.dataset.density = density;
}

export function DensityToggle({
  label,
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
  ).map(({ id, label: itemLabel }) => ({
    key: id,
    label: itemLabel,
    icon: ICONS[id],
  }));

  return (
    <Tabs
      activeKey={active}
      ariaLabel={label}
      items={items}
      mode="radio"
      onSelect={(key) => {
        setActive(key as Density);
        setDensity(key as Density);
      }}
    />
  );
}
