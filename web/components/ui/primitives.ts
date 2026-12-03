import type { VariantProps } from "tailwind-variants";

import { tv } from "tailwind-variants";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber/40 focus-visible:ring-offset-1 focus-visible:ring-offset-paper";

export const NATIVE_RADIO_CLASS = `accent-amber ${FOCUS_RING}`;

const FIELD_FOCUS =
  "outline-none ring-0 ring-offset-0 transition-colors focus:border-amber focus:ring-0 focus-visible:ring-0 focus-within:ring-0 focus:shadow-[0_0_0_3px_var(--amber-soft)]";

export const FIELD_LABEL_CLASS =
  "font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute";

export const buttonRecipe = tv({
  base: [
    "inline-flex items-center justify-center gap-1.5 whitespace-nowrap border font-semibold transition-colors touch-manipulation active:scale-100 [&_svg]:mx-0 [&_svg]:my-0",
    "disabled:pointer-events-none disabled:opacity-50",
    FOCUS_RING,
  ],
  variants: {
    variant: {
      primary:
        "border-primary-bg bg-primary-bg text-on-primary hover:border-primary-bg-hover hover:bg-primary-bg-hover",
      secondary:
        "border-line bg-paper text-ink hover:border-mute hover:bg-ivory",
      ghost:
        "border-transparent bg-transparent text-mute hover:bg-ivory hover:text-ink",
      danger: "border-danger bg-danger text-on-danger hover:opacity-90",
      "danger-soft":
        "border-danger/40 bg-danger-soft text-danger hover:border-danger hover:bg-danger hover:text-on-danger",
    },
    size: {
      sm: "h-8 rounded-md px-2.5 text-[11px]",
      md: "h-9 rounded-lg px-3.5 text-[12.5px]",
      lg: "h-10 rounded-lg px-4 text-[13px]",
    },
    isIconOnly: {
      true: "px-0",
      false: "",
    },
    fullWidth: {
      true: "w-full",
      false: "",
    },
  },
  compoundVariants: [
    { size: "sm", isIconOnly: true, className: "w-8" },
    { size: "md", isIconOnly: true, className: "w-9" },
    { size: "lg", isIconOnly: true, className: "w-10" },
  ],
  defaultVariants: {
    variant: "secondary",
    size: "md",
    isIconOnly: false,
    fullWidth: false,
  },
});

export type ButtonRecipeProps = VariantProps<typeof buttonRecipe>;

export const fieldRecipe = tv({
  base: [
    "w-full border border-line text-ink placeholder:text-mute",
    "disabled:cursor-not-allowed disabled:opacity-50",
    FIELD_FOCUS,
  ],
  variants: {
    size: {
      sm: "h-8 rounded-md px-2.5 text-[11.5px]",
      md: "h-9 rounded-lg px-3 text-[12px]",
    },
    surface: {
      paper: "bg-paper",
      ivory: "bg-ivory",
    },
    font: {
      mono: "font-mono",
      sans: "font-sans",
    },
    tone: {
      default: "border-line",
      invalid:
        "border-danger data-[invalid=true]:border-danger data-[invalid=true]:ring-offset-0 focus:border-danger focus:shadow-[0_0_0_3px_var(--danger-soft)]",
    },
    multiline: {
      true: "h-auto min-h-[72px] py-2 leading-relaxed",
      false: "",
    },
  },
  defaultVariants: {
    size: "md",
    surface: "paper",
    font: "mono",
    tone: "default",
    multiline: false,
  },
});

export type FieldRecipeProps = VariantProps<typeof fieldRecipe>;

export const chipRecipe = tv({
  base: "inline-flex items-center gap-1 border font-mono font-semibold leading-none whitespace-nowrap",
  variants: {
    tone: {
      neutral: "border-line bg-paper text-ink-2",
      muted: "border-line bg-ivory text-mute",
      good: "border-[color-mix(in_oklab,var(--good)_35%,var(--line))] bg-good-soft text-good",
      attention:
        "border-[color-mix(in_oklab,var(--attention)_38%,var(--line))] bg-attention-soft text-attention",
      danger:
        "border-[color-mix(in_oklab,var(--danger)_35%,var(--line))] bg-danger-soft text-danger",
      info: "border-[color-mix(in_oklab,var(--accent-2)_35%,var(--line))] bg-accent-2-soft text-accent-2",
    },
    shape: {
      pill: "rounded-full px-2 py-0.5",
      tag: "rounded-md px-2 py-0.5",
    },
    size: {
      sm: "text-[10px]",
      md: "text-[11px]",
    },
    casing: {
      upper: "uppercase tracking-[0.06em]",
      normal: "normal-case tracking-normal",
    },
    interactive: {
      true: ["transition-colors hover:border-amber hover:text-ink", FOCUS_RING],
      false: "",
    },
  },
  defaultVariants: {
    tone: "neutral",
    shape: "pill",
    size: "sm",
    casing: "upper",
    interactive: false,
  },
});

export type ChipRecipeProps = VariantProps<typeof chipRecipe>;

