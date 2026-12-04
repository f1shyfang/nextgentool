import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { ProcessingState, ScanState } from "../domain/processing";
import type { SourceKind, SourceStatus, Visibility } from "../domain/source";

export const knowledgeSources = pgTable(
  "knowledge_sources",
  {
    id: uuid("id").primaryKey(),
    firmId: uuid("firm_id").notNull(),
    createdBy: uuid("created_by").notNull(),
    kind: text("kind").$type<SourceKind>().notNull(),
    title: text("title").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    status: text("status").$type<SourceStatus>().notNull(),
    version: integer("version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createFingerprint: text("create_fingerprint").notNull(),
    activeIndexJobId: uuid("active_index_job_id"),
  },
  (table) => [
    index("knowledge_sources_firm_updated_idx").on(
      table.firmId,
      table.updatedAt,
    ),
    check(
      "knowledge_sources_kind_check",
      sql`${table.kind} in ('document', 'note')`,
    ),
    check(
      "knowledge_sources_visibility_check",
      sql`${table.visibility} in ('private', 'firm')`,
    ),
    check(
      "knowledge_sources_status_check",
      sql`${table.status} in ('uploaded', 'saved')`,
    ),
    check("knowledge_sources_version_check", sql`${table.version} > 0`),
  ],
);

export const knowledgeIngestionJobs = pgTable(
  "knowledge_ingestion_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => knowledgeSources.id, { onDelete: "cascade" }),
    sourceVersion: integer("source_version").notNull(),
    pipelineVersion: text("pipeline_version").notNull(),
    state: text("state").$type<ProcessingState>().default("queued").notNull(),
    scanState: text("scan_state")
      .$type<ScanState>()
      .default("pending")
      .notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("knowledge_jobs_source_version_pipeline_idx").on(
      table.sourceId,
      table.sourceVersion,
      table.pipelineVersion,
    ),
    index("knowledge_jobs_poll_idx").on(table.state, table.nextAttemptAt),
    foreignKey({
      columns: [table.sourceId, table.sourceVersion],
      foreignColumns: [
        knowledgeSourceVersions.sourceId,
        knowledgeSourceVersions.version,
      ],
      name: "knowledge_jobs_revision_fk",
    }).onDelete("cascade"),
    check(
      "knowledge_jobs_state_check",
      sql`${table.state} in ('queued','processing','ready','failed','blocked','superseded','cancelled')`,
    ),
    check(
      "knowledge_jobs_scan_check",
      sql`${table.scanState} in ('pending','clean','infected','not_required')`,
    ),
    check("knowledge_jobs_attempts_check", sql`${table.attempts} >= 0`),
  ],
);

export const knowledgePassages = pgTable(
  "knowledge_passages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => knowledgeIngestionJobs.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    locator: text("locator").notNull(),
    text: text("text").notNull(),
  },
  (table) => [
    uniqueIndex("knowledge_passages_job_ordinal_idx").on(
      table.jobId,
      table.ordinal,
    ),
    index("knowledge_passages_text_idx").using(
      "gin",
      sql`to_tsvector('english', ${table.text})`,
    ),
  ],
);

export const knowledgeSourceVersions = pgTable(
  "knowledge_source_versions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => knowledgeSources.id),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    filename: text("filename"),
    mediaType: text("media_type"),
    byteSize: bigint("byte_size", { mode: "number" }),
    blobKey: text("blob_key"),
    contentHash: text("content_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    createdBy: uuid("created_by").notNull(),
  },
  (table) => [
    uniqueIndex("knowledge_source_versions_source_version_idx").on(
      table.sourceId,
      table.version,
    ),
    check("knowledge_source_versions_version_check", sql`${table.version} > 0`),
    check(
      "knowledge_source_versions_byte_size_check",
      sql`${table.byteSize} >= 0`,
    ),
  ],
);

export const knowledgeAuditEvents = pgTable(
  "knowledge_audit_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => knowledgeSources.id),
    firmId: uuid("firm_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    action: text("action").$type<"created" | "updated" | "deleted">().notNull(),
    version: integer("version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("knowledge_audit_events_source_created_idx").on(
      table.sourceId,
      table.createdAt,
    ),
  ],
);
