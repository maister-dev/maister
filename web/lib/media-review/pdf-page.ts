import "server-only";

import { spawn } from "node:child_process";

import { MaisterError } from "@/lib/errors";

const maxBytes = 8 * 1024 * 1024;
const maxPage = 32;
const maxPixels = 1_600;
const maxRasterBytes = 3 * 1024 * 1024;
const timeoutMs = 3_000;
let inFlight = 0;

function invalidPdf(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The PDF is invalid or exceeds the review limits",
    {
      details: { reason: "invalid_media" },
    },
  );
}

function rendererUnavailable(): MaisterError {
  return new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The isolated PDF renderer is unavailable",
    {
      details: { reason: "pdf_renderer_unavailable" },
    },
  );
}

function invokePdfRenderer(
  tool: "pdfinfo" | "pdftoppm",
  args: readonly string[],
  input: Buffer,
  outputLimit: number,
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();

  return new Promise((resolve, reject) => {
    const requestSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(timeoutMs),
    ]);
    const child = spawn(
      "/usr/bin/bwrap",
      [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--ro-bind-try",
        "/etc/fonts",
        "/etc/fonts",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--chdir",
        "/tmp",
        "--",
        "/usr/bin/prlimit",
        "--as=268435456",
        "--cpu=3",
        "--",
        `/usr/bin/${tool}`,
        ...args,
      ],
      {
        env: { NODE_ENV: "production", LC_ALL: "C", XDG_CACHE_HOME: "/tmp" },
        stdio: ["pipe", "pipe", "pipe"],
        signal: requestSignal,
        killSignal: "SIGKILL",
      },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: unknown;
    let diagnostics = "";
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > outputLimit) {
        failure = invalidPdf();
        child.kill("SIGKILL");
      } else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!diagnostics) diagnostics = chunk.subarray(0, 512).toString("ascii");
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure ??= signal.aborted
        ? signal.reason
        : error.code === "ABORT_ERR"
          ? invalidPdf()
          : rendererUnavailable();
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") failure ??= error;
    });
    child.once("close", (code) => {
      if (failure) reject(failure);
      else if (code === 0 && size > 0) resolve(Buffer.concat(chunks, size));
      else if (/^(bwrap|prlimit):/u.test(diagnostics))
        reject(rendererUnavailable());
      else reject(invalidPdf());
    });
    child.stdin.end(input);
  });
}

/** Produce one inert page of an authorized, integrity-checked PDF. */
export async function renderPdfPage(
  bytes: Buffer,
  page: number,
  signal: AbortSignal,
): Promise<{ png: Buffer; pages: number }> {
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > maxPage ||
    bytes.byteLength > maxBytes ||
    !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
  )
    throw invalidPdf();
  if (process.platform !== "linux" || inFlight >= 2)
    throw rendererUnavailable();

  inFlight++;
  try {
    const info = await invokePdfRenderer(
      "pdfinfo",
      ["-"],
      bytes,
      16_384,
      signal,
    );
    const pages = Number(/^Pages:\s*(\d+)$/mu.exec(info.toString("utf8"))?.[1]);
    if (!Number.isSafeInteger(pages) || pages < page || pages > maxPage)
      throw invalidPdf();
    const number = String(page);
    const png = await invokePdfRenderer(
      "pdftoppm",
      [
        "-f",
        number,
        "-l",
        number,
        "-singlefile",
        "-scale-to",
        String(maxPixels),
        "-png",
        "-",
      ],
      bytes,
      maxRasterBytes,
      signal,
    );

    return { png, pages };
  } finally {
    inFlight--;
  }
}
