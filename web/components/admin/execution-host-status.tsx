import type { ReactElement, ReactNode } from "react";
import type {
  AdminExecutionHostRow,
  AdminExecutionHostStatus,
} from "@/lib/execution-host/admin-status";
import type {
  ExecutionConsumerLag,
  ExecutionEventLagReadModel,
  ExecutionEventStreamLag,
  HostSpanSettlementCounts,
  PoisonedExecutionConsumer,
  StrandedAgentTurnRow,
} from "@/types/execution-host-observability";
import type { SchedulerClockStatus } from "@/types/scheduler";
import type { DurableWorkerState } from "@/lib/workers/health";
import type { ExecutionObservabilitySummary } from "@/lib/execution-host/events/lag-observation";
import type { ExecutionHostEnvironment } from "../../../runtime/execution-host-descriptor";

import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";
import clsx from "clsx";

import { CursorPager } from "@/components/navigation/cursor-pager";
import { ExecutionHostActiveSlots } from "@/components/admin/execution-host-active-slots";
import {
  formatDuration,
  formatInstant,
} from "@/components/admin/observability-format";
import {
  formatProjectionRearmCommand,
  isPanelUnavailable,
} from "@/lib/execution-host/admin-status";
import {
  HOST_SPAN_ANOMALY_WINDOW_DAYS,
  HOST_SPAN_SETTLED_WINDOW_HOURS,
} from "@/types/execution-host-observability";
import { RUNTIME_EVENT_CLOSE_REASONS } from "@/types/platform-status";
import { ExecutionHostActions } from "./execution-host-actions";

type Tone = "good" | "warn" | "danger" | "neutral";
type Translate = Awaited<ReturnType<typeof getTranslations>>;

type Format = Readonly<{
  t: Translate;
  time: (value: string | null) => string;
  span: (value: number | null) => string;
  missing: string;
}>;

// The affordance rule: a status cell leads with a glyph, so the state is
// legible before the label is read and in a locale the reader does not speak.
const TONE_GLYPH: Record<Tone, string> = {
  good: "✓",
  warn: "▲",
  danger: "✗",
  neutral: "·",
};

function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: Tone;
}): ReactElement {
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold",
        tone === "good" && "border-good/30 bg-good/10 text-good",
        tone === "warn" && "border-amber-line bg-amber-soft text-amber",
        tone === "danger" && "border-danger/30 bg-danger/10 text-danger",
        tone === "neutral" && "border-line bg-ivory text-mute",
      )}
    >
      <span aria-hidden>{TONE_GLYPH[tone]}</span>
      <span>{children}</span>
    </span>
  );
}

function Panel({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
}): ReactElement {
  return (
    <section className="overflow-hidden rounded-[14px] border border-line bg-paper shadow-[var(--shadow-sm)]">
      <header className="border-b border-line px-5 py-4">
        <h2 className="m-0 text-[17px] font-semibold text-ink">{title}</h2>
        <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">{subtitle}</p>
      </header>
      {children}
    </section>
  );
}

function PanelUnavailable({ t }: { t: Translate }): ReactElement {
  return (
    <p className="px-5 py-6 text-sm text-danger" role="status">
      <span aria-hidden>▲ </span>
      {t("panelUnavailable")}
    </p>
  );
}

function readinessTone(readiness: string): Tone {
  if (readiness === "ready") return "good";
  if (readiness === "unavailable") return "danger";

  return "warn";
}

function streamStateTone(state: ExecutionEventStreamLag["streamState"]): Tone {
  if (state === "active") return "good";
  if (state === "lost") return "danger";

  return "neutral";
}

function verdictTone(verdict: string): Tone {
  if (verdict === "clear") return "good";
  if (verdict === "lagging" || verdict === "not_advancing") return "danger";

  return "neutral";
}

function environmentLabel(environment: ExecutionHostEnvironment): string {
  return [environment.os, environment.version, environment.arch, environment.substrate]
    .filter(Boolean).join(" · ");
}

