import type { AriaRole, KeyboardEvent, ReactElement, ReactNode } from "react";

import Link from "next/link";

import { tabsRecipe } from "@/components/ui/primitives";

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
  onNavigate?: () => void;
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
  disabled?: boolean;
  testId?: string;
}

interface ModeAdapter {
  containerTag: "div" | "nav";
  containerRole?: AriaRole;
  rovingKeyboard: boolean;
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
    rovingKeyboard: true,
    itemProps: (isActive) => ({
      "aria-selected": isActive,
      role: "tab",
    }),
  },
  nav: {
    containerRole: undefined,
    containerTag: "nav",
    rovingKeyboard: false,
    itemProps: (isActive) => ({
      "aria-current": isActive ? "page" : undefined,
    }),
  },
  radio: {
    containerTag: "div",
    containerRole: "radiogroup",
    rovingKeyboard: true,
    itemProps: (isActive) => ({
      "aria-checked": isActive,
      role: "radio",
    }),
  },
  group: {
    containerTag: "div",
    containerRole: "group",
    rovingKeyboard: false,
    itemProps: (isActive) => ({
      "aria-pressed": isActive,
    }),
  },
} satisfies Record<TabsMode, ModeAdapter>;

function handleRovingKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  index: number,
  items: readonly TabItem[],
  onSelect: (key: string) => void,
): void {
  if (items.length === 0) return;
  let nextIndex: number | null = null;

  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    nextIndex = (index + 1) % items.length;
  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    nextIndex = (index - 1 + items.length) % items.length;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = items.length - 1;
  }

  if (nextIndex === null) return;

  event.preventDefault();
  const nextItem = items[nextIndex];

  if (!nextItem) return;

  const buttons =
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
      "button",
    );

  buttons?.[nextIndex]?.focus();
  onSelect(nextItem.key);
}

export function Tabs({
  activeKey,
  ariaLabel,
  className,
  disabled = false,
  items,
  layout = "inline",
  mode = "tabs",
  onSelect,
  size = "md",
  testId,
  tone = "mono",
}: TabsProps): ReactElement {
  const adapter: ModeAdapter = ARIA_MODE_ADAPTERS[mode];
  const Container = adapter.containerTag;
  const trackSlots = tabsRecipe({ layout, size, tone });
  const activeSlots = tabsRecipe({ active: true, layout, size, tone });
  const inactiveSlots = tabsRecipe({ active: false, layout, size, tone });
  const hasActiveMatch = items.some((item) => item.key === activeKey);

  return (
    <Container
      aria-label={ariaLabel}
      className={trackSlots.track({ className })}
      data-testid={testId}
      role={adapter.containerRole}
    >
      {items.map((item, index) => {
        const isActive = item.key === activeKey;
        const itemAria = adapter.itemProps(isActive);
        const itemSlots = isActive ? activeSlots : inactiveSlots;
        const inner = (
          <>
            {item.icon}
            {item.label}
            {item.count !== undefined ? (
              <span className={itemSlots.count()}>{item.count}</span>
            ) : null}
          </>
        );

        if (item.href !== undefined && disabled) {
          return (
            <span
              key={item.key}
              {...itemAria}
              aria-disabled
              className={itemSlots.tab({ className: "opacity-50" })}
              data-testid={item.testId}
              role={itemAria.role ?? "link"}
            >
              {inner}
            </span>
          );
        }

        if (item.href !== undefined) {
          return (
            <Link
              key={item.key}
              {...itemAria}
              className={itemSlots.tab()}
              data-testid={item.testId}
              href={item.href}
              prefetch={item.prefetch}
              scroll={item.scroll}
              onNavigate={item.onNavigate}
            >
              {inner}
            </Link>
          );
        }

        const useRoving = Boolean(
          !disabled && adapter.rovingKeyboard && onSelect,
        );
        const rovingTabIndex = useRoving
          ? isActive || (!hasActiveMatch && index === 0)
            ? 0
            : -1
          : undefined;

        return (
          <button
            key={item.key}
            {...itemAria}
            className={itemSlots.tab()}
            data-testid={item.testId}
            disabled={disabled}
            tabIndex={rovingTabIndex}
            type="button"
            onClick={
              disabled || !onSelect ? undefined : () => onSelect(item.key)
            }
            onKeyDown={
              useRoving && onSelect
                ? (event) => handleRovingKeyDown(event, index, items, onSelect)
                : undefined
            }
          >
            {inner}
          </button>
        );
      })}
    </Container>
  );
}
