import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { IsolatedTextExtractor } from "./text-extractor";

const extractor = new IsolatedTextExtractor();
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
function docx(xml: string, extra: Record<string, Uint8Array> = {}) {
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "word/document.xml": strToU8(xml),
    ...extra,
  });
}
function pdf(text: string) {
  const stream = text ? `BT /F1 12 Tf 10 100 Td (${text}) Tj ET` : "";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let file = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(file.length);
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = file.length;
  file += `xref\n0 6\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(file);
}
describe("IsolatedTextExtractor", () => {
  it("extracts UTF-8 plain text and Markdown with line locators", async () => {
    expect(
      await extractor.extract(
        "text/markdown",
        Buffer.from("# Notes\nRisk: café"),
      ),
    ).toEqual([{ locator: "Lines 1–2", text: "# Notes\nRisk: café" }]);
  });
  it("extracts an actual PDF page", async () => {
    expect(
      await extractor.extract("application/pdf", pdf("Investment risk")),
    ).toEqual([{ locator: "Page 1", text: "Investment risk" }]);
  });
  it("reports PDFs without text and malformed PDFs", async () => {
    await expect(
      extractor.extract("application/pdf", pdf("")),
    ).rejects.toMatchObject({ code: "NO_TEXT" });
    await expect(
      extractor.extract("application/pdf", Buffer.from("%PDF-broken")),
    ).rejects.toMatchObject({ code: "EXTRACTION_FAILED" });
  });
  it("extracts DOCX runs, paragraphs, breaks and table text without interpreting markup", async () => {
    const file = docx(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Alpha &amp; beta</w:t><w:tab/><w:t>gamma</w:t><w:br/><w:t>delta</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    );
    expect(await extractor.extract(DOCX, file)).toEqual([
      { locator: "Paragraph 1", text: "Alpha & beta\tgamma\ndelta" },
      { locator: "Paragraph 2", text: "Cell" },
    ]);
  });
  it.each([
    '<!DOCTYPE x [<!ENTITY ext SYSTEM "file:///etc/passwd">]><w:document/>',
    "<w:document><broken></w:document>",
  ])("rejects unsafe or malformed XML", async (xml) => {
    await expect(extractor.extract(DOCX, docx(xml))).rejects.toMatchObject({
      code: "EXTRACTION_FAILED",
    });
  });
  it("rejects macros and path traversal archives", async () => {
    for (const name of ["word/vbaProject.bin", "../escape.xml"])
      await expect(
        extractor.extract(
          DOCX,
          docx("<w:document/>", { [name]: strToU8("bad") }),
        ),
      ).rejects.toMatchObject({ code: "EXTRACTION_FAILED" });
  });
  it("rejects ZIP64, encrypted entries, bad CRCs, and oversized expanded archives", async () => {
    const original = Buffer.from(docx("<w:document/>"));
    const central = original.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const zip64 = Buffer.from(original);
    zip64.writeUInt32LE(0xffffffff, central + 24);
    const encrypted = Buffer.from(original);
    encrypted.writeUInt16LE(1, central + 8);
    const crc = Buffer.from(original);
    crc.writeUInt32LE(0, central + 16);
    for (const bytes of [zip64, encrypted, crc]) {
      await expect(extractor.extract(DOCX, bytes)).rejects.toMatchObject({
        code: "EXTRACTION_FAILED",
      });
    }
    const oversized = Buffer.from(original);
    oversized.writeUInt32LE(51 * 1024 * 1024, central + 24);
    await expect(extractor.extract(DOCX, oversized)).rejects.toMatchObject({
      code: "EXTRACTION_LIMIT",
    });
  });
  it("rejects oversized input before starting a parser", async () => {
    await expect(
      extractor.extract("text/plain", Buffer.alloc(10 * 1024 * 1024 + 1)),
    ).rejects.toMatchObject({ code: "EXTRACTION_LIMIT" });
  });
  it("rejects invalid UTF-8, empty text and text beyond the extraction cap", async () => {
    await expect(
      extractor.extract("text/plain", new Uint8Array([255])),
    ).rejects.toMatchObject({ code: "EXTRACTION_FAILED" });
    await expect(
      extractor.extract("text/plain", Buffer.from(" \n")),
    ).rejects.toMatchObject({ code: "NO_TEXT" });
    await expect(
      extractor.extract("text/plain", Buffer.alloc(500001, 65)),
    ).rejects.toMatchObject({ code: "EXTRACTION_LIMIT" });
  });
  it("bounds child duration and omits application secrets and inherited NODE_OPTIONS", async () => {
    const directory = await mkdtemp(join(tmpdir(), "knowledge-parser-"));
    try {
      const scriptPath = join(directory, "parser.mjs");
      await writeFile(
        scriptPath,
        "process.stdin.resume();setInterval(() => {}, 1000)",
      );
      await expect(
        new IsolatedTextExtractor({ scriptPath, timeoutMs: 30 }).extract(
          "text/plain",
          Buffer.from("text"),
        ),
      ).rejects.toMatchObject({ code: "EXTRACTION_FAILED" });
      await writeFile(
        scriptPath,
        'process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify({sections:[{locator:"Test",text:Object.keys(process.env).filter(key=>key!=="__CF_USER_TEXT_ENCODING").sort().join(",")}]})))',
      );
      expect(
        await new IsolatedTextExtractor({ scriptPath }).extract(
          "text/plain",
          Buffer.from("text"),
        ),
      ).toEqual([{ locator: "Test", text: "LANG,NODE_ENV,TZ" }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
