"use client";

import type { FormEvent, ReactElement } from "react";

import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { CopyButton } from "@/components/run-transcript/copy-button";
import { SelectField } from "@/components/ui/select-field";
import { LocalTime } from "@/components/ui/local-time";
import { useIsClient } from "@/lib/use-is-client";

const invitationPath = "/api/admin/execution-hosts/invitations";

type Invitation = Readonly<{
  inviteId: string;
  invitation: string;
  instanceOrigin: string;
  expiresAt: string;
  etag: string;
}>;

type Copy = Readonly<
  Record<
    | "title"
    | "hostLabel"
    | "ownerId"
    | "instanceOwner"
    | "generate"
    | "cancel"
    | "expiresAt"
    | "token"
    | "command"
    | "instructions"
    | "installation"
    | "macos"
    | "linux"
    | "windows"
    | "copy"
    | "copied"
    | "releaseInstructions"
    | "refused"
    | "conflict"
    | "failed"
    | "expired"
    | "cancelled",
    string
  >
>;

function responseStatus(response: Response): "refused" | "conflict" | "failed" {
  if (response.status === 401 || response.status === 403) return "refused";
  if (response.status === 409) return "conflict";

  return "failed";
}

export function ExecutionHostInvitation({
  copy,
  owners,
}: {
  owners: readonly { value: string; label: string }[];
  copy: Copy;
}): ReactElement {
  const [label, setLabel] = useState("");
  const [owner, setOwner] = useState("");
  const locale = useLocale();
  const t = useTranslations("adminExecutionHost.invitation");
  const [issued, setIssued] = useState<Invitation | null>(null);
  const [pending, setPending] = useState(false);
  const disabled = !useIsClient() || pending;
  const [message, setMessage] = useState<keyof Copy | null>(null);
  const name = useRef<HTMLInputElement>(null);
  const token = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!issued) {
      if (message === "cancelled" || message === "expired")
        name.current?.focus();

      return;
    }
    token.current?.focus();
    const timeout = setTimeout(
      () => {
        setIssued(null);
        setMessage("expired");
      },
      Math.max(0, Date.parse(issued.expiresAt) - Date.now()),
    );

    return () => clearTimeout(timeout);
  }, [issued, message]);

  async function generate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!owner) return;
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch(invitationPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label,
          owner:
            owner === "instance"
              ? { kind: "instance" }
              : { kind: "personal", userId: owner.slice("personal:".length) },
        }),
        cache: "no-store",
      });

      if (!response.ok) {
        setMessage(responseStatus(response));

        return;
      }
      const etag = response.headers.get("etag");

      if (!etag) throw new Error("The invitation response has no revision");
      const invitation: Omit<Invitation, "etag"> = await response.json();

      setIssued({ ...invitation, etag });
    } catch {
      setMessage("failed");
    } finally {
      setPending(false);
    }
  }

  async function cancel(): Promise<void> {
    if (!issued) return;
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch(
        `${invitationPath}/${encodeURIComponent(issued.inviteId)}`,
        {
          method: "DELETE",
          headers: { "If-Match": issued.etag },
          cache: "no-store",
        },
      );

      setMessage(response.ok ? "cancelled" : responseStatus(response));
      if (response.ok || [401, 403, 409].includes(response.status))
        setIssued(null);
    } catch {
      setMessage("failed");
    } finally {
      setPending(false);
    }
  }

  const guide = `https://docs.imaister.dev/${locale === "ru" ? "ru/" : ""}operations/execution-hosts`;
  const command = issued
    ? `maister-supervisor start --web ${issued.instanceOrigin} --invitation`
    : "";

  return (
    <section className="space-y-3 rounded-[14px] border border-line bg-paper px-5 py-4">
      <h2 className="text-[17px] font-semibold text-ink">{copy.title}</h2>
      <div className="space-y-1 text-sm">
        <a
          className="underline"
          href={
            guide +
            (locale === "ru"
              ? "#установка-проверенного-cli"
              : "#install-the-verified-cli")
          }
          rel="noopener noreferrer"
          target="_blank"
        >
          {copy.installation}
        </a>
        <p className="text-mute">{copy.releaseInstructions}</p>
        <ul className="flex flex-wrap gap-3">
          {(["macos", "linux", "windows"] as const).map((platform) => (
            <li key={platform}>
              <a
                className="underline"
                href={`${guide}#${platform}`}
                rel="noopener noreferrer"
                target="_blank"
              >
                {copy[platform]}
              </a>
            </li>
          ))}
        </ul>
      </div>
      {issued ? (
        <div className="space-y-3 text-sm">
          <div>
            <div>{copy.command}</div>
            <div className="mt-1 flex items-center gap-2">
              <pre className="overflow-x-auto rounded bg-ivory p-2">
                {command}
              </pre>
              <CopyButton
                labels={{ copy: copy.copy, copied: copy.copied }}
                text={command}
              />
            </div>
            <details className="mt-2">
              <summary>{t("legacyCommand")}</summary>
              <code>{`maister-supervisor start --web ${issued.instanceOrigin}`}</code>
            </details>
          </div>
          <p className="text-mute">{copy.instructions}</p>
          <TextField
            readOnly
            autoComplete="off"
            inputRef={token}
            label={copy.token}
            spellCheck={false}
            value={issued.invitation}
            onFocus={(event) => event.target.select()}
          />
          <p className="text-mute">
            {copy.expiresAt} <LocalTime iso={issued.expiresAt} />
          </p>
          <Button
            disabled={disabled}
            type="button"
            onClick={() => void cancel()}
          >
            {copy.cancel}
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-wrap items-end gap-3 text-sm"
          onSubmit={generate}
        >
          <TextField
            required
            disabled={disabled}
            inputRef={name}
            label={copy.hostLabel}
            maxLength={128}
            value={label}
            onChange={setLabel}
          />
          <SelectField
            disabled={disabled}
            label={copy.ownerId}
            options={[
              { value: "instance", label: copy.instanceOwner },
              ...owners.map(({ value, label }) => ({
                value: `personal:${value}`,
                label,
              })),
            ]}
            placeholder={copy.ownerId}
            value={owner}
            onChange={setOwner}
          />
          <Button
            disabled={disabled || !label.trim() || !owner}
            type="submit"
            variant="primary"
          >
            {copy.generate}
          </Button>
        </form>
      )}
      {message && (
        <p
          className="text-sm text-mute"
          role={
            message === "expired" || message === "cancelled"
              ? "status"
              : "alert"
          }
        >
          {copy[message]}
        </p>
      )}
    </section>
  );
}
