ALTER TABLE "intelligence_signals" ADD CONSTRAINT "intelligence_signal_firm_id" UNIQUE("firm_id","id");
--> statement-breakpoint
CREATE TABLE "intelligence_signal_reports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"firm_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"signal_id" uuid NOT NULL,
	"title" varchar(300) NOT NULL,
	"revision_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"reason" varchar(2000) NOT NULL,
	"status" text NOT NULL,
	"version" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"resolution_reason" varchar(2000),
	"resolved_by" text,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "intelligence_report_kind" CHECK ("intelligence_signal_reports"."kind" IN ('incorrect_company', 'duplicate', 'unreliable')),
	CONSTRAINT "intelligence_report_status" CHECK ("intelligence_signal_reports"."status" IN ('open', 'resolved', 'dismissed')),
	CONSTRAINT "intelligence_report_version" CHECK ("intelligence_signal_reports"."version" > 0),
	CONSTRAINT "intelligence_report_reason" CHECK (length(trim("intelligence_signal_reports"."reason")) > 0),
	CONSTRAINT "intelligence_report_resolution" CHECK (("intelligence_signal_reports"."status" = 'open' AND "intelligence_signal_reports"."resolution_reason" IS NULL AND "intelligence_signal_reports"."resolved_by" IS NULL AND "intelligence_signal_reports"."resolved_at" IS NULL) OR ("intelligence_signal_reports"."status" <> 'open' AND "intelligence_signal_reports"."resolution_reason" IS NOT NULL AND length(trim("intelligence_signal_reports"."resolution_reason")) > 0 AND "intelligence_signal_reports"."resolved_by" IS NOT NULL AND "intelligence_signal_reports"."resolved_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "intelligence_signal_transfers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"firm_id" uuid NOT NULL,
	"signal_id" uuid NOT NULL,
	"title" varchar(300) NOT NULL,
	"from_company_id" uuid NOT NULL,
	"to_company_id" uuid NOT NULL,
	"from_company_name" varchar(200) NOT NULL,
	"to_company_name" varchar(200) NOT NULL,
	"reason" varchar(2000) NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "intelligence_transfer_distinct" CHECK ("intelligence_signal_transfers"."from_company_id" <> "intelligence_signal_transfers"."to_company_id"),
	CONSTRAINT "intelligence_transfer_reason" CHECK (length(trim("intelligence_signal_transfers"."reason")) > 0)
);
--> statement-breakpoint
ALTER TABLE "intelligence_signal_revisions" DROP CONSTRAINT "intelligence_signal_revision_number";--> statement-breakpoint
ALTER TABLE "intelligence_signal_revisions" DROP CONSTRAINT "intelligence_revision_signal_fk";
--> statement-breakpoint
ALTER TABLE "intelligence_signal_reports" ADD CONSTRAINT "intelligence_report_revision_fk" FOREIGN KEY ("firm_id","company_id","signal_id","revision_id") REFERENCES "public"."intelligence_signal_revisions"("firm_id","company_id","signal_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_signal_transfers" ADD CONSTRAINT "intelligence_transfer_signal_fk" FOREIGN KEY ("firm_id","signal_id") REFERENCES "public"."intelligence_signals"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_signal_transfers" ADD CONSTRAINT "intelligence_transfer_source_fk" FOREIGN KEY ("firm_id","from_company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_signal_transfers" ADD CONSTRAINT "intelligence_transfer_target_fk" FOREIGN KEY ("firm_id","to_company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "intelligence_report_queue" ON "intelligence_signal_reports" USING btree ("firm_id","company_id","created_at");--> statement-breakpoint
CREATE INDEX "intelligence_transfer_source" ON "intelligence_signal_transfers" USING btree ("firm_id","from_company_id","created_at");--> statement-breakpoint
CREATE INDEX "intelligence_transfer_target" ON "intelligence_signal_transfers" USING btree ("firm_id","to_company_id","created_at");--> statement-breakpoint
ALTER TABLE "intelligence_signal_revisions" ADD CONSTRAINT "intelligence_revision_company_fk" FOREIGN KEY ("firm_id","company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_signal_revisions" ADD CONSTRAINT "intelligence_revision_signal_fk" FOREIGN KEY ("firm_id","signal_id") REFERENCES "public"."intelligence_signals"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_signal_revisions" ADD CONSTRAINT "intelligence_signal_revision_number" UNIQUE("firm_id","signal_id","revision");--> statement-breakpoint
