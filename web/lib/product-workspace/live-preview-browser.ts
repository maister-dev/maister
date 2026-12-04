import "server-only";

import type { Browser, BrowserContext, Page, WebSocketRoute } from "playwright-core";
import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";

import pino from "pino";
import sharp from "sharp";
import { z } from "zod";

import { isLivePreviewPath, LIVE_PREVIEW_MAX_REQUEST_BYTES } from "../../../runtime/live-preview-profile";
import { MaisterError } from "@/lib/errors";
import {
  connectLivePreviewSocket, getAuthorizedLivePreview, relayLivePreviewRequest, touchLivePreview,
} from "@/lib/execution-host/live-preview-leases";

const APP_ORIGIN = "http://maister-live-preview.invalid";
const MAX_SESSIONS = 6;
const MAX_SOCKET_QUEUE = 16;
const MAX_SOCKET_MESSAGE = 48 * 1024;
const MAX_PENDING_INPUTS = 3;
const SESSION_IDLE_MS = 5 * 60_000;
const SESSION_SWEEP_MS = 5_000;
const POINTER_TARGET_RADIUS = 24;
const log = pino({ name: "live-preview-browser", level: process.env.LOG_LEVEL ?? "info" });
const coordinate = z.number().int().min(0).max(1600);
const viewportSchema = z.strictObject({
  width: z.number().int().min(320).max(1440),
  height: z.number().int().min(320).max(1000),
});
export const livePreviewInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("navigate"), path: z.string().refine(isLivePreviewPath) }),
  z.strictObject({ type: z.literal("refresh") }),
  z.strictObject({ type: z.literal("resize"), viewport: viewportSchema }),
  z.strictObject({ type: z.literal("click"), frameId: z.guid(), x: coordinate, y: coordinate }),
  z.strictObject({ type: z.literal("type"), text: z.string().min(1).max(1000) }),
  z.strictObject({ type: z.literal("key"), key: z.enum(["Tab", "Shift+Tab", "Enter", "Escape", "Backspace", "ArrowDown", "ArrowUp"]) }),
  z.strictObject({ type: z.literal("scroll"), frameId: z.guid(), x: coordinate, y: coordinate,
    deltaX: z.number().int().min(-2000).max(2000), deltaY: z.number().int().min(-2000).max(2000) }),
]);
export type LivePreviewInput = z.infer<typeof livePreviewInput>;
type Viewport = z.infer<typeof viewportSchema>;
type FrameGeometry = Readonly<{
  viewport: Viewport;
  path: string;
  documentRevision: number;
}>;
type Frame = FrameGeometry & Readonly<{ id: string; png: Buffer; digest: string }>;
type BrowserOwner = Readonly<{ runId: string; leaseId: string; userId: string }>;
type BrowserSession = {
  id: string;
  owner: BrowserOwner;
  context: BrowserContext;
  page: Page;
  documentRevision: number;
  frame?: Frame;
  previous?: Frame;
  lastAccess: number;
  capture: Promise<Frame> | null;
  writes: Promise<unknown>;
  pendingInputs: number;
  closing?: Promise<void>;
};
type Broker = { browser?: Promise<Browser>; sessions: Map<string, BrowserSession>; pending: number; sweep?: NodeJS.Timeout };
const KEY = Symbol.for("maister.live-preview-browsers");

function broker(): Broker {
  const scope = globalThis as unknown as Record<symbol, Broker>;
  return (scope[KEY] ??= { sessions: new Map(), pending: 0 });
}

function unavailable(message = "Live preview browser is unavailable"): never {
  throw new MaisterError("PRECONDITION", message, { details: { reason: "resource_unavailable" } });
}

