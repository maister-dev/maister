"use client";

import type {
  AvailablePackageVersion,
  LaunchOptions,
  VersionChoice,
} from "@/components/board/launch/launch-pure";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import {
  FIELD_LABEL_CLASS,
  LaunchSelect,
} from "@/components/board/launch/launch-budget-fields";
import { Button } from "@/components/ui/button";

export function LaunchPackagesSection({
  options,
  busy,
  packageVersions,
  packageVersionsOpen,
  setupNotice,
  onToggleOpen,
  onSelectVersion,
  onApplyPackageUpdate,
}: {
  options: LaunchOptions;
  busy: boolean;
  packageVersions: Record<string, VersionChoice>;
  packageVersionsOpen: boolean;
  setupNotice: string | null;
  onToggleOpen: (open: boolean) => void;
  onSelectVersion: (packageInstallId: string, value: VersionChoice) => void;
  onApplyPackageUpdate: (pkg: AvailablePackageVersion) => void;
}): ReactElement | null {
  const t = useTranslations("launch");

  if (options.assignedAgent || options.availablePackageVersions.length === 0) return null;

  return (
    <details
      className="rounded-[10px] border border-amber-line bg-amber-soft/40 p-3"
      data-testid="launch-package-versions"
      open={packageVersionsOpen}
      onToggle={(event) => onToggleOpen(event.currentTarget.open)}
    >
      <summary className="mb-1 flex cursor-pointer items-center justify-between gap-3">
        <h3 className="text-[13px] font-semibold text-ink">
          {t("packageVersions")}
        </h3>
        {Object.values(packageVersions).some((v) => v !== "keep") ? (
          <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-amber">
            {t("override")}
          </span>
        ) : null}
      </summary>
      <p className="mb-2 font-mono text-[10px] text-mute">
        {t("packageVersionsHint")}
      </p>
      <div className="flex flex-col gap-3">
        {options.availablePackageVersions.map((pkg) => (
          <div key={pkg.packageInstallId} className="flex flex-col gap-1">
            <span className={FIELD_LABEL_CLASS}>
              {pkg.localPackageName}
              <span className="ml-2 font-normal normal-case text-mute">
                {pkg.newerVersionLabel
                  ? t("packageVersionNewer", {
                      current: pkg.currentVersionLabel,
                      next: pkg.newerVersionLabel,
                    })
                  : t("packageVersionUncut", {
                      current: pkg.currentVersionLabel,
                    })}
              </span>
            </span>
            <LaunchSelect
              label={pkg.localPackageName}
              options={pkg.offeredOptions.map((opt) => ({
                id: opt,
                disabled:
                  (opt === "adopt" && !options.canManagePackages) ||
                  (opt === "cut_and_adopt" && !options.canCutPackages),
                label: t(`packageVersionOption.${opt}`),
              }))}
              value={packageVersions[pkg.packageInstallId] ?? "keep"}
              onChange={(value: VersionChoice) =>
                onSelectVersion(pkg.packageInstallId, value)
              }
            />
            {packageVersions[pkg.packageInstallId] === "adopt" ||
            packageVersions[pkg.packageInstallId] === "cut_and_adopt" ? (
              <div className="flex flex-col gap-2">
                <p role="note">{t("admission.setupRequired")}</p>
                <Button
                  isDisabled={
                    busy ||
                    (packageVersions[pkg.packageInstallId] === "cut_and_adopt"
                      ? !options.canCutPackages
                      : !options.canManagePackages)
                  }
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => onApplyPackageUpdate(pkg)}
                >
                  {t("admission.applyPackage")}
                </Button>
              </div>
            ) : null}
            {packageVersions[pkg.packageInstallId] === "try_once" ? (
              <span className="font-mono text-[10px] text-mute">
                {t("packageVersionTryOnceHint")}
              </span>
            ) : null}
          </div>
        ))}
        {setupNotice ? <p role="status">{setupNotice}</p> : null}
      </div>
    </details>
  );
}
