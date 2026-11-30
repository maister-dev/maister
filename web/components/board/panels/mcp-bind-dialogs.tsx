"use client";

import type { McpBindingView } from "@/components/board/panels/mcp-panel";
import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { readApiError } from "@/lib/api-error";
import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { NATIVE_RADIO_CLASS } from "@/components/ui/primitives";
import { secretShapedKey } from "@/lib/mcp/value-grammar";

// ADR-129 (W-D, T6.2): the write dialogs over the bindings/overlay routes.
// MatchDialog binds a requirement ref to a candidate server (platform/project/
// package); OverlayDialog edits a binding's per-project config overlay (NAMES
// only — env:NAME references, never a raw secret value). Both mirror the sibling
// `ProjectMcpModal` inline-fixed modal frame (this board tab is not a
// hover-transformed surface, so no portal is needed — matching the sibling that
// already works here).

export type MatchCandidate = {
  targetKind: "platform" | "project" | "package";
  targetId: string;
  transport: string;
  trust?: string;
};

const JSON_HEADERS = { "content-type": "application/json" };

const fieldLabel =
  "font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute";

function ErrorBanner({ message }: { message: string }): ReactElement {
  return (
    <div
      aria-live="assertive"
      className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
      role="alert"
    >
      {message}
    </div>
  );
}

