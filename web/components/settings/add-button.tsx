"use client";

import type { ReactElement } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";

// Shared primary "Add" button for the /settings panels (runners,
// webhooks) so they render at one size/style with a leading plus icon. The
// visible label is the accessible name.
export function AddButton({
  label,
  disabled,
  isDisabled,
  onClick,
}: {
  label: string;
  disabled?: boolean;
  isDisabled?: boolean;
  onClick: () => void;
}): ReactElement {
  return (
    <Button
      isDisabled={Boolean(isDisabled || disabled)}
      size="lg"
      variant="primary"
      onClick={onClick}
    >
      <PlusIcon aria-hidden="true" className="h-4 w-4" />
      {label}
    </Button>
  );
}
