import type { SignalTransaction } from "./signal-types";
import type { Actor, Clock, CompanyTransaction } from "./types";
export type JobState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";
export type DurableJob = {
  id: string;
  firmId: string;
  companyId: string;
  requestedBy: string;
  fixture: "starter_v1";
  state: JobState;
  checkpoint: number;
  attempts: number;
  version: number;
  availableAt: string;
  leaseUntil: string | null;
  runStartedAt: string | null;
  completedAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
};
export type JobLease = { job: DurableJob; token: string };
export type RefreshCapability = {
  jobId: string;
  capability: "profile" | "signals";
  state: "pending" | "succeeded" | "failed";
  completedAt: string | null;
};
export type Publication = {
  id: string;
  firmId: string;
  sequence: string;
  schemaVersion: 1;
  type:
    | "signal.created"
    | "signal.corrected"
    | "signal.reassociated"
    | "company.merged";
  companyId: string;
  signalId: string | null;
  revisionId: string | null;
  previousCompanyId: string | null;
  mergeId: string | null;
  material: boolean;
  policyVersion: string;
  correlationId: string;
  createdAt: string;
};
export type JobsWorkspace = {
  enabled: boolean;
  jobs: DurableJob[];
  capabilities: RefreshCapability[];
  publications: Publication[];
};
export type JobCoreTransaction = CompanyTransaction & SignalTransaction;
export interface DurableJobsRepository {
  workspace(
    actor: Actor,
    companyId: string,
  ): Promise<Omit<JobsWorkspace, "enabled">>;
  enqueue(
    actor: Actor,
    companyId: string,
    requestId: string,
    fingerprint: string,
    now: string,
  ): Promise<DurableJob>;
  replay(
    actor: Actor,
    companyId: string,
    jobId: string,
    expectedVersion: number,
    reason: string,
    requestId: string,
    fingerprint: string,
    now: string,
  ): Promise<DurableJob>;
  claim(now: string, leaseMs: number): Promise<JobLease | null>;
  renew(lease: JobLease, now: string, leaseMs: number): Promise<boolean>;
  commitPage(lease: JobLease, now: string, leaseMs: number): Promise<boolean>;
  fail(
    lease: JobLease,
    now: string,
    errorCode: "transient" | "invalid_fixture" | "membership_changed",
    retryable: boolean,
  ): Promise<boolean>;
  consumePublications(now: string, limit: number): Promise<number>;
}
export type JobsDependencies = {
  repository: DurableJobsRepository;
  clock: Clock;
  enabled: boolean;
};