function HostConnection({ host, format }: { host: AdminExecutionHostRow; format: Format }): ReactElement {
  const { t, missing } = format;
  const outbound = host.outbound;
  if (!outbound) return <>{t("hosts.direct")}</>;
  const fallback = outbound.descriptor?.transportFallback;
  const reason = outbound.connectionReason && outbound.connectionReason !== "missing_run_operations"
    ? outbound.connectionReason
    : outbound.descriptor?.storeContinuity ?? outbound.connectionReason ?? outbound.descriptor?.incompatibility;

  return (
    <>
      <Badge tone={outbound.connected ? "good" : "neutral"}>
        {t(outbound.connected ? "hosts.connected" : "hosts.offline")}
      </Badge>
      {outbound.transport && (
        <div className="mt-1 text-xs text-mute">
          {t(outbound.connected ? "hosts.activeTransport" : "hosts.lastTransport", {
            transport: t(`hosts.transport.${outbound.transport}`),
          })}
        </div>
      )}
      <details className="mt-1 text-xs text-mute">
        <summary className="cursor-pointer">{t("hosts.identity")}</summary>
        <dl className="mt-1 grid gap-1">
          <div>
            <dt>{t("hosts.storeId")}</dt>
            <dd className="break-all font-mono">{outbound.storeId ?? missing}</dd>
          </div>
          <div>
            <dt>{t("hosts.sessionId")}</dt>
            <dd className="break-all font-mono">{outbound.sessionId ?? missing}</dd>
          </div>
        </dl>
      </details>
      <div className="mt-1 text-xs text-mute">
        {t("hosts.slots", { occupied: outbound.occupiedSlots, total: outbound.totalSlots ?? missing })}
      </div>
      <div className="mt-1 text-xs text-mute">{t("hosts.readyProjects", { count: outbound.readyProjects })}</div>
      {fallback && (
        <div className="mt-1 text-xs text-mute">
          {fallback.observedStatus === undefined
            ? t("hosts.fallbackUnavailable")
            : t("hosts.fallbackStatus", { status: fallback.observedStatus })}
        </div>
      )}
      {reason && <p className="mt-1 text-xs text-amber">{t(`hosts.connectionReason.${reason}`)}</p>}
      {outbound.missingRunOperations.length > 0 && (
        <details className="mt-1 text-xs text-mute">
          <summary className="cursor-pointer">{t("hosts.missingRunOperations")}</summary>
          <ul className="mt-1 space-y-1 break-all font-mono">
            {outbound.missingRunOperations.map((operation) => <li key={operation}>{operation}</li>)}
          </ul>
        </details>
      )}
    </>
  );
}

const isolationStatusTone: Readonly<Record<AdminExecutionHostRow["isolation"]["status"], Tone>> = {
  eligible: "good",
  legacy: "neutral",
  unavailable: "warn",
};

function HostIsolation({
  isolation: { action, os, status },
  t,
}: {
  isolation: AdminExecutionHostRow["isolation"];
  t: Translate;
}): ReactElement {
  return (
    <div className="mt-2 space-y-1 text-xs text-mute">
      <p className="font-semibold">{t("isolation.title")}</p>
      <Badge tone={isolationStatusTone[status]}>
        {t(`isolation.status.${status}`)}
      </Badge>
      {os ? <p>{t(`isolation.os.${os}`)}</p> : null}
      {action ? <p>{t(`isolation.action.${action}`)}</p> : null}
    </div>
  );
}

function HostRelease({ host, format }: { host: AdminExecutionHostRow; format: Format }): ReactElement {
  const { t, time, missing } = format;
  const descriptor = host.outbound?.descriptor;

  return (
    <>
      {host.version ?? missing}
      {descriptor?.supervisor && (
        <div className="mt-1 break-all font-mono text-xs text-mute">{descriptor.supervisor.buildId}</div>
      )}
      {descriptor && (
        <div className="mt-2 grid gap-1 text-xs text-mute">
          <dl className="grid gap-1">
            <div>
              <dt className="font-semibold">{t("hosts.backend")}</dt>
              <dd>{descriptor.backend ? `${descriptor.backend.id} ${descriptor.backend.version}` : missing}</dd>
            </div>
            <div>
              <dt className="font-semibold">{t("hosts.daemonEnvironment")}</dt>
              <dd>{descriptor.daemonEnvironment ? environmentLabel(descriptor.daemonEnvironment) : missing}</dd>
            </div>
            <div>
              <dt className="font-semibold">{t("hosts.executionEnvironment")}</dt>
              <dd>{descriptor.executionEnvironment ? environmentLabel(descriptor.executionEnvironment) : missing}</dd>
            </div>
            <div>
              <dt className="font-semibold">{t("hosts.protocol")}</dt>
              <dd>{descriptor.negotiatedWireVersion ?? missing}</dd>
            </div>
            <div>
              <dt className="font-semibold">{t("hosts.supportedProtocols")}</dt>
              <dd>{descriptor.supportedWireVersions?.join(", ") || missing}</dd>
            </div>
          </dl>
          <div>{t("hosts.observedAt", { value: time(host.outbound?.observedAt ?? null) })}</div>
        </div>
      )}
    </>
  );
}

