"use client";

import type { FormEvent, ReactElement } from "react";

import { MagnifyingGlassIcon } from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";

interface BrainMemorySearchProps {
  slug: string;
  query: string;
  placeholder: string;
  action: string;
}

export function projectBrainSearchHref(slug: string, query: string): string {
  const params = new URLSearchParams({ tab: "brain" });
  const trimmedQuery = query.trim();

  if (trimmedQuery) params.set("brain_query", trimmedQuery);

  return `/projects/${encodeURIComponent(slug)}?${params.toString()}`;
}

export function BrainMemorySearch({
  slug,
  query,
  placeholder,
  action,
}: BrainMemorySearchProps): ReactElement {
  const router = useRouter();
  const href = `/projects/${encodeURIComponent(slug)}`;

  function onSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();

    const formData = new FormData(event.currentTarget);
    const rawQuery = formData.get("brain_query");
    const searchQuery = typeof rawQuery === "string" ? rawQuery : "";

    router.replace(projectBrainSearchHref(slug, searchQuery), {
      scroll: false,
    });
  }

  return (
    <form
      action={href}
      className="flex min-w-[260px] flex-1 justify-end gap-2"
      data-testid="brain-memory-search"
      method="get"
      onSubmit={onSubmit}
    >
      <input name="tab" type="hidden" value="brain" />
      <TextField
        aria-label={placeholder}
        defaultValue={query}
        name="brain_query"
        placeholder={placeholder}
        size="sm"
      />
      <Button size="sm" type="submit" variant="secondary">
        <MagnifyingGlassIcon aria-hidden="true" className="h-3.5 w-3.5" />
        {action}
      </Button>
    </form>
  );
}
