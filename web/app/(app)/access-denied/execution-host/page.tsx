import type { Metadata } from "next";

import { getTranslations } from "next-intl/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("adminExecutionHost.forbidden");

  return { title: t("title") };
}

export { default } from "@/app/(app)/admin/execution-host/forbidden";
