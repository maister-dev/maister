"use client";

import type { ReactElement } from "react";

import { BeakerIcon, PlusIcon } from "@heroicons/react/24/outline";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { evalErrorKey, evalRequest } from "@/components/evaluations/api-error";

export interface StudySummary {
  id: string;
  title: string;
  status: string;
  taskId: string;
  updatedAt: string | null;
  legacyExperimentId: string | null;
}

export interface TaskOption {
  id: string;
  title: string;
  number: number;
}

type Props = {
  slug: string;
  studies: StudySummary[];
  tasks: TaskOption[];
  canManage: boolean;
};

const STATUS_TONE: Record<string, string> = {
  draft: "text-mute",
  open: "text-good",
  decided: "text-ink",
  archived: "text-mute",
};

export function StudyList({
  slug,
  studies,
  tasks,
  canManage,
}: Props): ReactElement {
  const t = useTranslations("evaluationsLab");
  const tErr = useTranslations("evaluationsErrors");
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [taskId, setTaskId] = useState(tasks[0]?.id ?? "");
  const [purpose, setPurpose] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function requestClose(): void {
    if (!saving) setCreating(false);
  }

  async function create(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const res = await evalRequest(
        `/api/projects/${slug}/evaluations/studies`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            taskId,
            title: title.trim(),
            purpose: purpose.trim() || null,
          }),
        },
      );

      const { study } = (await res.json()) as { study: { id: string } };

      setCreating(false);
      startTransition(() =>
        router.push(`/projects/${slug}/evaluations/${study.id}`),
      );
    } catch (err) {
      setError(tErr(evalErrorKey(err)));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="w-full">
      <div className="mb-5 flex items-center justify-between gap-3">
        <div>
          <h1 className="m-0 text-[20px] font-semibold text-ink">
            {t("title")}
          </h1>
          <p className="mt-1 max-w-[70ch] text-[13px] leading-[1.5] text-mute">
            {t("listIntro")}
          </p>
        </div>
        {canManage ? (
          <Button
            className="shrink-0"
            disabled={tasks.length === 0}
            size="sm"
            title={tasks.length === 0 ? t("noTasks") : undefined}
            type="button"
            variant="primary"
            onClick={() => setCreating(true)}
          >
            <PlusIcon aria-hidden="true" className="h-4 w-4" />
            {t("newStudy")}
          </Button>
        ) : null}
      </div>

      {studies.length === 0 ? (
        <div className="grid place-items-center rounded-[12px] border border-dashed border-line py-16 text-center">
          <BeakerIcon aria-hidden="true" className="h-8 w-8 text-mute" />
          <p className="mt-3 text-[13px] text-mute">{t("noStudies")}</p>
        </div>
      ) : (
        <ul className="grid list-none gap-2 p-0">
          {studies.map((study) => (
            <li key={study.id}>
              <Link
                className="flex items-center justify-between gap-3 rounded-[10px] border border-line bg-paper px-4 py-3 hover:border-mute"
                href={`/projects/${slug}/evaluations/${study.id}`}
              >
                <span className="min-w-0">
                  <span className="block truncate text-[14px] font-semibold text-ink">
                    {study.title}
                  </span>
                  {study.legacyExperimentId ? (
                    <span className="mt-0.5 inline-block rounded-[4px] bg-ivory px-1.5 py-0.5 font-mono text-[10px] text-mute">
                      {t("migratedBadge")}
                    </span>
                  ) : null}
                </span>
                <span
                  className={`shrink-0 font-mono text-[11px] uppercase tracking-[0.08em] ${
                    STATUS_TONE[study.status] ?? "text-mute"
                  }`}
                >
                  {t(`status_${study.status}`)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <ModalSurface
        bodyClassName="space-y-4"
        busy={saving}
        closeLabel={t("close")}
        footer={
          <>
            <Button
              disabled={saving}
              size="sm"
              type="button"
              variant="secondary"
              onClick={requestClose}
            >
              {t("cancel")}
            </Button>
            <Button
              disabled={saving || title.trim().length === 0 || !taskId}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void create()}
            >
              {t("create")}
            </Button>
          </>
        }
        isOpen={creating}
        size="md"
        title={t("newStudy")}
        titleId="create-study-title"
        onClose={requestClose}
      >
        <TextField
          label={t("studyTitle")}
          size="sm"
          value={title}
          onChange={(nextValue) => setTitle(nextValue)}
        />

        <SelectField
          label={t("studyTask")}
          options={tasks.map((task) => ({
            value: task.id,
            label: `#${task.number} · ${task.title}`,
          }))}
          value={taskId}
          onChange={setTaskId}
        />

        <TextareaField
          label={t("studyPurpose")}
          size="sm"
          value={purpose}
          onChange={(nextValue) => setPurpose(nextValue)}
        />

        {error ? (
          <p className="mb-3 text-[12px] text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </ModalSurface>
    </div>
  );
}
