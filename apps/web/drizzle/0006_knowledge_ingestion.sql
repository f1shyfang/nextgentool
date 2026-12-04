CREATE TABLE "knowledge_ingestion_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"source_version" integer NOT NULL,
	"pipeline_version" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"scan_state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_jobs_state_check" CHECK ("knowledge_ingestion_jobs"."state" in ('queued','processing','ready','failed','blocked','superseded','cancelled')),
	CONSTRAINT "knowledge_jobs_scan_check" CHECK ("knowledge_ingestion_jobs"."scan_state" in ('pending','clean','infected','not_required')),
	CONSTRAINT "knowledge_jobs_attempts_check" CHECK ("knowledge_ingestion_jobs"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "knowledge_passages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"locator" text NOT NULL,
	"text" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "knowledge_sources" ADD COLUMN "active_index_job_id" uuid;--> statement-breakpoint
ALTER TABLE "knowledge_ingestion_jobs" ADD CONSTRAINT "knowledge_ingestion_jobs_source_id_knowledge_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."knowledge_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_ingestion_jobs" ADD CONSTRAINT "knowledge_jobs_revision_fk" FOREIGN KEY ("source_id","source_version") REFERENCES "public"."knowledge_source_versions"("source_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_passages" ADD CONSTRAINT "knowledge_passages_job_id_knowledge_ingestion_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."knowledge_ingestion_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_jobs_source_version_pipeline_idx" ON "knowledge_ingestion_jobs" USING btree ("source_id","source_version","pipeline_version");--> statement-breakpoint
CREATE INDEX "knowledge_jobs_poll_idx" ON "knowledge_ingestion_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_passages_job_ordinal_idx" ON "knowledge_passages" USING btree ("job_id","ordinal");--> statement-breakpoint
CREATE INDEX "knowledge_passages_text_idx" ON "knowledge_passages" USING gin (to_tsvector('english', "text"));
--> statement-breakpoint
INSERT INTO "knowledge_ingestion_jobs" ("id", "source_id", "source_version", "pipeline_version", "scan_state")
SELECT md5('knowledge:text-v1:' || s.id::text || ':' || s.version::text)::uuid,
       s.id, s.version, 'text-v1', CASE WHEN s.kind = 'note' THEN 'not_required' ELSE 'pending' END
FROM "knowledge_sources" s
JOIN "knowledge_source_versions" r ON r.source_id = s.id AND r.version = s.version
WHERE s.deleted_at IS NULL
ON CONFLICT (source_id, source_version, pipeline_version) DO NOTHING;
