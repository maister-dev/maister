"use client";

import type { ReactElement } from "react";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";

export interface FollowButtonLabels {
  follow: string;
  unfollow: string;
  busy: string;
}

export function FollowButton({
  slug,
  taskNumber,
  isFollowing,
  labels,
}: {
  slug: string;
  taskNumber: number;
  isFollowing: boolean;
  labels: FollowButtonLabels;
}): ReactElement {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function toggle(): Promise<void> {
    if (busy) return;
    setBusy(true);

    try {
      await fetch(`/api/projects/${slug}/tasks/${taskNumber}/subscription`, {
        method: isFollowing ? "DELETE" : "POST",
      });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button
      disabled={busy}
      size="sm"
      type="button"
      variant="secondary"
      onClick={() => void toggle()}
    >
      {busy ? labels.busy : isFollowing ? labels.unfollow : labels.follow}
    </Button>
  );
}
