import type { ManualSignal, SignalTransaction } from "./signal-types";
import type { Actor, Clock } from "./types";

export type SignalReport = {
  id: string;
  firmId: string;
  companyId: string;
  signalId: string;
  revisionId: string;
  title: string;
  kind: "incorrect_company" | "duplicate" | "unreliable";
  reason: string;
  status: "open" | "resolved" | "dismissed";
  version: number;
  createdBy: string;
  createdAt: string;
  resolutionReason: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
};
export type SignalTransfer = {
  id: string;
  firmId: string;
  signalId: string;
  title: string;
  fromCompanyId: string;
  toCompanyId: string;
  fromCompanyName: string;
  toCompanyName: string;
  reason: string;
  createdBy: string;
  createdAt: string;
};
export type ReviewWorkspace = {
  reports: SignalReport[];
  transfers: SignalTransfer[];
};
export type ReassociationPreview = {
  sourceCompany: { id: string; name: string; version: number };
  targetCompany: { id: string; name: string; version: number };
  signalId: string;
  signalVersion: number;
  revisionId: string;
  title: string;
  hasFinancing: boolean;
  duplicateSignalId: string | null;
};
export interface ReviewTransaction extends SignalTransaction {
  listReports(companyId: string): Promise<SignalReport[]>;
  getReport(companyId: string, id: string): Promise<SignalReport | null>;
  insertReport(report: SignalReport): Promise<void>;
  saveReport(report: SignalReport, expectedVersion: number): Promise<void>;
  moveSignal(
    sourceCompanyId: string,
    signal: ManualSignal,
    newCompanyId: string,
    expectedVersion: number,
  ): Promise<void>;
  listTransfers(companyId: string): Promise<SignalTransfer[]>;
  insertTransfer(transfer: SignalTransfer): Promise<void>;
}
export interface ReviewRepository {
  read<T>(
    actor: Actor,
    operation: (tx: ReviewTransaction) => Promise<T>,
  ): Promise<T>;
  write<T>(
    actor: Actor,
    requestId: string,
    fingerprint: string,
    operation: (tx: ReviewTransaction) => Promise<T>,
  ): Promise<T>;
}
export type ReviewDependencies = { repository: ReviewRepository; clock: Clock };
