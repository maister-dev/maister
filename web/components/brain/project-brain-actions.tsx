"use client";

import type { ReactElement } from "react";

import { ArrowPathIcon, BoltIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { isMaisterErrorCode, MaisterError } from "@/lib/errors-core";
import { useIsClient } from "@/lib/use-is-client";

async function sendJson(
  url: string,
  method: "POST" | "PATCH",
  body: unknown = {},
): Promise<Response> {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const code =
      typeof payload === "object" && payload !== null && "code" in payload
        ? payload.code
        : null;

    throw new MaisterError(
      isMaisterErrorCode(code) ? code : "CRASH",
      `request failed: ${response.status}`,
    );
  }

  return response;
}

function actionErrorKey(
  error: unknown,
):
  | "statusStrip.errorAccess"
  | "statusStrip.errorConflict"
  | "statusStrip.errorUnavailable"
  | "statusStrip.errorFailed" {
  if (error instanceof MaisterError) {
    if (
      error.code === "UNAUTHORIZED" ||
      error.code === "UNAUTHENTICATED" ||
      error.code === "ACCOUNT_INACTIVE" ||
      error.code === "PASSWORD_CHANGE_REQUIRED"
    ) {
      return "statusStrip.errorAccess";
    }
    if (error.code === "CONFLICT") {
      return "statusStrip.errorConflict";
    }
    if (
      error.code === "EXECUTOR_UNAVAILABLE" ||
      error.code === "EMBEDDING_UNAVAILABLE"
    ) {
      return "statusStrip.errorUnavailable";
    }
  }

  return "statusStrip.errorFailed";
}

interface SourceActionProps {
  slug: string;
  sourceId: string;
  label: string;
}

const reindexReceiptSchema = z.object({ jobIds: z.array(z.string().min(1)) });

interface SourceAllActionProps {
  testId?: string;
  slug: string;
  label: string;
  disabled: boolean;
}

interface EnableBrainActionProps {
  slug: string;
  label: string;
}

export function BrainSourceReindexAction({
  slug,
  sourceId,
  label,
}: SourceActionProps): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const [pending, setPending] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [queued, setQueued] = useState(false);

  async function run(): Promise<void> {
    if (pending) return;
    setPending(true);
    setErrorKey(null);
    setQueued(false);

    try {
      await sendJson(
        `/api/projects/${encodeURIComponent(slug)}/brain/sources/${encodeURIComponent(sourceId)}/reindex`,
        "POST",
      );
      setQueued(true);
      router.refresh();
      feedback.success({
        mutationId: `brain:source-reindex:${sourceId}:${crypto.randomUUID()}`,
        message: t("statusStrip.reindexStarted"),
      });
    } catch (err) {
      const key = actionErrorKey(err);

      setErrorKey(key);
      feedback.error({
        mutationId: `brain:source-reindex:err:${sourceId}:${crypto.randomUUID()}`,
        message: t(key),
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button
        data-testid={`brain-source-reindex-${sourceId}`}
        isDisabled={pending}
        size="sm"
        type="button"
        variant="secondary"
        onPress={() => void run()}
      >
        <ArrowPathIcon
          className={pending ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"}
        />
        {pending ? t("statusStrip.reindexing") : label}
      </Button>
      {queued ? (
        <span className="text-[11px] text-good" role="status">
          {t("statusStrip.reindexStarted")}
        </span>
      ) : null}
      {errorKey ? (
        <span className="text-[11px] text-danger" role="alert">
          {t(errorKey)}
        </span>
      ) : null}
    </span>
  );
}

export function BrainSourceReindexAllAction({
  slug,
  label,
  disabled,
  testId = "brain-source-reindex-all",
}: SourceAllActionProps): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const [pending, setPending] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const [noEnabledSources, setNoEnabledSources] = useState(false);

  async function run(): Promise<void> {
    if (pending) return;
    setPending(true);
    setErrorKey(null);
    setNoEnabledSources(false);

    try {
      const response = await sendJson(
        `/api/projects/${encodeURIComponent(slug)}/brain/sources/reindex`,
        "POST",
      );
      const receipt = reindexReceiptSchema.parse(await response.json());

      router.refresh();
      if (receipt.jobIds.length === 0) {
        setNoEnabledSources(true);

        return;
      }
      feedback.success({
        mutationId: `brain:source-reindex-all:${slug}:${crypto.randomUUID()}`,
        message: t("statusStrip.reindexStarted"),
      });
    } catch (err) {
      const key = actionErrorKey(err);

      setErrorKey(key);
      feedback.error({
        mutationId: `brain:source-reindex-all:err:${slug}:${crypto.randomUUID()}`,
        message: t(key),
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button
        data-testid={testId}
        isDisabled={disabled || pending}
        size="sm"
        type="button"
        variant="secondary"
        onPress={() => void run()}
      >
        <ArrowPathIcon
          className={pending ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"}
        />
        {pending ? t("statusStrip.reindexing") : label}
      </Button>
      {noEnabledSources ? (
        <span className="text-xs text-mute" role="status">
          {t("statusStrip.noEnabledSources")}
        </span>
      ) : null}
      {errorKey ? (
        <span className="text-[11px] text-danger" role="alert">
          {t(errorKey)}
        </span>
      ) : null}
    </span>
  );
}

export function BrainEnableAction({
  slug,
  label,
}: EnableBrainActionProps): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const hydrated = useIsClient();
  const [pending, setPending] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  async function enable(): Promise<void> {
    if (pending) return;
    setPending(true);
    setErrorKey(null);

    try {
      await sendJson(
        `/api/projects/${encodeURIComponent(slug)}/settings`,
        "PATCH",
        {
          brainEnabled: true,
        },
      );
      router.refresh();
      feedback.success({
        mutationId: `brain:enable:${slug}:${crypto.randomUUID()}`,
        message: t("enableBrainSuccess"),
      });
    } catch (err) {
      const key = actionErrorKey(err);

      setErrorKey(key);
      feedback.error({
        mutationId: `brain:enable:err:${slug}:${crypto.randomUUID()}`,
        message: t(key),
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        data-testid="brain-enable-cta-button"
        isDisabled={!hydrated || pending}
        size="sm"
        type="button"
        variant="primary"
        onClick={() => void enable()}
      >
        <BoltIcon className="h-3.5 w-3.5" />
        {pending ? t("busy") : label}
      </Button>
      {errorKey ? (
        <span className="text-[11px] text-danger" role="alert">
          {t(errorKey)}
        </span>
      ) : null}
    </div>
  );
}
