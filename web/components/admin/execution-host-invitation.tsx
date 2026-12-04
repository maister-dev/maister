"use client";

import type { FormEvent, ReactElement } from "react";

import { useEffect, useRef, useState } from "react";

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
    | "generate"
    | "cancel"
    | "expiresAt"
    | "token"
    | "command"
    | "instructions"
    | "installation"
    | "releaseBuild"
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
}: {
  copy: Copy;
}): ReactElement {
  const [label, setLabel] = useState("");
  const [ownerId, setOwnerId] = useState("");
  const [buildId, setBuildId] = useState("");
  const [issued, setIssued] = useState<Invitation | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<keyof Copy | null>(null);
  const token = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!issued) return;
    token.current?.focus();
    const timeout = setTimeout(
      () => {
        setIssued(null);
        setMessage("expired");
      },
      Math.max(0, Date.parse(issued.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [issued]);

  async function generate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch(invitationPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label, owner: ownerId.trim()
          ? { kind: "personal", userId: ownerId.trim() } : { kind: "instance" } }),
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

  const commandOrigin = issued?.instanceOrigin.replaceAll("'", `'"'"'`);
  const installBuild = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(buildId)
    ? `'${buildId}'`
    : '"${SUPERVISOR_BUILD_ID:?Set the approved release build UUID}"';

  return (
    <section className="space-y-3 rounded-[14px] border border-line bg-paper px-5 py-4">
      <h2 className="text-[17px] font-semibold text-ink">{copy.title}</h2>
      {issued ? (
        <div className="space-y-3 text-sm">
          <div>
            <div>{copy.installation}</div>
            <p className="text-mute">{copy.releaseInstructions}</p>
            <pre className="mt-1 overflow-x-auto rounded bg-ivory p-2">{`sudo node /path/to/trusted/maister-supervisor.mjs install-service --release-dir /path/to/signed-candidate --verification-key /path/to/trusted-key.pem --build-id ${installBuild}`}</pre>
          </div>
          <p className="text-mute">{copy.instructions}</p>
          <label className="block">
            {copy.token}
            <input
              ref={token}
              readOnly
              onFocus={(event) => event.target.select()}
              value={issued.invitation}
              className="mt-1 block w-full rounded border border-line px-3 py-2 font-mono"
            />
          </label>
          <div>
            <div>{copy.command}</div>
            <pre className="mt-1 overflow-x-auto rounded bg-ivory p-2">{`sudo maister-supervisor enroll --instance '${commandOrigin}' --invitation-stdin --slots 1 < /run/secrets/maister-invitation && sudo maister-supervisor service start`}</pre>
          </div>
          <p className="text-mute">
            {copy.expiresAt}{" "}
            <time dateTime={issued.expiresAt}>
              {new Date(issued.expiresAt).toLocaleTimeString()}
            </time>
          </p>
          <button
            type="button"
            disabled={pending}
            onClick={() => void cancel()}
            className="rounded border border-line px-3 py-2 disabled:opacity-50"
          >
            {copy.cancel}
          </button>
        </div>
      ) : (
        <form
          onSubmit={generate}
          className="flex flex-wrap items-end gap-3 text-sm"
        >
          <label>
            {copy.hostLabel}
            <input
              required
              maxLength={128}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              className="mt-1 block rounded border border-line px-3 py-2"
            />
          </label>
          <label>
            {copy.ownerId}
            <input maxLength={128} value={ownerId} onChange={(event) => setOwnerId(event.target.value)}
              className="mt-1 block rounded border border-line px-3 py-2" />
          </label>
          <label>
            {copy.releaseBuild}
            <input
              value={buildId}
              maxLength={36}
              pattern="[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
              onChange={(event) => setBuildId(event.target.value.trim().toLowerCase())}
              className="mt-1 block rounded border border-line px-3 py-2 font-mono"
            />
          </label>
          <button
            type="submit"
            disabled={pending || !label.trim()}
            className="rounded border border-line px-3 py-2 disabled:opacity-50"
          >
            {copy.generate}
          </button>
        </form>
      )}
      {message && (
        <p role="status" className="text-sm text-mute">
          {copy[message]}
        </p>
      )}
    </section>
  );
}