async function browserForSessions(): Promise<Browser> {
  const store = broker();
  if (store.browser) return store.browser;
  const remote = process.env.MAISTER_LIVE_PREVIEW_BROWSER_ENDPOINT;
  if (!remote && process.env.MAISTER_LIVE_PREVIEW_LOCAL_BROWSER !== "1")
    return unavailable("Configure the isolated live preview browser");
  const connect = async () => {
    const { chromium } = await import("playwright-core");
    if (!remote) return chromium.launch({ headless: true });
    const endpoint = new URL(remote);
    if (!(endpoint.protocol === "wss:" || (endpoint.protocol === "ws:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))) ||
        endpoint.username || endpoint.password)
      throw new MaisterError("CONFIG", "Live preview browser endpoint must use a protected WebSocket");
    return chromium.connect(endpoint.toString(), { timeout: 10000 });
  };
  store.browser = connect().then((browser) => {
    browser.on("disconnected", () => { store.sessions.clear(); store.browser = undefined; });
    return browser;
  }).catch((error: unknown) => { store.browser = undefined; throw error; });
  return store.browser;
}

function ownerMatches(session: BrowserSession, input: BrowserOwner): boolean {
  return session.owner.runId === input.runId && session.owner.leaseId === input.leaseId && session.owner.userId === input.userId;
}

function dispose(session: BrowserSession): Promise<void> {
  return (session.closing ??= session.context.close().then(() => {
    broker().sessions.delete(session.id);
  }).finally(() => {
    session.closing = undefined;
  }));
}

function scheduleSessionSweep(db: Db, store: Broker): void {
  if (store.sweep || !store.sessions.size) return;
  store.sweep = setTimeout(() => {
    void Promise.all([...store.sessions.values()].map(async (session) => {
      const { owner, id } = session;
      try {
        if (session.lastAccess + SESSION_IDLE_MS > Date.now()) {
          await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
          return;
        }
      } catch (error) {
        log.debug({ browserSessionId: id, leaseId: owner.leaseId, errorKind: error instanceof Error ? error.name : null },
          "live-preview-browser-authority-ended");
      }
      try {
        await dispose(session);
        log.debug({ browserSessionId: id, leaseId: owner.leaseId }, "live-preview-browser-reaped");
      } catch (error) {
        log.warn({ browserSessionId: id, leaseId: owner.leaseId, errorKind: error instanceof Error ? error.name : null },
          "live-preview-browser-close-deferred");
      }
    })).finally(() => {
      store.sweep = undefined;
      scheduleSessionSweep(db, store);
    });
  }, SESSION_SWEEP_MS);
  store.sweep.unref();
}

async function ownedSession(db: Db, id: string, owner: BrowserOwner) {
  const session = broker().sessions.get(id);
  if (!session || session.closing || !ownerMatches(session, owner)) return unavailable();
  try {
    await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
  } catch (error) {
    await dispose(session);
    throw error;
  }
  if (session.closing || !broker().sessions.has(id)) return unavailable();
  session.lastAccess = Date.now();
  return session;
}

function view(frame: Frame) {
  return { frameId: frame.id, viewport: frame.viewport, path: frame.path };
}

function retainedFrame(session: BrowserSession, id: string): Frame | undefined {
  return [session.frame, session.previous].find((frame) => frame?.id === id);
}

function sameFrameGeometry(first: FrameGeometry, second: FrameGeometry): boolean {
  return (
    first.documentRevision === second.documentRevision &&
    first.path === second.path &&
    first.viewport.width === second.viewport.width &&
    first.viewport.height === second.viewport.height
  );
}

async function matchesPointerTarget(
  displayed: Frame | undefined,
  current: Frame,
  point: Readonly<{ x: number; y: number }>,
): Promise<boolean> {
  const { width, height } = current.viewport;
  const { x, y } = point;

  if (
    !displayed ||
    !sameFrameGeometry(displayed, current) ||
    x < 0 ||
    y < 0 ||
    x >= width ||
    y >= height
  ) return false;
  if (displayed.digest === current.digest) return true;

  const left = Math.max(0, x - POINTER_TARGET_RADIUS);
  const top = Math.max(0, y - POINTER_TARGET_RADIUS);
  const region = {
    left,
    top,
    width: Math.min(width, x + POINTER_TARGET_RADIUS + 1) - left,
    height: Math.min(height, y + POINTER_TARGET_RADIUS + 1) - top,
  };
  const pixels = (png: Buffer) =>
    sharp(png, { limitInputPixels: width * height }).extract(region).raw().toBuffer();
  const [expected, observed] = await Promise.all([
    pixels(displayed.png),
    pixels(current.png),
  ]);

  return expected.equals(observed);
}

export class StaleLivePreviewFrameError extends MaisterError {
  constructor(readonly frame: ReturnType<typeof view>) {
    super("CONFLICT", "The preview frame changed. Review the current frame before trying again", {
      details: { reason: "stale_live_preview_frame" },
    });
    this.name = "StaleLivePreviewFrameError";
    Object.setPrototypeOf(this, StaleLivePreviewFrameError.prototype);
  }
}

async function captureFrame(session: BrowserSession): Promise<Frame> {
  if (session.capture) return session.capture;
  session.capture = (async () => {
    const { documentRevision, page } = session;
    const viewport = viewportSchema.parse(page.viewportSize());
    const png = await page.screenshot({ type: "png", scale: "css", timeout: 4000 });
    if (png.length > 4 * 1024 * 1024) return unavailable("Current preview frame exceeds the screenshot budget");
    const digest = createHash("sha256").update(png).digest("hex");
    const current = new URL(page.url());
    const geometry = { viewport, documentRevision, path: current.pathname + current.search };
    if (session.frame?.digest === digest && sameFrameGeometry(session.frame, geometry)) return session.frame;
    const frame = { id: randomUUID(), png, digest, ...geometry };
    session.previous = session.frame;
    session.frame = frame;
    return frame;
  })();
  try {
    return await session.capture;
  } finally {
    session.capture = null;
  }
}

async function bridgeLivePreviewSocket(db: Db, owner: BrowserOwner, socket: WebSocketRoute) {
  const url = new URL(socket.url());
  const path = url.pathname + url.search;
  if (url.protocol !== "ws:" || url.host !== new URL(APP_ORIGIN).host || !isLivePreviewPath(path)) {
    socket.close({ code: 1008, reason: "Socket is outside this live preview" });
    return;
  }
  let active = true;
  socket.onClose(() => { active = false; });
  const authorize = () => getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
  try {
    const connection = await connectLivePreviewSocket(db, await authorize(), path);
    let cursor = 0;
    let pending = Promise.resolve();
    let queued = 0;
    socket.onMessage((message) => {
      if (!active) return;
      if (queued >= MAX_SOCKET_QUEUE || Buffer.byteLength(message) > MAX_SOCKET_MESSAGE) {
        active = false;
        socket.close({ code: 1009, reason: "Live preview socket budget exhausted" });
        return;
      }
      queued++;
      pending = pending.then(async () => {
        if (!active) return;
        await authorize();
        const frame = typeof message === "string" ? { type: "text" as const, value: message } :
          { type: "binary" as const, value: message.toString("base64") };
        await connection.write(frame);
      }).catch(() => {
        active = false;
        socket.close({ code: 1011, reason: "Live preview socket closed" });
      }).finally(() => { queued--; });
    });
    try {
      while (active) {
        await authorize();
        const { closed, frames } = await connection.read(cursor);
        await authorize();
        for (const frame of frames) {
          if (!active) return;
          socket.send(frame.type === "text" ? frame.value : Buffer.from(frame.value, "base64"));
          cursor = frame.seq;
        }
        if (closed) return;
      }
    } finally {
      await connection.close();
    }
  } catch {
    if (active) socket.close({ code: 1011, reason: "Live preview socket closed" });
  } finally {
    if (active) socket.close();
  }
}

export async function openLivePreviewBrowser(db: Db, owner: BrowserOwner) {
  await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
  const store = broker();
  if (store.sessions.size + store.pending >= MAX_SESSIONS)
    throw new MaisterError("CONFLICT", "Every live preview browser slot is occupied");
  store.pending++;
  let context: BrowserContext | undefined;
  try {
    const browser = await browserForSessions();
    context = await browser.newContext({
      viewport: { width: 1024, height: 640 },
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const relativePath = url.pathname + url.search;
      const body = request.postDataBuffer();
      if (url.origin !== APP_ORIGIN || !isLivePreviewPath(relativePath) ||
          (body && body.length > LIVE_PREVIEW_MAX_REQUEST_BYTES)) {
        await route.abort("blockedbyclient");
        return;
      }
      try {
        const lease = await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
        const response = await relayLivePreviewRequest(db, lease, {
          path: relativePath, method: request.method(),
          contentType: request.headers()["content-type"], body: body?.toString("base64"),
        });
        await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
        const headers: Record<string, string> = {};
        if (response.type) headers["content-type"] = response.type;
        if (response.location) {
          const destination = new URL(response.location, url);
          if (destination.origin !== APP_ORIGIN || !isLivePreviewPath(destination.pathname + destination.search)) {
            await route.abort("blockedbyclient");
            return;
          }
          headers.location = destination.toString();
        }
        await route.fulfill({ status: response.status, headers, body: Buffer.from(response.bytes, "base64") });
      } catch {
        await route.abort("failed");
      }
    });
    await context.routeWebSocket("**/*", (socket) => { void bridgeLivePreviewSocket(db, owner, socket); });
    const page = await context.newPage();
    const session: BrowserSession = {
      id: randomUUID(), owner, context, page, documentRevision: 0, lastAccess: Date.now(),
      capture: null, writes: Promise.resolve(), pendingInputs: 0,
    };
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) session.documentRevision++;
    });
    await page.goto(APP_ORIGIN + "/", { waitUntil: "domcontentloaded", timeout: 12000 });
    const frame = await captureFrame(session);
    await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
    store.sessions.set(session.id, session);
    scheduleSessionSweep(db, store);
    return { sessionId: session.id, ...view(frame) };
  } catch (error) {
    await context?.close();
    throw error;
  } finally {
    store.pending--;
  }
}

