// Dedicated bounded parser process. Never print document text or parser details to logs.

import { XMLParser, XMLValidator } from "fast-xml-parser";
import { unzipSync } from "fflate";

console.log = () => {};
console.warn = () => {};
console.error = () => {};
const MAX_INPUT = 10 * 1024 * 1024;
const MAX_EXPANDED = 50 * 1024 * 1024;
const MAX_TEXT = 500_000;
const fail = (code = "EXTRACTION_FAILED") => {
  throw new Error(code);
};
let characters = 0;
const sections = [];
function add(locator, text) {
  const clean = text.split(String.fromCharCode(0)).join("").trim();
  if (!clean) return;
  characters += clean.length;
  if (characters > MAX_TEXT) fail("EXTRACTION_LIMIT");
  sections.push({ locator, text: clean });
}
const decode = (bytes) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);

function xml(bytes) {
  const value = decode(bytes);
  // No DTD or custom entity definitions are accepted; XML built-ins remain supported.
  if (
    /<!\s*(?:DOCTYPE|ENTITY)/i.test(value) ||
    XMLValidator.validate(value) !== true
  )
    fail();
  return new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    trimValues: false,
    parseTagValue: false,
    processEntities: true,
  }).parse(value);
}

function docx(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) fail();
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
  if (end < 0 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6))
    fail();
  const count = buffer.readUInt16LE(end + 10);
  if (
    count === 65535 ||
    count > 10000 ||
    count !== buffer.readUInt16LE(end + 8)
  )
    fail();
  let offset = buffer.readUInt32LE(end + 16);
  if (offset + buffer.readUInt32LE(end + 12) !== end) fail();
  let expanded = 0;
  const names = new Set();
  const checksums = new Map();
  function extra(start, size) {
    const limit = start + size;
    for (let position = start; position < limit; ) {
      if (position + 4 > limit) fail();
      const id = buffer.readUInt16LE(position);
      const length = buffer.readUInt16LE(position + 2);
      if (id === 1 || position + 4 + length > limit) fail();
      position += 4 + length;
    }
  }
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) fail();
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const packed = buffer.readUInt32LE(offset + 20);
    const unpacked = buffer.readUInt32LE(offset + 24);
    const nameSize = buffer.readUInt16LE(offset + 28);
    const extraSize = buffer.readUInt16LE(offset + 30);
    const next =
      offset + 46 + nameSize + extraSize + buffer.readUInt16LE(offset + 32);
    if (
      next > end ||
      flags & 1 ||
      ![0, 8].includes(method) ||
      packed === 0xffffffff ||
      unpacked === 0xffffffff ||
      buffer.readUInt16LE(offset + 34)
    )
      fail();
    expanded += unpacked;
    if (expanded > MAX_EXPANDED) fail("EXTRACTION_LIMIT");
    const name = decode(buffer.subarray(offset + 46, offset + 46 + nameSize));
    if (/vbaproject|\.\.|^[\\/]|\\|\0|:/i.test(name) || names.has(name)) fail();
    names.add(name);
    checksums.set(name, {
      size: unpacked,
      crc: buffer.readUInt32LE(offset + 16),
    });
    extra(offset + 46 + nameSize, extraSize);
    const local = buffer.readUInt32LE(offset + 42);
    if (
      local + 30 > end ||
      buffer.readUInt32LE(local) !== 0x04034b50 ||
      buffer.readUInt16LE(local + 6) !== flags ||
      buffer.readUInt16LE(local + 8) !== method
    )
      fail();
    const localName = buffer.readUInt16LE(local + 26);
    const localExtra = buffer.readUInt16LE(local + 28);
    if (
      localName !== nameSize ||
      local + 30 + localName + localExtra + packed >
        buffer.readUInt32LE(end + 16) ||
      !buffer
        .subarray(local + 30, local + 30 + localName)
        .equals(buffer.subarray(offset + 46, offset + 46 + nameSize))
    )
      fail();
    extra(local + 30 + localName, localExtra);
    if (
      !(flags & 8) &&
      (buffer.readUInt32LE(local + 18) !== packed ||
        buffer.readUInt32LE(local + 22) !== unpacked)
    )
      fail();
    offset = next;
  }
  if (
    offset !== end ||
    !names.has("[Content_Types].xml") ||
    !names.has("word/document.xml")
  )
    fail();
  const files = unzipSync(bytes, {
    filter: (entry) =>
      ["[Content_Types].xml", "word/document.xml"].includes(entry.name),
  });
  const table = Array.from({ length: 256 }, (_, value) => {
    let crc = value;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    return crc >>> 0;
  });
  for (const [name, data] of Object.entries(files)) {
    let crc = 0xffffffff;
    for (const byte of data) crc = (crc >>> 8) ^ table[(crc ^ byte) & 255];
    const expected = checksums.get(name);
    if (
      data.length !== expected.size ||
      (crc ^ 0xffffffff) >>> 0 !== expected.crc
    )
      fail();
  }
  xml(files["[Content_Types].xml"]);
  const contentTypes = decode(files["[Content_Types].xml"]);
  if (
    /macroEnabled/i.test(contentTypes) ||
    !contentTypes.includes(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
    )
  )
    fail();
  const document = xml(files["word/document.xml"]);
  let paragraph = 0;
  function paragraphText(nodes) {
    let value = "";
    for (const node of nodes) {
      for (const [key, child] of Object.entries(node)) {
        if (key === "#text") value += child;
        else if (key === "w:tab") value += "\t";
        else if (key === "w:br" || key === "w:cr") value += "\n";
        else if (Array.isArray(child) && key !== "w:pPr")
          value += paragraphText(child);
      }
    }
    return value;
  }
  function visit(nodes) {
    for (const node of nodes)
      for (const [key, children] of Object.entries(node)) {
        if (key === "w:p") {
          paragraph++;
          add(`Paragraph ${paragraph}`, paragraphText(children));
        } else if (Array.isArray(children)) visit(children);
      }
  }
  if (!document.some((node) => node["w:document"])) fail();
  visit(document);
}

async function pdf(bytes) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    useWorkerFetch: false,
    disableFontFace: true,
    stopAtErrors: true,
    verbosity: 0,
  });
  let document;
  try {
    document = await task.promise;
    if (document.numPages > 200) fail("EXTRACTION_LIMIT");
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        if ("str" in item) text += item.str + (item.hasEOL ? "\n" : " ");
        if (characters + text.length > MAX_TEXT) fail("EXTRACTION_LIMIT");
      }
      add(`Page ${pageNumber}`, text);
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
}

try {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT) fail("EXTRACTION_LIMIT");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const type = process.argv[2];
  if (type === "application/pdf") await pdf(bytes);
  else if (
    type ===
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  )
    docx(bytes);
  else if (type === "text/plain" || type === "text/markdown") {
    const text = decode(bytes);
    if (
      [...text].some(
        (character) =>
          character.charCodeAt(0) < 32 &&
          ![9, 10, 13].includes(character.charCodeAt(0)),
      )
    )
      fail();
    add(`Lines 1–${text.split(/\r\n|\r|\n/).length}`, text);
  } else fail();
  if (!sections.length) fail("NO_TEXT");
  process.stdout.write(JSON.stringify({ sections }));
} catch (error) {
  const code = ["NO_TEXT", "EXTRACTION_LIMIT"].includes(error?.message)
    ? error.message
    : "EXTRACTION_FAILED";
  process.stdout.write(JSON.stringify({ error: code }));
}
