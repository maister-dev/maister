"use client";

import type {
  McpAgent,
  McpServerDraft,
  McpTransport,
} from "@/lib/mcp/mcp-form";
import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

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

async function sendJson(
  url: string,
  method: "POST" | "PATCH",
  body: unknown,
): Promise<{ ok: boolean; code?: string; message?: string }> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as {
      code?: string;
      message?: string;
    } | null;

    return {
      ok: false,
      code: payload?.code,
      message:
        payload?.message ?? payload?.code ?? `Request failed: ${res.status}`,
    };
  }

  return { ok: true };
}

export function McpServerModal({
  mode,
  server,
  onClose,
  onSaved,
}: McpServerModalProps): ReactElement {
  const t = useTranslations("settings");
  const [form, setForm] = useState<FormState>(() => seedForm(mode, server));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteBlocked, setDeleteBlocked] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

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
      const has = current.supportedAgents.includes(agent);

      return {
        ...current,
        supportedAgents: has
          ? current.supportedAgents.filter((a) => a !== agent)
          : [...current.supportedAgents, agent],
      };
    });
  }

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const result =
        mode === "create"
          ? await sendJson(
              "/api/admin/mcp-servers",
              "POST",
              buildCreateBody(draft),
            )
          : await sendJson(
              `/api/admin/mcp-servers/${server?.id ?? ""}`,
              "PATCH",
              buildMcpServerFields(draft),
            );

      if (!result.ok) {
        setError(`${t("saveFailed")}: ${result.message ?? ""}`);

        return;
      }

      onSaved();
      onClose();
    } catch (err) {
      setError(
        `${t("saveFailed")}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!confirmingDelete) {
      setConfirmingDelete(true);

      return;
    }

    setBusy(true);
    setError(null);
    setDeleteBlocked(false);

    try {
      const res = await fetch(`/api/admin/mcp-servers/${server?.id ?? ""}`, {
        method: "DELETE",
      });

      if (res.status === 204) {
        onSaved();
        onClose();

        return;
      }

      const payload = (await res.json().catch(() => null)) as {
        code?: string;
        message?: string;
      } | null;

      if (payload?.code === "CONFLICT") {
        setDeleteBlocked(true);
        setError(payload.message ?? "");
      } else {
        setError(payload?.message ?? `Request failed: ${res.status}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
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
          <span className={FIELD_LABEL_CLASS}>{t("fieldSupportedAgents")}</span>
          <div className="flex gap-4">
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
            className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
            role="alert"
          >
            {deleteBlocked ? (
              <div className="mb-1.5 flex flex-col gap-1">
                <span>{t("deleteBlockedTitle")}</span>
                <span className="font-normal">{t("deleteBlockedIntro")}</span>
              </div>
            ) : null}
            {error}
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-4">
        <div>
          {mode === "edit" ? (
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={() => void remove()}
            >
              {confirmingDelete ? t("deleteMcpConfirm") : t("deleteMcp")}
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onClose}
          >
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
    </ModalSurface>
  );
}