export async function inputLivePreviewBrowser(db: Db, owner: BrowserOwner, id: string, action: LivePreviewInput) {
  const session = await ownedSession(db, id, owner);
  if (session.pendingInputs >= MAX_PENDING_INPUTS)
    throw new MaisterError("CONFLICT", "The live preview input queue is occupied");
  session.pendingInputs++;
  const { page } = session;
  const result = session.writes.then(async () => {
    await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
    if (action.type === "click" || action.type === "scroll") {
      const displayed = retainedFrame(session, action.frameId);
      if (session.capture) await session.capture;
      const current = await captureFrame(session);
      const matches = await matchesPointerTarget(displayed, current, action);
      await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
      if (!matches || current.documentRevision !== session.documentRevision) {
        log.debug({ runId: owner.runId, leaseId: owner.leaseId, action: action.type }, "live-preview-stale-input-refused");
        throw new StaleLivePreviewFrameError(view(current));
      }
    }
    switch (action.type) {
      case "navigate": await page.goto(APP_ORIGIN + action.path, { waitUntil: "domcontentloaded", timeout: 12000 }); break;
      case "refresh": await page.reload({ waitUntil: "domcontentloaded", timeout: 12000 }); break;
      case "resize": await page.setViewportSize(action.viewport); break;
      case "click": await page.mouse.click(action.x, action.y); break;
      case "type": await page.keyboard.insertText(action.text); break;
      case "key": await page.keyboard.press(action.key); break;
      case "scroll": await page.mouse.move(action.x, action.y); await page.mouse.wheel(action.deltaX, action.deltaY); break;
    }
    await touchLivePreview(db, owner.leaseId);
    const current = await captureFrame(session);
    await getAuthorizedLivePreview(db, owner.runId, owner.leaseId, owner.userId);
    return view(current);
  }).finally(() => { session.pendingInputs--; });
  session.writes = result.catch(() => undefined);
  return result;
}

