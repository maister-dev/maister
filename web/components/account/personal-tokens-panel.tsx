"use client";

import type { TokenScope } from "@/types/token-scopes";
import type { ReactElement } from "react";

import {
  CheckIcon,
  NoSymbolIcon,
  PencilSquareIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { PUBLIC_TOKEN_GRANTS, TOKEN_SCOPE_ALL } from "@/types/token-scopes";
import {
  toggleScopeForEdit,
  scopesChanged,
} from "@/components/board/token-actions";
import { isManagedTokenRow } from "@/lib/tokens/managed-row";
import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import {
  scopeLabelKey,
  toLocalInputValue,
} from "@/components/tokens/scope-labels";
import {
  ScopePicker,
  type ScopePickerLabels,
} from "@/components/tokens/scope-picker";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { LocalTime } from "@/components/ui/local-time";
import { ModalSurface } from "@/components/ui/modal";
import { StatusChip } from "@/components/ui/status-chip";
import { TextField } from "@/components/ui/text-field";
import { readApiError } from "@/lib/api-error";

type PersonalTokenDto = {
  id: string;
  name: string;
  kind: "user";
  ownerUserId: string;
  scopes: string[];
  humanHitl: boolean;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
};

export type PersonalTokensPanelProps = {
  tokens: PersonalTokenDto[];
};

const SCOPE_OPTIONS: readonly TokenScope[] = [
  TOKEN_SCOPE_ALL,
  ...PUBLIC_TOKEN_GRANTS.P,
];

const initialScopes: TokenScope[] = ["hitl:inbox:read", "hitl:read"];

function tokenStatus(
  token: PersonalTokenDto,
): "active" | "revoked" | "expired" {
  if (token.revokedAt !== null) return "revoked";
  if (
    token.expiresAt !== null &&
    new Date(token.expiresAt).getTime() < Date.now()
  ) {
    return "expired";
  }

  return "active";
}

function statusChipTone(
  status: "active" | "revoked" | "expired",
): "good" | "danger" | "muted" {
  if (status === "active") return "good";
  if (status === "revoked") return "danger";

  return "muted";
}

function scopeLabel(
  t: ReturnType<typeof useTranslations<"account.personalTokens">>,
  scope: string,
): string {
  const key = scopeLabelKey(scope);

  if (typeof t.has === "function" && !t.has(key)) return scope;

  return t(key);
}

function scopesText(
  t: ReturnType<typeof useTranslations<"account.personalTokens">>,
  scopes: readonly string[],
): string {
  return scopes.map((scope) => scopeLabel(t, scope)).join(", ");
}

export function PersonalTokensPanel({
  tokens,
}: PersonalTokensPanelProps): ReactElement {
  const t = useTranslations("account.personalTokens");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const [, startTransition] = useTransition();

  const scopePickerLabels: ScopePickerLabels = {
    legend: t("create.scopes"),
    searchPlaceholder: t("scopePicker.searchPlaceholder"),
    noMatches: t("scopePicker.noMatches"),
    exactOnlyBadge: t("scopePicker.exactOnly"),
    highPrivilegeBadge: t("scopePicker.highPrivilege"),
    groups: {
      broad: t("scopeGroups.broad"),
      tasks: t("scopeGroups.tasks"),
      runs: t("scopeGroups.runs"),
      decisions: t("scopeGroups.decisions"),
      agents: t("scopeGroups.agents"),
      scratch: t("scopeGroups.scratch"),
      spaces: t("scopeGroups.spaces"),
      knowledge: t("scopeGroups.knowledge"),
    },
    scopeLabel: (scope) => scopeLabel(t, scope),
  };
  const [items, setItems] = useState(tokens);
  const [lastTokens, setLastTokens] = useState(tokens);
  const [name, setName] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [scopes, setScopes] = useState<TokenScope[]>(initialScopes);
  const [humanHitl, setHumanHitl] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<PersonalTokenDto | null>(null);
  const [editing, setEditing] = useState<PersonalTokenDto | null>(null);
  const [editName, setEditName] = useState("");
  const [editScopes, setEditScopes] = useState<TokenScope[]>([]);
  const [editHumanHitl, setEditHumanHitl] = useState(false);
  const [editExpiresAt, setEditExpiresAt] = useState("");
  const [savedId, setSavedId] = useState<string | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  if (lastTokens !== tokens) {
    setLastTokens(tokens);
    setItems(tokens);
  }

  useEffect(
    () => () => {
      if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  async function createToken(): Promise<void> {
    if (busy || !scopes.length) return;
    setBusy(true);
    setError(null);
    setSecret(null);

    try {
      const res = await fetch("/api/account/tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || undefined,
          scopes,
          humanHitl,
          expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        }),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      const { token, ...created } = (await res.json()) as PersonalTokenDto & {
        token: string;
      };

      setItems((current) => [created, ...current]);
      setSecret(token);
      setName("");
      setExpiresAt("");
      setScopes(initialScopes);
      setHumanHitl(false);
      startTransition(() => router.refresh());
    } catch {
      setError(t("errors.generic"));
    } finally {
      setBusy(false);
    }
  }

  function closeCreate(): void {
    if (busy) return;
    setCreateOpen(false);
    setSecret(null);
    setCopied(false);
    setName("");
    setExpiresAt("");
    setScopes(initialScopes);
    setHumanHitl(false);
    setError(null);
  }

  function openEdit(token: PersonalTokenDto): void {
    setEditing(token);
    setEditName(token.name);
    // The stored exact human scope rides its own checkbox on this surface, so
    // it is never a member of the picker's selection.
    setEditScopes(
      token.scopes.filter(
        (scope) => scope !== "hitl:respond:human",
      ) as TokenScope[],
    );
    setEditHumanHitl(token.humanHitl);
    setEditExpiresAt(toLocalInputValue(token.expiresAt));
    setError(null);
  }

  function closeEdit(): void {
    if (busy) return;
    setEditing(null);
    setError(null);
  }

  async function saveEdit(): Promise<void> {
    if (!editing || busy || !editScopes.length || !editName.trim()) return;

    setBusy(true);
    setError(null);

    try {
      const initialExpiresAt = toLocalInputValue(editing.expiresAt);
      const res = await fetch(`/api/account/tokens/${editing.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: editName.trim(),
          ...(scopesChanged(
            editScopes,
            editing.scopes.filter((s) => s !== "hitl:respond:human"),
          )
            ? { scopes: editScopes }
            : {}),
          ...(editHumanHitl !== editing.humanHitl
            ? { humanHitl: editHumanHitl }
            : {}),
          ...(editExpiresAt !== initialExpiresAt
            ? {
                expiresAt: editExpiresAt
                  ? new Date(editExpiresAt).toISOString()
                  : null,
              }
            : {}),
        }),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      const updated = (await res.json()) as PersonalTokenDto;

      setItems((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
      setEditing(null);
      setSavedId(updated.id);
      if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => {
        savedTimerRef.current = null;
        setSavedId(null);
      }, 2000);
      startTransition(() => router.refresh());
    } catch {
      setError(t("errors.generic"));
    } finally {
      setBusy(false);
    }
  }

  async function revokeToken(tokenId: string): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const res = await fetch(`/api/account/tokens/${tokenId}`, {
        method: "DELETE",
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setRevoking(null);
      const revokedAt = new Date().toISOString();

      setItems((current) =>
        current.map((item) =>
          item.id === tokenId ? { ...item, revokedAt } : item,
        ),
      );
      startTransition(() => router.refresh());
    } catch {
      setError(t("errors.generic"));
    } finally {
      setBusy(false);
    }
  }

  async function copySecret(): Promise<void> {
    if (secret === null) return;

    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      setError(t("errors.copy"));
    }
  }

  const editScopeOptions: readonly TokenScope[] = [
    ...SCOPE_OPTIONS,
    ...editScopes.filter((scope) => !SCOPE_OPTIONS.includes(scope)),
  ];

  return (
    <section className="rounded-[14px] border border-line bg-paper p-6 shadow-[var(--shadow-sm)]">
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex flex-col gap-1">
          <h2 className="m-0 text-[17px] font-semibold tracking-[-0.015em] text-ink">
            {t("title")}
          </h2>
          <p className="m-0 text-[12.5px] leading-[1.5] text-mute">
            {t("sub")}
          </p>
        </div>
        <Button
          className="w-max"
          type="button"
          variant="primary"
          onClick={() => setCreateOpen(true)}
        >
          <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          {t("actions.new")}
        </Button>
      </div>

      <div className="overflow-x-auto rounded-[10px] border border-line">
        <table className="min-w-[920px] w-full border-collapse text-left text-[12px]">
          <thead className="bg-ivory text-[10px] uppercase tracking-[0.08em] text-mute">
            <tr>
              <th className="px-3 py-2 font-semibold">{t("columns.name")}</th>
              <th className="px-3 py-2 font-semibold">{t("columns.scopes")}</th>
              <th className="px-3 py-2 font-semibold">{t("columns.human")}</th>
              <th className="px-3 py-2 font-semibold">{t("columns.prefix")}</th>
              <th className="px-3 py-2 font-semibold">{t("columns.status")}</th>
              <th className="px-3 py-2 font-semibold">
                {t("columns.created")}
              </th>
              <th className="px-3 py-2 font-semibold">
                {t("columns.lastUsed")}
              </th>
              <th className="px-3 py-2 font-semibold">
                {t("columns.expires")}
              </th>
              <th className="px-3 py-2 font-semibold">
                {t("columns.actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td className="px-3 py-8 text-center text-mute" colSpan={9}>
                  {t("empty")}
                </td>
              </tr>
            ) : (
              items.map((item) => {
                const emptyDate = t("emptyDate");
                const status = tokenStatus(item);
                const revoked = status === "revoked";

                return (
                  <tr key={item.id} className="border-t border-line">
                    <td className="px-3 py-3 font-medium text-ink">
                      {item.name}
                    </td>
                    <td className="max-w-[220px] px-3 py-3 text-mute">
                      {scopesText(t, item.scopes)}
                    </td>
                    <td className="px-3 py-3 text-mute">
                      {item.humanHitl
                        ? t("human.enabled")
                        : t("human.disabled")}
                    </td>
                    <td className="px-3 py-3 font-mono text-mute">
                      {item.prefix}
                    </td>
                    <td className="px-3 py-3 text-mute">
                      <StatusChip tone={statusChipTone(status)}>
                        {t(`status.${status}`)}
                      </StatusChip>
                    </td>
                    <td className="px-3 py-3 text-mute">
                      <LocalTime iso={item.createdAt} />
                    </td>
                    <td className="px-3 py-3 text-mute">
                      {item.lastUsedAt ? (
                        <LocalTime iso={item.lastUsedAt} />
                      ) : (
                        emptyDate
                      )}
                    </td>
                    <td className="px-3 py-3 text-mute">
                      {item.expiresAt ? (
                        <LocalTime iso={item.expiresAt} />
                      ) : (
                        emptyDate
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <span className="inline-flex items-center gap-1.5">
                        {savedId === item.id ? (
                          <span
                            aria-label={t("actions.saved")}
                            className="grid h-8 w-8 place-items-center text-good"
                            role="status"
                            title={t("actions.saved")}
                          >
                            <CheckIcon aria-hidden="true" className="h-4 w-4" />
                          </span>
                        ) : !revoked && isManagedTokenRow(item) ? (
                          <Button
                            isIconOnly
                            aria-label={t("actions.edit")}
                            disabled={busy}
                            size="sm"
                            title={t("actions.edit")}
                            type="button"
                            variant="secondary"
                            onClick={() => openEdit(item)}
                          >
                            <PencilSquareIcon
                              aria-hidden="true"
                              className="h-4 w-4"
                            />
                          </Button>
                        ) : null}
                        <Button
                          disabled={busy || revoked}
                          size="sm"
                          type="button"
                          variant="danger-soft"
                          onClick={() => {
                            setError(null);
                            setRevoking(item);
                          }}
                        >
                          <NoSymbolIcon aria-hidden className="h-3.5 w-3.5" />
                          {t("actions.revoke")}
                        </Button>
                      </span>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {!createOpen && editing === null && revoking === null && error ? (
        <p className="mt-3 text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}

      <ModalSurface
        busy={busy}
        closeLabel={t("actions.close")}
        isOpen={createOpen}
        size="md"
        title={t("create.title")}
        onClose={closeCreate}
      >
        <form
          aria-busy={busy}
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void createToken();
          }}
        >
          {secret ? (
            <div className="flex flex-col gap-2 rounded-lg border border-[color-mix(in_oklab,var(--attention)_38%,var(--line))] bg-attention-soft p-3">
              <p
                className="m-0 text-[12px] font-semibold text-attention"
                role="alert"
              >
                {t("secret.warning")}
              </p>
              <code className="break-all rounded-md bg-ivory px-2 py-1.5 font-mono text-[12px] text-ink">
                {secret}
              </code>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => void copySecret()}
                >
                  {copied ? t("actions.copied") : t("actions.copy")}
                </Button>
                <Button
                  className="w-max"
                  type="button"
                  variant="primary"
                  onClick={closeCreate}
                >
                  {t("actions.done")}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <TextField
                // eslint-disable-next-line jsx-a11y-x/no-autofocus -- User-opened dialogs send focus to their first field.
                autoFocus
                disabled={busy}
                label={t("create.name")}
                maxLength={120}
                placeholder={t("create.namePlaceholder")}
                type="text"
                value={name}
                onChange={setName}
              />
              <TextField
                disabled={busy}
                label={t("create.expires")}
                type="datetime-local"
                value={expiresAt}
                onChange={setExpiresAt}
              />
              <ScopePicker
                disabled={busy}
                labels={scopePickerLabels}
                options={SCOPE_OPTIONS}
                selected={scopes}
                onToggle={(scope) =>
                  setScopes((current) => toggleScopeForEdit(current, scope))
                }
              />
              <CheckboxField
                className="flex items-center gap-2 rounded-lg border border-[color-mix(in_oklab,var(--attention)_38%,var(--line))] bg-attention-soft px-3 py-2 text-[12px] text-ink-2"
                disabled={busy}
                isSelected={humanHitl}
                onChange={setHumanHitl}
              >
                {t("create.humanHitl")}
              </CheckboxField>
              {scopes.length === 0 ? (
                <p
                  aria-live="polite"
                  className="m-0 text-[12px] text-attention"
                >
                  {t("edit.scopesRequired")}
                </p>
              ) : null}
              <Button
                disabled={busy || !scopes.length}
                type="submit"
                variant="primary"
              >
                {busy ? t("actions.saving") : t("actions.create")}
              </Button>
            </>
          )}
          {error ? (
            <p className="m-0 text-[12px] text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      </ModalSurface>

      <ModalSurface
        busy={busy}
        closeLabel={t("actions.close")}
        isOpen={editing !== null}
        size="md"
        title={t("edit.title")}
        onClose={closeEdit}
      >
        <form
          aria-busy={busy}
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void saveEdit();
          }}
        >
          <TextField
            // eslint-disable-next-line jsx-a11y-x/no-autofocus -- User-opened dialogs send focus to their first field.
            autoFocus
            disabled={busy}
            label={t("create.name")}
            maxLength={120}
            placeholder={t("create.namePlaceholder")}
            type="text"
            value={editName}
            onChange={setEditName}
          />
          <TextField
            disabled={busy}
            label={t("create.expires")}
            type="datetime-local"
            value={editExpiresAt}
            onChange={setEditExpiresAt}
          />
          <ScopePicker
            disabled={busy}
            labels={scopePickerLabels}
            options={editScopeOptions}
            selected={editScopes}
            onToggle={(scope) =>
              setEditScopes((current) => toggleScopeForEdit(current, scope))
            }
          />
          {editScopes.length === 0 ? (
            <p aria-live="polite" className="m-0 text-[12px] text-attention">
              {t("edit.scopesRequired")}
            </p>
          ) : null}
          <CheckboxField
            className="flex items-center gap-2 rounded-lg border border-[color-mix(in_oklab,var(--attention)_38%,var(--line))] bg-attention-soft px-3 py-2 text-[12px] text-ink-2"
            disabled={busy}
            isSelected={editHumanHitl}
            onChange={setEditHumanHitl}
          >
            {t("create.humanHitl")}
          </CheckboxField>
          <Button
            disabled={busy || editName.trim() === "" || editScopes.length === 0}
            type="submit"
            variant="primary"
          >
            {busy ? t("actions.saving") : t("actions.save")}
          </Button>
          {error ? (
            <p className="m-0 text-[12px] text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      </ModalSurface>
      {revoking ? (
        <ConfirmDeleteDialog
          body={t("revoke.body", { name: revoking.name })}
          busy={busy}
          cancelLabel={t("revoke.cancel")}
          confirmLabel={t("actions.revoke")}
          error={error}
          testId="personal-token-revoke-confirm"
          title={t("revoke.title")}
          onClose={() => {
            setError(null);
            setRevoking(null);
          }}
          onConfirm={() => void revokeToken(revoking.id)}
        />
      ) : null}
    </section>
  );
}
