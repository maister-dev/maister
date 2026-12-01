"use client";

import type { FormEvent, ReactElement } from "react";
import type { KnowledgeOwnerChoice } from "@/lib/brain/knowledge-owner-selection";
import type { KnowledgeDraft } from "@/lib/brain/knowledge-types";
import type {
  KnowledgeRecordDto,
  KnowledgeWitnessDto,
} from "@/lib/brain/knowledge-read-types";
import type { KnowledgeDelivery } from "./knowledge-client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import {
  knowledgeDeliveryKey,
  sendKnowledgeRequest,
  knowledgeClientErrorKey,
} from "./knowledge-client";

import { SelectField } from "@/components/ui/select-field";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";
import { buttonRecipe } from "@/components/ui/primitives";
import { knowledgeOwnerSelection } from "@/lib/brain/knowledge-owner-selection";
import { KNOWLEDGE_KINDS } from "@/lib/brain/record-types";
import {
  knowledgeProposalInputSchema,
  knowledgeMutationReceiptSchema,
} from "@/lib/brain/knowledge-write-types";
import { knowledgeWitnessSchema } from "@/lib/brain/knowledge-read-types";
import { MaisterError } from "@/lib/errors-core";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { useIsClient } from "@/lib/use-is-client";

type WitnessLink = Readonly<{
  relation: KnowledgeDraft["evidence"][number]["relation"];
  witness: Pick<KnowledgeWitnessDto, "id" | "sourceVersion" | "sha256">;
}>;

function proposalEvidence(
  links: readonly WitnessLink[],
): KnowledgeDraft["evidence"] {
  const evidence: KnowledgeDraft["evidence"] = [];

  for (const { witness, relation } of links) {
    if (
      evidence.some(
        (link) =>
          link.reference.id === witness.id && link.relation === relation,
      )
    )
      continue;
    evidence.push({
      relation,
      reference: {
        kind: "witness",
        id: witness.id,
        ...(witness.sourceVersion === null
          ? {}
          : { version: witness.sourceVersion }),
        ...(witness.sha256 === null ? {} : { sha256: witness.sha256 }),
      },
    });
  }

  return evidence;
}

