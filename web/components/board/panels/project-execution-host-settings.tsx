"use client";

import type { ReactElement } from "react";

import { useId, useState } from "react";
import { useLocale, useTranslations } from "next-intl";

import { useProjectExecutionHostSettings } from "./use-project-execution-host-settings";

import { CheckboxField } from "@/components/ui/checkbox-field";
import { LocalTime } from "@/components/ui/local-time";
import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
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
  const {
    snapshot,
    error,
    busy,
    selection,
    setSelection,
    runnerId,
    setRunnerId,
    consent,
    setConsent,
    checking,
    checkMessage,
    setCheckMessage,
    setPages,
    cursor,
    liveProblem,
    mutate,
    checkRunner,
    reload,
  } = useProjectExecutionHostSettings(slug);
  const sourceId = useId();
  const [removalScope, setRemovalScope] = useState<string | null>(null);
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
                ...(choices.length > 0 || saved === "anyEligible"
                  ? [{ value: "anyEligible", label: t("automatic") }]
                  : []),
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
          {repository &&
          !(
            repository.reason === "portable_source_required" &&
            snapshot.body.bindings.length === 0 &&
            snapshot.body.directHosts.length === 0
          ) ? (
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
                                href={
                                  guide +
                                  (locale === "ru"
                                    ? "#среда-выполнения"
                                    : "#workload")
                                }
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
                          {t("checkCooldown")}{" "}
                          <LocalTime iso={runner.cooldownUntil} />
                        </p>
                      ) : null}
                      {readinessCurrent &&
                      checkMessage?.scope === scope &&
                      (!runner.checkedAt ||
                        checkMessage.checkedAt === runner.checkedAt) &&
                      !runner.checkInProgress ? (
                        <p className="mt-2 text-sm" role="status">
                          {t(checkMessage.key)}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {readinessCurrent && runner.checkCapable ? (
                        <>
                          <CheckboxField
                            disabled={
                              unavailable ||
                              runner.checkInProgress ||
                              Boolean(runner.cooldownUntil)
                            }
                            isSelected={consent === scope}
                            onChange={(checked) =>
                              setConsent(checked ? scope : null)
                            }
                          >
                            {t("checkAcknowledgement", {
                              host: binding.displayName,
                              runner: runner.runnerId,
                            })}
                          </CheckboxField>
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
                        <>
                          <Button
                            disabled={busy}
                            size="sm"
                            variant="danger-soft"
                            onClick={() => setRemovalScope(scope)}
                          >
                            {t("remove")}
                          </Button>
                          {removalScope === scope ? (
                            <ConfirmDeleteDialog
                              body={t("removeConfirm", {
                                host: binding.displayName,
                              })}
                              busy={busy}
                              cancelLabel={t("cancel")}
                              confirmLabel={t("remove")}
                              error={null}
                              testId="remove-execution-host"
                              title={t("remove")}
                              onClose={() => setRemovalScope(null)}
                              onConfirm={() => {
                                setRemovalScope(null);
                                void mutate({
                                  kind: "removeBinding",
                                  hostId: binding.hostId,
                                  grantRevision: binding.grantRevision,
                                });
                              }}
                            />
                          ) : null}
                        </>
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
          onClick={reload}
        >
          {t("reload")}
        </Button>
      ) : null}
    </section>
  );
}
