import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type ClaimedJob, ProcessingError } from "../domain/processing";
import { chunkSections, createSourceProcessor } from "./process-source";

const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
const bytes = new TextEncoder().encode("Original document text");

function setup(overrides: Partial<ClaimedJob> = {}) {
  const job: ClaimedJob = {
    id: "job-1",
    sourceId: "source-1",
    sourceVersion: 1,
    leaseToken: "lease-1",
    attempts: 1,
    kind: "document",
    title: "Memo",
    body: null,
    filename: "memo.txt",
    mediaType: "text/plain",
    blobKey: "private-blob",
    contentHash: hash(bytes),
    ...overrides,
  };
  const store = {
    claim: vi.fn<() => Promise<ClaimedJob | null>>().mockResolvedValue(job),
    recordScan: vi.fn(async () => true),
    publish: vi.fn(async () => true),
    fail: vi.fn(async () => {}),
  };
  const blobs = {
    get: vi.fn(async () => bytes),
    put: vi.fn(),
    remove: vi.fn(),
  };
  const scanner = { scan: vi.fn(async () => {}) };
  const extractor = {
    extract: vi.fn(async () => [{ locator: "Page 1", text: "Extracted text" }]),
  };
  const processor = createSourceProcessor({
    store,
    blobs,
    scanner,
    extractor,
    hash,
  });
  return { job, store, blobs, scanner, extractor, processor };
}

