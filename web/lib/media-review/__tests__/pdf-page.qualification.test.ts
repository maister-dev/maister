import { createHash } from "node:crypto";

import { expect, it } from "vitest";

import { renderPdfPage } from "../pdf-page";

function twoPagePdf(): Buffer {
  function stream(label: string): string {
    const body = `BT /F1 14 Tf 20 80 Td (${label}) Tj ET`;

    return `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
  }
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("One"),
    stream("Two"),
  ];
  let source = "%PDF-1.7\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(source.length);
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = source.length;
  source += `xref\n0 8\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;

  return Buffer.from(
    `${source}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
    "ascii",
  );
}

it(
  "QL-MRV-03 isolates the PDF decoder and returns only the requested bounded raster page",
  async () => {
    if (process.platform !== "linux" || process.env.MAISTER_QUALIFY_PDF_REVIEW !== "1")
      throw new Error("PDF qualification requires Linux, bubblewrap, Poppler and MAISTER_QUALIFY_PDF_REVIEW=1");
    const pdf = twoPagePdf();
    const signal = AbortSignal.timeout(15_000);
    const first = await renderPdfPage(pdf, 1, signal);
    const second = await renderPdfPage(pdf, 2, signal);

    for (const result of [first, second]) {
      expect(result.pages).toBe(2);
      expect(result.png.subarray(1, 4).toString("ascii")).toBe("PNG");
      expect(result.png.readUInt32BE(16)).toBe(1_600);
      expect(result.png.readUInt32BE(20)).toBe(800);
    }
    expect(createHash("sha256").update(first.png).digest("hex")).not.toBe(
      createHash("sha256").update(second.png).digest("hex"),
    );
    await expect(renderPdfPage(pdf, 3, signal)).rejects.toMatchObject({
      details: { reason: "invalid_media" },
    });
    await expect(
      renderPdfPage(Buffer.from("%PDF-1.7\nmalformed data"), 1, signal),
    ).rejects.toMatchObject({
      details: { reason: "invalid_media" },
    });
    const caller = new AbortController();
    const read = renderPdfPage(pdf, 1, caller.signal);
    caller.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  },
);