export const tabsRecipe = tv({
  slots: {
    track:
      "max-w-full items-center gap-0.5 overflow-x-auto rounded-full border border-line bg-ivory align-middle",
    tab: [
      "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full font-semibold leading-none no-underline transition-colors",
      FOCUS_RING,
    ],
    count:
      "rounded-full border px-1.5 py-px font-mono text-[9.5px] font-bold leading-none",
  },
  variants: {
    layout: {
      inline: { track: "inline-flex" },
      fill: { track: "flex w-full", tab: "flex-1" },
    },
    size: {
      sm: {
        track: "p-0.5",
        tab: "min-h-6 px-2.5 py-1 text-[11px]",
      },
      md: {
        track: "h-9 p-[3px]",
        tab: "h-7 px-3.5 text-[11px]",
      },
    },
    tone: {
      mono: {
        tab: "font-mono uppercase tracking-[0.06em]",
      },
      sans: {
        tab: "font-sans text-[12px] tracking-[-0.005em]",
      },
    },
    active: {
      true: {
        tab: "bg-paper text-ink shadow-[var(--shadow-sm)]",
        count: "border-amber-line bg-amber-soft text-amber",
      },
      false: {
        tab: "text-mute hover:text-ink",
        count: "border-line bg-paper text-mute",
      },
    },
  },
  defaultVariants: {
    layout: "inline",
    size: "md",
    tone: "mono",
    active: false,
  },
});

export type TabsRecipeProps = VariantProps<typeof tabsRecipe>;

export const pageHeaderRecipe = tv({
  slots: {
    root: "flex min-w-0 flex-col gap-3",
    row: "flex min-w-0 flex-wrap items-end justify-between gap-4",
    headingGroup: "flex min-w-0 flex-col gap-1.5",
    eyebrow:
      "inline-flex items-center gap-2 font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-mute before:h-px before:w-[18px] before:shrink-0 before:bg-amber before:content-['']",
    title: "m-0 break-words font-sans font-semibold text-ink",
    subtitle: "m-0 max-w-[68ch] text-[13.5px] leading-[1.5] text-mute",
    actions: "flex min-w-0 max-w-full flex-wrap items-center gap-2",
    below: "min-w-0",
  },
  variants: {
    size: {
      md: {
        title: "text-[26px] leading-[1.15] tracking-[-0.025em] sm:text-[30px]",
      },
      compact: {
        title: "text-[24px] leading-[1.2] tracking-[-0.02em]",
      },
    },
  },
  defaultVariants: {
    size: "md",
  },
});

export type PageHeaderRecipeProps = VariantProps<typeof pageHeaderRecipe>;

export const modalRecipe = tv({
  slots: {
    backdrop: "fixed inset-0 z-[200] flex bg-black/45 backdrop-blur-sm",
    container: "pointer-events-none flex min-w-0 flex-1",
    dialog:
      "pointer-events-auto relative flex flex-col border border-line bg-paper p-0 text-ink shadow-[var(--shadow-lg)] outline-none",
    header:
      "flex shrink-0 flex-row items-start justify-between gap-3 border-b border-line px-5 py-4",
    heading:
      "m-0 font-sans text-[15px] font-semibold tracking-[-0.01em] text-ink",
    body: "m-0 mt-0 min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4",
    footer:
      "mt-0 flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-3.5",
    close: [
      "static inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-transparent text-mute transition-colors hover:bg-ivory hover:text-ink disabled:pointer-events-none disabled:opacity-50",
      FOCUS_RING,
    ],
  },
  variants: {
    placement: {
      center: {
        backdrop: "items-center justify-center p-4",
        container: "items-center justify-center p-0 sm:p-0",
        dialog: "max-h-[85vh] w-full max-w-[440px] rounded-[14px]",
      },
      top: {
        backdrop: "items-start justify-center p-4 pt-16 sm:pt-20",
        container: "h-full min-h-0 items-start justify-center p-0 sm:p-0",
        dialog: "max-h-full min-h-0 w-full max-w-[680px] rounded-[14px]",
      },
      "left-drawer": {
        backdrop: "items-stretch justify-start p-0",
        container: "h-full w-full items-stretch justify-start p-0 sm:p-0",
        dialog: "h-full w-[min(300px,86vw)] rounded-none border-y-0 border-l-0",
      },
    },
    size: {
      sm: { dialog: "max-w-[440px]" },
      md: { dialog: "max-w-[560px]" },
      lg: { dialog: "max-w-[680px]" },
      xl: { dialog: "max-w-[820px]" },
    },
    disableTransform: {
      true: {
        container:
          "animate-none data-[entering=true]:animate-none data-[exiting=true]:animate-none !will-change-auto",
      },
      false: {},
    },
  },
  defaultVariants: {
    placement: "center",
    disableTransform: false,
  },
});

export type ModalRecipeProps = VariantProps<typeof modalRecipe>;

export const popoverRecipe = tv({
  slots: {
    content:
      "rounded-lg border border-line bg-paper text-ink shadow-[var(--shadow-lg)] outline-none ring-0",
    dialog: "p-0 outline-none focus:outline-none focus-visible:ring-0",
  },
  variants: {
    layer: {
      // React Aria sets an inline z-index on the positioned overlay.
      "top-nav": { content: "z-[60]!" },
      rail: { content: "z-[130]!" },
    },
  },
});

export type PopoverRecipeProps = VariantProps<typeof popoverRecipe>;
