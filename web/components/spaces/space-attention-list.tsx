import type { ReactElement } from "react";

import Link from "next/link";

export function SpaceAttentionList({
  heading,
  items,
}: {
  heading: string;
  items: readonly { id: string; title: string; href: string }[];
}): ReactElement | null {
  if (items.length === 0) return null;

  return (
    <section className="rounded-xl border border-line bg-paper p-4">
      <h2 className="mb-2 font-semibold text-ink">{heading}</h2>
      <ul className="divide-y divide-line">
        {items.map((item) => (
          <li key={item.id} className="py-2 text-sm">
            <Link className="text-amber" href={item.href}>
              {item.title}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
