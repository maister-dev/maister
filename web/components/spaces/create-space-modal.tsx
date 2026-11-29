"use client";

import type { ReactElement } from "react";
import type { SpaceDetail } from "@/lib/spaces/types";
import type { SpaceClientProjectOption } from "@/lib/spaces/ui-helpers";

import { FolderPlusIcon, PlusIcon } from "@heroicons/react/24/outline";
import { Button, Input, Modal } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { SPACE_SLUG_REGEX } from "@/lib/spaces/schemas";
import { deriveSpaceSlug, readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

export interface CreateSpaceModalProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  enrollableProjects: readonly SpaceClientProjectOption[];
  defaultProjectIds?: readonly string[];
}

export function CreateSpaceModal({
  isOpen,
  onOpenChange,
  enrollableProjects,
  defaultProjectIds = [],
}: CreateSpaceModalProps): ReactElement {
  const t = useTranslations("spaces");
  const feedback = useFeedback();
  const router = useRouter();
  const headingId = useId();
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([
    ...defaultProjectIds,
  ]);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [attemptKey, setAttemptKey] = useState<{
    signature: string;
    key: string;
  } | null>(null);

  function resetForm(): void {
    setName("");
    setSlug("");
    setSlugTouched(false);
    setDescription("");
    setSelectedProjectIds([...defaultProjectIds]);
    setErrorKey(null);
    setAttemptKey(null);
  }

  function handleNameChange(nextName: string): void {
    setName(nextName);
    setErrorKey(null);
    if (!slugTouched) {
      setSlug(deriveSpaceSlug(nextName));
    }
  }

  function handleSlugChange(nextSlug: string): void {
    setSlugTouched(true);
    setSlug(nextSlug.toLowerCase());
    setErrorKey(null);
  }

  function toggleProject(projectId: string): void {
    setSelectedProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId],
    );
    setErrorKey(null);
  }

  const trimmedName = name.trim();
  const trimmedSlug = slug.trim();
  const slugValid =
    trimmedSlug.length === 0 || SPACE_SLUG_REGEX.test(trimmedSlug);
  const canSubmit =
    !busy &&
    !pending &&
    trimmedName.length > 0 &&
    SPACE_SLUG_REGEX.test(trimmedSlug);

  async function submit(): Promise<void> {
    if (!SPACE_SLUG_REGEX.test(trimmedSlug)) {
      setErrorKey("slugInvalid");

      return;
    }

    const payload = {
      slug: trimmedSlug,
      name: trimmedName,
      description: description.trim(),
      projectIds: [...selectedProjectIds].sort(),
    };
    const signature = JSON.stringify(payload);
    const idempotencyKey =
      attemptKey?.signature === signature
        ? attemptKey.key
        : crypto.randomUUID();

    setAttemptKey({ signature, key: idempotencyKey });
    setBusy(true);
    setErrorKey(null);

    try {
      const res = await fetch("/api/spaces", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": idempotencyKey,
        },
        body: signature,
      });

      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        setErrorKey(parsed.key);

        return;
      }

      const created = (await res.json()) as SpaceDetail;

      feedback.success({
        message: t("toastCreated"),
        mutationId: `space-create-${created.id}-${idempotencyKey}`,
      });
      onOpenChange(false);
      resetForm();
      startTransition(() => {
        router.push(`/product/spaces/${created.id}`);
        router.refresh();
      });
    } catch {
      setErrorKey("errors.generic");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={(next) => {
        if (!busy) {
          if (!next) resetForm();
          onOpenChange(next);
        }
      }}
    >
      <Modal.Backdrop
        className="z-[200]"
        isDismissable={!busy}
        isKeyboardDismissDisabled={busy}
      >
        <Modal.Container placement="center" scroll="inside">
          <Modal.Dialog
            aria-labelledby={headingId}
            className="max-h-[calc(100dvh-2rem)] w-full max-w-[520px] overflow-hidden rounded-[14px] border border-line bg-paper"
            render={(props) => (
              <section {...props} aria-modal="true" role="dialog" />
            )}
          >
            <Modal.Header className="shrink-0 border-b border-line py-4 pl-5 pr-12">
              <Modal.Heading
                className="m-0 font-sans text-base font-bold text-ink"
                id={headingId}
              >
                {t("createTitle")}
              </Modal.Heading>
              <Modal.CloseTrigger aria-label={t("cancel")} isDisabled={busy} />
            </Modal.Header>

            <Modal.Body className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 py-5">
              <label className="flex flex-col gap-1.5">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                  {t("nameLabel")}
                </span>
                <Input
                  // eslint-disable-next-line jsx-a11y-x/no-autofocus -- Focus enters the opened modal at its first field.
                  autoFocus
                  className="rounded-lg border border-line bg-paper px-3 py-2 text-[13px] text-ink outline-none focus:border-amber"
                  placeholder={t("namePlaceholder")}
                  type="text"
                  value={name}
                  onChange={(e) => handleNameChange(e.target.value)}
                />
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                  {t("slugLabel")}
                </span>
                <Input
                  className="rounded-lg border border-line bg-paper px-3 py-2 font-mono text-[12px] text-ink outline-none focus:border-amber"
                  placeholder={t("slugPlaceholder")}
                  type="text"
                  value={slug}
                  onChange={(e) => handleSlugChange(e.target.value)}
                />
                <span className="text-[11px] text-mute">{t("slugHint")}</span>
                {!slugValid ? (
                  <span className="text-[11px] text-amber" role="alert">
                    {t("slugInvalid")}
                  </span>
                ) : null}
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                  {t("descriptionLabel")}
                </span>
                <textarea
                  className="min-h-[76px] resize-y rounded-lg border border-line bg-paper px-3 py-2 text-[13px] leading-[1.45] text-ink outline-none focus:border-amber"
                  placeholder={t("descriptionPlaceholder")}
                  value={description}
                  onChange={(e) => {
                    setDescription(e.target.value);
                    setErrorKey(null);
                  }}
                />
              </label>

              <fieldset className="flex flex-col gap-2">
                <legend className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                  {t("initialProjectsLabel")}
                </legend>
                {enrollableProjects.length === 0 ? (
                  <p className="m-0 text-xs text-mute">
                    {t("noEnrollableProjects")}
                  </p>
                ) : (
                  <ul className="m-0 grid max-h-40 gap-1.5 overflow-y-auto rounded-lg border border-line bg-ivory/40 p-2.5">
                    {enrollableProjects.map((project) => {
                      const checked = selectedProjectIds.includes(project.id);

                      return (
                        <li key={project.id}>
                          <label className="flex cursor-pointer items-center gap-2 text-xs text-ink">
                            <input
                              checked={checked}
                              className="size-3.5 accent-amber"
                              type="checkbox"
                              onChange={() => toggleProject(project.id)}
                            />
                            <span className="truncate font-medium">
                              {project.name}
                            </span>
                            <span className="font-mono text-[10px] text-mute">
                              {project.slug}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </fieldset>

              {errorKey ? (
                <div
                  className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
                  role="alert"
                >
                  {t(errorKey)}
                </div>
              ) : null}
            </Modal.Body>

            <Modal.Footer className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-4">
              <Button
                className="rounded-lg border border-line bg-paper px-3.5 py-2 font-mono text-[11px] font-semibold tracking-[0.02em] text-mute hover:border-mute hover:text-ink-2"
                isDisabled={busy}
                size="sm"
                type="button"
                variant="outline"
                onPress={() => {
                  resetForm();
                  onOpenChange(false);
                }}
              >
                {t("cancel")}
              </Button>
              <Button
                className="rounded-lg border border-amber bg-amber px-3.5 py-2 font-mono text-[11px] font-semibold tracking-[0.02em] text-white hover:bg-amber-2"
                isDisabled={!canSubmit}
                size="sm"
                type="button"
                onPress={() => void submit()}
              >
                <FolderPlusIcon aria-hidden="true" className="size-3.5" />
                {busy ? t("creating") : t("submitCreate")}
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

export function CreateSpaceTrigger({
  enrollableProjects,
  defaultProjectIds = [],
  className,
}: {
  enrollableProjects: readonly SpaceClientProjectOption[];
  defaultProjectIds?: readonly string[];
  className?: string;
}): ReactElement {
  const t = useTranslations("spaces");
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        className={
          className ??
          "inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3 py-1.5 font-mono text-[11px] font-semibold text-white hover:bg-amber-2"
        }
        size="sm"
        type="button"
        onPress={() => setOpen(true)}
      >
        <PlusIcon aria-hidden="true" className="size-3.5" />
        {t("createSpace")}
      </Button>
      <CreateSpaceModal
        defaultProjectIds={defaultProjectIds}
        enrollableProjects={enrollableProjects}
        isOpen={open}
        onOpenChange={setOpen}
      />
    </>
  );
}