describe("source ingestion processor", () => {
  it("returns idle without touching storage or parsers when no job is leased", async () => {
    const { processor, store, blobs, scanner, extractor } = setup();
    store.claim.mockResolvedValue(null);
    expect(await processor.processNext()).toBe(false);
    expect(blobs.get).not.toHaveBeenCalled();
    expect(scanner.scan).not.toHaveBeenCalled();
    expect(extractor.extract).not.toHaveBeenCalled();
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("records clean clearance for the leased revision before any extraction or publication", async () => {
    const { processor, job, store, scanner, extractor } = setup();
    await processor.processNext();
    expect(scanner.scan).toHaveBeenCalledWith(bytes);
    expect(store.recordScan).toHaveBeenCalledWith(job, "clean");
    expect(extractor.extract).toHaveBeenCalledWith("text/plain", bytes);
    expect(scanner.scan.mock.invocationCallOrder[0]).toBeLessThan(
      store.recordScan.mock.invocationCallOrder[0] ?? Number.NaN,
    );
    expect(store.recordScan.mock.invocationCallOrder[0]).toBeLessThan(
      extractor.extract.mock.invocationCallOrder[0] ?? Number.NaN,
    );
    expect(extractor.extract.mock.invocationCallOrder[0]).toBeLessThan(
      store.publish.mock.invocationCallOrder[0] ?? Number.NaN,
    );
    expect(store.publish).toHaveBeenCalledWith(job, [
      { ordinal: 0, locator: "Page 1", text: "Extracted text" },
    ]);
    expect(store.fail).not.toHaveBeenCalled();
  });

  it.each([
    ["SCANNER_UNAVAILABLE", true, false],
    ["MALWARE_DETECTED", false, true],
  ] as const)(
    "never extracts or publishes when scanning fails with %s",
    async (code, retryable, infected) => {
      const { processor, store, scanner, extractor, job } = setup();
      scanner.scan.mockRejectedValue(
        new ProcessingError(code, "Sensitive scanner diagnostic", retryable),
      );
      await processor.processNext();
      expect(store.fail).toHaveBeenCalledWith(job, code, retryable, infected);
      expect(store.recordScan).not.toHaveBeenCalled();
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(store.publish).not.toHaveBeenCalled();
    },
  );

  it("stops a stale lease after scan fencing rejects it", async () => {
    const { processor, store, extractor } = setup();
    store.recordScan.mockResolvedValue(false);
    expect(await processor.processNext()).toBe(true);
    expect(extractor.extract).not.toHaveBeenCalled();
    expect(store.publish).not.toHaveBeenCalled();
    expect(store.fail).not.toHaveBeenCalled();
  });

  it("indexes verified note bodies without touching scanner, storage, or document extractor", async () => {
    const body = "Current note\r\nwith useful text";
    const { processor, store, job, scanner, blobs, extractor } = setup({
      kind: "note",
      body,
      contentHash: hash(body),
    });
    await processor.processNext();
    expect(store.recordScan).toHaveBeenCalledWith(job, "not_required");
    expect(store.publish).toHaveBeenCalledWith(job, [
      { ordinal: 0, locator: "Note", text: "Current note\nwith useful text" },
    ]);
    expect(scanner.scan).not.toHaveBeenCalled();
    expect(blobs.get).not.toHaveBeenCalled();
    expect(extractor.extract).not.toHaveBeenCalled();
  });

  it.each(["note", "document"] as const)(
    "rejects mismatched %s content before scanning or indexing",
    async (kind) => {
      const { processor, store, job, scanner, extractor } = setup({
        kind,
        body: "Tampered note",
        contentHash: "wrong hash",
      });
      await processor.processNext();
      expect(store.fail).toHaveBeenCalledWith(
        job,
        "CONTENT_MISMATCH",
        false,
        false,
      );
      expect(scanner.scan).not.toHaveBeenCalled();
      expect(store.recordScan).not.toHaveBeenCalled();
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(store.publish).not.toHaveBeenCalled();
    },
  );

  it("maps private blob errors to a retryable storage failure", async () => {
    const { processor, store, job, blobs, scanner } = setup();
    blobs.get.mockRejectedValue(new Error("private storage credentials"));
    await processor.processNext();
    expect(store.fail).toHaveBeenCalledWith(
      job,
      "STORAGE_UNAVAILABLE",
      true,
      false,
    );
    expect(scanner.scan).not.toHaveBeenCalled();
    expect(store.publish).not.toHaveBeenCalled();
  });

  it("records a safe extraction error without publishing partial content", async () => {
    const { processor, store, job, extractor } = setup();
    extractor.extract.mockRejectedValue(
      new Error("private parser stack and file text"),
    );
    await processor.processNext();
    expect(store.fail).toHaveBeenCalledWith(
      job,
      "EXTRACTION_FAILED",
      false,
      false,
    );
    expect(store.publish).not.toHaveBeenCalled();
  });
});

describe("passage chunking", () => {
  it("preserves locator boundaries, order, and 160-character overlap", () => {
    const text = "0123456789".repeat(340);
    const chunks = chunkSections([
      { locator: "Page 1", text },
      { locator: "Page 2", text: "Second page" },
    ]);
    expect(chunks.map(({ ordinal }) => ordinal)).toEqual([0, 1, 2, 3]);
    expect(chunks[0]?.text).toHaveLength(1600);
    expect(chunks[1]?.text).toBe(text.slice(1440, 3040));
    expect(chunks[2]?.text).toBe(text.slice(2880));
    expect(chunks[0]?.locator).toContain("Page 1");
    expect(chunks[3]).toEqual({
      ordinal: 3,
      locator: "Page 2",
      text: "Second page",
    });
  });

  it("normalizes newlines and rejects empty extraction", () => {
    expect(
      chunkSections([{ locator: "Note", text: " \r\nHello\rworld  " }]),
    ).toEqual([{ ordinal: 0, locator: "Note", text: "Hello\nworld" }]);
    expect(() => chunkSections([{ locator: "Page 1", text: " \n " }])).toThrow(
      expect.objectContaining({ code: "NO_TEXT" }),
    );
  });

  it("bounds aggregate extracted text across sections", () => {
    expect(() =>
      chunkSections([
        { locator: "Page 1", text: "a".repeat(250000) },
        { locator: "Page 2", text: "b".repeat(250001) },
      ]),
    ).toThrow(expect.objectContaining({ code: "EXTRACTION_LIMIT" }));
  });

  it("accepts exactly the passage limit and rejects excessive small sections", () => {
    const sections = Array.from({ length: 2000 }, (_, index) => ({
      locator: `Section ${index}`,
      text: "Text",
    }));
    expect(chunkSections(sections)).toHaveLength(2000);
    expect(() =>
      chunkSections([...sections, { locator: "Excess", text: "Text" }]),
    ).toThrow(expect.objectContaining({ code: "EXTRACTION_LIMIT" }));
  });
});
