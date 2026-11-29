import type { ReactElement } from "react";

import clsx from "clsx";

export interface LogoMarkProps {
  size?: number;
  className?: string;
}

export function LogoMark({ size, className }: LogoMarkProps): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className={clsx("shrink-0 text-amber", className)}
      fill="none"
      height={size}
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      style={size !== undefined ? { flex: `0 0 ${size}px` } : undefined}
      viewBox="0 0 28 24"
      width={size}
    >
      <path d="M22 12 a8 8 0 1 1 -2.34 -5.66" />
      <polyline points="22 5 22 9 18 9" />
      <line x1="14" x2="14" y1="2" y2="4.5" />
      <circle cx="14" cy="1.6" fill="currentColor" r="1" stroke="none" />
      <circle cx="11" cy="12" fill="currentColor" r="1.2" stroke="none" />
      <circle cx="16" cy="12" fill="currentColor" r="1.2" stroke="none" />
    </svg>
  );
}

export interface LogoProps {
  size?: number;
  className?: string;
  /** Extra classes for the wordmark — the home link's only accessible name,
   * so a narrow header hides it visually (`sr-only`), never from the DOM. */
  wordmarkClassName?: string;
}

export function Logo({
  size = 22,
  className,
  wordmarkClassName,
}: LogoProps): ReactElement {
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-2.5 font-semibold text-ink",
        "text-[18px] tracking-[-0.018em]",
        className,
      )}
    >
      <LogoMark size={size} />
      <span
        className={clsx(
          "font-sans font-semibold tracking-[-0.02em]",
          wordmarkClassName,
        )}
      >
        m<strong className="font-extrabold tracking-[-0.015em]">ai</strong>ster
      </span>
    </span>
  );
}
