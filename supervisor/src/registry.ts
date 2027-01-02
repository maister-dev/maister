import type { Logger } from "pino";
import type { AcpConnection } from "./acp-connection";
import type { SessionProcess } from "./session-process";

import { conversationSafeLogFields } from "./private-log-fields";
import { EventEmitter } from "node:events";

import { pendingPermissions } from "./pending-permissions";
import { type RuntimeEventPublisher } from "./runtime-event-publisher";
import {
  isOwnedDarwinSessionProcess,
  ownsDarwinSession,
} from "./session-process";
import {
  SupervisorError,
  type SessionCapabilities,
  type SessionEvent,
  type SessionRecord,
} from "./types";

export type SessionEmitter = EventEmitter;

export const SESSION_EVENT_CHANNEL = "session.event";

// M8 T4: when the supervisor initiates an intentional shutdown it
// records the reason (`intentional` for plain DELETE, `checkpoint` for
// graceful checkpoint). Heartbeat reads this on the child's `exit`
// event and propagates it onto `session.exited.reason` so the web tier
// can distinguish operator-cancel runs from sweeper-driven checkpoints.
export type IntentionalReason = "intentional" | "checkpoint" | "fenced";

// ADR-180: a marker for WHICH producer started a checkpoint. It rides
// `session.exited.cause` and no manager decision branches on it; the host reads
// it once — a prompt interrupted by an `outbox_pressure` checkpoint is always
// rejected `session_checkpointed` (ADR-183). It is deliberately not a new
// `IntentionalReason`: the web's SSE decoder validates `reason` against the
// three values above and drops the whole terminal event for anything else,
// hanging the driver on an exit it never sees.
export type IntentionalCause = "permission_cap" | "outbox_pressure";

export type RegistryEntry = {
  record: SessionRecord;
  child: SessionProcess;
  emitter: SessionEmitter;
  intentionalShutdown: boolean;
  intentionalReason?: IntentionalReason;
  intentionalCause?: IntentionalCause;
  checkpointTransportOpen?: boolean;
  eventBuffer: SessionEvent[];
  eventBufferBytes: number;
  connection?: AcpConnection;
  acpSessionId?: string;
};

export type RegisterOptions = {
  connection?: AcpConnection;
  acpSessionId?: string;
  runtimeEventPublisher?: RuntimeEventPublisher;
};

const MAX_EVENT_BUFFER = 1000;
const MAX_EVENT_BUFFER_BYTES = 16 * 1024;

export class SessionRegistry {
  private readonly entries = new Map<string, RegistryEntry>();
  private readonly logger: Logger;
  private readonly canonicallyPersistedEvents = new WeakSet<object>();
  private readonly publicEvents = new WeakMap<SessionEvent, SessionEvent>();

  constructor(logger: Logger) {
    this.logger = logger.child({ component: "registry" });
  }

  register(
    record: SessionRecord,
    child: SessionProcess,
    emitter: SessionEmitter,
    options: RegisterOptions = {},
  ): void {
    if (this.entries.has(record.sessionId)) {
      throw new SupervisorError(
        "PRECONDITION",
        `duplicate sessionId: ${record.sessionId}`,
      );
    }
    if (isOwnedDarwinSessionProcess(child) && !ownsDarwinSession(child, record))
      throw new SupervisorError(
        "PRECONDITION",
        "Darwin process scope and session record differ",
      );

    const entry: RegistryEntry = {
      record,
      child,
      emitter,
      intentionalShutdown: false,
      eventBuffer: [],
      eventBufferBytes: 0,
      connection: options.connection,
      acpSessionId: options.acpSessionId,
    };

    this.entries.set(record.sessionId, entry);
    emitter.on(SESSION_EVENT_CHANNEL, (event: SessionEvent) => {
      if (record.terminalPublished && event.type !== "session.command") {
        throw new SupervisorError(
          "ACP_PROTOCOL",
          "session output arrived after terminal evidence",
          {
            details: { reason: "required_output_incomplete" },
          },
        );
      }
      if (event.type === "session.hook_trip" && event.disposition === "halt")
        record.hookHaltRule ??= event.rule;
      let publicEvent = event;

      if (!this.canonicallyPersistedEvents.delete(event)) {
        options.runtimeEventPublisher?.publishSessionEvent(record, event);
      }
      const contentRef =
        options.runtimeEventPublisher?.sessionContentReference(event);

      if (contentRef)
        publicEvent = {
          type: "session.content",
          eventType: event.type,
          sessionId: event.sessionId,
          monotonicId: event.monotonicId,
          contentRef,
        };
      this.publicEvents.set(event, publicEvent);
      const bytes = Buffer.byteLength(JSON.stringify(publicEvent));

      while (
        entry.eventBuffer.length > 0 &&
        (entry.eventBuffer.length >= MAX_EVENT_BUFFER ||
          entry.eventBufferBytes + bytes > MAX_EVENT_BUFFER_BYTES)
      ) {
        entry.eventBufferBytes -= Buffer.byteLength(
          JSON.stringify(entry.eventBuffer.shift()),
        );
      }
      if (bytes <= MAX_EVENT_BUFFER_BYTES) {
        entry.eventBuffer.push(publicEvent);
        entry.eventBufferBytes += bytes;
      }
      if (event.type === "session.exited" || event.type === "session.crashed") {
        record.terminalPublished = true;
        pendingPermissions.purgeSession(record.sessionId);
      }
    });
    this.logger.debug(
      conversationSafeLogFields(record.purpose, { sessionId: record.sessionId, runId: record.runId, pid: record.pid }),
      "register",
    );
  }

