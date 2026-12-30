"use client";

import type { ReactElement } from "react";
import type { AnswerV1 } from "@/lib/agent-conversations/answer";
import type { AuthorizedSource } from "./conversation-request";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { ModalSurface } from "@/components/ui/modal";

import { useAgentWorkRead } from "./use-agent-work-read";

type Citation = AnswerV1["facts"][number]["citations"][number];

function SourceView({
  endpoint,
  citation,
  onUnavailable,
}: {
  endpoint: string;
  citation: Citation;
  onUnavailable: () => void;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const read = useAgentWorkRead<AuthorizedSource>(
    `${endpoint}/sources/${encodeURIComponent(citation.handle)}`,
    undefined,
    onUnavailable,
  );

  if (read.kind === "pending") return <p role="status">{t("loading")}</p>;
  if (read.kind !== "ready" || read.value.handle !== citation.handle)
    return <p role="alert">{t("error.unavailable")}</p>;
  const source = read.value;
  const span = citation.span;
  const text = [...(source.excerpt ?? "")];
  const href = source.href;

  return (
    <section
      className="space-y-3 text-sm wrap-anywhere"
      data-testid="conversation-source"
    >
      <h3 className="font-semibold">
        {t(`source.${source.kind}`)} · {source.label}
      </h3>
      <p>
        {source.provenance} {source.author}{" "}
        {source.recordedAt ? <LocalTime iso={source.recordedAt} /> : null}
      </p>
      {source.revision ? (
        <p>
          {t("revision")} <code>{source.revision}</code> {source.range}
        </p>
      ) : null}
      {source.excerpt ? (
        <blockquote className="border-l-2 border-amber pl-3 whitespace-pre-wrap">
          {span ? (
            <>
              {text.slice(0, span.start).join("")}
              <mark>{text.slice(span.start, span.end).join("")}</mark>
              {text.slice(span.end).join("")}
            </>
          ) : (
            source.excerpt
          )}
        </blockquote>
      ) : (
        <p>{t("missing")}</p>
      )}
      {source.memoryEvidence.map((state) => (
        <p key={state}>{t(`memory.${state}`)}</p>
      ))}
      {source.truncated ? <p>{t("truncated")}</p> : null}
      {source.limitation ? <p>{source.limitation}</p> : null}
      {href && /^\/(?!\/)/u.test(href) && !href.includes("\\") ? (
        <Link className="underline" href={href} prefetch={false}>
          {t("openSource")}
        </Link>
      ) : null}
    </section>
  );
}

export function ConversationAnswer({
  answer,
  endpoint,
  onUnavailable,
}: {
  answer: AnswerV1;
  endpoint: string;
  onUnavailable: () => void;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const [citation, setCitation] = useState<Citation | null>(null);

  return (
    <section
      className="space-y-3 text-sm wrap-anywhere"
      data-testid="conversation-answer"
    >
      {(["facts", "rationale", "interpretations", "suggestions"] as const).map(
        (section) =>
          answer[section].length ? (
            <div key={section}>
              <h4 className="font-semibold">{t(section)}</h4>
              <ul className="space-y-1">
                {answer[section].map((claim, index) => (
                  <li key={index} className="whitespace-pre-wrap">
                    {claim.text}{" "}
                    {claim.citations.map((entry, position) => (
                      <Button
                        key={position}
                        aria-label={t("showSource", { handle: entry.handle })}
                        data-testid="conversation-citation"
                        size="sm"
                        onClick={() => setCitation(entry)}
                      >
                        {entry.handle}
                      </Button>
                    ))}
                  </li>
                ))}
              </ul>
            </div>
          ) : null,
      )}
      {answer.missingEvidence.length ? (
        <div>
          <h4 className="font-semibold">{t("missingEvidence")}</h4>
          <ul>
            {answer.missingEvidence.map((gap, index) => (
              <li key={index}>{gap}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {answer.generalAdvice ? (
        <p>
          {t("advice")} · {answer.generalAdvice}
        </p>
      ) : null}
      {answer.clarification ? (
        <p>
          {t("clarification")} · {answer.clarification}
        </p>
      ) : null}
      {citation ? (
        <ModalSurface
          isOpen
          closeLabel={t("close")}
          title={t("showSource", { handle: citation.handle })}
          onClose={() => setCitation(null)}
        >
          <SourceView
            citation={citation}
            endpoint={endpoint}
            onUnavailable={onUnavailable}
          />
        </ModalSurface>
      ) : null}
    </section>
  );
}