export async function readLivePreviewFrame(db: Db, owner: BrowserOwner, id: string, frameId: string) {
  const session = await ownedSession(db, id, owner);
  const frame = retainedFrame(session, frameId);
  if (!frame) return unavailable("This displayed frame expired. Capture the current frame");
  return frame;
}

export async function closeLivePreviewBrowser(db: Db, owner: BrowserOwner, id: string) {
  const session = await ownedSession(db, id, owner);
  await dispose(session);
}

export async function livePreviewFrameEvents(db: Db, owner: BrowserOwner, id: string, signal: AbortSignal) {
  const session = await ownedSession(db, id, owner);
  const encoder = new TextEncoder();
  let timer: NodeJS.Timeout | undefined;
  let lastId: string | undefined;
  let stopped = false;
  let abortStream: (() => void) | undefined;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    if (abortStream) signal.removeEventListener("abort", abortStream);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      abortStream = () => { stop(); controller.close(); };
      if (signal.aborted) { abortStream(); return; }
      signal.addEventListener("abort", abortStream, { once: true });
      const write = async () => {
        if (stopped) return;
        try {
          const current = await ownedSession(db, id, owner);
          await current.writes;
          const frame = await captureFrame(session);
          await ownedSession(db, id, owner);
          if (!stopped && (controller.desiredSize ?? 0) > 0 && frame.id !== lastId) {
            lastId = frame.id;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(view(frame))}\n\n`));
          }
        } catch {
          if (!stopped) {
            stop();
            controller.close();
          }
          return;
        }
        if (!stopped) timer = setTimeout(() => void write(), 900);
      };
      void write();
    },
    cancel: stop,
  });
}
