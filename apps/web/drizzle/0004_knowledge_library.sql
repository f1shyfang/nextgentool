CREATE TABLE "knowledge_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"firm_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "knowledge_source_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"filename" text,
	"media_type" text,
	"byte_size" bigint,
	"blob_key" text,
	"content_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "knowledge_source_versions_version_check" CHECK ("knowledge_source_versions"."version" > 0),
	CONSTRAINT "knowledge_source_versions_byte_size_check" CHECK ("knowledge_source_versions"."byte_size" >= 0)
);
--> statement-breakpoint
CREATE TABLE "knowledge_sources" (
	"id" uuid PRIMARY KEY NOT NULL,
	"firm_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"visibility" text NOT NULL,
	"status" text NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"create_fingerprint" text NOT NULL,
	CONSTRAINT "knowledge_sources_kind_check" CHECK ("knowledge_sources"."kind" in ('document', 'note')),
	CONSTRAINT "knowledge_sources_visibility_check" CHECK ("knowledge_sources"."visibility" in ('private', 'firm')),
	CONSTRAINT "knowledge_sources_status_check" CHECK ("knowledge_sources"."status" in ('uploaded', 'saved')),
	CONSTRAINT "knowledge_sources_version_check" CHECK ("knowledge_sources"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "knowledge_audit_events" ADD CONSTRAINT "knowledge_audit_events_source_id_knowledge_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."knowledge_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_source_versions" ADD CONSTRAINT "knowledge_source_versions_source_id_knowledge_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."knowledge_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_audit_events_source_created_idx" ON "knowledge_audit_events" USING btree ("source_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_source_versions_source_version_idx" ON "knowledge_source_versions" USING btree ("source_id","version");--> statement-breakpoint
CREATE INDEX "knowledge_sources_firm_updated_idx" ON "knowledge_sources" USING btree ("firm_id","updated_at");