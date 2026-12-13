"use client";

import type { RailSectionId } from "@/components/chrome/left-rail-route";
import type { ComponentType, ReactElement, SVGProps } from "react";

import {
  ChartBarIcon,
  BookOpenIcon,
  ClockIcon,
  Cog6ToothIcon,
  CpuChipIcon,
  HomeIcon,
  InboxIcon,
  PuzzlePieceIcon,
  SignalIcon,
  ServerStackIcon,
  Squares2X2Icon,
  TableCellsIcon,
  UsersIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import { usePathname } from "next/navigation";
import Link from "next/link";
import clsx from "clsx";

import { railSectionForPathname } from "@/components/chrome/left-rail-route";

export interface LeftRailNavSection {
  id: RailSectionId;
  label: string;
  href: string;
  ready: boolean;
}

/**
 * ADR-169 D7 / `ATN-05`: two badges, two tones, one source. The **attention**
 * tone means "N things are blocked on you"; the **neutral** tone means "N things
 * happened you have not seen". Nothing non-actionable may wear the attention
 * tone, which is why the tone travels with the value instead of being inferred
 * from the section id.
 *
 * `label` is the accessible name — a bare digit beside an icon tells a screen
 * reader nothing.
 */
export interface RailBadge {
  value: number;
  tone: "attention" | "neutral";
  label: string;
}

export type RailBadges = Partial<Record<RailSectionId | "reviews", RailBadge>>;

export interface LeftRailNavProps {
  activeSection?: RailSectionId | null;
  ariaLabel: string;
  badges?: RailBadges;
  className?: string;
  comingSoon: string;
  sections: readonly LeftRailNavSection[];
  variant: "collapsed" | "expanded";
}

const navIcon = "h-3.5 w-3.5 shrink-0 text-mute";
const navIconActive = "h-3.5 w-3.5 shrink-0 text-ink";

type HeroIcon = ComponentType<SVGProps<SVGSVGElement>>;

const sectionIcons: Record<RailSectionId, HeroIcon> = {
  home: HomeIcon,
  projects: Squares2X2Icon,
  work: TableCellsIcon,
  inbox: InboxIcon,
  knowledge: BookOpenIcon,
  activity: SignalIcon,
  studio: WrenchScrewdriverIcon,
  observatory: ChartBarIcon,
  agents: CpuChipIcon,
  mcps: PuzzlePieceIcon,
  users: UsersIcon,
  scheduler: ClockIcon,
  executionHost: ServerStackIcon,
  settings: Cog6ToothIcon,
};

function RailSectionIcon({
  active = false,
  className,
  id,
}: {
  active?: boolean;
  className?: string;
  id: RailSectionId;
}): ReactElement {
  const Icon = sectionIcons[id];

  return (
    <Icon
      aria-hidden="true"
      className={className ?? (active ? navIconActive : navIcon)}
      data-testid={`rail-icon-${id}`}
    />
  );
}

const BADGE_TONE = {
  attention: "bg-amber text-on-amber",
  neutral: "border border-line bg-ivory text-mute",
} as const satisfies Record<RailBadge["tone"], string>;

function CollapsedRailBadge({
  badge,
  sectionId,
  second,
}: {
  badge: RailBadge;
  sectionId: RailSectionId | "reviews";
  second?: boolean;
}): ReactElement {
  return (
    <span
      aria-hidden="true"
      className={clsx(
        "absolute -right-0.5 min-w-4 rounded-full px-1 py-px text-center font-mono text-[9px] font-bold leading-none",
        second ? "-bottom-0.5" : "-top-0.5",
        BADGE_TONE[badge.tone],
      )}
      data-testid={`${sectionId}-nav-badge-collapsed`}
      title={badge.label}
    >
      {badge.value}
    </span>
  );
}

function LeftRailNavBody({
  activeSection,
  badges = {},
  comingSoon,
  sections,
  variant,
}: LeftRailNavProps): ReactElement {
  return (
    <>
      {sections.map((section) => {
        const isActive = section.id === activeSection;
        const badge = badges[section.id];
        const shownBadge = badge && badge.value > 0 ? badge : null;
        const reviewsBadge =
          section.id === "knowledge" &&
          badges.reviews &&
          badges.reviews.value > 0
            ? badges.reviews
            : null;

        if (!section.ready) {
          return variant === "collapsed" ? (
            <span
              key={section.id}
              aria-disabled="true"
              aria-label={section.label}
              className="relative inline-flex h-9 w-9 shrink-0 cursor-default items-center justify-center rounded-[10px] text-mute opacity-60"
              title={`${section.label} · ${comingSoon}`}
            >
              <RailSectionIcon id={section.id} />
              <span className="sr-only">{section.label}</span>
            </span>
          ) : (
            <span
              key={section.id}
              aria-disabled="true"
              className="flex shrink-0 cursor-default items-center gap-2.5 rounded-md px-2.5 py-[7px] text-[12.5px] text-mute opacity-60"
              title={comingSoon}
            >
              <RailSectionIcon id={section.id} />
              <span>{section.label}</span>
            </span>
          );
        }

        if (variant === "collapsed") {
          return (
            <Link
              key={section.id}
              aria-current={isActive ? "page" : undefined}
              // The link's own `aria-label` REPLACES its contents, so a badge's
              // accessible name has to ride on it here rather than as an
              // `sr-only` child the way the expanded variant does.
              aria-label={[
                section.label,
                shownBadge?.label,
                reviewsBadge?.label,
              ]
                .filter(Boolean)
                .join(" · ")}
              className={clsx(
                "relative inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-[10px] transition-colors",
                "hover:bg-ivory hover:text-ink",
                isActive ? "bg-ivory text-ink" : "text-ink-2",
              )}
              data-testid={`rail-nav-${section.id}`}
              href={section.href}
              prefetch={false}
              title={section.label}
            >
              <RailSectionIcon active={isActive} id={section.id} />
              <span className="sr-only">{section.label}</span>
              {shownBadge ? (
                <CollapsedRailBadge badge={shownBadge} sectionId={section.id} />
              ) : null}
              {reviewsBadge ? (
                <CollapsedRailBadge
                  badge={reviewsBadge}
                  second={shownBadge !== null}
                  sectionId="reviews"
                />
              ) : null}
            </Link>
          );
        }

        return (
          <Link
            key={section.id}
            aria-current={isActive ? "page" : undefined}
            className={clsx(
              "flex shrink-0 cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-[7px] text-[12.5px]",
              "hover:bg-ivory hover:text-ink",
              isActive ? "bg-ivory font-semibold text-ink" : "text-ink-2",
            )}
            data-testid={`rail-nav-${section.id}`}
            href={section.href}
            prefetch={false}
          >
            <RailSectionIcon active={isActive} id={section.id} />
            <span>{section.label}</span>
            {shownBadge ? (
              <span
                aria-hidden="true"
                className={clsx(
                  "ml-auto rounded-full px-1.5 py-px font-mono text-[9.5px] font-bold tracking-[0.02em]",
                  BADGE_TONE[shownBadge.tone],
                )}
                data-testid={`${section.id}-nav-badge`}
                title={shownBadge.label}
              >
                {shownBadge.value}
              </span>
            ) : null}
            {reviewsBadge ? (
              <>
                <span
                  aria-hidden="true"
                  className={clsx(
                    "rounded-full px-1.5 py-px font-mono text-[9.5px] font-bold",
                    BADGE_TONE.neutral,
                    shownBadge ? "" : "ml-auto",
                  )}
                  data-testid="reviews-nav-badge"
                  title={reviewsBadge.label}
                >
                  {reviewsBadge.value}
                </span>
                <span className="sr-only">{reviewsBadge.label}</span>
              </>
            ) : null}
            {/* The badge itself is a bare digit; its meaning is announced here,
                so `textContent` on the badge stays a plain number. */}
            {shownBadge ? (
              <span className="sr-only">{shownBadge.label}</span>
            ) : null}
          </Link>
        );
      })}
    </>
  );
}

export function LeftRailNavView(props: LeftRailNavProps): ReactElement {
  return (
    <nav
      aria-label={props.ariaLabel}
      /*
       * The nav is CAPPED and scrolls, rather than `shrink-0`.
       *
       * The rail is a fixed-height flex column (`h-[calc(100vh-64px-36px)]`),
       * and an admin's section list is twelve entries since `/` became the Desk
       * (ADR-172 D4). A `shrink-0` nav that tall starves everything below it —
       * active workspaces, runners readiness, the launcher. Measured at a
       * 720px-tall viewport: the nav took 422 of the 576px available and the
       * active-workspaces section resolved to ZERO height, at which point its
       * rows render but stop being hit-testable, because a zero-height scroll
       * parent swallows pointer events.
       *
       * This predates the twelfth section — at eleven the same section measured
       * 3px, which only looked fine because three pixels are still clickable.
       * The cap is what makes the blocks below the nav real estate rather than
       * leftovers; ADR-172 notes the rail is near the point of needing grouping,
       * and this is deliberately not that.
       */
      className={clsx(
        props.variant === "collapsed"
          ? "flex max-h-[45%] min-h-0 flex-col items-center gap-1 overflow-y-auto border-b border-line pb-2"
          : "flex max-h-[45%] min-h-0 flex-col gap-px overflow-y-auto border-b border-line pb-3 pt-1.5",
        props.className,
      )}
    >
      <LeftRailNavBody {...props} />
    </nav>
  );
}

export function LeftRailNav({
  activeSection = null,
  ariaLabel,
  badges,
  className,
  comingSoon,
  sections,
  variant,
}: LeftRailNavProps): ReactElement {
  const pathname = usePathname();
  const pathnameSection = railSectionForPathname(pathname);

  return (
    <LeftRailNavView
      activeSection={pathnameSection ?? activeSection}
      ariaLabel={ariaLabel}
      badges={badges}
      className={className}
      comingSoon={comingSoon}
      sections={sections}
      variant={variant}
    />
  );
}
