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
import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { readApiError } from "@/lib/api-error";
import {
  EXACT_ONLY_TOKEN_SCOPES,
  LIBRARIAN_ONLY_TOKEN_SCOPES,
  PUBLIC_TOKEN_GRANTS,
  type LibrarianOnlyTokenScope,
  TOKEN_SCOPE_VALUES,
  type TokenScope,
} from "@/types/token-scopes";

// ADR-145 D10/D12: the four attempt-bound evaluator judge scopes are minted
// ONLY on a judge attempt's ephemeral agent token (EVALUATION_JUDGE_TOKEN_SCOPES
// in the server-only lib/agents/tokens.ts — mirrored here because that module
// cannot be imported from a client component). They are machine-only and are
// excluded from the user token picker, the same way AGENT_TOKEN_SCOPES is a
// fixed machine set outside the picker vocabulary.
const JUDGE_TOKEN_SCOPES = [
  "evaluations:context:read",
  "evaluations:evidence:read",
  "evaluations:objective:read",
  "evaluations:result:submit",
] as const satisfies readonly TokenScope[];

type JudgeTokenScope = (typeof JUDGE_TOKEN_SCOPES)[number];

type UserTokenScope = Exclude<
  TokenScope,
  | JudgeTokenScope
  | LibrarianOnlyTokenScope
  | "agent_memory:read"
  | "decisions:review"
  | "agent_memory:propose"
>;

// ADR-186: the librarian's personal surfaces admit only a librarian turn token,
// so a person granting them to a personal token would grant nothing.
const MACHINE_ONLY_TOKEN_SCOPES: readonly TokenScope[] = [
  ...JUDGE_TOKEN_SCOPES,
  ...LIBRARIAN_ONLY_TOKEN_SCOPES,
  "agent_memory:read",
  "decisions:review",
  "agent_memory:propose",
];

