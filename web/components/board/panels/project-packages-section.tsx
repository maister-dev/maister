"use client";

import type {
  AvailablePackageInstallView,
  ProjectPackageAttachmentView,
} from "@/lib/queries/packages";
import type { ProjectDependencyView } from "@/lib/project-dependencies/view";
import type { ReactElement, ReactNode } from "react";

import { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { DependencyDeclarations } from "./dependency-declarations";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import {
  studioPackagePath,
  withPackageInstall,
} from "@/lib/studio/package-links";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { TrustedSetupNotice } from "@/components/projects/trusted-setup-notice";
import { requestPackageTrust } from "@/lib/project-dependencies/trust-response";

type Props = {
  declarations?: ProjectDependencyView[];
  slug: string;
  isAdmin: boolean;
  // Trust fans out to every project attached to the install — global admin
  // only (the route enforces it; this prop only hides the button).
  canTrust: boolean;
  attachments: ProjectPackageAttachmentView[];
  availableInstalls: AvailablePackageInstallView[];
};

function installLabel(install: AvailablePackageInstallView): string {
  return install.sourceLocalPackageName
    ? `${install.sourceLocalPackageName} · ${install.versionLabel}`
    : `${install.name}@${install.versionLabel}`;
}

type PackageChange =
  | { state: "applied" | "publicationBusy" | "failed" }
  | { state: "linkPending"; occupiedRef?: string };

async function call(
  url: string,
  method: "POST" | "DELETE",
  body?: unknown,
): Promise<PackageChange> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (!res.ok) {
    const failure = await readApiErrorBody(res);

    if (
      res.status === 409 &&
      failure?.code === "PRECONDITION" &&
      failure.details?.reason === "project_flow_link_pending" &&
      failure.details.mutationAccepted === true
    )
      return {
        state: "linkPending",
        occupiedRef:
          failure.details.linkReason === "project_flow_link_conflict"
            ? failure.details.memberRef
            : undefined,
      };

    return {
      state:
        failure?.details?.reason === "operation_busy"
          ? "publicationBusy"
          : "failed",
    };
  }

  return { state: "applied" };
}

