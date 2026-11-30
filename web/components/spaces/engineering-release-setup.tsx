"use client";

import type { FormEvent, ReactElement } from "react";
import type {
  getSpaceReleaseSet,
  listSpaceReleaseTargets,
} from "@/lib/spaces/release-set";
import type {
  CreateReleaseSetInput,
  CreateReleaseTargetInput,
} from "@/lib/spaces/release-contract";

import { Button } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

type Target = Awaited<
  ReturnType<typeof listSpaceReleaseTargets>
>["items"][number];
type Release = Awaited<ReturnType<typeof getSpaceReleaseSet>>;

const fieldClass = "rounded-md border border-line bg-paper p-2 text-sm";
const tiers = ["dev", "staging", "canary", "production"] as const;

export function EngineeringReleaseSetup({
  spaceId,
  initiativeId,
  agreementRevision,
  canCreateTargets,
  targets,
  projects,
  previous,
}: {
  spaceId: string;
  initiativeId: string;
  agreementRevision: number;
  canCreateTargets: boolean;
  targets: Target[];
  projects: { id: string; name: string }[];
  previous?: Release;
}): ReactElement {
  const t = useTranslations("spaces");
  const router = useRouter();
  const request = useRef<{ key: string; payload: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<CreateReleaseTargetInput["targetKind"]>(
    "external_environment",
  );
  const [tier, setTier] = useState<CreateReleaseSetInput["environmentTier"]>(
    previous?.environmentTier ?? "dev",
  );
  const [packageSource, setPackageSource] = useState(
    previous?.candidateTuple.pins.find((pin) => pin.packageName)?.projectId ??
      "",
  );
  const [selected, setSelected] = useState<string[]>(
    previous?.steps.map((step) => step.targetId) ?? [],
  );
  const basePath = `/api/spaces/${spaceId}`;

  async function submit(
    endpoint: string,
    body: object,
  ): Promise<Response | null> {
    if (busy) return null;
    setBusy(true);
    setError(null);
    const payload = JSON.stringify(body);

    if (request.current?.payload !== payload)
      request.current = { key: crypto.randomUUID(), payload };
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": request.current.key,
        },
        body: payload,
      });

      if (!response.ok) {
        setError((await readSpaceApiErrorKey(response)).key);

        return null;
      }
      request.current = null;

      return response;
    } catch {
      setError("errors.generic");

      return null;
    } finally {
      setBusy(false);
    }
  }

  const targetIds = targets.filter(
    (target) => target.environmentTier === tier && target.status === "active",
  );
  const formValue = (form: FormData, field: string): string =>
    String(form.get(field) ?? "").trim();

  function registerTarget(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);

    void submit(`${basePath}/release-targets`, {
      projectId: formValue(form, "projectId"),
      targetKind: kind,
      environmentTier: formValue(form, "environment"),
      targetKey: formValue(form, "key"),
      displayName: formValue(form, "name"),
      ...(kind === "native_project_package"
        ? { packageName: formValue(form, "coordinate") }
        : { canonicalTargetRef: formValue(form, "coordinate") }),
    }).then((result) => {
      if (result) router.refresh();
    });
  }
  function pinRelease(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const pins = (label: "baseline" | "candidate") =>
      projects.map(({ id }) => ({
        projectId: id,
        commitSha: formValue(form, `${label}-${id}`),
        ...(packageSource === id
          ? {
              packageName: formValue(form, "packageName"),
              packageTag: formValue(form, `${label}-tag`),
              peeledSha: formValue(form, `${label}-${id}`),
              materialDigest: formValue(form, `${label}-material`),
            }
          : {}),
      }));
    const baselineTuple = { pins: pins("baseline") };
    const candidateTuple = { pins: pins("candidate") };
    const steps = targetIds
      .filter(({ targetId }) => selected.includes(targetId))
      .map((target) => {
        const isPackage = target.targetKind === "native_project_package";
        const pin = candidateTuple.pins.find((candidate) =>
          isPackage
            ? candidate.packageName === target.packageName
            : candidate.projectId === target.projectId,
        );

        return {
          targetId: target.targetId,
          stepKind: isPackage ? "native_package_adopt" : "external_deploy",
          expectedRef: isPackage ? pin?.peeledSha : pin?.commitSha,
          expectedDigest: isPackage
            ? pin?.materialDigest
            : formValue(form, `digest-${target.targetId}`),
        };
      });

    void submit(`${basePath}/initiatives/${initiativeId}/release-sets`, {
      expectedAgreementRevision: agreementRevision,
      environmentTier: tier,
      contractVersion: formValue(form, "contract"),
      baselineTuple,
      candidateTuple,
      steps,
    }).then(async (result) => {
      if (!result) return;
      const { releaseSetId } = (await result.json()) as {
        releaseSetId: string;
      };

      router.push(`?release=${releaseSetId}`);
      router.refresh();
    });
  }
  const visibleSource = projects.find(({ id }) => id === packageSource);
  const supportedTopology = projects.length === 2;

  return (
    <div className="grid gap-3 border-t border-line pt-4 text-sm">
      {canCreateTargets ? (
        <details>
          <summary className="cursor-pointer font-medium">
            {t("release.setup.register")}
          </summary>
          <form className="my-3 grid max-w-xl gap-2" onSubmit={registerTarget}>
            <label className="grid gap-1">
              {t("release.setup.project")}
              <select className={fieldClass} name="projectId">
                {projects.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              {t("release.setup.environment")}
              <select className={fieldClass} name="environment">
                {tiers.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              {t("release.setup.targetKind")}
              <select
                className={fieldClass}
                value={kind}
                onChange={(event) =>
                  setKind(event.currentTarget.value as typeof kind)
                }
              >
                <option value="external_environment">
                  {t("release.stepKind.external_deploy")}
                </option>
                <option value="native_project_package">
                  {t("release.stepKind.native_package_adopt")}
                </option>
              </select>
            </label>
            <label className="grid gap-1">
              {t("release.setup.targetName")}
              <input
                required
                className={fieldClass}
                maxLength={120}
                name="name"
              />
            </label>
            <label className="grid gap-1">
              {t("release.setup.targetKey")}
              <input
                required
                className={fieldClass}
                name="key"
                pattern="[a-z0-9][a-z0-9._-]{0,63}"
              />
            </label>
            <label className="grid gap-1">
              {t(
                kind === "native_project_package"
                  ? "release.setup.packageName"
                  : "release.setup.externalRef",
              )}
              <input
                required
                className={fieldClass}
                maxLength={128}
                name="coordinate"
              />
            </label>
            <Button
              className="justify-self-start"
              isDisabled={busy}
              type="submit"
            >
              {t("release.setup.register")}
            </Button>
          </form>
        </details>
      ) : null}
      {!supportedTopology ? (
        <p className="text-mute">{t("release.setup.supportedTopology")}</p>
      ) : null}
      {supportedTopology && targets.length > 0 ? (
        <details>
          <summary className="cursor-pointer font-medium">
            {t(previous ? "release.setup.replace" : "release.setup.pin")}
          </summary>
          <form className="my-3 grid max-w-2xl gap-3" onSubmit={pinRelease}>
            <label className="grid gap-1">
              {t("release.setup.environment")}
              <select
                className={fieldClass}
                value={tier}
                onChange={(event) => {
                  setTier(event.currentTarget.value as typeof tier);
                  setSelected([]);
                }}
              >
                {tiers.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              {t("release.setup.contract")}
              <input
                required
                className={fieldClass}
                defaultValue={previous?.contractVersion ?? "v1"}
                maxLength={64}
                name="contract"
              />
            </label>
            <label className="grid gap-1">
              {t("release.setup.packageSource")}
              <select
                required
                className={fieldClass}
                value={packageSource}
                onChange={(event) =>
                  setPackageSource(event.currentTarget.value)
                }
              >
                <option value="">{t("release.setup.chooseProject")}</option>
                {projects.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {projects.map(({ id, name }) => (
              <fieldset
                key={id}
                className="grid gap-2 rounded-lg border border-line p-3 sm:grid-cols-2"
              >
                <legend>{name}</legend>
                {(["baseline", "candidate"] as const).map((label) => (
                  <label key={label} className="grid gap-1">
                    {t(`release.setup.${label}`)}
                    <input
                      required
                      className={fieldClass}
                      defaultValue={
                        (label === "baseline"
                          ? previous?.baselineTuple
                          : previous?.candidateTuple
                        )?.pins.find((pin) => pin.projectId === id)?.commitSha
                      }
                      name={`${label}-${id}`}
                      pattern="[a-f0-9]{40}"
                    />
                  </label>
                ))}
              </fieldset>
            ))}
            {visibleSource ? (
              <>
                <label className="grid gap-1">
                  {t("release.setup.packageName")}
                  <input
                    required
                    className={fieldClass}
                    defaultValue={
                      previous?.candidateTuple.pins.find(
                        (pin) => pin.projectId === visibleSource.id,
                      )?.packageName ?? ""
                    }
                    name="packageName"
                  />
                </label>
                {(["baseline", "candidate"] as const).map((label) => (
                  <fieldset
                    key={label}
                    className="grid gap-2 rounded-lg border border-line p-3 sm:grid-cols-2"
                  >
                    <legend>{t(`release.setup.${label}`)}</legend>
                    <label className="grid gap-1">
                      {t("release.setup.tag")}
                      <input
                        required
                        className={fieldClass}
                        name={`${label}-tag`}
                      />
                    </label>
                    <label className="grid gap-1">
                      {t("release.setup.digest")}
                      <input
                        required
                        className={fieldClass}
                        name={`${label}-material`}
                        pattern="[a-f0-9]{64}"
                      />
                    </label>
                  </fieldset>
                ))}
              </>
            ) : null}
            <fieldset className="grid gap-2">
              <legend>{t("release.setup.targets")}</legend>
              {targetIds.map((target) => (
                <div
                  key={target.targetId}
                  className="grid gap-2 rounded-lg border border-line p-3"
                >
                  <label className="flex items-center gap-2">
                    <input
                      checked={selected.includes(target.targetId)}
                      type="checkbox"
                      onChange={(event) =>
                        setSelected(
                          event.currentTarget.checked
                            ? [...selected, target.targetId]
                            : selected.filter((id) => id !== target.targetId),
                        )
                      }
                    />
                    {target.displayName}
                  </label>
                  {target.targetKind === "external_environment" &&
                  selected.includes(target.targetId) ? (
                    <label className="grid gap-1">
                      {t("release.setup.digest")}
                      <input
                        required
                        className={fieldClass}
                        name={`digest-${target.targetId}`}
                        pattern="[a-f0-9]{64}"
                      />
                    </label>
                  ) : null}
                </div>
              ))}
            </fieldset>
            <Button
              className="justify-self-start"
              isDisabled={busy || !selected.length}
              type="submit"
            >
              {t("release.setup.pin")}
            </Button>
          </form>
        </details>
      ) : null}
      {error ? (
        <p className="m-0 text-danger" role="alert">
          {t(error)}
        </p>
      ) : null}
    </div>
  );
}
