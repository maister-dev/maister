"use client";

import type { ReactElement } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import {
  McpServerModal,
  type McpServerRow,
} from "@/components/settings/mcp-server-modal";
import { PanelSection } from "@/components/settings/panel-section";

export type { McpServerRow };

// The reasons, when there are any — otherwise the status reads for itself.
function readinessTitle(server: McpServerRow): string {
  const reasons = server.readinessReasons ?? [];

  return server.readinessStatus === "NotReady" && reasons.length > 0
    ? reasons.join("; ")
    : server.readinessStatus;
}

type Props = {
  servers: McpServerRow[];
};

function readinessClass(status: string): string {
  if (status === "Ready") return "border-emerald-500/30 text-emerald-700";
  if (status === "NotReady") return "border-red-500/30 text-red-700";

  return "border-line text-mute";
}

function isTrusted(status: string): boolean {
  return status === "trusted" || status === "trusted_by_policy";
}

export function McpServersPanel({ servers }: Props): ReactElement {
  const t = useTranslations("settings");
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<McpServerRow | null>(null);

  const refresh = (): void => startTransition(() => router.refresh());

  // ADR-129 (W-E/W-D): flip platform trust. Load-bearing at materialization.
  const toggleTrust = (server: McpServerRow): void => {
    startTransition(async () => {
      await fetch(
        `/api/admin/mcp-servers/${encodeURIComponent(server.id)}/trust`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            trustStatus: isTrusted(server.trustStatus)
              ? "untrusted"
              : "trusted",
          }),
        },
      );
      router.refresh();
    });
  };

  return (
    <PanelSection
      actions={
        <Button
          size="sm"
          type="button"
          variant="primary"
          onClick={() => setCreating(true)}
        >
          <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          {t("addMcp")}
        </Button>
      }
      title={t("mcpServersTitle")}
    >
      {servers.length === 0 ? (
        <p className="m-0 text-[12px] leading-[1.5] text-mute">
          {t("mcpEmpty")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-left">
            <thead className="border-b border-line bg-ivory">
              <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
                <th className="px-4 py-3">{t("colId")}</th>
                <th className="px-4 py-3">{t("colTransport")}</th>
                <th className="px-4 py-3">{t("colTarget")}</th>
                <th className="px-4 py-3">{t("colAgents")}</th>
                <th className="px-4 py-3">{t("colReadiness")}</th>
                <th className="px-4 py-3">{t("colTrust")}</th>
                <th className="px-4 py-3">{t("colUsedBy")}</th>
                <th className="px-4 py-3">{t("colEnabled")}</th>
                <th className="px-4 py-3 text-right">{t("colActions")}</th>
              </tr>
            </thead>
            <tbody>
              {servers.map((server) => (
                <tr
                  key={server.id}
                  className="border-b border-line align-middle text-[12px] last:border-b-0"
                >
                  <td className="px-4 py-3 font-mono font-semibold text-ink">
                    {server.id}
                  </td>
                  <td className="px-4 py-3 text-ink-2">{server.transport}</td>
                  <td className="px-4 py-3 font-mono text-ink-2">
                    {server.transport === "stdio"
                      ? (server.command ?? "-")
                      : (server.url ?? "-")}
                  </td>
                  <td className="px-4 py-3 text-ink-2">
                    {server.supportedAgents.join(", ")}
                  </td>
                  <td className="px-4 py-3">
                    {/* ADR-179 (D19): a presence check whose REASON is
                        invisible is not actionable — `env ref missing: X` is
                        the whole point. Same tooltip pattern as the runner
                        readiness cell. */}
                    <span
                      aria-label={readinessTitle(server)}
                      className={`rounded-full border px-2 py-1 text-[11px] font-semibold ${readinessClass(
                        server.readinessStatus,
                      )}`}
                      title={readinessTitle(server)}
                    >
                      {server.readinessStatus}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <Button
                      size="sm"
                      title={
                        isTrusted(server.trustStatus)
                          ? t("untrustAction")
                          : t("trustAction")
                      }
                      type="button"
                      variant="secondary"
                      onClick={() => toggleTrust(server)}
                    >
                      {isTrusted(server.trustStatus)
                        ? t("trust")
                        : t("needsTrust")}
                    </Button>
                  </td>
                  <td className="px-4 py-3 text-ink-2">
                    {t("usedBy", { count: server.usedByCount ?? 0 })}
                  </td>
                  <td className="px-4 py-3 text-ink-2">
                    {server.enabled ? "✓" : "—"}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Button
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => setEditing(server)}
                    >
                      {t("editAction")}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating || editing ? (
        <McpServerModal
          mode={editing ? "edit" : "create"}
          server={editing ?? undefined}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          onSaved={refresh}
        />
      ) : null}
    </PanelSection>
  );
}