// (ADR-088) Whole-package attachments of a project: attach from the platform
// catalog, detach/upgrade/trust per attachment. Sits ABOVE the per-flow M10
// panel on the packages tab.
export function ProjectPackagesSection({
  slug,
  declarations = [],
  isAdmin,
  canTrust,
  attachments,
  availableInstalls,
}: Props): ReactElement {
  const t = useTranslations("packages");
  const tErr = useTranslations("apiErrors");
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<ReactNode>(null);
  const [selectedInstall, setSelectedInstall] = useState("");
  const [trustingAttachment, setTrustingAttachment] =
    useState<ProjectPackageAttachmentView | null>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);

  const refresh = (): void => startTransition(() => router.refresh());
  const attachedNames = new Set(attachments.map((a) => a.packageName));
  const attachedInstallIds = new Set(
    attachments.map((a) => a.packageInstallId),
  );
  // ADR-132 §c: a local cut stays offered on a name collision (the explainer
  // below handles it); an upstream sibling of an attached name stays hidden —
  // that's the upgrade path, not the attach path.
  const attachable = availableInstalls.filter((i) =>
    i.sourceLocalPackageId
      ? !attachedInstallIds.has(i.id)
      : !attachedNames.has(i.name),
  );
  const selected = attachable.find((i) => i.id === selectedInstall);
  const nameCollision =
    selected !== undefined && attachedNames.has(selected.name);

  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  function surface(result: PackageChange): void {
    switch (result.state) {
      case "publicationBusy":
        setNotice(tErr("configPublicationBusy"));

        return;
      case "failed":
        setNotice(t("errorGeneric"));

        return;
      case "linkPending":
        setNotice(
          result.occupiedRef
            ? t("flowLinkOccupied", { flow: result.occupiedRef })
            : t("flowLinkPending"),
        );
        break;
      case "applied":
        setNotice(t("appliedInMaister"));
        break;
    }
    refresh();
  }

  async function attach(): Promise<void> {
    if (!selectedInstall || nameCollision) return;
    setBusy("attach");
    try {
      const result = await call(`/api/projects/${slug}/packages`, "POST", {
        packageInstallId: selectedInstall,
      });

      surface(result);
      if (result.state === "applied" || result.state === "linkPending")
        setSelectedInstall("");
    } catch {
      surface({ state: "failed" });
    } finally {
      setBusy(null);
    }
  }

  async function detach(attachmentId: string): Promise<void> {
    setBusy(`detach:${attachmentId}`);
    try {
      surface(
        await call(`/api/projects/${slug}/packages/${attachmentId}`, "DELETE"),
      );
    } catch {
      surface({ state: "failed" });
    } finally {
      setBusy(null);
    }
  }

  // Both upgrade and downgrade flip the attachment pointer through the same
  // endpoint; the direction is decided server-side (att.upgradeTarget /
  // att.downgradeTargets), never by picking an arbitrary other install.
  async function switchVersion(
    att: ProjectPackageAttachmentView,
    targetInstallId: string,
  ): Promise<void> {
    if (!targetInstallId) return;
    setBusy(`switch:${att.id}`);
    try {
      surface(
        await call(`/api/projects/${slug}/packages/${att.id}/upgrade`, "POST", {
          packageInstallId: targetInstallId,
        }),
      );
    } catch {
      surface({ state: "failed" });
    } finally {
      setBusy(null);
    }
  }

  async function trust(att: ProjectPackageAttachmentView): Promise<void> {
    setBusy(`trust:${att.id}`);
    try {
      const result = await requestPackageTrust(
        `/api/projects/${slug}/packages/${att.id}/trust`,
      );

      if (result.kind === "unconfirmed") {
        setNotice(apiErrorText(result.error, tErr));

        return;
      }
      setTrustingAttachment(null);
      setNotice(
        result.kind === "setup" ? (
          <TrustedSetupNotice href={result.href} />
        ) : (
          t("appliedInMaister")
        ),
      );
      refresh();
    } catch {
      surface({ state: "failed" });
    } finally {
      setBusy(null);
    }
  }

  function confirmTrust(): void {
    if (trustingAttachment) void trust(trustingAttachment);
  }

  return (
    <section className="mb-6 rounded-[16px] border border-line bg-paper p-6">
      {declarations.length > 0 ? (
        <DependencyDeclarations declarations={declarations} slug={slug} />
      ) : null}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h3 className="m-0 font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
          {t("attachmentsTitle")}
        </h3>
        {isAdmin && attachable.length > 0 ? (
          <div className="flex items-center gap-2">
            <SelectField
              aria-describedby="attach-package-compatibility"
              aria-label={t("attachPackage")}
              options={[
                { value: "", label: t("attachPick") },
                ...attachable.map((install) => ({
                  value: install.id,
                  disabled: !install.compatible,
                  label:
                    installLabel(install) +
                    (install.sourceLocalPackageId
                      ? ` · ${t("attachLocalCutBadge")}`
                      : ""),
                })),
              ]}
              testId="attach-package-select"
              value={selectedInstall}
              onChange={setSelectedInstall}
            />
            <Button
              disabled={
                busy === "attach" ||
                !selectedInstall ||
                !selected?.compatible ||
                nameCollision
              }
              size="sm"
              type="button"
              variant="primary"
              onClick={attach}
            >
              {t("attachPackage")}
            </Button>
            <span className="sr-only" id="attach-package-compatibility">
              {attachable
                .filter((install) => !install.compatible)
                .map(
                  (install) =>
                    `${installLabel(install)}: ${install.incompatibilityReason}`,
                )
                .join("; ")}
            </span>
          </div>
        ) : null}
      </div>

      {nameCollision && selected ? (
        <p
          className="mb-3 rounded-[8px] border border-amber/40 bg-amber/10 px-3 py-2 text-[12px] text-ink"
          role="alert"
        >
          {t("attachNameTakenExplainer", { name: selected.name })}{" "}
          {selected.sourceLocalPackageId ? (
            <Link
              className="font-semibold underline underline-offset-2"
              href={`/studio/edit/${selected.sourceLocalPackageId}`}
            >
              {t("attachNameTakenEditorLink")}
            </Link>
          ) : null}
        </p>
      ) : null}

      {notice && !trustingAttachment ? (
        <p
          ref={noticeRef}
          className="mb-3 rounded-[8px] border border-amber/40 bg-amber/10 px-3 py-2 text-[12px] text-ink"
          role="alert"
          tabIndex={-1}
        >
          {notice}
        </p>
      ) : null}

      {attachments.length === 0 ? (
        <p className="m-0 text-[12px] leading-[1.5] text-mute">
          {t("attachmentsEmpty")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-left">
            <thead className="border-b border-line bg-ivory">
              <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
                <th className="px-4 py-3">{t("attColPackage")}</th>
                <th className="px-4 py-3">{t("versionLabel")}</th>
                <th className="px-4 py-3">{t("attColTrust")}</th>
                <th className="px-4 py-3">{t("attColFlows")}</th>
                <th className="px-4 py-3 text-right">{t("attColActions")}</th>
              </tr>
            </thead>
            <tbody>
              {attachments.map((att) => {
                const upgradeTarget = att.upgradeTarget;

                return (
                  <tr key={att.id} className="border-b border-line/60">
                    <td className="px-4 py-3 font-mono text-[12.5px] text-ink">
                      <Link
                        className="underline-offset-2 hover:underline"
                        href={withPackageInstall(
                          studioPackagePath(att.packageName),
                          att.packageInstallId,
                        )}
                      >
                        {att.sourceLocalPackageName ?? att.packageName}
                      </Link>
                      {att.updateAvailable ? (
                        <span className="ml-2 rounded-full border border-amber-line bg-amber-soft px-2 py-0.5 text-[10px] font-semibold text-amber">
                          {t("updateAvailable")}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] text-ink">
                      {att.versionLabel}
                      {att.sourceLocalPackageName === null ? (
                        <span className="block text-[10.5px] text-mute">
                          {att.resolvedRevision.slice(0, 12)}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 text-[12.5px] text-ink">
                      {att.trustStatus}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11.5px] text-mute">
                      {att.flows.join(", ")}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-2">
                        {isAdmin ? (
                          <div className="inline-flex gap-2">
                            {canTrust && att.trustStatus === "untrusted" ? (
                              <Button
                                disabled={busy === `trust:${att.id}`}
                                size="sm"
                                type="button"
                                variant="secondary"
                                onClick={() => {
                                  setNotice(null);
                                  setTrustingAttachment(att);
                                }}
                              >
                                {t("trust")}
                              </Button>
                            ) : null}
                            {upgradeTarget ? (
                              <Button
                                disabled={
                                  busy === `switch:${att.id}` ||
                                  !upgradeTarget.compatible
                                }
                                size="sm"
                                title={
                                  upgradeTarget.incompatibilityReason ??
                                  undefined
                                }
                                type="button"
                                variant="secondary"
                                onClick={() =>
                                  switchVersion(att, upgradeTarget.installId)
                                }
                              >
                                {t("upgrade")} → {upgradeTarget.versionLabel}
                              </Button>
                            ) : null}
                            {att.downgradeTargets.length > 0 ? (
                              <SelectField
                                aria-label={t("downgrade")}
                                disabled={busy === `switch:${att.id}`}
                                options={[
                                  { value: "", label: t("downgradePick") },
                                  ...att.downgradeTargets.map((tgt) => ({
                                    value: tgt.installId,
                                    label: tgt.versionLabel,
                                    disabled: !tgt.compatible,
                                  })),
                                ]}
                                size="sm"
                                value=""
                                onChange={(nextValue) =>
                                  switchVersion(att, nextValue)
                                }
                              />
                            ) : null}
                            <Button
                              disabled={busy === `detach:${att.id}`}
                              size="sm"
                              type="button"
                              variant="danger-soft"
                              onClick={() => detach(att.id)}
                            >
                              {t("detach")}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {trustingAttachment ? (
        <ConfirmDialog
          body={t("trustConfirmBody", {
            count: trustingAttachment.affectedProjectCount ?? 0,
          })}
          busy={busy === `trust:${trustingAttachment.id}`}
          cancelLabel={t("trustCancel")}
          testId="package-trust-confirm"
          title={t("trustConfirmTitle")}
          titleId="package-trust-confirm-title"
          onClose={() => setTrustingAttachment(null)}
        >
          {notice ? <p role="alert">{notice}</p> : null}
          <div className="flex justify-end gap-2">
            <Button
              disabled={busy === `trust:${trustingAttachment.id}`}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setTrustingAttachment(null)}
            >
              {t("trustCancel")}
            </Button>
            <Button
              data-testid="package-trust-confirm-submit"
              disabled={busy === `trust:${trustingAttachment.id}`}
              size="sm"
              type="button"
              variant="primary"
              onClick={confirmTrust}
            >
              {t("trust")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