export const USER_TOKEN_SCOPE_VALUES: readonly UserTokenScope[] =
  TOKEN_SCOPE_VALUES.filter(
    (scope): scope is UserTokenScope =>
      !MACHINE_ONLY_TOKEN_SCOPES.includes(scope),
  );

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
  value,
  onChange,
}: {
  label: string;
  labels: TokenLabels;
  value: TokenKind;
  onChange: (v: TokenKind) => void;
}): ReactElement {
  return (
    <SelectField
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

// Exhaustive over the USER-facing scope vocabulary — no fallback, so adding a
// user scope without a label is a compile-time error, and a machine-only scope
// can never render as a raw id.
function scopeText(labels: TokenLabels, scope: UserTokenScope): string {
  switch (scope) {
    case "*":
      return labels.scopeAll;
    case "tasks:create":
      return labels.scopeTasksCreate;
    case "tasks:read":
      return labels.scopeTasksRead;
    case "tasks:update":
      return labels.scopeTasksUpdate;
    case "tasks:complete":
      return labels.scopeTasksComplete;
    case "runs:launch":
      return labels.scopeRunsLaunch;
    case "runs:read":
      return labels.scopeRunsRead;
    case "runs:changes:read":
      return labels.scopeRunsChangesRead;
    case "runs:artifacts:read":
      return labels.scopeRunsArtifactsRead;
    case "runs:media:read":
      return labels.scopeRunsMediaRead;
    case "readiness:read":
      return labels.scopeReadinessRead;
    case "gates:report":
      return labels.scopeGatesReport;
    case "hitl:read":
      return labels.scopeHitlRead;
    case "hitl:lookup:repo":
      return labels.scopeHitlLookupRepo;
    case "hitl:request":
      return labels.scopeHitlRequest;
    case "hitl:respond":
      return labels.scopeHitlRespond;
    case "hitl:inbox:read":
      return labels.scopeHitlInboxRead;
    case "decisions:read":
      return labels.scopeDecisionsRead;
    case "notifications:subscriptions":
      return labels.scopeNotificationsSubscriptions;
    case "hitl:respond:human":
      return labels.scopeHitlRespondHuman;
    case "hitl:attachments:upload":
      return labels.scopeHitlAttachmentsUpload;
    case "comments:read":
      return labels.scopeCommentsRead;
    case "comments:create":
      return labels.scopeCommentsCreate;
    case "tasks:triage":
      return labels.scopeTasksTriage;
    case "relations:read":
      return labels.scopeRelationsRead;
    case "relations:create":
      return labels.scopeRelationsCreate;
    case "relations:delete":
      return labels.scopeRelationsDelete;
    case "flows:read":
      return labels.scopeFlowsRead;
    case "runners:read":
      return labels.scopeRunnersRead;
    case "agents:trigger":
      return labels.scopeAgentsTrigger;
    case "runs:delegate":
      return labels.scopeRunsDelegate;
    case "runs:collect":
      return labels.scopeRunsCollect;
    case "runs:cancel":
      return labels.scopeRunsCancel;
    case "runs:promote":
      return labels.scopeRunsPromote;
    case "runs:sync":
      return labels.scopeRunsSync;
    case "runs:recover":
      return labels.scopeRunsRecover;
    case "waits:signal":
      return labels.scopeWaitsSignal;
    case "assignments:read":
      return labels.scopeAssignmentsRead;
    case "assignments:submit":
      return labels.scopeAssignmentsSubmit;
    case "assignments:update":
      return labels.scopeAssignmentsUpdate;
    case "assignments:accept":
      return labels.scopeAssignmentsAccept;
    case "assignments:answer":
      return labels.scopeAssignmentsAnswer;
    case "assignments:recover":
      return labels.scopeAssignmentsRecover;
    case "assignments:cancel":
      return labels.scopeAssignmentsCancel;
    case "specialists:read":
      return labels.scopeSpecialistsRead;
    case "targets:read":
      return labels.scopeTargetsRead;
    case "targets:logs":
      return labels.scopeTargetsLogs;
    case "targets:restart":
      return labels.scopeTargetsRestart;
    case "targets:recover":
      return labels.scopeTargetsRecover;
    case "agents:read":
      return labels.scopeAgentsRead;
    case "agents:configure":
      return labels.scopeAgentsConfigure;
    case "agents:launch":
      return labels.scopeAgentsLaunch;
    case "schedules:manage":
      return labels.scopeSchedulesManage;
    case "schedules:trigger":
      return labels.scopeSchedulesTrigger;
    case "notifications:events":
      return labels.scopeNotificationsEvents;
    case "scratch:read":
      return labels.scopeScratchRead;
    case "scratch:start":
      return labels.scopeScratchStart;
    case "scratch:message":
      return labels.scopeScratchMessage;
    case "scratch:control":
      return labels.scopeScratchControl;
    case "scratch:share":
      return labels.scopeScratchShare;
    case "spaces:read":
      return labels.scopeSpacesRead;
    case "spaces:manage":
      return labels.scopeSpacesManage;
    case "spaces:members":
      return labels.scopeSpacesMembers;
    case "spaces:projects":
      return labels.scopeSpacesProjects;
    case "spaces:relations":
      return labels.scopeSpacesRelations;
    case "spaces:discuss":
      return labels.scopeSpacesDiscuss;
    case "initiatives:read":
      return labels.scopeInitiativesRead;
    case "initiatives:propose":
      return labels.scopeInitiativesPropose;
    case "initiatives:confirm":
      return labels.scopeInitiativesConfirm;
    case "initiatives:evidence":
      return labels.scopeInitiativesEvidence;
    case "initiatives:review":
      return labels.scopeInitiativesReview;
    case "schedules:read":
      return labels.scopeSchedulesRead;
    case "spaces:release:observe":
      return labels.scopeSpacesReleaseObserve;
    case "knowledge:read":
      return labels.scopeKnowledgeRead;
    case "knowledge:propose":
      return labels.scopeKnowledgePropose;
    case "knowledge:review":
      return labels.scopeKnowledgeReview;
    case "knowledge:confirm":
      return labels.scopeKnowledgeConfirm;
    case "knowledge:manage":
      return labels.scopeKnowledgeManage;
    case "memory:read":
      return labels.scopeMemoryRead;
    case "memory:write":
      return labels.scopeMemoryWrite;
    case "agent_memory:write":
      return labels.scopeAgentMemoryWrite;
    case "projects:read":
      return labels.scopeProjectsRead;
    case "work:read":
      return labels.scopeWorkRead;
    case "activity:read":
      return labels.scopeActivityRead;
    case "runs:message":
      return labels.scopeRunsMessage;
  }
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

function toLocalInputValue(value: Date | null): string {
  if (!value) return "";

  const pad = (n: number): string => String(n).padStart(2, "0");

  return (
    `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}` +
    `T${pad(value.getHours())}:${pad(value.getMinutes())}`
  );
}

function ScopeField({
  labels,
  value,
  kind,
  onChange,
}: {
  labels: TokenLabels;
  value: TokenScope[];
  kind: TokenListItem["kind"];
  onChange: (v: TokenScope[]) => void;
}): ReactElement {
  const available: readonly string[] =
    PUBLIC_TOKEN_GRANTS[kind === "user" ? "U" : "S"];

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
        {labels.scopesLabel}
      </legend>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {USER_TOKEN_SCOPE_VALUES.filter(
          (scope) => scope === "*" || available.includes(scope),
        ).map((scope) => (
          <CheckboxField
            key={scope}
            className="flex min-h-9 items-center rounded-lg border border-line bg-paper px-3 py-2"
            isSelected={value.includes(scope)}
            onChange={() => onChange(toggleScope(value, scope))}
          >
            {scopeText(labels, scope)}
          </CheckboxField>
        ))}
      </div>
    </fieldset>
  );
}

function ErrorRow({ error }: { error: string | null }): ReactElement | null {
  if (!error) return null;

  return (
    <div
      aria-live="assertive"
      className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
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

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard denied — the secret is still selectable in the code block.
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        aria-live="assertive"
        className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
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
                {labels.cancel}
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={close}
                >
                  {labels.cancel}
                </Button>
                <Button
                  disabled={busy || name.trim() === "" || !scopes.length}
                  size="sm"
                  type="button"
                  variant="primary"
                  onClick={() => void submit()}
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
            <>
              <TextField
                label={labels.nameLabel}
                placeholder={labels.namePlaceholder}
                value={name}
                onChange={setName}
              />
              <KindField
                label={labels.kindLabel}
                labels={labels}
                value={kind}
                onChange={(next) => {
                  setKind(next);
                  const allowed: readonly string[] =
                    PUBLIC_TOKEN_GRANTS[next === "user" ? "U" : "S"];

                  setScopes((current) =>
                    current.filter((scope) => allowed.includes(scope)),
                  );
                }}
              />
              <ScopeField
                kind={kind}
                labels={labels}
                value={scopes}
                onChange={setScopes}
              />
              {!scopes.length ? (
                <p aria-live="polite" className="text-amber">
                  {labels.scopesRequired}
                </p>
              ) : null}
              <TextField
                label={labels.expiresLabel}
                type="datetime-local"
                value={expiresAt}
                onChange={setExpiresAt}
              />
              <ErrorRow error={error ? labels.errorGeneric : null} />
            </>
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
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const [name, setName] = useState(token.name);
  const [scopes, setScopes] = useState<TokenScope[]>(
    token.scopes as TokenScope[],
  );
  const [expiresAt, setExpiresAt] = useState(
    toLocalInputValue(token.expiresAt),
  );
  const { busy, error, setError, run } = useAction();

  function close(): void {
    setOpen(false);
    setError(null);
    setName(token.name);
    setScopes(token.scopes as TokenScope[]);
    setExpiresAt(toLocalInputValue(token.expiresAt));
  }

  async function submit(): Promise<void> {
    if (!name.trim() || !scopes.length || busy) return;
    const { ok } = await run(`/api/projects/${slug}/tokens/${token.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        name: name.trim(),
        ...(scopesChanged(scopes, token.scopes) ? { scopes } : {}),
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      }),
    });

    if (!ok) return;

    setOpen(false);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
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
        onClick={() => setOpen(true)}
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
                size="sm"
                type="button"
                variant="secondary"
                onClick={close}
              >
                {labels.cancel}
              </Button>
              <Button
                disabled={busy || name.trim() === "" || scopes.length === 0}
                size="sm"
                type="button"
                variant="primary"
                onClick={() => void submit()}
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
          <TextField
            label={labels.nameLabel}
            placeholder={labels.namePlaceholder}
            value={name}
            onChange={setName}
          />
          <ScopeField
            kind={token.kind}
            labels={labels}
            value={scopes}
            onChange={setScopes}
          />
          {scopes.length === 0 ? (
            <p
              aria-live="polite"
              className="m-0 font-mono text-[11px] text-amber"
            >
              {labels.scopesRequired}
            </p>
          ) : null}
          <TextField
            label={labels.expiresLabel}
            type="datetime-local"
            value={expiresAt}
            onChange={setExpiresAt}
          />
          <ErrorRow error={error} />
        </ModalSurface>
      ) : null}
    </>
  );
}

export function RevokeTokenButton({
  slug,
  tokenId,
  labels,
}: {
  slug: string;
  tokenId: string;
  labels: TokenLabels;
}): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const { busy, error, run } = useAction();

  async function revoke(): Promise<void> {
    const { ok } = await run(`/api/projects/${slug}/tokens/${tokenId}`, {
      method: "DELETE",
    });

    if (ok) setConfirming(false);
  }

  if (confirming) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="font-mono text-[10px] text-mute">
          {labels.revokeConfirm}
        </span>
        <Button
          disabled={busy}
          size="sm"
          type="button"
          variant="primary"
          onClick={() => void revoke()}
        >
          {labels.revoke}
        </Button>
        <Button
          disabled={busy}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => setConfirming(false)}
        >
          {labels.cancel}
        </Button>
        {error ? (
          <span
            className="font-mono text-[10px] font-bold uppercase text-danger"
            role="alert"
          >
            {labels.errorGeneric}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <Button
      aria-label={labels.revoke}
      size="sm"
      type="button"
      variant="secondary"
      onClick={() => setConfirming(true)}
    >
      {labels.revoke}
    </Button>
  );
}
