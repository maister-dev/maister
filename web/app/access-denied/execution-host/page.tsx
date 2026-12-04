import type { Metadata } from "next";

import { getTranslations } from "next-intl/server";
import { forbidden } from "next/navigation";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("adminExecutionHost.forbidden");

  return { title: t("title") };
}

export default function ExecutionHostDeniedPage(): never {
  forbidden();
}