export function MatchDialog({
  slug,
  refId,
  candidates,
  recommendedTargetId,
  onClose,
  onDone,
}: {
  slug: string;
  refId: string;
  candidates: MatchCandidate[];
  recommendedTargetId?: string;
  onClose: () => void;
  onDone: () => void;
}): ReactElement {
  const t = useTranslations("mcpPanel");
  const tApi = useTranslations("apiErrors");
  const initial =
    candidates.find((c) => c.targetId === recommendedTargetId) ?? candidates[0];
  const [picked, setPicked] = useState<string>(
    initial ? `${initial.targetKind}:${initial.targetId}` : "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function bind(): Promise<void> {
    const chosen = candidates.find(
      (c) => `${c.targetKind}:${c.targetId}` === picked,
    );

    if (!chosen || busy) return;
    setBusy(true);
    setError(null);

    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(slug)}/mcp/bindings`,
        {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            refId,
            targetKind: chosen.targetKind,
            targetId: chosen.targetId,
          }),
        },
      );

      if (!res.ok) {
        setError(await readApiError(res, tApi));

        return;
      }
    } catch {
      setError(tApi("requestFailed"));

      return;
    } finally {
      setBusy(false);
    }

    onDone();
    onClose();
  }

  const trustWarn = (trust?: string): boolean =>
    trust !== undefined && trust !== "trusted" && trust !== "trusted_by_policy";

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-4"
      busy={busy}
      closeLabel={t("close")}
      footer={
        <>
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
            data-testid="mcp-match-confirm"
            disabled={busy || picked === ""}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void bind()}
          >
            {busy ? t("saving") : t("bind")}
          </Button>
        </>
      }
      size="lg"
      title={t("matchTitle", { ref: refId })}
      titleId="mcp-match-title"
      onClose={onClose}
    >
      <p className="m-0 font-mono text-[11px] leading-relaxed text-mute">
        {t("matchIntro")}
      </p>
      {candidates.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line bg-ivory px-3 py-4 font-mono text-[11px] text-mute">
          {t("matchNoCandidates")}
        </p>
      ) : (
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          {candidates.map((candidate) => {
            const value = `${candidate.targetKind}:${candidate.targetId}`;

            return (
              <label
                key={value}
                className="flex items-center gap-3 rounded-lg border border-line bg-paper px-3 py-2 text-[12px] text-ink"
                data-testid={`mcp-match-candidate-${candidate.targetKind}`}
              >
                <input
                  checked={picked === value}
                  className={NATIVE_RADIO_CLASS}
                  name="mcp-match-candidate"
                  type="radio"
                  value={value}
                  onChange={() => setPicked(value)}
                />
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold">
                    {candidate.targetKind === "platform"
                      ? t("sourcePlatform")
                      : candidate.targetKind === "project"
                        ? t("sourceProject")
                        : t("sourcePackage")}
                  </span>
                  <span className="font-mono text-[11px] text-mute">
                    {candidate.transport}
                  </span>
                  {trustWarn(candidate.trust) ? (
                    <span className="rounded-full border border-amber/50 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-2">
                      {t("matchUntrustedWarn")}
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
      {error ? <ErrorBanner message={error} /> : null}
    </ModalSurface>
  );
}

type RemapRow = { slot: string; value: string };

function toRows(map?: Record<string, string>): RemapRow[] {
  return Object.entries(map ?? {}).map(([slot, value]) => ({ slot, value }));
}

function fromRows(rows: RemapRow[]): Record<string, string> | undefined {
  const entries = rows
    .map((row) => [row.slot.trim(), row.value.trim()] as const)
    .filter(([slot, value]) => slot.length > 0 && value.length > 0);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function tokens(text: string): string[] {
  return text
    .split(/[\s]+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

export function OverlayDialog({
  slug,
  binding,
  slots,
  onClose,
  onDone,
}: {
  slug: string;
  binding: McpBindingView;
  slots?: {
    env: string[];
    header: string[];
    transport?: "stdio" | "sse" | "http";
  };
  onClose: () => void;
  onDone: () => void;
}): ReactElement {
  const t = useTranslations("mcpPanel");
  const tApi = useTranslations("apiErrors");
  const overlay = binding.configOverlay ?? {};
  const [envRows, setEnvRows] = useState<RemapRow[]>(() =>
    toRows(overlay.envRemap),
  );
  const [headerRows, setHeaderRows] = useState<RemapRow[]>(() =>
    toRows(overlay.headerRemap),
  );
  const [argsText, setArgsText] = useState(
    (overlay.argsOverride ?? []).join(" "),
  );
  const [urlOverride, setUrlOverride] = useState(overlay.urlOverride ?? "");
  const [bearerTokenEnv, setBearerTokenEnv] = useState(
    overlay.bearerTokenEnv ?? "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasSlots =
    (slots?.env.length ?? 0) > 0 || (slots?.header.length ?? 0) > 0;

  async function save(): Promise<void> {
    if (busy) return;

    setBusy(true);
    setError(null);

    const args = tokens(argsText);
    const url = urlOverride.trim();
    const bearer = bearerTokenEnv.trim();
    // Sparse overlay: omit every empty field (skill-context: sparse payloads).
    const configOverlay = {
      ...(fromRows(envRows) ? { envRemap: fromRows(envRows) } : {}),
      ...(fromRows(headerRows) ? { headerRemap: fromRows(headerRows) } : {}),
      ...(bearer.length > 0 ? { bearerTokenEnv: bearer } : {}),
      ...(args.length > 0 ? { argsOverride: args } : {}),
      ...(url.length > 0 ? { urlOverride: url } : {}),
    };

    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(slug)}/mcp/bindings/${encodeURIComponent(binding.refId)}`,
        {
          method: "PATCH",
          headers: JSON_HEADERS,
          body: JSON.stringify({ configOverlay }),
        },
      );

      if (!res.ok) {
        setError(
          res.status === 404
            ? tApi("NOT_FOUND")
            : await readApiError(res, tApi),
        );

        return;
      }
    } catch {
      setError(tApi("requestFailed"));

      return;
    } finally {
      setBusy(false);
    }

    onDone();
    onClose();
  }

  const remapEditor = (
    rows: RemapRow[],
    setRows: (next: RemapRow[]) => void,
    slotHints: string[],
    listId: string,
    kind: "env" | "header",
  ): ReactElement => (
    <div className="flex flex-col gap-1.5">
      {slotHints.length > 0 ? (
        <datalist id={listId}>
          {slotHints.map((slot) => (
            <option key={slot} value={slot} />
          ))}
        </datalist>
      ) : null}
      {rows.map((row, index) => (
        <div key={index} className="flex items-center gap-2">
          <TextField
            aria-label={t("overlaySlotPlaceholder")}
            disabled={busy}
            list={slotHints.length > 0 ? listId : undefined}
            placeholder={t("overlaySlotPlaceholder")}
            size="sm"
            spellCheck={false}
            value={row.slot}
            onChange={(nextValue) =>
              setRows(
                rows.map((r, i) =>
                  i === index ? { ...r, slot: nextValue } : r,
                ),
              )
            }
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <TextField
              aria-label={t("overlayValuePlaceholder")}
              disabled={busy}
              placeholder={t("overlayValuePlaceholder")}
              size="sm"
              spellCheck={false}
              value={row.value}
              onChange={(nextValue) =>
                setRows(
                  rows.map((r, i) =>
                    i === index ? { ...r, value: nextValue } : r,
                  ),
                )
              }
            />
            {row.slot.trim() !== "" &&
            !row.value.startsWith("env:") &&
            row.value !== "" &&
            secretShapedKey(kind, row.slot.trim()) ? (
              <span className="font-mono text-[10px] text-amber" role="note">
                {t("secretShapedWarning")}
              </span>
            ) : null}
          </div>
          <Button
            aria-label={t("delete")}
            disabled={busy}
            size="sm"
            type="button"
            variant="danger-soft"
            onClick={() => setRows(rows.filter((_, i) => i !== index))}
          >
            ×
          </Button>
        </div>
      ))}
      <Button
        className="self-start"
        disabled={busy}
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => setRows([...rows, { slot: "", value: "" }])}
      >
        {t("overlayAddRow")}
      </Button>
    </div>
  );

  const isHttp =
    binding.targetKind === "platform" || binding.targetKind === "package";

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-4"
      busy={busy}
      closeLabel={t("close")}
      footer={
        <>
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
            data-testid="mcp-overlay-save"
            disabled={busy}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void save()}
          >
            {busy ? t("saving") : t("save")}
          </Button>
        </>
      }
      size="lg"
      title={t("overlayTitle", { ref: binding.refId })}
      titleId="mcp-overlay-title"
      onClose={onClose}
    >
      <p className="m-0 font-mono text-[11px] leading-relaxed text-mute">
        {t("overlayIntro")}
      </p>
      {!hasSlots && slots ? (
        <p className="font-mono text-[10.5px] text-mute">
          {t("overlayNoSlots")}
        </p>
      ) : null}
      <fieldset className="flex flex-col gap-1.5">
        <legend className={fieldLabel}>{t("overlayEnvRemap")}</legend>
        {remapEditor(
          envRows,
          setEnvRows,
          slots?.env ?? [],
          "mcp-overlay-env-slots",
          "env",
        )}
      </fieldset>
      <fieldset className="flex flex-col gap-1.5">
        <legend className={fieldLabel}>{t("overlayHeaderRemap")}</legend>
        {remapEditor(
          headerRows,
          setHeaderRows,
          slots?.header ?? [],
          "mcp-overlay-header-slots",
          "header",
        )}
      </fieldset>
      {slots?.transport !== "stdio" ? (
        <TextField
          disabled={busy}
          label={t("overlayBearer")}
          placeholder="env:MCP_TOKEN"
          size="sm"
          spellCheck={false}
          testId="mcp-overlay-bearer"
          value={bearerTokenEnv}
          onChange={(nextValue) => setBearerTokenEnv(nextValue)}
        />
      ) : null}
      <TextField
        disabled={busy}
        label={t("overlayArgs")}
        size="sm"
        spellCheck={false}
        value={argsText}
        onChange={(nextValue) => setArgsText(nextValue)}
      />
      {isHttp ? (
        <TextField
          disabled={busy}
          label={t("overlayUrl")}
          placeholder="https://…"
          size="sm"
          spellCheck={false}
          value={urlOverride}
          onChange={(nextValue) => setUrlOverride(nextValue)}
        />
      ) : null}
      {error ? <ErrorBanner message={error} /> : null}
    </ModalSurface>
  );
}