export function KnowledgeProposalForm({
  owners,
  record,
  inheritedOwner,
}: {
  owners: readonly KnowledgeOwnerChoice[];
  record?: KnowledgeRecordDto;
  inheritedOwner?: KnowledgeOwnerChoice;
}): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const ready = useIsClient();
  const captureDelivery = useRef<KnowledgeDelivery | null>(null);
  const proposalDelivery = useRef<KnowledgeDelivery | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ownerError, setOwnerError] = useState(false);
  const [selectedOwner, setSelectedOwner] = useState("");
  const [witnessId, setWitnessId] = useState("");
  const [witness, setWitness] = useState<KnowledgeWitnessDto | null>(null);
  const [witnessStatus, setWitnessStatus] = useState<
    "idle" | "loading" | "unavailable"
  >("idle");
  const needsWitnessInspection = witnessId.trim() !== "" && witness === null;

  async function inspectWitness() {
    if (!witnessId.trim() || witnessStatus === "loading") return;
    setWitnessStatus("loading");
    setWitness(null);
    try {
      const response = await fetch(
        `/api/knowledge/witnesses/${encodeURIComponent(witnessId.trim())}`,
        { cache: "no-store" },
      );
      const parsed = knowledgeWitnessSchema.safeParse(await response.json());

      if (
        !response.ok ||
        !parsed.success ||
        parsed.data.availability !== "available"
      ) {
        setWitnessStatus("unavailable");

        return;
      }
      setWitness(parsed.data);
      setWitnessStatus("idle");
    } catch {
      setWitnessStatus("unavailable");
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || needsWitnessInspection) return;
    const form = new FormData(event.currentTarget);

    const ownerValue = String(form.get("owner") ?? "");
    const owner =
      record?.owner ??
      inheritedOwner?.owner ??
      (owners.some((option) => option.value === ownerValue)
        ? knowledgeOwnerSelection(ownerValue)
        : null);

    if (!owner) {
      setOwnerError(true);

      return;
    }

    setBusy(true);
    setError(null);
    setOwnerError(false);
    let mutationId = "knowledge-proposal-input";

    try {
      const sourceText = String(form.get("sourceText") ?? "");
      const sourceTitle = String(form.get("sourceTitle") ?? "");
      const links =
        record?.evidence.filter((entry) => "witness" in entry) ?? [];

      if (witness) {
        links.push({
          relation:
            form.get("witnessRelation") === "supports"
              ? "supports"
              : "derived_from",
          witness,
        });
      }

      if (sourceText !== "") {
        if (!sourceTitle.trim())
          throw new MaisterError(
            "CONFIG",
            "A captured source requires a title",
          );
        const capture = { owner, title: sourceTitle, content: sourceText };
        const idempotencyKey = knowledgeDeliveryKey(captureDelivery, capture);

        mutationId = idempotencyKey;
        const witness = await sendKnowledgeRequest(
          "/api/knowledge/sources",
          "POST",
          { ...capture, idempotencyKey },
          knowledgeWitnessSchema,
        );

        links.push({ relation: "supports", witness });
      }
      const evidence = proposalEvidence(links);
      const missing = String(form.get("missingReason") ?? "").trim();
      const missingEvidence = [
        ...(record?.missingEvidence.filter((_entry, index) =>
          form.getAll("retainedMissing").includes(String(index)),
        ) ?? []),
        ...(missing ? [{ state: "absent" as const, reason: missing }] : []),
      ];

      if (evidence.length === 0 && missingEvidence.length === 0)
        throw new MaisterError(
          "CONFIG",
          "Describe the missing evidence explicitly",
        );
      const limitation = String(form.get("limitations") ?? "").trim();
      const draft = {
        title: String(form.get("title") ?? ""),
        kind: String(form.get("kind") ?? ""),
        assertion: String(form.get("assertion") ?? ""),
        basis: String(form.get("basis") ?? ""),
        evidence,
        missingEvidence,
        limitations: [
          ...(record?.limitations.filter((_entry, index) =>
            form.getAll("retainedLimitations").includes(String(index)),
          ) ?? []),
          ...(limitation === "" ? [] : [limitation]),
        ],
      };
      const content = record
        ? {
            ...draft,
            change: "correct" as const,
            recordId: record.id,
            expectedRevision: record.revision,
          }
        : { ...draft, change: "add" as const, owner };
      const idempotencyKey = knowledgeDeliveryKey(proposalDelivery, {
        content,
      });

      mutationId = idempotencyKey;
      const input = knowledgeProposalInputSchema.safeParse({
        content,
        idempotencyKey,
      });

      if (!input.success)
        throw new MaisterError(
          "CONFIG",
          "Check the bounded knowledge proposal fields",
        );
      const receipt = await sendKnowledgeRequest(
        "/api/knowledge/proposals",
        "POST",
        input.data,
        knowledgeMutationReceiptSchema,
      );

      feedback.success({ message: t("title"), mutationId });
      router.push(`/knowledge/proposals/${encodeURIComponent(receipt.id)}`);
    } catch (failure) {
      const message = t(knowledgeClientErrorKey(failure));

      setError(message);
      feedback.error({ message, mutationId });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="max-w-3xl space-y-5 rounded-xl border border-line bg-paper p-5"
      onSubmit={(event) => void submit(event)}
    >
      <fieldset className="space-y-4" disabled={!ready || busy}>
        {record ? (
          <p className="text-[12.5px] text-mute">{t("supportRetained")}</p>
        ) : inheritedOwner ? (
          <p className="text-[12.5px]">
            <span className="text-mute">{t("owner")}</span> ·{" "}
            {inheritedOwner.projectName}
          </p>
        ) : (
          <SelectField
            required
            aria-label={t("owner")}
            errorMessage={ownerError ? t("chooseOwner") : undefined}
            name="owner"
            options={[
              { value: "", label: t("chooseOwner"), disabled: true },
              ...owners.map((owner) => ({
                value: String(owner.value),
                label: owner.projectName ?? t("company"),
              })),
            ]}
            size="sm"
            value={selectedOwner}
            onChange={(nextValue) => {
              setOwnerError(false);
              setSelectedOwner(nextValue);
            }}
          />
        )}
        <TextField
          required
          defaultValue={record?.title ?? ""}
          font="sans"
          label={t("titleLabel")}
          maxLength={256}
          name="title"
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField
            aria-label={t("kind")}
            defaultValue={record?.kind ?? "assertion"}
            name="kind"
            options={[
              ...KNOWLEDGE_KINDS.map((kind) => ({
                value: String(kind),
                label: t(`kindValue.${kind}`),
              })),
            ]}
            size="sm"
          />
          <SelectField
            aria-label={t("basis")}
            defaultValue={record?.basis ?? "inferred"}
            name="basis"
            options={[
              ...["inferred", "observed", "unknown"].map((basis) => ({
                value: String(basis),
                label: t(`state.${basis}`),
              })),
            ]}
            size="sm"
          />
        </div>
        <TextareaField
          required
          aria-label={t("assertion")}
          defaultValue={record?.assertion ?? ""}
          font="sans"
          maxLength={32000}
          name="assertion"
          rows={7}
          size="sm"
        />
        <div className="space-y-2 rounded-lg border border-line p-3">
          <TextField
            disabled={witnessStatus === "loading"}
            label={t("witnessReference")}
            maxLength={128}
            value={witnessId}
            onChange={(value) => {
              setWitnessId(value);
              setWitness(null);
              setWitnessStatus("idle");
            }}
          />
          <Button
            isDisabled={!witnessId.trim()}
            isPending={witnessStatus === "loading"}
            type="button"
            variant="secondary"
            onPress={() => void inspectWitness()}
          >
            {t("inspectWitness")}
          </Button>
          {witnessStatus === "unavailable" ? (
            <p className="text-[12px] text-danger" role="alert">
              {t("unavailable")}
            </p>
          ) : null}
          {needsWitnessInspection ? (
            <p className="text-[12px] text-mute" role="status">
              {t("inspectWitnessBeforeSubmit")}
            </p>
          ) : null}
          {witness ? (
            <div className="space-y-2 text-[12.5px]">
              <Link
                className="font-medium text-amber underline-offset-2 hover:underline"
                href={`/knowledge/witnesses/${encodeURIComponent(witness.id)}`}
              >
                {witness.sourceVersion ?? witness.id}
              </Link>
              <SelectField
                defaultValue="derived_from"
                label={t("evidenceRelation")}
                name="witnessRelation"
                options={[
                  { value: "derived_from", label: t("relation.derived_from") },
                  { value: "supports", label: t("relation.supports") },
                ]}
                size="sm"
              />
            </div>
          ) : null}
        </div>
        <p className="text-[12.5px] text-mute">{t("capturedHint")}</p>
        <TextField
          font="sans"
          label={t("sourceTitle")}
          maxLength={256}
          name="sourceTitle"
        />
        <TextareaField
          aria-label={t("sourceText")}
          font="sans"
          maxLength={32000}
          name="sourceText"
          rows={5}
          size="sm"
        />
        <p className="text-[12.5px] text-mute">{t("missingHint")}</p>
        <TextareaField
          aria-label={t("missingReason")}
          font="sans"
          maxLength={1000}
          name="missingReason"
          rows={2}
          size="sm"
        />
        {record?.missingEvidence.map((entry, index) => (
          <CheckboxField
            key={`missing:${index}`}
            defaultSelected
            name="retainedMissing"
            value={String(index)}
          >{`${t("retainMissing")}: ${entry.reason}`}</CheckboxField>
        ))}
        {record?.limitations.map((entry, index) => (
          <CheckboxField
            key={`limitation:${index}`}
            defaultSelected
            name="retainedLimitations"
            value={String(index)}
          >{`${t("retainLimitation")}: ${entry}`}</CheckboxField>
        ))}
        <TextareaField
          aria-label={t("limitations")}
          font="sans"
          maxLength={1000}
          name="limitations"
          rows={3}
          size="sm"
        />
      </fieldset>
      {error ? (
        <p className="text-[12.5px] text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex items-center gap-3">
        <Button
          isDisabled={
            busy || needsWitnessInspection || (!record && owners.length === 0)
          }
          type="submit"
          variant="primary"
        >
          {t(busy ? "busy" : "submitProposal")}
        </Button>
        <Link
          className={buttonRecipe({ size: "md", variant: "secondary" })}
          href={
            record
              ? `/knowledge/${encodeURIComponent(record.id)}`
              : "/knowledge"
          }
        >
          {t("cancel")}
        </Link>
      </div>
    </form>
  );
}
