import type { Actor, SourceKind } from "./source";

export const PIPELINE_VERSION = "text-v1";
export type ProcessingState =
  | "queued"
  | "processing"
  | "ready"
  | "failed"
  | "blocked"
  | "superseded"
  | "cancelled";
export type ScanState = "pending" | "clean" | "infected" | "not_required";
export type ProcessingInfo = {
  state: ProcessingState;
  error: string | null;
  attempts: number;
  indexedVersion: number | null;
  scanState: ScanState;
};
export type ExtractedSection = { locator: string; text: string };
export type PassageInput = { ordinal: number; locator: string; text: string };
export type ClaimedJob = {
  id: string;
  sourceId: string;
  sourceVersion: number;
  leaseToken: string;
  attempts: number;
  kind: SourceKind;
  title: string;
  body: string | null;
  filename: string | null;
  mediaType: string | null;
  blobKey: string | null;
  contentHash: string;
};
export type SearchHit = {
  sourceId: string;
  title: string;
  kind: SourceKind;
  sourceVersion: number;
  currentVersion: number;
  passageId: string;
  locator: string;
  excerpt: string;
};
export type PassageDetail = SearchHit & { text: string };

export interface KnowledgeIndex {
  search(actor: Actor, query: string, kind?: SourceKind): Promise<SearchHit[]>;
  passage(
    actor: Actor,
    sourceId: string,
    passageId: string,
  ): Promise<PassageDetail | null>;
  retry(actor: Actor, sourceId: string, expectedVersion: number): Promise<void>;
  isClean(actor: Actor, sourceId: string, version: number): Promise<boolean>;
}

export interface IngestionStore {
  claim(): Promise<ClaimedJob | null>;
  recordScan(
    job: ClaimedJob,
    state: "clean" | "not_required",
  ): Promise<boolean>;
  publish(job: ClaimedJob, passages: PassageInput[]): Promise<boolean>;
  fail(
    job: ClaimedJob,
    code: string,
    retryable: boolean,
    infected?: boolean,
  ): Promise<void>;
}

export interface MalwareScanner {
  scan(bytes: Uint8Array): Promise<void>;
}
export interface TextExtractor {
  extract(mediaType: string, bytes: Uint8Array): Promise<ExtractedSection[]>;
}

export class ProcessingError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "ProcessingError";
  }
}

export function processingErrorMessage(code: string | null): string | null {
  if (!code) return null;
  const messages: Record<string, string> = {
    SCANNER_UNAVAILABLE:
      "Malware scanning is unavailable. Check the scanner; failed jobs can be retried.",
    MALWARE_DETECTED:
      "Malware was detected. This document is blocked; delete it and upload a clean original.",
    NO_TEXT:
      "No extractable text was found. Scanned PDFs need OCR, which is not supported yet.",
    EXTRACTION_LIMIT:
      "This document exceeds the text or page processing limit.",
    EXTRACTION_FAILED:
      "Text extraction failed. Check the file and retry, or upload a readable original.",
    CONTENT_MISMATCH:
      "The stored document failed its integrity check. Upload a new original.",
    STORAGE_UNAVAILABLE:
      "The original could not be read. Check private storage and retry.",
    LEASE_EXPIRED:
      "The processing worker stopped before completing this source. Retry processing.",
  };
  return (
    messages[code] ??
    "Processing failed. Retry processing or contact your administrator."
  );
}
