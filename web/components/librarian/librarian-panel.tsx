"use client";

import type { ReactElement } from "react";

import { useLibrarian } from "@/components/librarian/librarian-provider";
import { PersonalLibrarianPanel } from "@/components/librarian/panel/personal-librarian-panel";
import { SpaceDiscussionLibrarianPanel } from "@/components/librarian/panel/space-discussion-panel";
import { SpaceNewLibrarianPanel } from "@/components/librarian/panel/space-new-panel";

export {
  attachableSubject,
  draftStorageKey,
  refusalKey,
} from "@/components/librarian/panel/librarian-panel-helpers";

export function LibrarianPanel(): ReactElement | null {
  const librarian = useLibrarian();

  if (!librarian) return null;

  if (librarian.routeContext.mode === "space_discussion") {
    return (
      <SpaceDiscussionLibrarianPanel
        key={`${librarian.ownerId}:discussion:${librarian.routeContext.discussionId}`}
        discussionId={librarian.routeContext.discussionId}
        librarian={librarian}
      />
    );
  }

  if (librarian.routeContext.mode === "space_new") {
    return (
      <SpaceNewLibrarianPanel
        key={`${librarian.ownerId}:space:${librarian.routeContext.spaceId}`}
        librarian={librarian}
        spaceId={librarian.routeContext.spaceId}
      />
    );
  }

  return (
    <PersonalLibrarianPanel key={librarian.ownerId} librarian={librarian} />
  );
}
