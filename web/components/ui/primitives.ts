import type { VariantProps } from "tailwind-variants";

import { tv } from "tailwind-variants";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber/40 focus-visible:ring-offset-1 focus-visible:ring-offset-paper";

const FIELD_FOCUS =
  "outline-none transition-colors focus:border-amber focus:shadow-[0_0_0_3px_var(--amber-soft)]";

export const buttonRecipe = tv({
  base: [
    "inline-flex items-center justify-center gap-1.5 whitespace-nowrap border font-semibold transition-colors touch-manipulation",
    "disabled:pointer-events-none disabled:opacity-50",
    FOCUS_RING,
  ],
  variants: {
    variant: {
      primary:
        "border-amber bg-amber text-white hover:border-amber-2 hover:bg-amber-2",
      secondary:
        "border-line bg-paper text-ink hover:border-mute hover:bg-ivory",
      ghost:
        "border-transparent bg-transparent text-mute hover:bg-ivory hover:text-ink",
      danger: "border-danger bg-danger text-white hover:opacity-90",
      "danger-soft":
        "border-danger/40 bg-danger-soft text-danger hover:border-danger hover:bg-danger hover:text-white",
    },
    size: {
      sm: "h-7 rounded-md px-2.5 text-[11px]",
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
    { size: "sm", isIconOnly: true, className: "w-7" },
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
        "border-danger focus:border-danger focus:shadow-[0_0_0_3px_var(--danger-soft)]",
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
  base: "inline-flex items-center gap-1 border font-mono text-[10px] font-semibold uppercase tracking-[0.06em] leading-none whitespace-nowrap",
  variants: {
    tone: {
      neutral: "border-line bg-paper text-ink-2",
      muted: "border-line bg-ivory text-mute",
      good: "border-[color-mix(in_oklab,var(--good)_35%,var(--line))] bg-good-soft text-good",
      attention: "border-amber-line bg-amber-soft text-amber",
      danger:
        "border-[color-mix(in_oklab,var(--danger)_35%,var(--line))] bg-danger-soft text-danger",
      info: "border-[color-mix(in_oklab,var(--accent-2)_35%,var(--line))] bg-accent-2-soft text-accent-2",
    },
    shape: {
      pill: "rounded-full px-2 py-0.5",
      tag: "rounded-md px-2 py-0.5",
    },
    interactive: {
      true: ["transition-colors hover:border-amber hover:text-ink", FOCUS_RING],
      false: "",
    },
  },
  defaultVariants: {
    tone: "neutral",
    shape: "pill",
    interactive: false,
  },
});

export type ChipRecipeProps = VariantProps<typeof chipRecipe>;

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
        title: "text-[30px] leading-[1.15] tracking-[-0.025em]",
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
    backdrop: "fixed inset-0 z-50 flex bg-black/45",
    container: "pointer-events-none flex min-w-0 flex-1",
    dialog:
      "pointer-events-auto relative flex flex-col border border-line bg-paper text-ink shadow-[var(--shadow-lg)] outline-none",
    header:
      "flex items-start justify-between gap-3 border-b border-line px-5 py-4",
    heading:
      "m-0 font-sans text-[15px] font-semibold tracking-[-0.01em] text-ink",
    body: "min-w-0 flex-1 px-5 py-4",
    footer:
      "flex items-center justify-end gap-2 border-t border-line px-5 py-3.5",
    close: [
      "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-transparent text-mute transition-colors hover:bg-ivory hover:text-ink disabled:pointer-events-none disabled:opacity-50",
      FOCUS_RING,
    ],
  },
  variants: {
    placement: {
      center: {
        backdrop: "items-center justify-center p-4",
        container: "items-center justify-center p-0 sm:p-0",
        dialog: "w-full max-w-[440px] rounded-[14px]",
      },
      top: {
        backdrop: "items-start justify-center p-4 pt-16 sm:pt-20",
        container: "items-start justify-center p-0 sm:p-0",
        dialog: "w-full max-w-[680px] rounded-[14px]",
      },
      "left-drawer": {
        backdrop: "items-stretch justify-start p-0",
        container: "h-full w-full items-stretch justify-start p-0 sm:p-0",
        dialog: "h-full w-[min(300px,86vw)] rounded-none border-y-0 border-l-0",
      },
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