  attachAcp(
    sessionId: string,
    connection: AcpConnection,
    acpSessionId: string,
    capabilities?: SessionCapabilities,
  ): void {
    const entry = this.entries.get(sessionId);

    if (!entry) {
      throw new SupervisorError(
        "PRECONDITION",
        `unknown sessionId: ${sessionId}`,
      );
    }

    entry.connection = connection;
    entry.acpSessionId = acpSessionId;
    if (capabilities) entry.record.capabilities = capabilities;
  }

  markIntentionalShutdown(
    sessionId: string,
    reason: IntentionalReason = "intentional",
    cause?: IntentionalCause,
  ): boolean {
    const entry = this.entries.get(sessionId);

    if (!entry) return false;

    if (reason === "checkpoint" && entry.intentionalReason !== "checkpoint")
      entry.checkpointTransportOpen =
        entry.connection?.signal?.aborted === false;
    entry.intentionalShutdown = true;
    entry.record.intentionalStopRequested = true;
    // A second checkpoint of the same session (the web sweeper racing the
    // host's own teardown) must not erase the cause that started it.
    entry.intentionalCause =
      cause ??
      (entry.intentionalReason === reason ? entry.intentionalCause : undefined);
    entry.intentionalReason = reason;

    return true;
  }

  get(sessionId: string): RegistryEntry | undefined {
    return this.entries.get(sessionId);
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  list(): SessionRecord[] {
    return Array.from(this.entries.values(), (entry) => entry.record);
  }

  remove(sessionId: string, reason: string): boolean {
    const record = this.entries.get(sessionId)?.record;
    const removed = this.entries.delete(sessionId);

    if (removed && record) {
      this.logger.debug(conversationSafeLogFields(record.purpose, { sessionId, reason }), "remove");
    }

    return removed;
  }

  clear(reason: string): void {
    const records = this.list();

    this.entries.clear();
    for (const record of records) {
      const { sessionId } = record;
      pendingPermissions.purgeSession(sessionId);
      this.logger.debug(conversationSafeLogFields(record.purpose, { sessionId, reason }), "remove");
    }
  }

  size(): number {
    return this.entries.size;
  }

  forEach(cb: (entry: RegistryEntry) => void): void {
    for (const entry of this.entries.values()) {
      cb(entry);
    }
  }

  emit(sessionId: string, event: SessionEvent): boolean {
    const entry = this.entries.get(sessionId);

    if (!entry) return false;

    entry.emitter.emit(SESSION_EVENT_CHANNEL, event);

    return true;
  }

  emitCanonicallyPersisted(sessionId: string, event: SessionEvent): boolean {
    const entry = this.entries.get(sessionId);

    if (!entry) return false;

    this.canonicallyPersistedEvents.add(event);
    entry.emitter.emit(SESSION_EVENT_CHANNEL, event);

    return true;
  }

  snapshotEvents(sessionId: string): SessionEvent[] {
    const entry = this.entries.get(sessionId);

    return entry ? [...entry.eventBuffer] : [];
  }

  subscribe(
    sessionId: string,
    listener: (event: SessionEvent) => void,
  ): () => void {
    const entry = this.entries.get(sessionId);

    if (!entry) {
      throw new SupervisorError(
        "PRECONDITION",
        `unknown sessionId: ${sessionId}`,
      );
    }

    const publicListener = (event: SessionEvent): void =>
      listener(this.publicEvents.get(event) ?? event);

    entry.emitter.on(SESSION_EVENT_CHANNEL, publicListener);

    return () => {
      entry.emitter.off(SESSION_EVENT_CHANNEL, publicListener);
    };
  }
}
