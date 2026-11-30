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

import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

type Target = Awaited<
  ReturnType<typeof listSpaceReleaseTargets>
>["items"][number];
type Release = Awaited<ReturnType<typeof getSpaceReleaseSet>>;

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

    const projectId = formValue(form, "projectId");

    if (!projects.some(({ id }) => id === projectId)) {
      setError("errors.generic");

      return;
    }

    void submit(`${basePath}/release-targets`, {
      projectId,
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

    if (!projects.some(({ id }) => id === packageSource)) {
      setError("errors.generic");

      return;
    }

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
            <SelectField
              defaultValue={projects[0]?.id ?? ""}
              label={t("release.setup.project")}
              name="projectId"
              options={projects.map(({ id, name }) => ({
                value: id,
                label: name,
              }))}
            />
            <SelectField
              defaultValue={"dev"}
              label={t("release.setup.environment")}
              name="environment"
              options={tiers.map((item) => ({ value: item, label: item }))}
            />
            <SelectField
              label={t("release.setup.targetKind")}
              options={[
                {
                  value: "external_environment",
                  label: t("release.stepKind.external_deploy"),
                },
                {
                  value: "native_project_package",
                  label: t("release.stepKind.native_package_adopt"),
                },
              ]}
              value={kind}
              onChange={(nextValue) => setKind(nextValue as typeof kind)}
            />
            <TextField
              required
              label={t("release.setup.targetName")}
              maxLength={120}
              name="name"
            />
            <TextField
              required
              label={t("release.setup.targetKey")}
              name="key"
              pattern="[a-z0-9][a-z0-9._\-]{0,63}"
            />
            <TextField
              required
              label={t(
                kind === "native_project_package"
                  ? "release.setup.packageName"
                  : "release.setup.externalRef",
              )}
              maxLength={128}
              name="coordinate"
            />
            <Button
              className="justify-self-start"
              isDisabled={busy}
              size="sm"
              type="submit"
              variant="primary"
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
            <SelectField
              label={t("release.setup.environment")}
              options={tiers.map((item) => ({ value: item, label: item }))}
              value={tier}
              onChange={(nextValue) => {
                setTier(nextValue as typeof tier);
                setSelected([]);
              }}
            />
            <TextField
              required
              defaultValue={previous?.contractVersion ?? "v1"}
              label={t("release.setup.contract")}
              maxLength={64}
              name="contract"
            />
            <SelectField
              required
              label={t("release.setup.packageSource")}
              options={[
                { value: "", label: t("release.setup.chooseProject") },
                ...projects.map(({ id, name }) => ({ value: id, label: name })),
              ]}
              value={packageSource}
              onChange={(nextValue) => setPackageSource(nextValue)}
            />
            {projects.map(({ id, name }) => (
              <fieldset
                key={id}
                className="grid gap-2 rounded-lg border border-line p-3 sm:grid-cols-2"
              >
                <legend>{name}</legend>
                {(["baseline", "candidate"] as const).map((label) => (
                  <TextField
                    key={label}
                    required
                    defaultValue={
                      (label === "baseline"
                        ? previous?.baselineTuple
                        : previous?.candidateTuple
                      )?.pins.find((pin) => pin.projectId === id)?.commitSha
                    }
                    label={t(`release.setup.${label}`)}
                    name={`${label}-${id}`}
                    pattern="[a-f0-9]{40}"
                  />
                ))}
              </fieldset>
            ))}
            {visibleSource ? (
              <>
                <TextField
                  required
                  defaultValue={
                    previous?.candidateTuple.pins.find(
                      (pin) => pin.projectId === visibleSource.id,
                    )?.packageName ?? ""
                  }
                  label={t("release.setup.packageName")}
                  name="packageName"
                />
                {(["baseline", "candidate"] as const).map((label) => (
                  <fieldset
                    key={label}
                    className="grid gap-2 rounded-lg border border-line p-3 sm:grid-cols-2"
                  >
                    <legend>{t(`release.setup.${label}`)}</legend>
                    <TextField
                      required
                      label={t("release.setup.tag")}
                      name={`${label}-tag`}
                    />
                    <TextField
                      required
                      label={t("release.setup.digest")}
                      name={`${label}-material`}
                      pattern="[a-f0-9]{64}"
                    />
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
                  <CheckboxField
                    isSelected={selected.includes(target.targetId)}
                    onChange={(nextValue) =>
                      setSelected(
                        nextValue
                          ? [...selected, target.targetId]
                          : selected.filter((id) => id !== target.targetId),
                      )
                    }
                  >
                    {target.displayName}
                  </CheckboxField>
                  {target.targetKind === "external_environment" &&
                  selected.includes(target.targetId) ? (
                    <TextField
                      required
                      label={t("release.setup.digest")}
                      name={`digest-${target.targetId}`}
                      pattern="[a-f0-9]{64}"
                    />
                  ) : null}
                </div>
              ))}
            </fieldset>
            <Button
              className="justify-self-start"
              isDisabled={busy || !selected.length || !visibleSource}
              size="sm"
              type="submit"
              variant="primary"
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
