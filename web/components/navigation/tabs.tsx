import type { AriaRole, ReactElement, ReactNode } from "react";

import clsx from "clsx";
import Link from "next/link";

// Shared segmented-control bar (style A). Intentionally NOT a client component:
// it uses no hooks, so it adopts its importer's environment — rendering <Link>
// items in Server Components (href mode) and <button> items in Client Components
// (onSelect mode). See docs/screens/components.md for usage guidance.

export type TabsMode = "tabs" | "nav" | "radio" | "group";
export type TabsSize = "sm" | "md";
export type TabsTone = "mono" | "sans";

export interface TabItem {
  key: string;
  label: ReactNode;
  href?: string;
  scroll?: boolean;
  prefetch?: boolean;
  count?: number;
  icon?: ReactNode;
  testId?: string;
}

export interface TabsProps {
  items: TabItem[];
  activeKey: string;
  onSelect?: (key: string) => void;
  layout?: "inline" | "fill";
  mode?: TabsMode;
  size?: TabsSize;
  tone?: TabsTone;
  ariaLabel?: string;
  className?: string;
  testId?: string;
}

interface ModeAdapter {
  containerTag: "div" | "nav";
  containerRole?: AriaRole;
  itemProps: (isActive: boolean) => {
    "aria-checked"?: boolean;
    "aria-current"?: "page";
    "aria-pressed"?: boolean;
    "aria-selected"?: boolean;
    role?: AriaRole;
  };
}

const ARIA_MODE_ADAPTERS = {
  tabs: {
    containerTag: "div",
    containerRole: "tablist",
    itemProps: (isActive) => ({
      "aria-selected": isActive,
      role: "tab",
    }),
  },
  nav: {
    containerRole: undefined,
    containerTag: "nav",
    itemProps: (isActive) => ({
      "aria-current": isActive ? "page" : undefined,
    }),
  },
  radio: {
    containerTag: "div",
    containerRole: "radiogroup",
    itemProps: (isActive) => ({
      "aria-checked": isActive,
      role: "radio",
    }),
  },
  group: {
    containerTag: "div",
    containerRole: "group",
    itemProps: (isActive) => ({
      "aria-pressed": isActive,
    }),
  },
} satisfies Record<TabsMode, ModeAdapter>;

const TRACK_BASE =
  "gap-0.5 rounded-full border border-line bg-ivory align-middle";

const TRACK_SIZE: Record<TabsSize, string> = {
  sm: "p-0.5",
  md: "p-[3px]",
};

const TAB_SIZE: Record<TabsSize, string> = {
  sm: "px-2.5 py-1 text-[11px]",
  md: "px-3.5 py-[7px] text-[11px]",
};

const TAB_TONE: Record<TabsTone, string> = {
  mono: "font-mono uppercase tracking-[0.06em]",
  sans: "font-sans tracking-[-0.005em] text-[12px]",
};

function tabClass(
  isActive: boolean,
  fill: boolean,
  size: TabsSize,
  tone: TabsTone,
): string {
  return clsx(
    "inline-flex items-center justify-center gap-1.5 rounded-full font-semibold leading-none no-underline transition-colors",
    TAB_SIZE[size],
    TAB_TONE[tone],
    fill && "flex-1",
    isActive
      ? "bg-paper text-ink shadow-[var(--shadow-sm)]"
      : "text-mute hover:text-ink",
  );
}

function CountBadge({
  count,
  isActive,
}: {
  count: number;
  isActive: boolean;
}): ReactElement {
  return (
    <span
      className={clsx(
        "rounded-full border px-1.5 py-px font-mono text-[9.5px] font-bold leading-none",
        isActive
          ? "border-amber-line bg-amber-soft text-amber"
          : "border-line bg-paper text-mute",
      )}
    >
      {count}
    </span>
  );
}

export function Tabs({
  activeKey,
  ariaLabel,
  className,
  items,
  layout = "inline",
  mode = "tabs",
  onSelect,
  size = "md",
  testId,
  tone = "mono",
}: TabsProps): ReactElement {
  const fill = layout === "fill";
  const adapter = ARIA_MODE_ADAPTERS[mode];
  const Container = adapter.containerTag;

  return (
    <Container
      aria-label={ariaLabel}
      className={clsx(
        fill ? "flex w-full" : "inline-flex",
        TRACK_BASE,
        TRACK_SIZE[size],
        className,
      )}
      data-testid={testId}
      role={adapter.containerRole}
    >
      {items.map((item) => {
        const isActive = item.key === activeKey;
        const itemAria = adapter.itemProps(isActive);
        const inner = (
          <>
            {item.icon}
            {item.label}
            {item.count !== undefined ? (
              <CountBadge count={item.count} isActive={isActive} />
            ) : null}
          </>
        );

        if (item.href !== undefined) {
          return (
            <Link
              key={item.key}
              {...itemAria}
              className={tabClass(isActive, fill, size, tone)}
              data-testid={item.testId}
              href={item.href}
              prefetch={item.prefetch}
              scroll={item.scroll}
            >
              {inner}
            </Link>
          );
        }

        return (
          <button
            key={item.key}
            {...itemAria}
            className={tabClass(isActive, fill, size, tone)}
            data-testid={item.testId}
            type="button"
            onClick={onSelect ? () => onSelect(item.key) : undefined}
          >
            {inner}
          </button>
        );
      })}
    </Container>
  );
}
