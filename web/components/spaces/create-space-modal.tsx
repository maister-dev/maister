"use client";

import type { ReactElement } from "react";
import type { SpaceDetail } from "@/lib/spaces/types";
import type { SpaceClientProjectOption } from "@/lib/spaces/ui-helpers";

import { FolderPlusIcon, PlusIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { ModalSurface } from "@/components/ui/modal";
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

  function close(): void {
    if (busy) return;
    resetForm();
    onOpenChange(false);
  }

  return (
    <ModalSurface
      bodyClassName="flex flex-col gap-4"
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <>
          <Button
            isDisabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={close}
          >
            {t("cancel")}
          </Button>
          <Button
            isDisabled={!canSubmit}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void submit()}
          >
            <FolderPlusIcon aria-hidden="true" className="size-3.5" />
            {busy ? t("creating") : t("submitCreate")}
          </Button>
        </>
      }
      isOpen={isOpen}
      size="md"

      title={t("createTitle")}
      titleId={headingId}
      onClose={close}
    >
      <TextField
        // eslint-disable-next-line jsx-a11y-x/no-autofocus -- Focus enters the opened modal at the name field.
        autoFocus
        disabled={busy}
        label={t("nameLabel")}
        placeholder={t("namePlaceholder")}
        value={name}
        onChange={handleNameChange}
      />
      <TextField
        description={t("slugHint")}
        disabled={busy}
        errorMessage={slugValid ? undefined : t("slugInvalid")}
        font="mono"
        label={t("slugLabel")}
        placeholder={t("slugPlaceholder")}
        value={slug}
        onChange={handleSlugChange}
      />
      <TextareaField
        disabled={busy}
        font="sans"
        label={t("descriptionLabel")}
        placeholder={t("descriptionPlaceholder")}
        value={description}
        onChange={(value) => {
          setDescription(value);
          setErrorKey(null);
        }}
      />
      <fieldset className="flex flex-col gap-2">
        <legend className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
          {t("initialProjectsLabel")}
        </legend>
        {enrollableProjects.length === 0 ? (
          <p className="m-0 text-xs text-mute">{t("noEnrollableProjects")}</p>
        ) : (
          <ul className="m-0 grid max-h-40 gap-1.5 overflow-y-auto rounded-lg border border-line bg-ivory/40 p-2.5">
            {enrollableProjects.map((project) => {
              const checked = selectedProjectIds.includes(project.id);

              return (
                <li key={project.id}>
                  <CheckboxField
                    disabled={busy}
                    isSelected={checked}
                    onChange={() => toggleProject(project.id)}
                  >
                    <span className="truncate font-medium">{project.name}</span>
                    <span className="font-mono text-[10px] text-mute">
                      {project.slug}
                    </span>
                  </CheckboxField>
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
    </ModalSurface>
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
        className={className}
        size="sm"
        type="button"
        variant="primary"
        onClick={() => setOpen(true)}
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
