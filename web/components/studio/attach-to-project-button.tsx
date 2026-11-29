"use client";

import type { ReactElement } from "react";

import {
  ArrowTopRightOnSquareIcon,
  CheckIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { readApiError } from "@/lib/api-error";

export type AttachTarget = {
  slug: string;
  name: string;
  attached: boolean;
  occupied?: boolean;
};

export type AttachCompatibility = {
  compatible: boolean;
  incompatibilityReason: string | null;
};

const DEFAULT_COMPATIBILITY: AttachCompatibility = {
  compatible: true,
  incompatibilityReason: null,
};

// Studio "attach to a project" dialog: lists the projects the viewer manages,
// linking the ones this package is already attached to and offering a one-click
// attach (POST /api/projects/[slug]/packages) for the rest. Attaching the newest
// install matches the project Packages-tab attach; the version can be changed
// there afterwards.
export function AttachToProjectButton({
  targets,
  installId,
  compatibility = DEFAULT_COMPATIBILITY,

  defaultOpen = false,
}: {
  targets: AttachTarget[];
  installId: string;
  compatibility?: AttachCompatibility;

  defaultOpen?: boolean;
}): ReactElement {
  const t = useTranslations("studio");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const [open, setOpen] = useState(defaultOpen);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  const errorRef = useRef<HTMLParagraphElement>(null);
  const incompatibilityReason = compatibility.compatible
    ? null
    : (compatibility.incompatibilityReason ?? t("compatibilityUnavailable"));

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  async function attach(slug: string): Promise<void> {
    if (!compatibility.compatible) return;

    setBusy(slug);
    setError(null);

    try {
      const res = await fetch(`/api/projects/${slug}/packages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ packageInstallId: installId }),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      // Re-fetch the page so `targets` reflects the new attachment (the row
      // flips to the already-attached link).
      startTransition(() => router.refresh());
    } catch {
      setError(t("attachUnexpectedError"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <Button
        aria-describedby={
          incompatibilityReason ? "attach-incompatibility" : undefined
        }
        data-testid="attach-to-project"
        disabled={!compatibility.compatible}
        size="sm"
        title={incompatibilityReason ?? undefined}
        type="button"
        variant="secondary"
        onClick={() => setOpen(true)}
      >
        {t("attach")}
      </Button>

      {incompatibilityReason ? (
        <p
          className="rounded-md border border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11px] text-danger"
          data-testid="attach-incompatible"
          id="attach-incompatibility"
          role="status"
        >
          {incompatibilityReason}
        </p>
      ) : null}

      {open ? (
        <ModalSurface
          isOpen
          bodyClassName="space-y-3"
          busy={busy !== null}
          closeLabel={t("attachClose")}
          size="md"
          testId="attach-dialog"
          title={t("attachTitle")}
          onClose={() => setOpen(false)}
        >
          {targets.length === 0 ? (
            <p
              className="rounded-md border border-line bg-ivory px-3 py-2 font-mono text-[11px] text-mute"
              data-testid="attach-empty"
            >
              {t("attachEmpty")}
            </p>
          ) : (
            <ul className="m-0 flex max-h-[55vh] list-none flex-col gap-2 overflow-auto p-0">
              {targets.map((target) => (
                <li
                  key={target.slug}
                  className="flex items-center justify-between gap-3 rounded-[10px] border border-line-soft bg-ivory px-3 py-2"
                >
                  <span className="truncate text-[13px] font-medium text-ink">
                    {target.name}
                  </span>
                  {target.attached || target.occupied ? (
                    <Link
                      className="inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-emerald-600 hover:underline"
                      href={`/projects/${target.slug}?tab=packages`}
                    >
                      <CheckIcon className="h-4 w-4" />
                      {target.occupied
                        ? t("attachmentOccupied")
                        : t("attachAttached")}
                      <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5" />
                    </Link>
                  ) : (
                    <Button
                      className="shrink-0"
                      data-testid={`attach-do-${target.slug}`}
                      disabled={
                        busy === target.slug || !compatibility.compatible
                      }
                      size="sm"
                      type="button"
                      variant="primary"
                      onClick={() => void attach(target.slug)}
                    >
                      {t("attachAction")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}

          {error ? (
            <p
              ref={errorRef}
              className="rounded-md border border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11px] text-danger"
              data-testid="attach-error"
              role="alert"
              tabIndex={-1}
            >
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-end">
            <Button
              data-testid="attach-close"
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setOpen(false)}
            >
              {t("attachClose")}
            </Button>
          </div>
        </ModalSurface>
      ) : null}
    </>
  );
}
