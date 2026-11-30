"use client";

import type { ReactElement } from "react";
import type { SpaceNavOrigin } from "@/lib/product-workspace/navigation";
import type { SpaceClientProjectOption } from "@/lib/spaces/ui-helpers";

import {
  ArrowLeftIcon,
  ChevronDownIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import { Button } from "@heroui/react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useState } from "react";

import { CreateSpaceTrigger } from "./create-space-modal";

import { resolveSpaceBackNavigation } from "@/lib/product-workspace/navigation";

export interface SpaceOriginBarProps {
  mode: "product" | "engineering";
  visibleSpaces: readonly SpaceNavOrigin[];
  fromSpaceId?: string | null;
  projectId?: string;
  canCreateSpace?: boolean;
  enrollableProjects?: readonly SpaceClientProjectOption[];
}

function spaceHref(spaceId: string, mode: "product" | "engineering"): string {
  return mode === "product"
    ? `/product/spaces/${spaceId}`
    : `/spaces/${spaceId}`;
}

export function SpaceOriginBar({
  mode,
  visibleSpaces,
  fromSpaceId,
  projectId,
  canCreateSpace = false,
  enrollableProjects = [],
}: SpaceOriginBarProps): ReactElement | null {
  const t = useTranslations("spaces");
  const [chooserOpen, setChooserOpen] = useState(false);

  const nav = resolveSpaceBackNavigation(visibleSpaces, fromSpaceId);

  if (nav.kind === "none") {
    if (
      mode === "product" &&
      canCreateSpace &&
      projectId &&
      enrollableProjects.some((p) => p.id === projectId)
    ) {
      return (
        <div
          className="flex flex-wrap items-center gap-2"
          data-testid="space-origin-bar"
        >
          <CreateSpaceTrigger
            className="inline-flex items-center gap-1 rounded-md border border-line bg-paper px-2.5 py-1 text-xs font-medium text-ink hover:bg-ivory"
            defaultProjectIds={[projectId]}
            enrollableProjects={enrollableProjects}
          />
        </div>
      );
    }

    return null;
  }

  if (nav.kind === "direct") {
    return (
      <div
        className="flex flex-wrap items-center gap-2"
        data-testid="space-origin-bar"
      >
        <Link
          className="inline-flex items-center gap-1.5 rounded-md border border-line bg-paper px-2.5 py-1 text-xs font-medium text-ink hover:border-amber hover:bg-ivory"
          data-testid="space-origin-direct"
          href={spaceHref(nav.space.id, mode)}
          prefetch={false}
        >
          {mode === "product" ? (
            <ArrowLeftIcon aria-hidden="true" className="size-3.5 text-mute" />
          ) : (
            <Squares2X2Icon aria-hidden="true" className="size-3.5 text-mute" />
          )}
          <span>{t("goToSpace")}</span>
          <span className="font-semibold">· {nav.space.name}</span>
        </Link>
      </div>
    );
  }

  return (
    <div
      className="relative flex flex-wrap items-center gap-2"
      data-testid="space-origin-bar"
    >
      <Button
        aria-expanded={chooserOpen}
        className="inline-flex items-center gap-1.5 rounded-md border border-line bg-paper px-2.5 py-1 text-xs font-medium text-ink hover:bg-ivory"
        data-testid="space-origin-chooser"
        size="sm"
        type="button"
        variant="outline"
        onPress={() => setChooserOpen((current) => !current)}
      >
        <Squares2X2Icon aria-hidden="true" className="size-3.5 text-mute" />
        <span>
          {t("chooseSpace")} ({nav.spaces.length})
        </span>
        <ChevronDownIcon aria-hidden="true" className="size-3.5" />
      </Button>
      {chooserOpen ? (
        <ul
          className="flex flex-wrap items-center gap-1.5"
          data-testid="space-origin-chooser-list"
        >
          {nav.spaces.map((space) => (
            <li key={space.id}>
              <Link
                className="inline-flex items-center rounded-md border border-line bg-ivory px-2.5 py-1 text-xs font-medium text-ink hover:border-amber"
                href={spaceHref(space.id, mode)}
                prefetch={false}
              >
                {space.name}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
