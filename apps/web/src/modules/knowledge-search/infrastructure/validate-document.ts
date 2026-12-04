import { KnowledgeError } from "../domain/source";

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 50 * 1024 * 1024;

export function validateDocument(
  filename: string,
  bytes: Uint8Array,
): { filename: string; mediaType: string } {
  const safeName = filename
    .split(/[\\/]/)
    .at(-1)
    ?.split("")
    .filter(
      (character) =>
        character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
    )
    .join("")
    .trim();
  if (!safeName || safeName.length > 200)
    throw new KnowledgeError(400, "Use a filename of 1–200 characters.");
  if (!bytes.length) throw new KnowledgeError(400, "The file is empty.");
  if (bytes.length > MAX_UPLOAD_BYTES)
    throw new KnowledgeError(413, "Files must be 4 MiB or smaller.");
  const extension = safeName.split(".").at(-1)?.toLowerCase();
  const buffer = Buffer.from(bytes);
  if (extension === "pdf") {
    if (
      !buffer.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
      !buffer.subarray(-2048).includes(Buffer.from("%%EOF"))
    ) {
      throw new KnowledgeError(
        415,
        "This file does not have a valid PDF signature.",
      );
    }
    // This is an intake check only; quarantine remains until a scanner/parser is available.
    if (buffer.includes(Buffer.from("/Encrypt")))
      throw new KnowledgeError(415, "Encrypted PDFs are not supported.");
    return { filename: safeName, mediaType: "application/pdf" };
  }
  if (extension === "docx") {
    validateDocx(buffer);
    return {
      filename: safeName,
      mediaType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };
  }
  if (extension === "txt" || extension === "md") {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (
        [...text].some(
          (character) =>
            character.charCodeAt(0) < 32 &&
            ![9, 10, 13].includes(character.charCodeAt(0)),
        )
      )
        throw new Error("Binary content");
    } catch {
      throw new KnowledgeError(
        415,
        "Text and Markdown files must contain UTF-8 text.",
      );
    }
    return {
      filename: safeName,
      mediaType: extension === "md" ? "text/markdown" : "text/plain",
    };
  }
  throw new KnowledgeError(
    415,
    "Upload a PDF, DOCX, Markdown (.md), or plain-text (.txt) file.",
  );
}

function validateDocx(buffer: Buffer) {
  const invalid = () =>
    new KnowledgeError(
      415,
      "Upload an unencrypted DOCX document without macros (maximum expanded size 50 MiB).",
    );
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50)
    throw invalid();
  let end = -1;
  for (
    let i = buffer.length - 22;
    i >= Math.max(0, buffer.length - 65557);
    i--
  ) {
    if (
      buffer.readUInt32LE(i) === 0x06054b50 &&
      i + 22 + buffer.readUInt16LE(i + 20) === buffer.length
    ) {
      end = i;
      break;
    }
  }
  if (
    end < 0 ||
    buffer.readUInt16LE(end + 4) !== 0 ||
    buffer.readUInt16LE(end + 6) !== 0
  )
    throw invalid();
  const count = buffer.readUInt16LE(end + 10);
  if (count > 10000 || count !== buffer.readUInt16LE(end + 8)) throw invalid();
  let offset = buffer.readUInt32LE(end + 16);
  const directoryEnd = offset + buffer.readUInt32LE(end + 12);
  if (directoryEnd !== end) throw invalid();
  const names = new Set<string>();
  let expanded = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50)
      throw invalid();
    if (buffer.readUInt16LE(offset + 8) & 1) throw invalid();
    expanded += buffer.readUInt32LE(offset + 24);
    const nameSize = buffer.readUInt16LE(offset + 28);
    const next =
      offset +
      46 +
      nameSize +
      buffer.readUInt16LE(offset + 30) +
      buffer.readUInt16LE(offset + 32);
    if (next > end || expanded > MAX_EXPANDED_BYTES) throw invalid();
    const name = buffer
      .subarray(offset + 46, offset + 46 + nameSize)
      .toString("utf8");
    if (/vbaproject|\.\.|^\//i.test(name) || names.has(name)) throw invalid();
    names.add(name);
    offset = next;
  }
  if (
    offset !== directoryEnd ||
    !names.has("[Content_Types].xml") ||
    !names.has("word/document.xml")
  )
    throw invalid();
}
