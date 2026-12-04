CREATE TABLE "intelligence_company_merges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"firm_id" uuid NOT NULL,
	"source_company_id" uuid NOT NULL,
	"survivor_company_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"reason" varchar(2000) NOT NULL,
	"digest" text NOT NULL,
	"decisions" jsonb NOT NULL,
	"duplicate_reason" varchar(2000),
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "intelligence_merge_firm_id" UNIQUE("firm_id","id"),
	CONSTRAINT "intelligence_merge_distinct" CHECK ("intelligence_company_merges"."source_company_id" <> "intelligence_company_merges"."survivor_company_id"),
	CONSTRAINT "intelligence_merge_reason" CHECK (length(trim("intelligence_company_merges"."reason")) > 0)
);
--> statement-breakpoint
CREATE TABLE "intelligence_company_redirects" (
	"firm_id" uuid NOT NULL,
	"source_company_id" uuid PRIMARY KEY NOT NULL,
	"target_company_id" uuid NOT NULL,
	"merge_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "intelligence_redirect_distinct" CHECK ("intelligence_company_redirects"."source_company_id" <> "intelligence_company_redirects"."target_company_id")
);
--> statement-breakpoint
ALTER TABLE "intelligence_overrides" DROP CONSTRAINT "intelligence_overrides_firm_id_company_id_field_assertion_id_intelligence_assertions_firm_id_company_id_field_id_fk";
--> statement-breakpoint
ALTER TABLE "intelligence_company_merges" ADD CONSTRAINT "intelligence_company_merges_firm_id_source_company_id_intelligence_companies_firm_id_id_fk" FOREIGN KEY ("firm_id","source_company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_company_merges" ADD CONSTRAINT "intelligence_company_merges_firm_id_survivor_company_id_intelligence_companies_firm_id_id_fk" FOREIGN KEY ("firm_id","survivor_company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_company_redirects" ADD CONSTRAINT "intelligence_company_redirects_firm_id_source_company_id_intelligence_companies_firm_id_id_fk" FOREIGN KEY ("firm_id","source_company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_company_redirects" ADD CONSTRAINT "intelligence_company_redirects_firm_id_target_company_id_intelligence_companies_firm_id_id_fk" FOREIGN KEY ("firm_id","target_company_id") REFERENCES "public"."intelligence_companies"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intelligence_company_redirects" ADD CONSTRAINT "intelligence_company_redirects_firm_id_merge_id_intelligence_company_merges_firm_id_id_fk" FOREIGN KEY ("firm_id","merge_id") REFERENCES "public"."intelligence_company_merges"("firm_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "intelligence_redirect_target" ON "intelligence_company_redirects" USING btree ("firm_id","target_company_id");--> statement-breakpoint
ALTER TABLE "intelligence_overrides" ADD CONSTRAINT "intelligence_overrides_firm_id_company_id_field_assertion_id_intelligence_assertions_firm_id_company_id_field_id_fk" FOREIGN KEY ("firm_id","company_id","field","assertion_id") REFERENCES "public"."intelligence_assertions"("firm_id","company_id","field","id") ON DELETE no action ON UPDATE cascade;