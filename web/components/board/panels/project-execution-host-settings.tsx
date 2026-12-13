"use client";

import type { ReactElement } from "react";
import type { ProjectBindingSettings } from "@/lib/execution-host/project-bindings";

import { useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";

export function ProjectExecutionHostSettings({
  slug,
}: {
  slug: string;
}): ReactElement {
  const t = useTranslations("board.executionHostSettings");
  const locale = useLocale();
  const guide = `https://docs.imaister.dev/${locale === "ru" ? "ru/" : ""}operations/execution-hosts`;
  const url = `/api/projects/${encodeURIComponent(slug)}/settings/execution-host/v2`;
  const [snapshot, setSnapshot] = useState<{
    body: ProjectBindingSettings;
    etag: string;
  } | null>(null);
  const [error, setError] = useState<
    "requestFailed" | "refreshRequired" | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<string | null>(null);
  const [runnerId, setRunnerId] = useState<string | null>(null);
  const [consent, setConsent] = useState<string | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [checkMessage, setCheckMessage] = useState<{
    scope: string;
    hostId: string;
    checkedAt: string | null;
    key:
      | "checkSubmitted"
      | "checkNeedsSetup"
      | "checkUnsupported"
      | "checkFailed";
  } | null>(null);
  const runnerQuery = runnerId
    ? `?runnerId=${encodeURIComponent(runnerId)}`
    : "";
  const [refresh, setRefresh] = useState(0);
  const [pages, setPages] = useState<string[]>([]);
  const [liveProblem, setLiveProblem] = useState(false);
  const view = useRef<string | undefined>(undefined);
  const sourceId = useId();
  const cursor = pages.at(-1);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams(runnerQuery);

    if (cursor) query.set("cursor", cursor);
    const pageUrl = `${url}?${query}`;

    void fetch(pageUrl, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (
          !controller.signal.aborted &&
          [401, 403].includes(response.status)
        ) {
          view.current = undefined;
          setSnapshot(null);
          setSelection(null);
        }
        const etag = response.headers.get("etag");

        if (!response.ok || !etag)
          throw new Error("Project host settings unavailable");
        const body: ProjectBindingSettings = await response.json();

        if (!controller.signal.aborted) {
          view.current = body.viewRevision;
          setSnapshot({ body, etag });
          setCheckMessage((message) => {
            if (!message) return null;
            const runner = body.bindings.find((binding) => binding.hostId === message.hostId)?.selectedRunnerReadiness;

            return runner && !runner.checkInProgress && (runner.checkedAt ?? null) === message.checkedAt
              ? message
              : null;
          });
          setError((current) => (current === "requestFailed" ? null : current));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("requestFailed");
      });

    return () => controller.abort();
  }, [cursor, refresh, runnerQuery, url]);

  useEffect(() => {
    const source = new EventSource(`${url}/stream${runnerQuery}`);
    let opened = false;
    let failed = false;

    source.onopen = () => {
      if (opened || failed) setRefresh((value) => value + 1);
      setLiveProblem(false);
      opened = true;
      failed = false;
    };
    source.onerror = () => {
      if (!failed) setRefresh((value) => value + 1);
      failed = true;
      setLiveProblem(true);
    };
    source.onmessage = (event: MessageEvent<string>) => {
      const pointer = JSON.parse(event.data) as {
        type: string;
        viewRevision?: string;
      };

      if (pointer.type === "projectHostSettingsAccessEnded") {
        setSnapshot(null);
        setSelection(null);
        setError("requestFailed");
        source.close();
      } else if (
        pointer.type === "projectHostSettingsChanged" &&
        pointer.viewRevision !== view.current
      ) {
        setRefresh((value) => value + 1);
      }
    };

    return () => source.close();
  }, [runnerQuery, url]);

  async function mutate(body: object): Promise<void> {
    if (!snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(url, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "If-Match": snapshot.etag,
        },
        body: JSON.stringify(body),
      });

      if (response.status === 409) setError("refreshRequired");
      else if (!response.ok) {
        if ([401, 403].includes(response.status)) setSnapshot(null);
        setError("requestFailed");
      } else setSelection(null);
      setRefresh((value) => value + 1);
    } catch {
      setError("requestFailed");
    } finally {
      setBusy(false);
    }
  }

  async function checkRunner(
    hostId: string,
    selectedId: string,
    runnerRevision: string,
    scope: string,
  ): Promise<void> {
    if (!snapshot || consent !== scope || checking || error || liveProblem)
      return;
    const checkedAt = snapshot.body.bindings.find((binding) => binding.hostId === hostId)?.selectedRunnerReadiness?.checkedAt ?? null;
    const feedback = { scope, hostId, checkedAt };

    setChecking(hostId);
    setCheckMessage(null);
    try {
      const response = await fetch(`${url}/runner-checks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "If-Match": snapshot.etag,
        },
        body: JSON.stringify({
          hostId,
          runnerId: selectedId,
          runnerRevision,
          acknowledgeProviderCheck: true,
        }),
      });

      if (response.status === 200) {
        const evidence = (await response.json()) as { readiness: string };

        setCheckMessage({
          ...feedback,
          key:
            evidence.readiness === "ready"
              ? "checkSubmitted"
              : "checkNeedsSetup",
        });
      } else if (response.status === 202 || response.status === 429) {
        // The refresh below owns in-progress and cooldown feedback, including expiry.
        return;
      } else if (response.status === 426)
        setCheckMessage({ ...feedback, key: "checkUnsupported" });
      else if (response.status === 409) setError("refreshRequired");
      else {
        if ([401, 403].includes(response.status)) setSnapshot(null);
        setCheckMessage({ ...feedback, key: "checkFailed" });
      }
    } catch {
      setCheckMessage({ ...feedback, key: "checkFailed" });
    } finally {
      setConsent(null);
      setChecking(null);
      setRefresh((value) => value + 1);
    }
  }

  const current = snapshot?.body.placement;
  const saved =
    current?.kind === "pinned" ? current.executionHostId : current?.kind;
  const choices = [
    ...(snapshot?.body.directHosts ?? []).map(({ id, displayName }) => ({
      value: id,
      label: displayName,
    })),
    ...(
      snapshot?.body.bindings.filter(
        (binding) => binding.grantRevision && binding.state !== "sourceChanged",
      ) ?? []
    ).map(({ hostId, displayName }) => ({ value: hostId, label: displayName })),
  ];
  const pinned = current?.kind === "pinned" ? current.executionHostId : null;
  const repository = snapshot?.body.source;

  return (
    <section
      aria-labelledby={`${sourceId}-heading`}
      className="mb-4 rounded-[8px] border border-line bg-paper px-[18px] py-[15px]"
    >
      <h3 className="mb-3 font-semibold" id={`${sourceId}-heading`}>
        {t("title")}
      </h3>
      {snapshot ? (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <SelectField
              disabled={busy}
              label={t("defaultPlacement")}
              options={[
                { value: "inherit", label: t("inherit") },
                { value: "anyEligible", label: t("automatic") },
                ...choices,
                ...(pinned && !choices.some(({ value }) => value === pinned)
                  ? [
                      {
                        value: pinned,
                        label: snapshot.body.pinnedHostLabel ?? pinned,
                      },
                    ]
                  : []),
              ]}
              size="sm"
              value={selection ?? saved}
              onChange={setSelection}
            />
            <Button
              disabled={busy || !selection || selection === saved}
              size="sm"
              type="button"
              onClick={() => {
                if (!selection) return;
                void mutate({
                  kind: "setPolicy",
                  placement:
                    selection === "inherit" || selection === "anyEligible"
                      ? { kind: selection }
                      : { kind: "pinned", executionHostId: selection },
                });
              }}
            >
              {t("save")}
            </Button>
          </div>
          {repository ? (
            <div className="mt-4" id={sourceId}>
              {repository.reason ? (
                <p className="text-sm text-mute">
                  {t(`source.${repository.reason}`)}{" "}
                  <a className="underline" href="#project-git">
                    {t("source.settings")}
                  </a>
                </p>
              ) : (
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                  <dt className="text-mute">{t("source.locator")}</dt>
                  <dd className="break-all">{repository.locator}</dd>
                  <dt className="text-mute">{t("source.branch")}</dt>
                  <dd className="break-all">{repository.branch}</dd>
                  <dt className="text-mute">{t("source.revision")}</dt>
                  <dd>{repository.sourceRevision}</dd>
                </dl>
              )}
            </div>
          ) : null}
          {snapshot.body.bindings.length > 0 &&
          snapshot.body.runnerChoices.length > 0 ? (
            <div className="mt-4 flex flex-wrap items-end gap-3">
              <SelectField
                disabled={checking !== null}
                label={t("checkRunnerLabel")}
                options={snapshot.body.runnerChoices.map(({ id, label }) => ({
                  value: id,
                  label,
                }))}
                size="sm"
                value={runnerId ?? snapshot.body.defaultRunnerId ?? undefined}
                onChange={(value) => {
                  setRunnerId(value);
                  setConsent(null);
                  setCheckMessage(null);
                }}
              />
            </div>
          ) : null}
          {snapshot.body.bindings.length ? (
            <ul className="mt-4 divide-y divide-line">
              {snapshot.body.bindings.map((binding) => {
                const runner = binding.selectedRunnerReadiness;
                const readinessCurrent =
                  runner &&
                  runner.runnerId ===
                    (runnerId ?? snapshot.body.defaultRunnerId);
                const scope = JSON.stringify([
                  snapshot.etag,
                  binding.hostId,
                  runner?.runnerId,
                  runner?.runnerRevision,
                ]);
                const readiness = readinessCurrent
                  ? runner.readiness
                  : !runnerId && !snapshot.body.defaultRunnerId
                    ? "runner_unselected"
                    : null;
                const unavailable =
                  busy || checking !== null || Boolean(error) || liveProblem;

                return (
                  <li
                    key={binding.hostId}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                  >
                    <div>
                      <strong>{binding.displayName}</strong>
                      <p className="text-sm text-mute">
                        {t(`connection.${binding.connectionState}`)}
                      </p>
                      <p className="text-sm text-mute">
                        {t(`state.${binding.state}`)}
                      </p>
                      {binding.state === "applied" && readiness ? (
                        <p className="text-sm text-mute">
                          {t(`readiness.${readiness}`)}
                          {[
                            "git_source_unavailable",
                            "runner_adapter_unavailable",
                            "runner_configuration_unavailable",
                            "runner_smoke_required",
                          ].includes(readiness) ? (
                            <>
                              {" "}
                              <a
                                className="underline"
                                href={`${guide}#workload`}
                              >
                                {t("workloadSetup")}
                              </a>
                            </>
                          ) : null}
                        </p>
                      ) : null}
                      {readinessCurrent && runner.checkInProgress ? (
                        <p className="text-sm" role="status">
                          {t("checkPending")}
                        </p>
                      ) : null}
                      {readinessCurrent &&
                      runner.cooldownUntil &&
                      !runner.checkInProgress ? (
                        <p className="text-sm text-mute">
                          {t("checkCooldown", {
                            time: new Date(
                              runner.cooldownUntil,
                            ).toLocaleTimeString(locale),
                          })}
                        </p>
                      ) : null}
                      {readinessCurrent &&
                      checkMessage?.scope === scope &&
                      checkMessage.checkedAt === (runner.checkedAt ?? null) &&
                      !runner.checkInProgress ? (
                        <p className="mt-2 text-sm" role="status">
                          {t(checkMessage.key)}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {readinessCurrent && runner.checkCapable ? (
                        <>
                          <label className="flex items-center gap-2 text-sm">
                            <input
                              checked={consent === scope}
                              disabled={
                                unavailable ||
                                runner.checkInProgress ||
                                Boolean(runner.cooldownUntil)
                              }
                              type="checkbox"
                              onChange={(event) =>
                                setConsent(event.target.checked ? scope : null)
                              }
                            />
                            {t("checkAcknowledgement", {
                              host: binding.displayName,
                              runner: runner.runnerId,
                            })}
                          </label>
                          <Button
                            disabled={
                              unavailable ||
                              consent !== scope ||
                              runner.checkInProgress ||
                              Boolean(runner.cooldownUntil)
                            }
                            size="sm"
                            type="button"
                            onClick={() =>
                              void checkRunner(
                                binding.hostId,
                                runner.runnerId,
                                runner.runnerRevision,
                                scope,
                              )
                            }
                          >
                            {t(
                              checking === binding.hostId
                                ? "checkingRunner"
                                : "checkRunner",
                            )}
                          </Button>
                        </>
                      ) : null}
                      {binding.state === "offered" ||
                      binding.state === "sourceChanged" ? (
                        <Button
                          aria-describedby={sourceId}
                          disabled={
                            busy || !repository || repository.reason !== null
                          }
                          size="sm"
                          type="button"
                          onClick={() =>
                            void mutate({
                              kind: "approveBinding",
                              binding: {
                                hostId: binding.hostId,
                                repositoryId: binding.repositoryId,
                                sourceRevision: binding.sourceRevision,
                                ...(binding.offerId
                                  ? { offerId: binding.offerId }
                                  : {}),
                              },
                            })
                          }
                        >
                          {t(
                            binding.state === "sourceChanged"
                              ? "approveNewSource"
                              : "approve",
                          )}
                        </Button>
                      ) : null}
                      {binding.grantRevision ? (
                        <Button
                          disabled={busy}
                          size="sm"
                          type="button"
                          onClick={() =>
                            void mutate({
                              kind: "removeBinding",
                              hostId: binding.hostId,
                              grantRevision: binding.grantRevision,
                            })
                          }
                        >
                          {t("remove")}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-mute">{t("empty")}</p>
          )}
          {cursor || snapshot.body.nextCursor ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {cursor ? (
                <Button
                  disabled={busy}
                  size="sm"
                  type="button"
                  onClick={() => {
                    setSelection(null);
                    setConsent(null);
                    setPages((current) => current.slice(0, -1));
                  }}
                >
                  {t("previousPage")}
                </Button>
              ) : null}
              {snapshot.body.nextCursor ? (
                <Button
                  disabled={busy}
                  size="sm"
                  type="button"
                  onClick={() => {
                    const next = snapshot.body.nextCursor;

                    if (!next || next === cursor) return;
                    setSelection(null);
                    setConsent(null);
                    setPages((current) => [...current, next]);
                  }}
                >
                  {t("nextPage")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      {error ? (
        <p className="mt-2 text-sm text-danger" role="alert">
          {t(error)}
        </p>
      ) : null}
      {liveProblem && !error ? (
        <p className="mt-2 text-sm text-mute" role="status">
          {t("liveUnavailable")}
        </p>
      ) : null}
      {error || liveProblem ? (
        <Button
          className="mt-2"
          disabled={busy}
          size="sm"
          type="button"
          onClick={() => {
            setError(null);
            setConsent(null);
            setRefresh((value) => value + 1);
          }}
        >
          {t("reload")}
        </Button>
      ) : null}
    </section>
  );
}
