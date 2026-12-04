import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { researchFirms } from "../../research-and-diligence/infrastructure/schema";
import type { JobState, Publication } from "../domain/jobs-types";
import {
  intelligenceCompanies,
  intelligenceCompanyMerges,
  intelligenceSignalRevisions,
  intelligenceSignals,
} from "./schema";

const time = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "string" });
export const intelligenceJobs = pgTable(
  "intelligence_jobs",
  {
    id: uuid("id").primaryKey(),
    firmId: uuid("firm_id").notNull(),
    companyId: uuid("company_id").notNull(),
    requestedBy: text("requested_by").notNull(),
    fixture: text("fixture").$type<"starter_v1">().notNull(),
    state: text("state").$type<JobState>().notNull(),
    checkpoint: integer("checkpoint").notNull(),
    attempts: integer("attempts").notNull(),
    version: integer("version").notNull(),
    availableAt: time("available_at").notNull(),
    leaseUntil: time("lease_until"),
    leaseToken: uuid("lease_token"),
    runStartedAt: time("run_started_at"),
    completedAt: time("completed_at"),
    lastErrorCode: text("last_error_code"),
    createdAt: time("created_at").notNull(),
    updatedAt: time("updated_at").notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.firmId, t.companyId],
      foreignColumns: [intelligenceCompanies.firmId, intelligenceCompanies.id],
    }),
    unique("intelligence_job_firm_id").on(t.firmId, t.id),
    index("intelligence_job_claim").on(t.state, t.availableAt),
    uniqueIndex("intelligence_job_live_company")
      .on(t.firmId, t.companyId)
      .where(sql`${t.state} IN ('queued','running')`),
    check(
      "intelligence_job_state",
      sql`${t.state} IN ('queued','running','succeeded','failed','cancelled')`,
    ),
    check("intelligence_job_fixture", sql`${t.fixture} = 'starter_v1'`),
    check(
      "intelligence_job_progress",
      sql`${t.checkpoint} BETWEEN 0 AND 2 AND ${t.attempts} BETWEEN 0 AND 6 AND ${t.version} > 0`,
    ),
    check(
      "intelligence_job_lease",
      sql`(${t.state} = 'running' AND ${t.leaseToken} IS NOT NULL AND ${t.leaseUntil} IS NOT NULL) OR (${t.state} <> 'running' AND ${t.leaseToken} IS NULL AND ${t.leaseUntil} IS NULL)`,
    ),
  ],
);
export const intelligenceRefreshCapabilities = pgTable(
  "intelligence_refresh_capabilities",
  {
    firmId: uuid("firm_id").notNull(),
    jobId: uuid("job_id").notNull(),
    capability: text("capability").$type<"profile" | "signals">().notNull(),
    state: text("state").$type<"pending" | "succeeded" | "failed">().notNull(),
    completedAt: time("completed_at"),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.capability] }),
    foreignKey({
      columns: [t.firmId, t.jobId],
      foreignColumns: [intelligenceJobs.firmId, intelligenceJobs.id],
    }),
    check(
      "intelligence_refresh_capability",
      sql`${t.capability} IN ('profile','signals')`,
    ),
    check(
      "intelligence_refresh_state",
      sql`${t.state} IN ('pending','succeeded','failed')`,
    ),
  ],
);
export const intelligenceIngestionOutcomes = pgTable(
  "intelligence_ingestion_outcomes",
  {
    firmId: uuid("firm_id").notNull(),
    companyId: uuid("company_id").notNull(),
    fixture: text("fixture").notNull(),
    page: integer("page").notNull(),
    entityId: uuid("entity_id").notNull(),
    jobId: uuid("job_id").notNull(),
    createdAt: time("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.firmId, t.companyId, t.fixture, t.page] }),
    foreignKey({
      columns: [t.firmId, t.companyId],
      foreignColumns: [intelligenceCompanies.firmId, intelligenceCompanies.id],
    }),
    foreignKey({
      columns: [t.firmId, t.jobId],
      foreignColumns: [intelligenceJobs.firmId, intelligenceJobs.id],
    }),
    check("intelligence_outcome_page", sql`${t.page} IN (0,1)`),
  ],
);
export const intelligencePublicationClock = pgTable(
  "intelligence_publication_clock",
  {
    firmId: uuid("firm_id")
      .primaryKey()
      .references(() => researchFirms.id),
    sequence: numeric("sequence", { precision: 30, scale: 0 })
      .notNull()
      .default("0"),
  },
  (t) => [check("intelligence_clock_nonnegative", sql`${t.sequence} >= 0`)],
);
export const intelligenceOutbox = pgTable(
  "intelligence_outbox",
  {
    id: uuid("id").primaryKey(),
    firmId: uuid("firm_id").notNull(),
    sequence: numeric("sequence", { precision: 30, scale: 0 }).notNull(),
    schemaVersion: integer("schema_version").$type<1>().notNull(),
    type: text("type").$type<Publication["type"]>().notNull(),
    companyId: uuid("company_id").notNull(),
    signalId: uuid("signal_id"),
    revisionId: uuid("revision_id"),
    previousCompanyId: uuid("previous_company_id"),
    mergeId: uuid("merge_id"),
    material: boolean("material").notNull(),
    policyVersion: text("policy_version").notNull(),
    correlationId: text("correlation_id").notNull(),
    createdAt: time("created_at").notNull(),
  },
  (t) => [
    unique("intelligence_publication_sequence").on(t.firmId, t.sequence),
    unique("intelligence_publication_receipt_context").on(
      t.firmId,
      t.id,
      t.sequence,
    ),
    unique("intelligence_publication_firm_id").on(t.firmId, t.id),
    foreignKey({
      columns: [t.firmId, t.signalId],
      foreignColumns: [intelligenceSignals.firmId, intelligenceSignals.id],
    }),
    foreignKey({
      columns: [t.firmId, t.companyId, t.signalId, t.revisionId],
      foreignColumns: [
        intelligenceSignalRevisions.firmId,
        intelligenceSignalRevisions.companyId,
        intelligenceSignalRevisions.signalId,
        intelligenceSignalRevisions.id,
      ],
    }),
    foreignKey({
      columns: [t.firmId, t.previousCompanyId],
      foreignColumns: [intelligenceCompanies.firmId, intelligenceCompanies.id],
    }),
    foreignKey({
      columns: [t.firmId, t.mergeId],
      foreignColumns: [
        intelligenceCompanyMerges.firmId,
        intelligenceCompanyMerges.id,
      ],
    }),
    check("intelligence_publication_positive", sql`${t.sequence} > 0`),
    check(
      "intelligence_publication_shape",
      sql`(${t.type} = 'company.merged' AND ${t.mergeId} IS NOT NULL AND ${t.previousCompanyId} IS NOT NULL AND ${t.signalId} IS NULL AND ${t.revisionId} IS NULL) OR (${t.type} IN ('signal.created','signal.corrected') AND ${t.signalId} IS NOT NULL AND ${t.revisionId} IS NOT NULL AND ${t.mergeId} IS NULL AND ${t.previousCompanyId} IS NULL) OR (${t.type} = 'signal.reassociated' AND ${t.signalId} IS NOT NULL AND ${t.revisionId} IS NOT NULL AND ${t.previousCompanyId} IS NOT NULL AND ${t.mergeId} IS NULL)`,
    ),
    uniqueIndex("intelligence_publication_revision")
      .on(t.firmId, t.revisionId)
      .where(sql`${t.revisionId} IS NOT NULL`),
    uniqueIndex("intelligence_publication_merge")
      .on(t.firmId, t.mergeId)
      .where(sql`${t.mergeId} IS NOT NULL`),
    foreignKey({
      columns: [t.firmId, t.companyId],
      foreignColumns: [intelligenceCompanies.firmId, intelligenceCompanies.id],
    }),
    check("intelligence_publication_version", sql`${t.schemaVersion}=1`),
    check(
      "intelligence_publication_kind",
      sql`${t.type} IN ('signal.created','signal.corrected','signal.reassociated','company.merged')`,
    ),
  ],
);
export const intelligencePublicationCheckpoints = pgTable(
  "intelligence_publication_checkpoints",
  {
    firmId: uuid("firm_id")
      .notNull()
      .references(() => researchFirms.id),
    consumer: text("consumer").notNull(),
    sequence: numeric("sequence", { precision: 30, scale: 0 }).notNull(),
    updatedAt: time("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.firmId, t.consumer] }),
    check("intelligence_checkpoint_nonnegative", sql`${t.sequence} >= 0`),
  ],
);
export const intelligencePublicationReceipts = pgTable(
  "intelligence_publication_receipts",
  {
    firmId: uuid("firm_id").notNull(),
    consumer: text("consumer").notNull(),
    publicationId: uuid("publication_id").notNull(),
    sequence: numeric("sequence", { precision: 30, scale: 0 }).notNull(),
    receivedAt: time("received_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.firmId, t.consumer, t.publicationId] }),
    foreignKey({
      columns: [t.firmId, t.publicationId, t.sequence],
      foreignColumns: [
        intelligenceOutbox.firmId,
        intelligenceOutbox.id,
        intelligenceOutbox.sequence,
      ],
    }),
  ],
);
