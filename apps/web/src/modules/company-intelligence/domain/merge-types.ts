import type { ReviewTransaction } from "./signal-review-types";
import type {
  Actor,
  Assertion,
  Clock,
  Company,
  Field,
  Override,
} from "./types";
export type MergeDecision = { field: Field; overrideId: string | null };
export type MergeState = {
  company: Company;
  assertions: Assertion[];
  overrides: Override[];
  reports: unknown[];
  transfers: unknown[];
  audits: unknown[];
  redirects: unknown[];
  durable?: {
    jobs: unknown[];
    capabilities: unknown[];
    outcomes: unknown[];
    publications: unknown[];
  };
};
export type MergePreview = {
  source: Company;
  survivor: Company;
  digest: string;
  counts: {
    assertions: number;
    overrides: number;
    signals: number;
    revisions: number;
    financing: number;
    reports: number;
    transfers: number;
    auditEvents: number;
    redirects: number;
    jobs?: number;
    ingestionOutcomes?: number;
    publications?: number;
  };
  overrideConflicts: {
    field: Field;
    source: Override;
    survivor: Override;
    sourceValue: Assertion["value"] | null;
    survivorValue: Assertion["value"] | null;
    sourceAssertion: Assertion | null;
    survivorAssertion: Assertion | null;
  }[];
  duplicateSignals: {
    sourceSignalId: string;
    survivorSignalId: string;
    title: string;
  }[];
};
export type MergeManifest = {
  id: string;
  firmId: string;
  sourceCompanyId: string;
  survivorCompanyId: string;
  actorId: string;
  reason: string;
  digest: string;
  decisions: MergeDecision[];
  duplicateReason: string | null;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  createdAt: string;
};
export interface MergeTransaction extends ReviewTransaction {
  mergeState(companyId: string): Promise<MergeState | null>;
  mergeFacts(
    sourceId: string,
    survivorId: string,
    decisions: MergeDecision[],
  ): Promise<void>;
  retireCompany(
    sourceId: string,
    survivorId: string,
    mergeId: string,
    createdAt: string,
  ): Promise<void>;
  insertMerge(manifest: MergeManifest): Promise<void>;
}
export interface MergeRepository {
  read<T>(
    actor: Actor,
    operation: (tx: MergeTransaction) => Promise<T>,
  ): Promise<T>;
  write<T>(
    actor: Actor,
    requestId: string,
    fingerprint: string,
    operation: (tx: MergeTransaction) => Promise<T>,
  ): Promise<T>;
}
export type MergeDependencies = { repository: MergeRepository; clock: Clock };
