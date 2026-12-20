ALTER TABLE "locations" ADD COLUMN "merged_into_id" integer;--> statement-breakpoint
ALTER TABLE "locations" ADD CONSTRAINT "locations_merged_into_id_locations_id_fk" FOREIGN KEY ("merged_into_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "locations_merged_into_idx" ON "locations" USING btree ("merged_into_id");