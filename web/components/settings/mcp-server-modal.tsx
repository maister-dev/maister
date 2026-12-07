"use client";

import type {
  McpAgent,
  McpServerDraft,
  McpTransport,
} from "@/lib/mcp/mcp-form";
import type { ReactElement } from "react";

import { TrashIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import { SelectField } from "@/components/ui/select-field";
import { ModalSurface } from "@/components/ui/modal";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import {
  MCP_AGENTS,
  MCP_TRANSPORTS,
  buildCreateBody,
  buildMcpServerFields,
  validateMcpServerDraft,
} from "@/lib/mcp/mcp-form";
import { secretShapedKey } from "@/lib/mcp/value-grammar";
import {
  KeyValueRows,
  duplicateKeyIds,
  recordFromRows,
  rowsFromRecord,
  type KeyValueRow,
} from "@/components/settings/key-value-rows";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";

export interface McpServerRow {
  id: string;
  description: string | null;
  transport: McpTransport;
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  headers: Record<string, string>;
  bearerTokenEnv: string | null;
  supportedAgents: McpAgent[];
  trustStatus: string;
  readinessStatus: string;
  readinessReasons?: string[];
  enabled: boolean;
  usedByCount?: number;
}

export interface McpServerModalProps {
  mode: "create" | "edit";
  server?: McpServerRow;
  onClose: () => void;
  onSaved: () => void;
}

type FormState = {
  id: string;
  description: string;
  transport: McpTransport;
  command: string;
  argsText: string;
  envRows: KeyValueRow[];
  url: string;
  headerRows: KeyValueRow[];
  bearerTokenEnv: string;
  supportedAgents: McpAgent[];
  enabled: boolean;
};

// Tokenize a free-text list (comma / whitespace / newline separated).
function tokens(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function seedForm(mode: "create" | "edit", server?: McpServerRow): FormState {
  if (mode === "edit" && server) {
    return {
      id: server.id,
      description: server.description ?? "",
      transport: server.transport,
      command: server.command ?? "",
      argsText: server.args.join(" "),
      envRows: rowsFromRecord(server.env),
      url: server.url ?? "",
      headerRows: rowsFromRecord(server.headers),
      bearerTokenEnv: server.bearerTokenEnv ?? "",
      supportedAgents: [...server.supportedAgents],
      enabled: server.enabled,
    };
  }

  return {
    id: "",
    description: "",
    transport: "stdio",
    command: "",
    argsText: "",
    envRows: [],
    url: "",
    headerRows: [],
    bearerTokenEnv: "",
    supportedAgents: [...MCP_AGENTS],
    enabled: true,
  };
}

function toDraft(form: FormState): McpServerDraft {
  return {
    id: form.id,
    description: form.description || null,
    transport: form.transport,
    command: form.command || null,
    args: tokens(form.argsText),
    env: recordFromRows(form.envRows),
    url: form.url || null,
    headers: recordFromRows(form.headerRows),
    bearerTokenEnv: form.bearerTokenEnv || null,
    supportedAgents: form.supportedAgents,
    enabled: form.enabled,
  };
}

export function McpServerModal({
  mode,
  server,
  onClose,
  onSaved,
}: McpServerModalProps): ReactElement {
  const t = useTranslations("settings");
  const tApi = useTranslations("apiErrors");
  const [form, setForm] = useState<FormState>(() => seedForm(mode, server));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const draft = toDraft(form);
  const validation = validateMcpServerDraft(draft);
  const isStdio = form.transport === "stdio";
  const errorsByField = new Map(
    validation.ok ? [] : validation.errors.map((e) => [e.field, e.message]),
  );
  const bearerError = errorsByField.get("bearerTokenEnv") ?? null;
  // A required `sse` ref on a codex runner refuses the launch outright, and an
  // additional one is withheld — surface that at CREATE time rather than at the
  // launch that fails (ADR-179).
  const sseOnCodex =
    form.transport === "sse" && form.supportedAgents.includes("codex");

  const duplicateEnvIds = duplicateKeyIds(form.envRows);
  const duplicateHeaderIds = duplicateKeyIds(form.headerRows);
  // A duplicate key is not visible to `validateMcpServerDraft` — the map has
  // already collapsed it — so submit is blocked here instead.
  const hasBlockingRow =
    (isStdio ? duplicateEnvIds.size : duplicateHeaderIds.size) > 0;

  function rowError(kind: "env" | "headers", row: KeyValueRow): string | null {
    if (row.key.trim() === "" && row.value === "") return null;

    // Every colliding row is flagged, so the author sees the pair rather than
    // losing one value to last-wins at serialization.
    const duplicates = kind === "env" ? duplicateEnvIds : duplicateHeaderIds;

    if (duplicates.has(row.id)) return t("duplicateKey");

    return (
      errorsByField.get(`${kind}.${row.key.trim()}`) ??
      (row.key.trim() === "" ? (errorsByField.get(`${kind}.`) ?? null) : null)
    );
  }

  // D9: the secret guard is a WARNING, never a refusal — the route accepts the
  // value. It fires only for a LITERAL, since a reference carries no secret.
  function rowWarning(
    kind: "env" | "headers",
    row: KeyValueRow,
  ): string | null {
    const key = row.key.trim();

    if (key === "" || row.value.startsWith("env:")) return null;

    return secretShapedKey(kind === "env" ? "env" : "header", key)
      ? t("secretShapedWarning")
      : null;
  }

  function patchForm(patch: Partial<FormState>): void {
    setForm((current) => ({ ...current, ...patch }));
  }

  function toggleAgent(agent: McpAgent): void {
    setForm((current) => {
      const nextSet = new Set(current.supportedAgents);

      if (nextSet.has(agent)) nextSet.delete(agent);
      else nextSet.add(agent);

      return {
        ...current,
        supportedAgents: MCP_AGENTS.filter((item) => nextSet.has(item)),
      };
    });
  }

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const creating = mode === "create";
      const endpoint = creating
        ? "/api/admin/mcp-servers"
        : `/api/admin/mcp-servers/${encodeURIComponent(server?.id ?? "")}`;
      const res = await fetch(endpoint, {
        method: creating ? "POST" : "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          creating ? buildCreateBody(draft) : buildMcpServerFields(draft),
        ),
      });

      if (!res.ok) {
        const failure = await readApiErrorBody(res);

        setError(
          failure?.code === "CONFLICT"
            ? t(creating ? "mcpIdInUse" : "mcpDisableReferenced")
            : apiErrorText(failure, tApi),
        );

        return;
      }
    } catch {
      setError(tApi("requestFailed"));

      return;
    } finally {
      setBusy(false);
    }

    onSaved();
    onClose();
  }

  async function remove(): Promise<void> {
    if (!server || busy) return;

    setBusy(true);
    setDeleteError(null);

    try {
      const res = await fetch(
        `/api/admin/mcp-servers/${encodeURIComponent(server.id)}`,
        {
          method: "DELETE",
        },
      );

      if (!res.ok) {
        const failure = await readApiErrorBody(res);

        setDeleteError(
          failure?.code === "CONFLICT"
            ? t("mcpDeleteReferenced")
            : apiErrorText(failure, tApi),
        );

        return;
      }
    } catch {
      setDeleteError(tApi("requestFailed"));

      return;
    } finally {
      setBusy(false);
    }

    onSaved();
    onClose();
  }

  const editor = (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <div>
            {mode === "edit" ? (
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="danger-soft"
                onClick={() => {
                  setDeleteError(null);
                  setConfirmingDelete(true);
                }}
              >
                <TrashIcon aria-hidden="true" className="size-4" />
                {t("deleteMcp")}
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button disabled={busy} size="sm" type="button" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              disabled={busy || !validation.ok || hasBlockingRow}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void submit()}
            >
              {busy ? t("saving") : t("save")}
            </Button>
          </div>
        </div>
      }
      size="lg"
      title={mode === "create" ? t("createMcpTitle") : t("editMcpTitle")}
      titleId="mcp-server-modal-title"
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          {mode !== "create" ? (
            <span className={FIELD_LABEL_CLASS}>{t("fieldMcpId")}</span>
          ) : null}
          {mode === "create" ? (
            <TextField
              autoComplete="off"
              disabled={busy}
              label={t("fieldMcpId")}
              size="sm"
              spellCheck={false}
              type="text"
              value={form.id}
              onChange={(nextValue) => patchForm({ id: nextValue })}
            />
          ) : (
            <code className="font-mono text-[12px] text-ink">{form.id}</code>
          )}
        </div>

        <TextField
          autoComplete="off"
          disabled={busy}
          label={t("fieldDescription")}
          size="sm"
          spellCheck={false}
          type="text"
          value={form.description}
          onChange={(nextValue) => patchForm({ description: nextValue })}
        />

        <div className="flex flex-col gap-1.5">
          <SelectField
            disabled={busy}
            label={t("fieldTransport")}
            options={[
              ...MCP_TRANSPORTS.map((transport) => ({
                value: String(transport),
                label:
                  transport === "sse" ? t("transportSseLegacy") : transport,
              })),
            ]}
            size="sm"
            value={form.transport}
            onChange={(nextValue) =>
              patchForm({ transport: nextValue as McpTransport })
            }
          />
          {sseOnCodex ? (
            <span className="font-mono text-[10px] text-amber" role="note">
              {t("sseCodexNotice")}
            </span>
          ) : null}
        </div>

        {isStdio ? (
          <>
            <TextField
              autoComplete="off"
              disabled={busy}
              label={t("fieldCommand")}
              size="sm"
              spellCheck={false}
              type="text"
              value={form.command}
              onChange={(nextValue) => patchForm({ command: nextValue })}
            />
            <TextField
              autoComplete="off"
              disabled={busy}
              label={t("fieldArgs")}
              size="sm"
              spellCheck={false}
              type="text"
              value={form.argsText}
              onChange={(nextValue) => patchForm({ argsText: nextValue })}
            />
            <KeyValueRows
              disabled={busy}
              errorFor={(row) => rowError("env", row)}
              labels={{
                title: t("fieldEnv"),
                hint: t("valueGrammarHint"),
                key: t("fieldEnvKey"),
                value: t("fieldEnvValue"),
                add: t("addEnv"),
                remove: t("removeEnv"),
              }}
              rows={form.envRows}
              testId="mcp-env-rows"
              warningFor={(row) => rowWarning("env", row)}
              onChange={(envRows) => patchForm({ envRows })}
            />
          </>
        ) : (
          <>
            <TextField
              autoComplete="off"
              disabled={busy}
              label={t("fieldUrl")}
              size="sm"
              spellCheck={false}
              type="text"
              value={form.url}
              onChange={(nextValue) => patchForm({ url: nextValue })}
            />
            <TextField
              autoComplete="off"
              description={t("bearerTokenEnvHint")}
              disabled={busy}
              errorMessage={bearerError ?? undefined}
              label={t("fieldBearerTokenEnv")}
              placeholder="env:MCP_TOKEN"
              size="sm"
              spellCheck={false}
              value={form.bearerTokenEnv}
              onChange={(bearerTokenEnv) => patchForm({ bearerTokenEnv })}
            />
            <KeyValueRows
              disabled={busy}
              errorFor={(row) => rowError("headers", row)}
              labels={{
                title: t("fieldHeaders"),
                hint: t("valueGrammarHint"),
                key: t("fieldHeaderName"),
                value: t("fieldHeaderValue"),
                add: t("addHeader"),
                remove: t("removeHeader"),
              }}
              rows={form.headerRows}
              testId="mcp-header-rows"
              warningFor={(row) => rowWarning("headers", row)}
              onChange={(headerRows) => patchForm({ headerRows })}
            />
          </>
        )}

        <fieldset className="flex flex-col gap-1.5 border-0 p-0">
          <legend className={`mb-1.5 p-0 ${FIELD_LABEL_CLASS}`}>
            {t("fieldSupportedAgents")}
          </legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {MCP_AGENTS.map((agent) => (
              <CheckboxField
                key={agent}
                disabled={busy}
                isSelected={form.supportedAgents.includes(agent)}
                onChange={() => toggleAgent(agent)}
              >
                {agent}
              </CheckboxField>
            ))}
          </div>
        </fieldset>

        <CheckboxField
          disabled={busy}
          isSelected={form.enabled}
          onChange={(nextValue) => patchForm({ enabled: nextValue })}
        >
          {t("fieldEnabled")}
        </CheckboxField>

        {!validation.ok && validation.errors.length > 0 ? (
          <ul className="m-0 list-none p-0 font-mono text-[10.5px] text-danger">
            {validation.errors.map((err) => (
              <li key={`${err.field}:${err.message}`}>{err.message}</li>
            ))}
          </ul>
        ) : null}

        {error ? (
          <div
            aria-live="assertive"
            className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber-2"
            role="alert"
          >
            {error}
          </div>
        ) : null}
      </div>
    </ModalSurface>
  );

  return (
    <>
      {editor}
      {confirmingDelete ? (
        <ConfirmDeleteDialog
          body={t("deleteMcpConfirm", { id: server?.id ?? "" })}
          busy={busy}
          cancelLabel={t("cancel")}
          confirmLabel={t("deleteMcp")}
          error={deleteError}
          testId="mcp-delete-confirm"
          title={t("deleteMcpTitle")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </>
  );
}
