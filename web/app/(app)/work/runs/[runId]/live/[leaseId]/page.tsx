import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { LivePreviewBrowser } from "@/components/workbench/live-preview-browser";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("livePreview");
  return { title: t("title") };
}

export default async function LivePreviewPage({ params }: {
  params: Promise<{ runId: string; leaseId: string }>;
}): Promise<ReactElement> {
  const { runId, leaseId } = await params;
  const t = await getTranslations("livePreview");
  return <main className="mx-auto grid max-w-6xl gap-4 p-4">
    <h1 className="text-lg font-semibold">{t("title")}</h1>
    <LivePreviewBrowser runId={runId} leaseId={leaseId} />
  </main>;
}
