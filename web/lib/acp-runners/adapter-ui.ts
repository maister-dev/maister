import type { AdapterId } from "./adapter-support";

export type AdapterUiMeta = {
  readonly label: string;
  readonly initials: string;
  readonly mark: string;
  readonly dotClass: string;
  readonly avatarClass: string;
  readonly pillClass: string;
  readonly markClass: string;
};

export const ADAPTER_UI: Readonly<Record<AdapterId, AdapterUiMeta>> = {
  claude: {
    label: "Claude Code",
    initials: "cl",
    mark: "*",
    dotClass: "bg-amber",
    avatarClass: "bg-amber text-on-amber",
    pillClass: "text-amber-2 bg-amber-soft border-amber-line",
    markClass: "bg-amber-soft text-amber-2",
  },
  codex: {
    label: "Codex",
    initials: "cx",
    mark: "C",
    dotClass: "bg-accent-3",
    avatarClass: "bg-accent-3 text-paper",
    pillClass:
      "text-accent-3 bg-accent-3-soft border-[color-mix(in_oklab,var(--accent-3)_30%,var(--line))]",
    markClass: "bg-accent-3-soft text-accent-3",
  },
  gemini: {
    label: "Gemini",
    initials: "gm",
    mark: "G",
    dotClass: "bg-accent-2",
    avatarClass: "bg-accent-2 text-paper",
    pillClass:
      "text-accent-2 bg-accent-2-soft border-[color-mix(in_oklab,var(--accent-2)_30%,var(--line))]",
    markClass: "bg-accent-2-soft text-accent-2",
  },
  opencode: {
    label: "OpenCode",
    initials: "oc",
    mark: "O",
    dotClass: "bg-ink-2",
    avatarClass: "bg-ink-2 text-paper",
    pillClass:
      "text-ink-2 bg-ivory border-[color-mix(in_oklab,var(--ink-2)_24%,var(--line))]",
    markClass: "bg-ivory text-ink-2",
  },
  mimo: {
    label: "MiMo",
    initials: "mi",
    mark: "M",
    dotClass: "bg-ink",
    avatarClass: "bg-ink text-paper",
    pillClass:
      "text-ink bg-[color-mix(in_oklab,var(--ink)_8%,var(--paper))] border-[color-mix(in_oklab,var(--ink)_24%,var(--line))]",
    markClass: "bg-[color-mix(in_oklab,var(--ink)_8%,var(--paper))] text-ink",
  },
  agy: {
    label: "Antigravity (agy)",
    initials: "ag",
    mark: "A",
    dotClass: "bg-[var(--cv-violet)]",
    avatarClass: "bg-[var(--cv-violet)] text-paper",
    pillClass:
      "text-[var(--cv-violet)] bg-[var(--cv-violet-soft)] border-[color-mix(in_oklab,var(--cv-violet)_30%,var(--line))]",
    markClass: "bg-[var(--cv-violet-soft)] text-[var(--cv-violet)]",
  },
};
