"use client";

import type { ReactElement } from "react";
import type {
  SpaceDetail,
  SpaceMemberSummary,
  SpaceProjectSummary,
  SpaceRole,
} from "@/lib/spaces/types";
import type { SpaceClientProjectOption } from "@/lib/spaces/ui-helpers";

import {
  ArchiveBoxArrowDownIcon,
  ArrowPathIcon,
  CheckIcon,
  FolderMinusIcon,
  FolderPlusIcon,
  TrashIcon,
  UserPlusIcon,
} from "@heroicons/react/24/outline";
import { Button, Input } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { SPACE_ROLES } from "@/lib/spaces/types";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

type PendingConfirm =
  | { kind: "withdraw"; project: SpaceProjectSummary }
  | { kind: "removeMember"; member: SpaceMemberSummary }
  | { kind: "retire" };

export interface SpaceManagePanelProps {
  space: SpaceDetail;
  memberRole: SpaceRole;
  enrollableProjects: readonly SpaceClientProjectOption[];
  onSpaceUpdated: (next: SpaceDetail) => void;
}

export function SpaceManagePanel({
  space,
  memberRole,
  enrollableProjects,
  onSpaceUpdated,
}: SpaceManagePanelProps): ReactElement {
  const t = useTranslations("spaces");
  const feedback = useFeedback();
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const [nameDraft, setNameDraft] = useState(space.name);
  const [descDraft, setDescDraft] = useState(space.description);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [roleLabelDraft, setRoleLabelDraft] = useState("");
  const [memberEmail, setMemberEmail] = useState("");
  const [selectedRole, setSelectedRole] = useState<SpaceRole>("contributor");

  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [stalePrompt, setStalePrompt] = useState(false);
  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null);

  const activeProjects = space.projects.filter((p) => p.status === "active");
  const activeProjectIds = new Set(activeProjects.map((p) => p.projectId));
  const availableToEnroll = enrollableProjects.filter(
    (p) => !activeProjectIds.has(p.id),
  );
  const canRestore =
    space.status === "retired" && memberRole === "owner" && !space.ownerFrozen;

  async function refreshSpaceFromServer(keepDrafts: boolean): Promise<void> {
    const res = await fetch(`/api/spaces/${space.id}`, {
      method: "GET",
      cache: "no-store",
    });

    if (!res.ok) {
      const parsed = await readSpaceApiErrorKey(res);

      setErrorKey(parsed.key);

      return;
    }

    const latest = (await res.json()) as SpaceDetail;

    onSpaceUpdated(latest);
    if (!keepDrafts) {
      setNameDraft(latest.name);
      setDescDraft(latest.description);
    }
    setStalePrompt(false);
    startTransition(() => router.refresh());
  }

  function handleErrorResult(parsed: { key: string }): void {
    setErrorKey(parsed.key);
    if (parsed.key === "errors.stale_revision") {
      setStalePrompt(true);
    }
  }

  async function handleRename(): Promise<void> {
    if (!space.canEdit || nameDraft.trim().length === 0) return;

    setBusy(true);
    setErrorKey(null);
    setStalePrompt(false);

    try {
      const res = await fetch(`/api/spaces/${space.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "if-match": String(space.revision),
        },
        body: JSON.stringify({
          action: "rename",
          name: nameDraft.trim(),
          description: descDraft,
        }),
      });

      if (!res.ok) {
        handleErrorResult(await readSpaceApiErrorKey(res));

        return;
      }

      const updated = (await res.json()) as SpaceDetail;

      onSpaceUpdated(updated);
      setNameDraft(updated.name);
      setDescDraft(updated.description);
      feedback.success({
        message: t("toastUpdated"),
        mutationId: `space-rename-${updated.id}-${updated.revision}`,
      });
      startTransition(() => router.refresh());
    } catch {
      setErrorKey("errors.generic");
    } finally {
      setBusy(false);
    }
  }

  async function handleEnrollProject(): Promise<void> {
    if (!space.canEdit || !selectedProjectId) return;

    setBusy(true);
    setErrorKey(null);
    setStalePrompt(false);

    try {
      const trimmedLabel = roleLabelDraft.trim();
      const res = await fetch(
        `/api/spaces/${space.id}/projects/${selectedProjectId}`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "if-match": String(space.revision),
          },
          body: JSON.stringify(
            trimmedLabel.length > 0 ? { roleLabel: trimmedLabel } : {},
          ),
        },
      );

      if (!res.ok) {
        handleErrorResult(await readSpaceApiErrorKey(res));

        return;
      }

      const updated = (await res.json()) as SpaceDetail;

      onSpaceUpdated(updated);
      setSelectedProjectId("");
      setRoleLabelDraft("");
      feedback.success({
        message: t("toastProjectEnrolled"),
        mutationId: `space-enroll-${updated.id}-${updated.revision}`,
      });
      startTransition(() => router.refresh());
    } catch {
      setErrorKey("errors.generic");
    } finally {
      setBusy(false);
    }
  }

  async function handleWithdrawProject(
    project: SpaceProjectSummary,
  ): Promise<void> {
    if (!space.canEdit) return;

    setBusy(true);
    setErrorKey(null);
    setStalePrompt(false);

    try {
      const res = await fetch(
        `/api/spaces/${space.id}/projects/${project.projectId}`,
        {
          method: "DELETE",
          headers: { "if-match": String(space.revision) },
        },
      );

      if (!res.ok) {
        handleErrorResult(await readSpaceApiErrorKey(res));
        setConfirmState(null);

        return;
      }

      const updated = (await res.json()) as SpaceDetail;

      onSpaceUpdated(updated);
      setConfirmState(null);
      feedback.success({
        message: t("toastProjectWithdrawn"),
        mutationId: `space-withdraw-${updated.id}-${updated.revision}`,
      });
      startTransition(() => router.refresh());
    } catch {
      setErrorKey("errors.generic");
      setConfirmState(null);
    } finally {
      setBusy(false);
    }
  }

  async function handleSetMember(
    userId: string,
    role: SpaceRole,
  ): Promise<void> {
    if (!space.canManageMembers || !userId) return;

    setBusy(true);
    setErrorKey(null);
    setStalePrompt(false);

    try {
      const res = await fetch(`/api/spaces/${space.id}/members/${userId}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "if-match": String(space.revision),
        },
        body: JSON.stringify({ role }),
      });

      if (!res.ok) {
        handleErrorResult(await readSpaceApiErrorKey(res));

        return;
      }

      await refreshSpaceFromServer(true);
      feedback.success({
        message: t("toastMemberUpdated"),
        mutationId: `space-member-set-${space.id}-${userId}-${crypto.randomUUID()}`,
      });
    } catch {
      setErrorKey("errors.generic");
    } finally {
      setBusy(false);
    }
  }

  async function inviteMember(): Promise<void> {
    if (!space.canManageMembers || !memberEmail.trim()) return;

    setBusy(true);
    setErrorKey(null);
    setStalePrompt(false);
    try {
      const res = await fetch(`/api/spaces/${space.id}/members`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "if-match": String(space.revision),
        },
        body: JSON.stringify({ email: memberEmail.trim(), role: selectedRole }),
      });

      if (!res.ok) {
        handleErrorResult(await readSpaceApiErrorKey(res));

        return;
      }
      setMemberEmail("");
      await refreshSpaceFromServer(true);
      feedback.success({
        message: t("toastMemberUpdated"),
        mutationId: `space-member-invite-${space.id}-${crypto.randomUUID()}`,
      });
    } catch {
      setErrorKey("errors.generic");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveMember(member: SpaceMemberSummary): Promise<void> {
    if (!space.canManageMembers) return;

    setBusy(true);
    setErrorKey(null);
    setStalePrompt(false);

    try {
      const res = await fetch(
        `/api/spaces/${space.id}/members/${member.userId}`,
        {
          method: "DELETE",
          headers: { "if-match": String(space.revision) },
        },
      );

      if (!res.ok) {
        handleErrorResult(await readSpaceApiErrorKey(res));
        setConfirmState(null);

        return;
      }

      setConfirmState(null);
      await refreshSpaceFromServer(true);
      feedback.success({
        message: t("toastMemberRemoved"),
        mutationId: `space-member-rm-${space.id}-${member.userId}-${crypto.randomUUID()}`,
      });
    } catch {
      setErrorKey("errors.generic");
      setConfirmState(null);
    } finally {
      setBusy(false);
    }
  }

  async function handleLifecycle(action: "retire" | "restore"): Promise<void> {
    setBusy(true);
    setErrorKey(null);
    setStalePrompt(false);

    try {
      const res = await fetch(`/api/spaces/${space.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "if-match": String(space.revision),
        },
        body: JSON.stringify({ action }),
      });

      if (!res.ok) {
        handleErrorResult(await readSpaceApiErrorKey(res));
        setConfirmState(null);

        return;
      }

      const updated = (await res.json()) as SpaceDetail;

      onSpaceUpdated(updated);
      setConfirmState(null);
      feedback.success({
        message: t(action === "retire" ? "toastRetired" : "toastRestored"),
        mutationId: `space-${action}-${updated.id}-${updated.revision}`,
      });
      startTransition(() => router.refresh());
    } catch {
      setErrorKey("errors.generic");
      setConfirmState(null);
    } finally {
      setBusy(false);
    }
  }

  async function confirmPendingAction(): Promise<void> {
    if (!confirmState) return;
    if (confirmState.kind === "withdraw") {
      await handleWithdrawProject(confirmState.project);
    } else if (confirmState.kind === "removeMember") {
      await handleRemoveMember(confirmState.member);
    } else {
      await handleLifecycle("retire");
    }
  }

  const confirmDialogProps = (() => {
    if (!confirmState) return null;
    if (confirmState.kind === "withdraw") {
      return {
        title: t("withdrawConfirmTitle", { name: confirmState.project.name }),
        body: t("withdrawConfirmBody"),
        confirmLabel: t("withdrawProject"),
      };
    }
    if (confirmState.kind === "removeMember") {
      return {
        title: t("removeMemberConfirmTitle", {
          name: confirmState.member.displayName,
        }),
        body: t("removeMemberConfirmBody"),
        confirmLabel: t("removeMember"),
      };
    }

    return {
      title: t("retireConfirmTitle", { name: space.name }),
      body: t("retireConfirmBody"),
      confirmLabel: t("retireSpace"),
    };
  })();

  return (
    <section
      aria-label={t("manageSpace")}
      className="grid gap-5 rounded-xl border border-line bg-paper p-4"
      data-testid="space-manage-panel"
    >
      {stalePrompt ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-line bg-amber-soft px-3 py-2 text-xs text-amber"
          role="alert"
        >
          <span>{t("staleRevisionBanner")}</span>
          <Button
            isDisabled={busy || pending}
            size="sm"
            type="button"
            variant="outline"
            onPress={() => void refreshSpaceFromServer(true)}
          >
            <ArrowPathIcon aria-hidden="true" className="size-3.5" />
            {t("refreshLatest")}
          </Button>
        </div>
      ) : null}

      {errorKey && !stalePrompt ? (
        <div
          className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
          role="alert"
        >
          {t(errorKey)}
        </div>
      ) : null}

      <div className="grid max-w-[680px] gap-3">
        <h2 className="m-0 text-sm font-semibold text-ink">
          {t("renameTitle")}
        </h2>
        <label className="flex flex-col gap-1">
          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
            {t("nameLabel")}
          </span>
          <Input
            className="rounded-lg border border-line bg-paper px-3 py-1.5 text-sm text-ink outline-none focus:border-amber"
            disabled={!space.canEdit || busy}
            type="text"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
            {t("descriptionLabel")}
          </span>
          <textarea
            className="min-h-[70px] resize-y rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink outline-none focus:border-amber disabled:opacity-60"
            disabled={!space.canEdit || busy}
            value={descDraft}
            onChange={(e) => setDescDraft(e.target.value)}
          />
        </label>
        {space.canEdit ? (
          <div>
            <Button
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3 py-1.5 font-mono text-[11px] font-semibold text-white hover:bg-amber-2"
              isDisabled={busy || pending || nameDraft.trim().length === 0}
              size="sm"
              type="button"
              onPress={() => void handleRename()}
            >
              <CheckIcon aria-hidden="true" className="size-3.5" />
              {busy ? t("saving") : t("renameSave")}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="grid gap-3 border-t border-line pt-4">
        <h2 className="m-0 text-sm font-semibold text-ink">
          {t("projectsTitle")}
        </h2>
        {activeProjects.length === 0 ? (
          <p className="m-0 text-xs text-mute">{t("emptyProjectsInSpace")}</p>
        ) : (
          <ul className="m-0 grid gap-2 p-0">
            {activeProjects.map((project) => (
              <li
                key={project.projectId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-soft px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="font-semibold text-ink">{project.name}</span>
                  <span className="font-mono text-[10px] text-mute">
                    {project.slug}
                  </span>
                  {project.roleLabel ? (
                    <span className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] text-ink-2">
                      {project.roleLabel}
                    </span>
                  ) : null}
                </div>
                {space.canEdit ? (
                  <Button
                    className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-[11px] text-rose-600 hover:bg-rose-500/10"
                    isDisabled={busy || pending}
                    size="sm"
                    type="button"
                    variant="ghost"
                    onPress={() =>
                      setConfirmState({ kind: "withdraw", project })
                    }
                  >
                    <FolderMinusIcon aria-hidden="true" className="size-3.5" />
                    {t("withdrawProject")}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {space.canEdit && availableToEnroll.length > 0 ? (
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-[200px] flex-1 flex-col gap-1">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                {t("enrollProject")}
              </span>
              <select
                className="rounded-lg border border-line bg-paper px-3 py-1.5 text-xs text-ink outline-none focus:border-amber"
                disabled={busy}
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
              >
                <option value="">{t("selectProjectPlaceholder")}</option>
                {availableToEnroll.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex w-44 flex-col gap-1">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                {t("projectRoleLabel")}
              </span>
              <Input
                className="rounded-lg border border-line bg-paper px-3 py-1.5 text-xs text-ink outline-none focus:border-amber"
                disabled={busy}
                placeholder={t("projectRolePlaceholder")}
                type="text"
                value={roleLabelDraft}
                onChange={(e) => setRoleLabelDraft(e.target.value)}
              />
            </label>
            <Button
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-ivory px-3 py-1.5 text-xs font-semibold text-ink hover:bg-paper"
              isDisabled={busy || pending || !selectedProjectId}
              size="sm"
              type="button"
              variant="outline"
              onPress={() => void handleEnrollProject()}
            >
              <FolderPlusIcon aria-hidden="true" className="size-3.5" />
              {t("enrollButton")}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="grid gap-3 border-t border-line pt-4">
        <h2 className="m-0 text-sm font-semibold text-ink">
          {t("membersTitle")}
        </h2>
        <ul className="m-0 grid gap-2 p-0">
          {space.members.map((member) => (
            <li
              key={member.userId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-soft px-3 py-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-semibold text-ink">
                  {member.displayName}
                </span>
                {!member.active ? (
                  <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-0.5 font-mono text-[10px] text-amber">
                    {t("inactiveAccount")}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                {space.canManageMembers ? (
                  <select
                    aria-label={t("updateRoleLabel", {
                      name: member.displayName,
                    })}
                    className="rounded-md border border-line bg-paper px-2 py-1 text-xs text-ink outline-none focus:border-amber"
                    disabled={busy || pending}
                    value={member.role}
                    onChange={(e) =>
                      void handleSetMember(
                        member.userId,
                        e.target.value as SpaceRole,
                      )
                    }
                  >
                    {SPACE_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {t(`roles.${role}`)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="font-mono text-[11px] text-mute">
                    {t(`roles.${member.role}`)}
                  </span>
                )}
                {space.canManageMembers ? (
                  <Button
                    isIconOnly
                    aria-label={`${t("removeMember")} · ${member.displayName}`}
                    className="text-rose-600 hover:bg-rose-500/10"
                    isDisabled={busy || pending}
                    size="sm"
                    type="button"
                    variant="ghost"
                    onPress={() =>
                      setConfirmState({ kind: "removeMember", member })
                    }
                  >
                    <TrashIcon aria-hidden="true" className="size-4" />
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>

        {space.canManageMembers ? (
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-[200px] flex-1 flex-col gap-1">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                {t("addMember")}
              </span>
              <Input
                autoComplete="off"
                disabled={busy}
                placeholder={t("memberEmail")}
                type="email"
                value={memberEmail}
                onChange={(event) => setMemberEmail(event.target.value)}
              />
            </label>
            <label className="flex w-40 flex-col gap-1">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                {t("memberRoleLabel")}
              </span>
              <select
                className="rounded-lg border border-line bg-paper px-3 py-1.5 text-xs text-ink outline-none focus:border-amber"
                disabled={busy}
                value={selectedRole}
                onChange={(e) => setSelectedRole(e.target.value as SpaceRole)}
              >
                {SPACE_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {t(`roles.${role}`)}
                  </option>
                ))}
              </select>
            </label>
            <Button
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-ivory px-3 py-1.5 text-xs font-semibold text-ink hover:bg-paper"
              isDisabled={busy || pending || !memberEmail.trim()}
              size="sm"
              type="button"
              variant="outline"
              onPress={() => void inviteMember()}
            >
              <UserPlusIcon aria-hidden="true" className="size-3.5" />
              {t("addMemberButton")}
            </Button>
          </div>
        ) : null}
      </div>

      {space.canEdit || canRestore ? (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
          {space.canEdit ? (
            <Button
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 px-3 py-1.5 text-xs font-semibold text-rose-600 hover:bg-rose-500/10"
              isDisabled={busy || pending}
              size="sm"
              type="button"
              variant="outline"
              onPress={() => setConfirmState({ kind: "retire" })}
            >
              <ArchiveBoxArrowDownIcon aria-hidden="true" className="size-4" />
              {t("retireSpace")}
            </Button>
          ) : null}
          {canRestore ? (
            <Button
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-2"
              isDisabled={busy || pending}
              size="sm"
              type="button"
              onPress={() => void handleLifecycle("restore")}
            >
              <ArrowPathIcon aria-hidden="true" className="size-4" />
              {t("restoreSpace")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {confirmState && confirmDialogProps ? (
        <ConfirmDialog
          body={confirmDialogProps.body}
          busy={busy}
          cancelLabel={t("cancel")}
          testId={`space-confirm-${confirmState.kind}`}
          title={confirmDialogProps.title}
          titleId={`space-confirm-title-${confirmState.kind}`}
          onClose={() => setConfirmState(null)}
        >
          <div className="flex items-center justify-end gap-2">
            <Button
              isDisabled={busy}
              size="sm"
              type="button"
              variant="outline"
              onPress={() => setConfirmState(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              className="rounded-lg border border-rose-500/40 bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
              isDisabled={busy}
              size="sm"
              type="button"
              onPress={() => void confirmPendingAction()}
            >
              {confirmDialogProps.confirmLabel}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
