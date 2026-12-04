import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { MAX_UPLOAD_BYTES, validateDocument } from "./validate-document";

const documentParts = {
  "[Content_Types].xml": strToU8(
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  ),
  "word/document.xml": strToU8(
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Research memo</w:t></w:r></w:p></w:body></w:document>',
  ),
};
function docx(extra: Record<string, Uint8Array> = {}) {
  return Buffer.from(zipSync({ ...documentParts, ...extra }));
}
function centralEntries(archive: Buffer) {
  const end = archive.length - 22;
  const entries: number[] = [];
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index++) {
    entries.push(offset);
    offset +=
      46 +
      archive.readUInt16LE(offset + 28) +
      archive.readUInt16LE(offset + 30) +
      archive.readUInt16LE(offset + 32);
  }
  return entries;
}
function reject(filename: string, bytes: Uint8Array, status = 415) {
  expect(() => validateDocument(filename, bytes)).toThrow(
    expect.objectContaining({ name: "KnowledgeError", status }),
  );
}

describe("document intake validation", () => {
  it.each([
    ["notes.txt", "text/plain"],
    ["notes.md", "text/markdown"],
    ["NOTES.MD", "text/markdown"],
  ])("accepts UTF-8 text in %s", (filename, mediaType) => {
    expect(
      validateDocument(filename, strToU8("# Résumé\n研究\tNotes\r\n")),
    ).toEqual({ filename, mediaType });
  });

  it("normalizes path and control characters out of filenames", () => {
    expect(
      validateDocument("C:\\uploads\\ memo\u0000.txt ", strToU8("Memo")),
    ).toEqual({ filename: "memo.txt", mediaType: "text/plain" });
  });

  it.each([new Uint8Array([0xff, 0xfe]), new Uint8Array([0, 1, 2])])(
    "rejects invalid UTF-8 or binary control bytes in text",
    (bytes) => {
      reject("memo.txt", bytes);
    },
  );

  it("accepts a minimal PDF intake signature without claiming full PDF parsing", () => {
    const bytes = strToU8(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
    );
    expect(validateDocument("memo.pdf", bytes)).toEqual({
      filename: "memo.pdf",
      mediaType: "application/pdf",
    });
  });

  it.each([
    "%PDF-1.4\ntruncated",
    "not a PDF\n%%EOF",
    "%PDF-1.4\ntrailer << /Encrypt 5 0 R >>\n%%EOF",
  ])("rejects truncated, spoofed or encrypted PDFs", (text) => {
    reject("memo.pdf", strToU8(text));
  });

  it("accepts a real DOCX archive containing required document parts", () => {
    expect(validateDocument("memo.docx", docx())).toEqual({
      filename: "memo.docx",
      mediaType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  });

  it("rejects generic ZIP archives renamed as DOCX", () => {
    reject("memo.docx", zipSync({ "memo.txt": strToU8("Memo") }));
    reject("memo.docx", new Uint8Array([0x50, 0x4b, 3, 4]));
  });

  it("rejects encryption declared by any central-directory entry", () => {
    const archive = docx();
    const entries = centralEntries(archive);
    const last = entries.at(-1);
    if (last === undefined) throw new Error("Missing archive fixture entry");
    archive.writeUInt16LE(archive.readUInt16LE(last + 8) | 1, last + 8);
    reject("memo.docx", archive);
  });

  it.each(["../secret.xml", "/secret.xml", "word/vbaProject.bin"])(
    "rejects unsafe or macro archive entry %s",
    (name) => {
      reject("memo.docx", docx({ [name]: strToU8("unsafe") }));
    },
  );

  it("rejects duplicate archive entry names", () => {
    const archive = docx({ "word/duplicat.xml": strToU8("duplicate") });
    const entry = centralEntries(archive).find((offset) => {
      const size = archive.readUInt16LE(offset + 28);
      return (
        archive.subarray(offset + 46, offset + 46 + size).toString() ===
        "word/duplicat.xml"
      );
    });
    if (entry === undefined) throw new Error("Missing duplicate fixture entry");
    archive.write("word/document.xml", entry + 46, "utf8");
    reject("memo.docx", archive);
  });

  it("rejects archives declaring more than 50 MiB of expanded data", () => {
    const archive = docx();
    const entry = centralEntries(archive)[0];
    if (entry === undefined) throw new Error("Missing archive fixture entry");
    archive.writeUInt32LE(50 * 1024 * 1024 + 1, entry + 24);
    reject("memo.docx", archive);
  });

  it("accepts the 4 MiB upload boundary and rejects an additional byte", () => {
    const bytes = new Uint8Array(MAX_UPLOAD_BYTES).fill(65);
    expect(validateDocument("large.txt", bytes).mediaType).toBe("text/plain");
    reject("large.txt", new Uint8Array(MAX_UPLOAD_BYTES + 1), 413);
  });

  it("rejects empty uploads, invalid filename lengths and unsupported extensions", () => {
    reject("empty.txt", new Uint8Array(), 400);
    reject(" ", strToU8("Memo"), 400);
    reject(`${"a".repeat(197)}.txt`, strToU8("Memo"), 400);
    reject("memo.exe", strToU8("Memo"));
  });
});
