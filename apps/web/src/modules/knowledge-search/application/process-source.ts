import {
  type ExtractedSection,
  type IngestionStore,
  type MalwareScanner,
  type PassageInput,
  ProcessingError,
  type TextExtractor,
} from "../domain/processing";
import type { BlobStore } from "../domain/source";

export function chunkSections(sections: ExtractedSection[]): PassageInput[] {
  const passages: PassageInput[] = [];
  let total = 0;
  for (const section of sections) {
    const text = section.text.replace(/\r\n?/g, "\n").trim();
    total += text.length;
    if (total > 500000)
      throw new ProcessingError(
        "EXTRACTION_LIMIT",
        "Extracted text exceeds the processing limit.",
      );
    for (let start = 0; start < text.length; ) {
      let end = Math.min(start + 1600, text.length);
      if (end < text.length) {
        const boundary = text.lastIndexOf(" ", end);
        if (boundary > start + 1200) end = boundary;
      }
      const body = text.slice(start, end).trim();
      if (body)
        passages.push({
          ordinal: passages.length,
          locator: `${section.locator}${text.length > 1600 ? ` · characters ${start + 1}–${end}` : ""}`,
          text: body,
        });
      if (passages.length > 2000)
        throw new ProcessingError(
          "EXTRACTION_LIMIT",
          "Too many searchable passages.",
        );
      if (end === text.length) break;
      start = end - 160;
    }
  }
  if (!passages.length)
    throw new ProcessingError("NO_TEXT", "No extractable text was found.");
  return passages;
}

export function createSourceProcessor(deps: {
  store: IngestionStore;
  blobs: BlobStore;
  scanner: MalwareScanner;
  extractor: TextExtractor;
  hash: (value: string | Uint8Array) => string;
}) {
  return {
    async processNext(): Promise<boolean> {
      const job = await deps.store.claim();
      if (!job) return false;
      try {
        let sections: ExtractedSection[];
        if (job.kind === "note") {
          if (deps.hash(job.body ?? "") !== job.contentHash)
            throw new ProcessingError(
              "CONTENT_MISMATCH",
              "Note integrity check failed.",
            );
          if (!(await deps.store.recordScan(job, "not_required"))) return true;
          sections = [{ locator: "Note", text: job.body ?? "" }];
        } else {
          if (!job.blobKey || !job.mediaType)
            throw new ProcessingError(
              "STORAGE_UNAVAILABLE",
              "Original not available.",
              true,
            );
          let bytes: Uint8Array;
          try {
            bytes = await deps.blobs.get(job.blobKey);
          } catch {
            throw new ProcessingError(
              "STORAGE_UNAVAILABLE",
              "Original could not be read.",
              true,
            );
          }
          if (deps.hash(bytes) !== job.contentHash)
            throw new ProcessingError(
              "CONTENT_MISMATCH",
              "Document integrity check failed.",
            );
          await deps.scanner.scan(bytes);
          if (!(await deps.store.recordScan(job, "clean"))) return true;
          sections = await deps.extractor.extract(job.mediaType, bytes);
        }
        await deps.store.publish(job, chunkSections(sections));
      } catch (error) {
        const failure =
          error instanceof ProcessingError
            ? error
            : new ProcessingError("EXTRACTION_FAILED", "Processing failed.");
        await deps.store.fail(
          job,
          failure.code,
          failure.retryable,
          failure.code === "MALWARE_DETECTED",
        );
      }
      return true;
    },
  };
}