function HostsPanel({
  hosts,
  selectedHost,
  additionalHosts = [],
  nextCursor,
  currentCursor,
  total,
  format,
}: {
  hosts: AdminExecutionHostStatus["hosts"];
  selectedHost: AdminExecutionHostStatus["selectedHost"];
  additionalHosts?: AdminExecutionHostStatus["additionalHosts"];
  nextCursor?: string | null;
  currentCursor?: string | null;
  total?: number;
  format: Format;
}): ReactElement {
  const { t, time } = format;
  const configuredHosts = [selectedHost, ...additionalHosts];

  return (
    <Panel subtitle={t("hosts.subtitle")} title={t("hosts.title")}>
      {selectedHost && selectedHost.kind !== "registered" ? (
        <p className="px-5 py-3 text-sm text-amber" role="status">
          {selectedHost.kind === "invalid_configuration"
            ? t("hosts.invalidConfiguration")
            : t(
                selectedHost.kind === "unregistered"
                  ? "hosts.awaitingRegistration"
                  : "hosts.registrationUnavailable",
                { hostKey: selectedHost.hostKey },
              )}
        </p>
      ) : null}
      {additionalHosts.map((host) =>
        host.kind === "registered" ? null : (
          <p
            key={
              host.kind === "invalid_configuration" ? host.kind : host.hostKey
            }
            className="px-5 py-3 text-sm text-amber"
            role="status"
          >
            {host.kind === "invalid_configuration"
              ? t("hosts.invalidAdditionalConfiguration")
              : t(
                  host.kind === "unregistered"
                    ? "hosts.awaitingRegistration"
                    : "hosts.registrationUnavailable",
                  { hostKey: host.hostKey },
                )}
          </p>
        ),
      )}
      {isPanelUnavailable(hosts) ? (
        <PanelUnavailable t={t} />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-left text-sm">
            <thead className="text-mute">
              <tr>
                <th className="px-5 py-3">{t("fields.host")}</th>
                <th className="px-3 py-3">{t("hosts.connection")}</th>
                <th className="px-3 py-3">{t("fields.readiness")}</th>
                <th className="px-3 py-3">{t("fields.reason")}</th>
                <th className="px-3 py-3">{t("fields.boot")}</th>
                <th className="px-3 py-3">{t("fields.version")}</th>
                <th className="px-5 py-3">{t("fields.lastSeen")}</th>
              </tr>
            </thead>
            <tbody>
              {hosts.map((host: AdminExecutionHostRow) => (
                <tr key={host.id} className="border-t border-line align-top">
                  <td className="px-5 py-3">
                    <div className="flex flex-wrap items-center gap-2 font-semibold text-ink">
                      {host.displayName}
                      {selectedHost?.kind === "registered" &&
                      selectedHost.hostId === host.id ? (
                        <Badge>{t("hosts.selected")}</Badge>
                      ) : null}
                      {additionalHosts.some(
                        (peer) =>
                          peer.kind === "registered" && peer.hostId === host.id,
                      ) ? (
                        <Badge>{t("hosts.additional")}</Badge>
                      ) : null}
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-mute">
                      {host.hostKey} · {host.id}
                    </div>
                    {host.outbound?.ownerLabel ? <div className="mt-1 text-xs text-mute">{host.outbound.ownerLabel}</div> : null}
                    {host.outbound && host.outbound.connectionReason !== "revoked" ? (
                      <ExecutionHostActions id={host.id}
                        revision={host.outbound.revision} draining={host.outbound.connectionReason === "draining"}
                        copy={{
                          drain: t("hosts.drain"),
                          resume: t("hosts.resume"),
                          revoke: t("hosts.revoke"),
                          confirmRevoke: t("hosts.confirmRevoke", { label: host.displayName, hostKey: host.hostKey }),
                          confirm: t("hosts.confirm"),
                          back: t("hosts.back"),
                          actionFailed: t("hosts.actionFailed"),
                        }} />
                    ) : null}
                    <details className="mt-2 max-w-[320px] text-[11px] text-mute">
                      <summary className="cursor-pointer font-sans font-semibold">
                        {t("fields.capabilities")}
                      </summary>
                      <pre className="mt-2 overflow-x-auto rounded-md bg-ivory p-2">
                        {JSON.stringify(host.capabilities, null, 2)}
                      </pre>
                    </details>
                  </td>
                  <td className="px-3 py-3"><HostConnection host={host} format={format} /></td>
                  <td className="px-3 py-3">
                    <Badge tone={readinessTone(host.readiness)}>
                      {t(`readiness.${host.readiness}`)}
                    </Badge>
                    <HostIsolation isolation={host.isolation} t={t} />
                    {configuredHosts.map((entry) =>
                      entry?.kind === "registered" &&
                      entry.hostId === host.id &&
                      (entry.draining ||
                        entry.maxConcurrentRuns !== undefined) ? (
                        <div
                          key={entry.hostId}
                          className="mt-1 flex flex-wrap items-center gap-1"
                        >
                          {entry.draining ? (
                            <Badge>{t("hosts.draining")}</Badge>
                          ) : null}
                          {entry.maxConcurrentRuns === undefined ? null : (
                            <span className="text-xs text-mute">
                              {t("hosts.slotLimit", {
                                count: entry.maxConcurrentRuns,
                              })}
                            </span>
                          )}
                        </div>
                      ) : null,
                    )}
                  </td>
                  <td className="px-3 py-3">{host.readinessReason ?? "—"}</td>
                  <td className="px-3 py-3 font-mono text-xs">
                    {host.bootId ?? "—"}
                  </td>
                  <td className="px-3 py-3"><HostRelease host={host} format={format} /></td>
                  <td className="px-5 py-3">{time(host.lastSeenAt)}</td>
                </tr>
              ))}
              {hosts.length === 0 ? (
                <tr>
                  <td className="px-5 py-6 text-mute" colSpan={7}>
                    {t("hosts.empty")}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}
      {total !== undefined ? <p className="border-t border-line px-5 py-3 text-xs text-mute">{t("hosts.count", { total })}</p> : null}
      <CursorPager labels={{ ariaLabel: t("hosts.title"), first: t("hosts.first"), next: t("hosts.next") }}
        firstHref={currentCursor ? "/admin/execution-host" : undefined}
        nextHref={nextCursor ? `/admin/execution-host?hostsAfter=${encodeURIComponent(nextCursor)}` : undefined}
        surface="panel" />
    </Panel>
  );
}

// ADR-183 D-M7: the host's pressure episode, not a yes/no — how long the
// manager has been behind and how far, so the operator can tell a blip from an
// outage.
function PressureCell({
  telemetry,
  format,
}: {
  telemetry: ExecutionEventStreamLag["hostTelemetry"];
  format: Format;
}): ReactElement {
  const { t, time, span, missing } = format;

  if (!telemetry) return <>{missing}</>;
  // ADR-183 amendment 2026-09-28: what the admission fence follows. A host
  // refuses new work at the retained, physical or control limit without
  // being pressured, so "not pressured" alone would read as admitting.
  const refusing = telemetry.newWorkRefusedBy ?? null;

  if (!telemetry.pressured && !refusing)
    return <Badge tone="good">{t("pressure.clear")}</Badge>;
  const episode = telemetry.pressure;

  return (
    <div data-testid="stream-pressure">
      {refusing ? (
        <div className="mb-1">
          <Badge tone="warn">
            {t("pressure.refusingNewWork", {
              limit: t(`pressure.limit.${refusing}`),
            })}
          </Badge>
        </div>
      ) : null}
      {telemetry.pressured ? (
        <>
          <Badge tone="warn">{t("pressure.active")}</Badge>
          {episode ? (
            <div className="mt-1 font-mono text-xs leading-5 text-mute">
              {t("pressure.since", { value: time(episode.since) })}
              <br />
              {t("pressure.duration", {
                value: span(
                  Math.max(
                    0,
                    Date.parse(telemetry.sampledAt) - Date.parse(episode.since),
                  ),
                ),
              })}
              <br />
              {t("pressure.unackedAtStart", {
                count: episode.unacknowledgedCountAtStart,
              })}
              <br />
              {t("pressure.episodes", { count: episode.episodes })}
            </div>
          ) : (
            <div className="mt-1 text-xs text-mute">{missing}</div>
          )}
        </>
      ) : null}
    </div>
  );
}

function StreamsPanel({
  streams,
  observation,
  format,
}: {
  streams: readonly ExecutionEventStreamLag[];
  observation: ExecutionObservabilitySummary | null | undefined;
  format: Format;
}): ReactElement {
  const { t, time, span, missing } = format;

  return (
    <Panel subtitle={t("streams.subtitle")} title={t("streams.title")}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1180px] text-left text-sm">
          <thead className="text-mute">
            <tr>
              <th className="px-5 py-3">{t("fields.stream")}</th>
              <th className="px-3 py-3">{t("fields.state")}</th>
              <th className="px-3 py-3">
                {t("fields.watermarks")}
                <div className="mt-1 text-[10px] font-normal normal-case">
                  {t("streams.watermarkLegend")}
                </div>
              </th>
              <th className="px-3 py-3">{t("fields.hostHead")}</th>
              <th className="px-3 py-3">
                {t("fields.lag")}
                <div className="mt-1 text-[10px] font-normal normal-case">
                  {t("streams.lagLegend")}
                </div>
              </th>
              <th className="px-3 py-3">{t("fields.pressure")}</th>
              <th className="px-3 py-3">{t("fields.claim")}</th>
              <th className="px-5 py-3">{t("fields.error")}</th>
            </tr>
          </thead>
          <tbody>
            {streams.map((stream) => (
              <tr
                key={stream.streamRowId}
                className="border-t border-line align-top"
              >
                <td className="px-5 py-3 font-mono text-xs">
                  {stream.streamId}
                  <div className="mt-1 text-mute">{stream.hostKey}</div>
                </td>
                <td className="px-3 py-3">
                  <Badge tone={streamStateTone(stream.streamState)}>
                    {t(`streamState.${stream.streamState}`)}
                  </Badge>
                  <div className="mt-2 text-xs text-mute">
                    {t("streams.observation")}:{" "}
                    {observation?.stream?.verdict ? (
                      <Badge tone={verdictTone(observation.stream.verdict)}>
                        {t(`verdict.${observation.stream.verdict}`)}
                      </Badge>
                    ) : (
                      missing
                    )}
                  </div>
                  <div className="mt-1 text-[11px] text-mute">
                    {observation
                      ? t("streams.observationMeta", {
                          observer: observation.observerId,
                          sampledAt: time(observation.sampledAt),
                        })
                      : missing}
                  </div>
                </td>
                <td className="px-3 py-3 font-mono text-xs leading-5">
                  R {stream.lastReceivedSequence ?? "—"}
                  <br />C {stream.lastContiguousSequence ?? "—"}
                  <br />A {stream.lastAckConfirmedSequence ?? "—"}
                </td>
                <td className="px-3 py-3 font-mono text-xs">
                  {stream.hostTelemetry?.headSequence ?? missing}
                  <div className="mt-1 text-mute">
                    {t("streams.unacked")}:{" "}
                    {stream.hostTelemetry?.unacknowledgedCount ?? "—"}
                  </div>
                  <div className="text-mute">
                    {span(
                      stream.hostTelemetry?.oldestUnacknowledgedAgeMs ?? null,
                    )}
                  </div>
                  <div className="mt-1 text-mute">
                    {t("streams.pauses")}:{" "}
                    {stream.hostTelemetry?.subscriberPauses ?? missing}
                  </div>
                  <div className="text-mute" title={t("streams.closesLegend")}>
                    {t("streams.closes")}:{" "}
                    {stream.hostTelemetry?.closes
                      ? RUNTIME_EVENT_CLOSE_REASONS.map(
                          (reason) =>
                            `${t(`closeReason.${reason}`)} ${stream.hostTelemetry!.closes![reason]}`,
                        ).join(" · ")
                      : missing}
                  </div>
                </td>
                <td className="px-3 py-3 font-mono text-xs leading-5">
                  H→M {stream.lag.hostToManager ?? "?"}
                  <br />G {stream.lag.contiguityGap ?? "?"}
                  <br />A {stream.lag.ackConfirmation ?? "?"}
                  <div className="mt-1 font-sans text-mute">
                    {t(`telemetryStatus.${stream.hostTelemetryStatus}`)}
                  </div>
                </td>
                <td className="px-3 py-3" data-testid="stream-pressure-cell">
                  <PressureCell
                    format={format}
                    telemetry={stream.hostTelemetry}
                  />
                </td>
                <td className="px-3 py-3 font-mono text-xs">
                  {stream.claimOwner ?? "—"}
                  <div className="mt-1 text-mute">
                    {time(stream.claimExpiresAt)}
                  </div>
                </td>
                <td className="px-5 py-3 font-mono text-xs">
                  {stream.lastError ? JSON.stringify(stream.lastError) : "—"}
                </td>
              </tr>
            ))}
            {streams.length === 0 ? (
              <tr>
                <td className="px-5 py-6 text-mute" colSpan={8}>
                  {t("streams.empty")}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function ConsumersPanel({
  consumers,
  format,
}: {
  consumers: ExecutionEventLagReadModel["consumers"];
  format: Format;
}): ReactElement {
  const { t, span } = format;

  return (
    <Panel subtitle={t("consumers.subtitle")} title={t("consumers.title")}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[980px] text-left text-sm">
          <thead className="text-mute">
            <tr>
              <th className="px-5 py-3">{t("fields.run")}</th>
              <th className="px-3 py-3">{t("fields.consumer")}</th>
              <th className="px-3 py-3">{t("fields.backlog")}</th>
              <th className="px-3 py-3">{t("fields.cursor")}</th>
              <th className="px-3 py-3">{t("fields.served")}</th>
              <th className="px-5 py-3">{t("fields.nodeError")}</th>
            </tr>
          </thead>
          <tbody>
            {consumers.top.map((consumer: ExecutionConsumerLag) => (
              <tr
                key={`${consumer.runId}:${consumer.consumerName}`}
                className="border-t border-line"
              >
                <td className="px-5 py-3">
                  <Link
                    className="text-ink underline"
                    href={`/runs/${consumer.runId}`}
                  >
                    {consumer.runId}
                  </Link>
                  <div className="mt-1 text-xs text-mute">
                    {consumer.runStatus} ·{" "}
                    {consumer.executionHostId ?? t("consumers.unattributed")}
                  </div>
                </td>
                <td className="px-3 py-3 font-mono text-xs">
                  {consumer.consumerName}
                  <div className="mt-1 font-sans">
                    <Badge tone={consumer.state === "ready" ? "good" : "warn"}>
                      {t(`consumerState.${consumer.state}`)}
                    </Badge>
                  </div>
                </td>
                <td className="px-3 py-3 font-mono font-semibold">
                  {consumer.backlog ?? "—"}
                  {consumer.diagnostic ? (
                    <div className="mt-1 font-sans text-[10px] text-danger">
                      <span aria-hidden>✗ </span>
                      {t(`consumers.diagnostics.${consumer.diagnostic}`)}
                    </div>
                  ) : null}
                </td>
                <td className="px-3 py-3 font-mono text-xs">
                  {consumer.lastRunSequence ?? "null"} /{" "}
                  {consumer.runHorizonSequence ?? "null"}
                </td>
                <td className="px-3 py-3">{span(consumer.serviceAgeMs)}</td>
                <td className="px-5 py-3 font-mono text-xs">
                  {consumer.latestNodeErrorCode ?? "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="border-t border-line px-5 py-3 text-xs text-mute">
        {t("consumers.count", {
          shown: consumers.displayed,
          total: consumers.totalConsumers,
          runs: consumers.eligiblePopulation,
        })}
      </p>
      {consumers.diagnosticCount > 0 ? (
        <div className="border-t border-danger/20 bg-danger/5 px-5 py-3 text-xs text-danger">
          {t("consumers.diagnosticCount", {
            count: consumers.diagnosticCount,
          })}
          {consumers.diagnostics.map((consumer: ExecutionConsumerLag) => (
            <div
              key={`diagnostic:${consumer.runId}:${consumer.consumerName}`}
              className="mt-1 font-mono"
            >
              {consumer.runId} · {consumer.consumerName} ·{" "}
              {t(`consumers.diagnostics.${consumer.diagnostic}`)}
            </div>
          ))}
        </div>
      ) : null}
    </Panel>
  );
}

function PoisonPanel({
  poison,
  cursor,
  format,
}: {
  poison: ExecutionEventLagReadModel["poison"];
  cursor: { runId: string; consumerName: string } | undefined;
  format: Format;
}): ReactElement {
  const { t, missing } = format;

  const firstHref = "/admin/execution-host";
  const href = (
    anchor: NonNullable<ExecutionEventLagReadModel["poison"]["nextAfter"]>,
  ) =>
    `${firstHref}?${new URLSearchParams({ poisonRun: anchor.runId, poisonConsumer: anchor.consumerName })}`;

  return (
    <Panel subtitle={t("poison.subtitle")} title={t("poison.title")}>
      <div className="flex flex-col divide-y divide-line">
        {poison.rows.map((row: PoisonedExecutionConsumer) => {
          const command = formatProjectionRearmCommand(row);

          return (
            <article
              key={`${row.runId}:${row.consumerName}`}
              className="px-5 py-4"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="danger">{row.consumerName}</Badge>
                <Link
                  className="font-mono text-xs underline"
                  href={`/runs/${row.runId}`}
                >
                  {row.runId}
                </Link>
                <span className="text-xs text-mute">{row.runStatus}</span>
              </div>
              <div className="mt-2 font-mono text-xs text-mute">
                {row.lastErrorReason ?? missing}
              </div>
              {command ? (
                <pre className="mt-3 overflow-x-auto rounded-lg bg-ivory p-3 text-[11px] text-ink">
                  {command}
                </pre>
              ) : (
                <p className="mt-2 text-xs text-danger">
                  <span aria-hidden>✗ </span>
                  {t("poison.incomplete")}
                </p>
              )}
            </article>
          );
        })}
        {poison.rows.length === 0 ? (
          <p className="px-5 py-6 text-sm text-mute">{t("poison.empty")}</p>
        ) : null}
      </div>
      <div className="border-t border-line px-5 py-3 text-xs text-mute">
        {t("poison.count", { total: poison.total })}
      </div>
      <CursorPager
        firstHref={cursor ? firstHref : undefined}
        labels={{
          ariaLabel: t("poison.title"),
          first: t("poison.first"),
          previous: t("poison.previous"),
          next: t("poison.next"),
        }}
        nextHref={poison.nextAfter ? href(poison.nextAfter) : undefined}
        prevHref={
          cursor
            ? poison.previousAfter
              ? href(poison.previousAfter)
              : firstHref
            : undefined
        }
        surface="panel"
      />
    </Panel>
  );
}

function WorkerRows({
  states,
  t,
}: {
  states: Readonly<Record<string, DurableWorkerState>>;
  t: Translate;
}): ReactElement {
  return (
    <dl className="divide-y divide-line px-5">
      {Object.entries(states).map(([name, worker]) => (
        <div
          key={name}
          className="flex items-center justify-between gap-3 py-3"
        >
          <dt className="font-mono text-xs text-ink">{name}</dt>
          <dd>
            <Badge
              tone={
                worker.state === "running"
                  ? "good"
                  : worker.state === "stopped"
                    ? "neutral"
                    : "warn"
              }
            >
              {t(`workerState.${worker.state}`)}
              {worker.reason ? ` · ${worker.reason}` : ""}
            </Badge>
          </dd>
        </div>
      ))}
      {Object.keys(states).length === 0 ? (
        <div className="py-3 text-xs text-mute">{t("missing")}</div>
      ) : null}
    </dl>
  );
}

const HOST_SPAN_COUNTS = [
  ["hostSpanUnconfirmed", { days: HOST_SPAN_ANOMALY_WINDOW_DAYS }],
  ["hostSpanSettled1h", { hours: HOST_SPAN_SETTLED_WINDOW_HOURS }],
  ["postHocConflicts", { days: HOST_SPAN_ANOMALY_WINDOW_DAYS }],
] as const;

function HostSpanCounts({
  hosts,
  format,
}: {
  hosts: readonly HostSpanSettlementCounts[];
  format: Format;
}): ReactElement {
  const { t } = format;

  if (hosts.length === 0)
    return (
      <p className="border-t border-line px-5 py-4 text-sm text-mute">
        {t("commands.hostSpanEmpty", { days: HOST_SPAN_ANOMALY_WINDOW_DAYS })}
      </p>
    );

  return (
    <>
      {hosts.map((host) => {
        const headingId = `host-span-${host.executionHostId}`;

        return (
          <section
            key={host.executionHostId}
            aria-labelledby={headingId}
            className="border-t border-line px-5 py-4 text-sm"
          >
            <h3 className="m-0 text-sm font-semibold text-ink" id={headingId}>
              {t("commands.hostSpan", { host: host.displayName })}
            </h3>
            <p className="mt-1 font-mono text-[11px] text-mute">
              {host.hostKey}
            </p>
            <dl className="mt-3 flex flex-col gap-3">
              {HOST_SPAN_COUNTS.map(([field, period]) => (
                <div
                  key={field}
                  className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1"
                >
                  <dt className="text-mute">{t(`fields.${field}`, period)}</dt>
                  <dd className="text-xl font-semibold tabular-nums">
                    {host[field]}
                  </dd>
                  <dd className="col-span-2 text-xs leading-[1.5] text-mute">
                    {t(`hostSpanHelp.${field}`, period)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        );
      })}
    </>
  );
}

// D-M3 (ADR-182): the queue invariant's alarm. Read-only — the run page is
// where the operator acts on it.
function StrandedAgentTurns({
  count,
  rows,
  format,
}: {
  // null: the read failed.
  count: number | null;
  rows: readonly StrandedAgentTurnRow[];
  format: Format;
}): ReactElement {
  const { t } = format;

  return (
    <section
      aria-labelledby="stranded-agent-turns"
      className="border-t border-line px-5 py-4 text-sm"
    >
      <div className="flex items-baseline justify-between gap-4">
        <h3
          className="m-0 text-sm font-semibold text-ink"
          id="stranded-agent-turns"
        >
          {t("commands.strandedTitle")}
        </h3>
        {count === null ? (
          <Badge tone="warn">{t("commands.strandedUnavailable")}</Badge>
        ) : (
          <Badge tone={count > 0 ? "warn" : "good"}>{count}</Badge>
        )}
      </div>
      <p className="mt-1 text-xs leading-[1.5] text-mute">
        {t("commands.strandedHelp")}
      </p>
      {count === null ? null : rows.length === 0 ? (
        <p className="mt-3 text-xs text-mute">{t("commands.strandedEmpty")}</p>
      ) : (
        <ul className="mt-3 flex flex-col gap-2">
          {rows.map((row) => (
            <li key={row.turnId} className="flex flex-wrap items-center gap-2">
              <Link
                className="font-mono text-xs underline"
                href={`/runs/${row.runId}`}
              >
                {row.runId}
              </Link>
              <span className="text-xs text-mute">{row.runStatus}</span>
              <span className="text-xs text-mute">
                {t("commands.strandedRow", {
                  ordinal: row.ordinal,
                  age: format.span(row.ageMs),
                })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export async function ExecutionHostStatus({
  status,
  poisonCursor,
}: {
  status: AdminExecutionHostStatus;
  poisonCursor?: { runId: string; consumerName: string } | undefined;
}): Promise<ReactElement> {
  const [t, locale] = await Promise.all([
    getTranslations("adminExecutionHost"),
    getLocale(),
  ]);
  const missing = t("missing");
  const format: Format = {
    t,
    missing,
    time: (value) => formatInstant(value, missing, locale),
    span: (value) => formatDuration(value, missing),
  };
  const latestSweep = isPanelUnavailable(status.latestSweep)
    ? null
    : status.latestSweep;
  const observation = latestSweep?.observation;
  const lag = isPanelUnavailable(status.lag) ? null : status.lag;

  return (
    <div className="flex flex-col gap-5">
      <HostsPanel
        additionalHosts={status.additionalHosts}
        format={format}
        hosts={status.hosts}
        selectedHost={status.selectedHost}
        currentCursor={status.hostPageCursor}
        nextCursor={status.hostNextCursor}
        total={status.hostTotal}
      />

      {status.activeSlots ? (
        <Panel
          subtitle={t("activeSlots.subtitle")}
          title={t("activeSlots.title")}
        >
          {isPanelUnavailable(status.activeSlots) ? (
            <PanelUnavailable t={t} />
          ) : (
            <ExecutionHostActiveSlots slots={status.activeSlots} />
          )}
        </Panel>
      ) : null}

      {lag === null ? (
        <Panel subtitle={t("streams.subtitle")} title={t("streams.title")}>
          <PanelUnavailable t={t} />
        </Panel>
      ) : (
        <>
          <StreamsPanel
            format={format}
            observation={observation}
            streams={lag.streams}
          />
          <ConsumersPanel consumers={lag.consumers} format={format} />
          <PoisonPanel
            cursor={poisonCursor}
            format={format}
            poison={lag.poison}
          />
        </>
      )}

      <div className="grid gap-5 xl:grid-cols-3">
        <Panel subtitle={t("workers.subtitle")} title={t("workers.title")}>
          <div className="border-b border-line px-5 py-2 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
            {t("workers.current")}
          </div>
          <WorkerRows states={status.workers} t={t} />
          <div className="border-y border-line px-5 py-2 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
            {t("workers.latestSweep")}
            <span className="ml-2 normal-case tracking-normal">
              {observation
                ? t("workers.latestSweepMeta", {
                    observer: observation.observerId,
                    sampledAt: format.time(observation.sampledAt),
                  })
                : missing}
            </span>
          </div>
          <WorkerRows states={observation?.workers.states ?? {}} t={t} />
        </Panel>

        <Panel subtitle={t("commands.subtitle")} title={t("commands.title")}>
          {lag === null ? (
            <PanelUnavailable t={t} />
          ) : (
            <>
              <dl className="grid grid-cols-2 gap-4 px-5 py-4 text-sm">
                <div>
                  <dt className="text-mute">{t("fields.open")}</dt>
                  <dd className="mt-1 text-xl font-semibold">
                    {lag.commands.total}
                  </dd>
                </div>
                <div>
                  <dt className="text-mute">{t("fields.accepted")}</dt>
                  <dd className="mt-1 text-xl font-semibold">
                    {lag.commands.accepted}
                  </dd>
                </div>
                <div>
                  <dt className="text-mute">{t("fields.oldest")}</dt>
                  <dd className="mt-1">
                    {format.span(lag.commands.oldestAcceptedAgeMs)}
                  </dd>
                </div>
                <div>
                  <dt className="text-mute">{t("fields.impasse")}</dt>
                  <dd className="mt-1 text-xl font-semibold">
                    {observation?.commands.impasse ?? "—"}
                  </dd>
                </div>
              </dl>
              <HostSpanCounts format={format} hosts={lag.commands.hostSpan} />
              <StrandedAgentTurns
                count={lag.commands.strandedAgentTurns}
                format={format}
                rows={lag.commands.strandedAgentTurnRows}
              />
            </>
          )}
          <p className="border-t border-line px-5 py-3 text-xs text-mute">
            {observation
              ? t("commands.latestSweep", {
                  sampledAt: format.time(observation.sampledAt),
                })
              : missing}
          </p>
        </Panel>

        <ClockPanel clock={status.schedulerClock} format={format} />
      </div>

      <p className="font-mono text-[10px] text-mute">
        {t("sampledAt", { value: format.time(status.sampledAt) })}
      </p>
    </div>
  );
}

function ClockPanel({
  clock,
  format,
}: {
  clock: SchedulerClockStatus;
  format: Format;
}): ReactElement {
  const { t, time } = format;

  return (
    <Panel subtitle={t("clock.subtitle")} title={t("clock.title")}>
      <div className="px-5 py-4 text-sm">
        <Badge tone={clock.driver === "missing_tick" ? "danger" : "good"}>
          {t(`driver.${clock.driver}`)}
        </Badge>
        <p className="mt-3 text-mute">
          {t("clock.last", { value: time(clock.health.lastFinishedAt) })}
        </p>
        <Link
          className="mt-3 inline-flex font-semibold text-ink underline"
          href="/admin/scheduler"
        >
          {t("clock.open")}
        </Link>
      </div>
    </Panel>
  );
}
