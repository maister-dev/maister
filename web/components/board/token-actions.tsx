"use client";

import type { TokenLabels } from "@/components/board/panels/integrations-panel";
import type { TokenListItem } from "@/lib/tokens/list";
import type { ReactElement } from "react";

import {
  CheckIcon,
  PencilSquareIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import {
  formatTokenScopeLabel,
  toLocalInputValue,
  USER_TOKEN_SCOPE_VALUES,
} from "@/components/tokens/scope-labels";
import {
  ScopePicker,
  type ScopeGroupId,
} from "@/components/tokens/scope-picker";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { readApiError } from "@/lib/api-error";
import {
  EXACT_ONLY_TOKEN_SCOPES,
  PUBLIC_TOKEN_GRANTS,
  type TokenScope,
} from "@/types/token-scopes";

export { USER_TOKEN_SCOPE_VALUES };

type TokenKind = "project" | "user";

function useAction(): {
  busy: boolean;
  error: string | null;
  setError: (v: string | null) => void;
  run: (
    path: string,
    init: RequestInit,
  ) => Promise<{ ok: boolean; data: unknown }>;
} {
  const router = useRouter();
  const tApiErrors = useTranslations("apiErrors");
  const [, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(
    path: string,
    init: RequestInit,
  ): Promise<{ ok: boolean; data: unknown }> {
    setBusy(true);
    setError(null);

    try {
      const res = await fetch(path, {
        headers: { "content-type": "application/json" },
        ...init,
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return { ok: false, data: null };
      }

      if (res.status === 204) {
        startTransition(() => router.refresh());

        return { ok: true, data: null };
      }

      const data = (await res.json().catch(() => null)) as unknown;

      return { ok: true, data };
    } catch {
      setError(tApiErrors("requestFailed"));

      return { ok: false, data: null };
    } finally {
      setBusy(false);
    }
  }

  return { busy, error, setError, run };
}

function KindField({
  label,
  labels,
  disabled,
  value,
  onChange,
}: {
  label: string;
  labels: TokenLabels;
  disabled?: boolean;
  value: TokenKind;
  onChange: (v: TokenKind) => void;
}): ReactElement {
  return (
    <SelectField
      disabled={disabled}
      label={label}
      options={[
        { value: "project", label: labels.kindProject },
        { value: "user", label: labels.kindUser },
      ]}
      value={value}
      onChange={(kind) => {
        if (kind === "project" || kind === "user") onChange(kind);
      }}
    />
  );
}

// `*` and the exact-only scopes are INDEPENDENT axes — the server keeps
// `["*", "hitl:respond:human"]` deliberately, because the wildcard does not
// imply the human grant. Folding them into one list made the picker unable to
// express that pair: ticking the human scope dropped `*`, ticking `*` dropped
// the human scope, and unticking the human scope from the valid pair emptied
// the selection. Split the selection, toggle within the right axis, recombine.
function splitScopeAxes(scopes: TokenScope[]): {
  broad: TokenScope[];
  exact: TokenScope[];
} {
  return {
    broad: scopes.filter((s) => !EXACT_ONLY_TOKEN_SCOPES.has(s)),
    exact: scopes.filter((s) => EXACT_ONLY_TOKEN_SCOPES.has(s)),
  };
}

export function toggleScope(
  scopes: TokenScope[],
  scope: TokenScope,
): TokenScope[] {
  const { broad, exact } = splitScopeAxes(scopes);
  let nextBroad = broad;
  let nextExact = exact;

  if (EXACT_ONLY_TOKEN_SCOPES.has(scope)) {
    nextExact = exact.includes(scope)
      ? exact.filter((s) => s !== scope)
      : [...exact, scope];
  } else if (scope === "*") {
    nextBroad = broad.includes("*") ? [] : ["*"];
  } else {
    const withoutAll = broad.filter((s) => s !== "*");

    nextBroad = withoutAll.includes(scope)
      ? withoutAll.filter((s) => s !== scope)
      : [...withoutAll, scope];
  }

  return [...nextBroad, ...nextExact];
}

export const toggleScopeForEdit = toggleScope;

export function scopesChanged(
  current: readonly string[],
  stored: readonly string[],
): boolean {
  return (
    current.length !== stored.length ||
    current.some((scope) => !stored.includes(scope))
  );
}

function ScopeField({
  labels,
  value,
  kind,
  disabled,
  includeSelected = false,
  onChange,
}: {
  labels: TokenLabels;
  value: TokenScope[];
  kind: TokenListItem["kind"];
  disabled?: boolean;
  includeSelected?: boolean;
  onChange: (v: TokenScope[]) => void;
}): ReactElement {
  const available: readonly string[] =
    PUBLIC_TOKEN_GRANTS[kind === "user" ? "U" : "S"];
  const baseOptions: TokenScope[] = USER_TOKEN_SCOPE_VALUES.filter(
    (scope) => scope === "*" || available.includes(scope),
  );
  const options: TokenScope[] = includeSelected
    ? [
        ...baseOptions,
        ...value.filter((scope) => !baseOptions.includes(scope)),
      ]
    : baseOptions;
  const groups: Readonly<Record<ScopeGroupId, string>> =
    typeof labels.scopeGroups === "object" && labels.scopeGroups !== null
      ? labels.scopeGroups
      : {
          broad: labels.scopesLabel,
          tasks: labels.scopesLabel,
          runs: labels.scopesLabel,
          decisions: labels.scopesLabel,
          agents: labels.scopesLabel,
          scratch: labels.scopesLabel,
          spaces: labels.scopesLabel,
          knowledge: labels.scopesLabel,
        };

  return (
    <ScopePicker
      disabled={disabled}
      labels={{
        legend: labels.scopesLabel,
        searchPlaceholder: labels.scopeSearchPlaceholder ?? labels.scopesLabel,
        noMatches: labels.scopeNoMatches ?? labels.empty,
        exactOnlyBadge: labels.scopeExactOnly ?? labels.scopesLabel,
        highPrivilegeBadge: labels.scopeHighPrivilege ?? labels.scopesLabel,
        groups,
        scopeLabel: (scope) => formatTokenScopeLabel(labels, scope),
      }}
      options={options}
      selected={value}
      onToggle={(scope) => onChange(toggleScope(value, scope))}
    />
  );
}

function ErrorRow({ error }: { error: string | null }): ReactElement | null {
  if (!error) return null;

  return (
    <div
      aria-live="assertive"
      className="rounded-lg border border-[color-mix(in_oklab,var(--danger)_35%,var(--line))] bg-danger-soft px-3 py-2 font-mono text-[11px] font-semibold text-danger"
      role="alert"
    >
      {error}
    </div>
  );
}

export interface TokenSecretRevealProps {
  secret: string;
  labels: TokenLabels;
}

export function TokenSecretReveal({
  secret,
  labels,
}: TokenSecretRevealProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  async function copy(): Promise<void> {
    setCopyError(false);
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      setCopyError(true);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        aria-live="assertive"
        className="rounded-lg border border-[color-mix(in_oklab,var(--attention)_38%,var(--line))] bg-attention-soft px-3 py-2 font-mono text-[11px] font-semibold text-attention"
        role="alert"
      >
        {labels.secretWarning}
      </div>
      <code className="block break-all rounded-lg border border-line bg-ivory px-3 py-2.5 font-mono text-[12px] text-ink">
        {secret}
      </code>
      <Button
        className="self-start"
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => void copy()}
      >
        {copied ? labels.copied : labels.copy}
      </Button>
      {copyError ? (
        <p className="m-0 font-mono text-[11px] text-danger" role="alert">
          {labels.copyError ?? labels.errorGeneric}
        </p>
      ) : null}
    </div>
  );
}

export function CreateTokenModal({
  slug,
  labels,
}: {
  slug: string;
  labels: TokenLabels;
}): ReactElement {
  const router = useRouter();
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<TokenKind>("project");
  const [scopes, setScopes] = useState<TokenScope[]>(["tasks:read"]);
  const [expiresAt, setExpiresAt] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const { busy, error, setError, run } = useAction();

  function reset(): void {
    setName("");
    setKind("project");
    setScopes(["tasks:read"]);
    setExpiresAt("");
    setSecret(null);
    setError(null);
  }

  function close(): void {
    if (busy) return;
    const hadSecret = secret !== null;

    setOpen(false);
    reset();

    if (hadSecret) router.refresh();
  }

  async function submit(): Promise<void> {
    if (!name.trim() || !scopes.length || busy) return;
    const { ok, data } = await run(`/api/projects/${slug}/tokens`, {
      method: "POST",
      body: JSON.stringify({
        name: name.trim(),
        kind,
        scopes,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined,
      }),
    });

    if (ok) {
      const token = (data as { token?: string } | null)?.token ?? null;

      setSecret(token);
    }
  }

  return (
    <>
      <Button
        size="sm"
        type="button"
        variant="primary"
        onClick={() => setOpen(true)}
      >
        <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        {labels.create}
      </Button>
      {open ? (
        <ModalSurface
          bodyClassName="space-y-4"
          busy={busy}
          closeLabel={labels.cancel}
          footer={
            secret !== null ? (
              <Button size="sm" type="button" variant="primary" onClick={close}>
                {labels.done ?? labels.cancel}
              </Button>
            ) : (
              <>
                <Button
                  disabled={busy}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={close}
                >
                  {labels.cancel}
                </Button>
                <Button
                  disabled={busy || name.trim() === "" || !scopes.length}
                  form={formId}
                  size="sm"
                  type="submit"
                  variant="primary"
                >
                  {labels.confirm}
                </Button>
              </>
            )
          }
          isOpen={open}
          size="md"
          title={secret !== null ? labels.secretTitle : labels.createTitle}
          onClose={close}
        >
          {secret !== null ? (
            <TokenSecretReveal labels={labels} secret={secret} />
          ) : (
            <form
              aria-busy={busy}
              className="space-y-4"
              id={formId}
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <TextField
                // eslint-disable-next-line jsx-a11y-x/no-autofocus -- User-opened dialogs send focus to their first field.
                autoFocus
                disabled={busy}
                label={labels.nameLabel}
                placeholder={labels.namePlaceholder}
                value={name}
                onChange={setName}
              />
              <KindField
                disabled={busy}
                label={labels.kindLabel}
                labels={labels}
                value={kind}
                onChange={(next) => {
                  setKind(next);
                  const allowed: readonly string[] =
                    PUBLIC_TOKEN_GRANTS[next === "user" ? "U" : "S"];

                  setScopes((current) =>
                    current.filter(
                      (scope) => scope === "*" || allowed.includes(scope),
                    ),
                  );
                }}
              />
              <ScopeField
                disabled={busy}
                kind={kind}
                labels={labels}
                value={scopes}
                onChange={setScopes}
              />
              {!scopes.length ? (
                <p
                  aria-live="polite"
                  className="m-0 font-mono text-[11px] text-attention"
                >
                  {labels.scopesRequired}
                </p>
              ) : null}
              <TextField
                disabled={busy}
                label={labels.expiresLabel}
                type="datetime-local"
                value={expiresAt}
                onChange={setExpiresAt}
              />
              <ErrorRow error={error} />
            </form>
          )}
        </ModalSurface>
      ) : null}
    </>
  );
}

export function EditTokenModal({
  slug,
  token,
  labels,
}: {
  slug: string;
  token: TokenListItem;
  labels: TokenLabels;
}): ReactElement {
  const router = useRouter();
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const [name, setName] = useState(token.name);
  const [scopes, setScopes] = useState<TokenScope[]>(
    token.scopes as TokenScope[],
  );
  const [expiresAt, setExpiresAt] = useState(
    toLocalInputValue(token.expiresAt),
  );
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { busy, error, setError, run } = useAction();

  useEffect(
    () => () => {
      if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
    },
    [],
  );

  function openModal(): void {
    setError(null);
    setName(token.name);
    setScopes(token.scopes as TokenScope[]);
    setExpiresAt(toLocalInputValue(token.expiresAt));
    setOpen(true);
  }

  function close(): void {
    if (busy) return;
    setOpen(false);
    setError(null);
    setName(token.name);
    setScopes(token.scopes as TokenScope[]);
    setExpiresAt(toLocalInputValue(token.expiresAt));
  }

  async function submit(): Promise<void> {
    if (!name.trim() || !scopes.length || busy) return;
    const initialExpiresAt = toLocalInputValue(token.expiresAt);
    const { ok } = await run(`/api/projects/${slug}/tokens/${token.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        name: name.trim(),
        ...(scopesChanged(scopes, token.scopes) ? { scopes } : {}),
        ...(expiresAt !== initialExpiresAt
          ? { expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null }
          : {}),
      }),
    });

    if (!ok) return;

    setOpen(false);
    setSaved(true);
    if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      setSaved(false);
    }, 2000);
    router.refresh();
  }

  if (saved) {
    return (
      <span
        aria-label={labels.editSaved}
        className="inline-grid h-8 w-8 place-items-center text-good"
        role="status"
        title={labels.editSaved}
      >
        <CheckIcon aria-hidden="true" className="h-4 w-4" />
      </span>
    );
  }

  return (
    <>
      <Button
        isIconOnly
        aria-label={labels.edit}
        size="sm"
        title={labels.edit}
        type="button"
        variant="secondary"
        onClick={openModal}
      >
        <PencilSquareIcon aria-hidden="true" className="h-4 w-4" />
      </Button>
      {open ? (
        <ModalSurface
          bodyClassName="space-y-4"
          busy={busy}
          closeLabel={labels.cancel}
          footer={
            <>
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={close}
              >
                {labels.cancel}
              </Button>
              <Button
                disabled={busy || name.trim() === "" || scopes.length === 0}
                form={formId}
                size="sm"
                type="submit"
                variant="primary"
              >
                {labels.save}
              </Button>
            </>
          }
          isOpen={open}
          size="md"
          title={labels.editTitle}
          onClose={close}
        >
          <form
            aria-busy={busy}
            className="space-y-4"
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <TextField
              // eslint-disable-next-line jsx-a11y-x/no-autofocus -- User-opened dialogs send focus to their first field.
              autoFocus
              disabled={busy}
              label={labels.nameLabel}
              placeholder={labels.namePlaceholder}
              value={name}
              onChange={setName}
            />
            <ScopeField
              includeSelected
              disabled={busy}
              kind={token.kind}
              labels={labels}
              value={scopes}
              onChange={setScopes}
            />
            {scopes.length === 0 ? (
              <p
                aria-live="polite"
                className="m-0 font-mono text-[11px] text-attention"
              >
                {labels.scopesRequired}
              </p>
            ) : null}
            <TextField
              disabled={busy}
              label={labels.expiresLabel}
              type="datetime-local"
              value={expiresAt}
              onChange={setExpiresAt}
            />
            <ErrorRow error={error} />
          </form>
        </ModalSurface>
      ) : null}
    </>
  );
}

export function RevokeTokenButton({
  slug,
  tokenId,
  tokenName,
  labels,
}: {
  slug: string;
  tokenId: string;
  tokenName?: string;
  labels: TokenLabels;
}): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const { busy, error, setError, run } = useAction();

  async function revoke(): Promise<void> {
    const { ok } = await run(`/api/projects/${slug}/tokens/${tokenId}`, {
      method: "DELETE",
    });

    if (ok) setConfirming(false);
  }

  const body =
    tokenName && labels.revokeBody
      ? labels.revokeBody.replace("{name}", tokenName)
      : labels.revokeConfirm;

  return (
    <>
      <Button
        aria-label={labels.revoke}
        size="sm"
        type="button"
        variant="danger-soft"
        onClick={() => {
          setError(null);
          setConfirming(true);
        }}
      >
        {labels.revoke}
      </Button>
      {confirming ? (
        <ConfirmDeleteDialog
          body={body}
          busy={busy}
          cancelLabel={labels.cancel}
          confirmLabel={labels.revoke}
          error={error}
          testId="project-token-revoke-confirm"
          title={labels.revokeTitle ?? labels.revokeConfirm}
          onClose={() => {
            setError(null);
            setConfirming(false);
          }}
          onConfirm={() => void revoke()}
        />
      ) : null}
    </>
  );
}
