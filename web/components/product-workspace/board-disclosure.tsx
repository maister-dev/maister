"use client";

import type { ReactElement, ReactNode } from "react";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useOptimistic, useTransition } from "react";

import { Button } from "@/components/ui/button";

export function BoardDisclosure({
  open,
  children,
}: {
  open: boolean;
  children?: ReactNode;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const pathname = usePathname();
  const search = useSearchParams();
  const router = useRouter();
  const [visible, setVisible] = useOptimistic(open);
  const [pending, startTransition] = useTransition();

  function toggle(): void {
    const show = !visible;
    const next = new URLSearchParams(search.toString());

    if (show) next.set("board", "open");
    else next.delete("board");
    startTransition(() => {
      setVisible(show);
      router.replace(next.size ? `${pathname}?${next}` : pathname, {
        scroll: false,
      });
    });
  }

  return (
    <section className="min-w-0 rounded-lg border border-line bg-paper p-3">
      <Button
        aria-controls="product-board-panel"
        aria-expanded={visible}
        className="flex w-full items-center justify-between text-left text-sm font-semibold"
        size="sm"
        type="button"
        variant="ghost"
        onClick={toggle}
      >
        {t("board")} <span aria-hidden="true">{visible ? "▾" : "▸"}</span>
      </Button>
      <div
        className={visible ? "mt-3 min-w-0" : undefined}
        id="product-board-panel"
      >
        {pending && visible && !open ? (
          <p className="pt-2 text-xs text-mute" role="status">
            {t("boardLoading")}
          </p>
        ) : null}
        {visible && open ? children : null}
      </div>
    </section>
  );
}

export function BoardRetry(): ReactElement {
  const t = useTranslations("productWorkspace");
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <div className="text-sm text-mute" role="alert">
      {t("boardFailed")}{" "}
      <Button
        className="font-semibold text-ink"
        isDisabled={pending}
        size="sm"
        type="button"
        variant="ghost"
        onClick={() => startTransition(() => router.refresh())}
      >
        {t(pending ? "boardLoading" : "retry")}
      </Button>
    </div>
  );
}
