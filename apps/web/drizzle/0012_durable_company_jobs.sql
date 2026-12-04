CREATE TABLE "intelligence_ingestion_outcomes" (
	"firm_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"fixture" text NOT NULL,
	"page" integer NOT NULL,
	"entity_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "intelligence_ingestion_outcomes_firm_id_company_id_fixture_page_pk" PRIMARY KEY("firm_id","company_id","fixture","page"),
	CONSTRAINT "intelligence_outcome_page" CHECK ("intelligence_ingestion_outcomes"."page" IN (0,1))
);
--> statement-breakpoint
CREATE TABLE "intelligence_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"firm_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"requested_by" text NOT NULL,
	"fixture" text NOT NULL,
	"state" text NOT NULL,
	"checkpoint" integer NOT NULL,
	"attempts" integer NOT NULL,
	"version" integer NOT NULL,
	"available_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"run_started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"last_error_code" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "intelligence_job_firm_id" UNIQUE("firm_id","id"),
	CONSTRAINT "intelligence_job_state" CHECK ("intelligence_jobs"."state" IN ('queued','running','succeeded','failed','cancelled')),
	CONSTRAINT "intelligence_job_fixture" CHECK ("intelligence_jobs"."fixture" = 'starter_v1'),
	CONSTRAINT "intelligence_job_progress" CHECK ("intelligence_jobs"."checkpoint" BETWEEN 0 AND 2 AND "intelligence_jobs"."attempts" BETWEEN 0 AND 6 AND "intelligence_jobs"."version" > 0),
	CONSTRAINT "intelligence_job_lease" CHECK (("intelligence_jobs"."state" = 'running' AND "intelligence_jobs"."lease_token" IS NOT NULL AND "intelligence_jobs"."lease_until" IS NOT NULL) OR ("intelligence_jobs"."state" <> 'running' AND "intelligence_jobs"."lease_token" IS NULL AND "intelligence_jobs"."lease_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "intelligence_outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"firm_id" uuid NOT NULL,
	"sequence" numeric(30, 0) NOT NULL,
	"schema_version" integer NOT NULL,
	"type" text NOT NULL,
	"company_id" uuid NOT NULL,
	"signal_id" uuid,
	"revision_id" uuid,
	"previous_company_id" uuid,
	"merge_id" uuid,
	"material" boolean NOT NULL,
	"policy_version" text NOT NULL,
	"correlation_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "intelligence_publication_sequence" UNIQUE("firm_id","sequence"),
	CONSTRAINT "intelligence_publication_receipt_context" UNIQUE("firm_id","id","sequence"),
	CONSTRAINT "intelligence_publication_firm_id" UNIQUE("firm_id","id"),
	CONSTRAINT "intelligence_publication_positive" CHECK ("intelligence_outbox"."sequence" > 0),
	CONSTRAINT "intelligence_publication_shape" CHECK (("intelligence_outbox"."type" = 'company.merged' AND "intelligence_outbox"."merge_id" IS NOT NULL AND "intelligence_outbox"."previous_company_id" IS NOT NULL AND "intelligence_outbox"."signal_id" IS NULL AND "intelligence_outbox"."revision_id" IS NULL) OR ("intelligence_outbox"."type" IN ('signal.created','signal.corrected') AND "intelligence_outbox"."signal_id" IS NOT NULL AND "intelligence_outbox"."revision_id" IS NOT NULL AND "intelligence_outbox"."merge_id" IS NULL AND "intelligence_outbox"."previous_company_id" IS NULL) OR ("intelligence_outbox"."type" = 'signal.reassociated' AND "intelligence_outbox"."signal_id" IS NOT NULL AND "intelligence_outbox"."revision_id" IS NOT NULL AND "intelligence_outbox"."previous_company_id" IS NOT NULL AND "intelligence_outbox"."merge_id" IS NULL)),
	CONSTRAINT "intelligence_publication_version" CHECK ("intelligence_outbox"."schema_version"=1),
	CONSTRAINT "intelligence_publication_kind" CHECK ("intelligence_outbox"."type" IN ('signal.created','signal.corrected','signal.reassociated','company.merged'))
);
--> statement-breakpoint
CREATE TABLE "intelligence_publication_checkpoints" (
	"firm_id" uuid NOT NULL,
	"consumer" text NOT NULL,
	"sequence" numeric(30, 0) NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "intelligence_publication_checkpoints_firm_id_consumer_pk" PRIMARY KEY("firm_id","consumer"),
	CONSTRAINT "intelligence_checkpoint_nonnegative" CHECK ("intelligence_publication_checkpoints"."sequence" >= 0)
);
--> statement-breakpoint
CREATE TABLE "intelligence_publication_clock" (
	"firm_id" uuid PRIMARY KEY NOT NULL,
	"sequence" numeric(30, 0) DEFAULT '0' NOT NULL,
	CONSTRAINT "intelligence_clock_nonnegative" CHECK ("intelligence_publication_clock"."sequence" >= 0)
);
--> statement-breakpoint
CREATE TABLE "intelligence_publication_receipts" (
	"firm_id" uuid NOT NULL,
	"consumer" text NOT NULL,
	"publication_id" uuid NOT NULL,
	"sequence" numeric(30, 0) NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "intelligence_publication_receipts_firm_id_consumer_publication_id_pk" PRIMARY KEY("firm_id","consumer","publication_id")
);
--> statement-breakpoint
CREATE TABLE "intelligence_refresh_capabilities" (
	"firm_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"capability" text NOT NULL,
	"state" text NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "intelligence_refresh_capabilities_job_id_capability_pk" PRIMARY KEY("job_id","capability"),
	CONSTRAINT "intelligence_refresh_capability" CHECK ("intelligence_refresh_capabilities"."capability" IN ('profile','signals')),
	CONSTRAINT "intelligence_refresh_state" CHECK ("intelligence_refresh_capabilities"."state" IN ('pending','succeeded','failed'))
);
--> statement-breakpoint
ALTER TABLE "intelligence_ingestion_outcomes" ADD CONSTRAINT "intelligence_ingestion_outcomes_firm_id_company_id_intelligence_companies_firm_id_id_fk" FOREIGN KEY ("firm_id","company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_ingestion_outcomes" ADD CONSTRAINT "intelligence_ingestion_outcomes_firm_id_job_id_intelligence_jobs_firm_id_id_fk" FOREIGN KEY ("firm_id","job_id") REFERENCES "public"."intelligence_jobs"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_jobs" ADD CONSTRAINT "intelligence_jobs_firm_id_company_id_intelligence_companies_firm_id_id_fk" FOREIGN KEY ("firm_id","company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_outbox" ADD CONSTRAINT "intelligence_outbox_firm_id_signal_id_intelligence_signals_firm_id_id_fk" FOREIGN KEY ("firm_id","signal_id") REFERENCES "public"."intelligence_signals"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_outbox" ADD CONSTRAINT "intelligence_outbox_firm_id_company_id_signal_id_revision_id_intelligence_signal_revisions_firm_id_company_id_signal_id_id_fk" FOREIGN KEY ("firm_id","company_id","signal_id","revision_id") REFERENCES "public"."intelligence_signal_revisions"("firm_id","company_id","signal_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_outbox" ADD CONSTRAINT "intelligence_outbox_firm_id_previous_company_id_intelligence_companies_firm_id_id_fk" FOREIGN KEY ("firm_id","previous_company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_outbox" ADD CONSTRAINT "intelligence_outbox_firm_id_merge_id_intelligence_company_merges_firm_id_id_fk" FOREIGN KEY ("firm_id","merge_id") REFERENCES "public"."intelligence_company_merges"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_outbox" ADD CONSTRAINT "intelligence_outbox_firm_id_company_id_intelligence_companies_firm_id_id_fk" FOREIGN KEY ("firm_id","company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_publication_checkpoints" ADD CONSTRAINT "intelligence_publication_checkpoints_firm_id_research_firms_id_fk" FOREIGN KEY ("firm_id") REFERENCES "public"."research_firms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_publication_clock" ADD CONSTRAINT "intelligence_publication_clock_firm_id_research_firms_id_fk" FOREIGN KEY ("firm_id") REFERENCES "public"."research_firms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_publication_receipts" ADD CONSTRAINT "intelligence_publication_receipts_firm_id_publication_id_sequence_intelligence_outbox_firm_id_id_sequence_fk" FOREIGN KEY ("firm_id","publication_id","sequence") REFERENCES "public"."intelligence_outbox"("firm_id","id","sequence") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_refresh_capabilities" ADD CONSTRAINT "intelligence_refresh_capabilities_firm_id_job_id_intelligence_jobs_firm_id_id_fk" FOREIGN KEY ("firm_id","job_id") REFERENCES "public"."intelligence_jobs"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "intelligence_job_claim" ON "intelligence_jobs" USING btree ("state","available_at");--> statement-breakpoint
CREATE UNIQUE INDEX "intelligence_job_live_company" ON "intelligence_jobs" USING btree ("firm_id","company_id") WHERE "intelligence_jobs"."state" IN ('queued','running');--> statement-breakpoint
CREATE UNIQUE INDEX "intelligence_publication_revision" ON "intelligence_outbox" USING btree ("firm_id","revision_id") WHERE "intelligence_outbox"."revision_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "intelligence_publication_merge" ON "intelligence_outbox" USING btree ("firm_id","merge_id") WHERE "intelligence_outbox"."merge_id" IS NOT NULL;