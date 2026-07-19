CREATE TABLE "access_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"access_key" varchar(128) NOT NULL,
	"secret_key" text NOT NULL,
	"owner_id" varchar(256) DEFAULT 'root' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "buckets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" varchar(63) NOT NULL,
	"region" varchar(64) NOT NULL,
	"owner_id" varchar(256) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "multipart_part_chunks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"part_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"byte_offset" bigint NOT NULL,
	"size" integer NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"telegram_chat_id" text NOT NULL,
	"telegram_message_id" bigint NOT NULL,
	"telegram_file_id" text NOT NULL,
	"telegram_file_unique_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "multipart_parts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"upload_id" uuid NOT NULL,
	"part_number" integer NOT NULL,
	"size" bigint NOT NULL,
	"etag" varchar(128) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "multipart_uploads" (
	"upload_id" uuid PRIMARY KEY NOT NULL,
	"bucket_id" uuid NOT NULL,
	"key" text NOT NULL,
	"owner_id" varchar(256) NOT NULL,
	"content_type" text DEFAULT 'application/octet-stream' NOT NULL,
	"content_disposition" text,
	"content_encoding" text,
	"content_language" text,
	"cache_control" text,
	"expires_at" timestamp with time zone,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"initiated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "object_chunks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"object_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"byte_offset" bigint NOT NULL,
	"size" integer NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"telegram_chat_id" text NOT NULL,
	"telegram_message_id" bigint NOT NULL,
	"telegram_file_id" text NOT NULL,
	"telegram_file_unique_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "objects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bucket_id" uuid NOT NULL,
	"key" text NOT NULL,
	"size" bigint NOT NULL,
	"etag" varchar(128) NOT NULL,
	"content_type" text DEFAULT 'application/octet-stream' NOT NULL,
	"content_disposition" text,
	"content_encoding" text,
	"content_language" text,
	"cache_control" text,
	"expires_at" timestamp with time zone,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "multipart_part_chunks" ADD CONSTRAINT "multipart_part_chunks_part_id_multipart_parts_id_fk" FOREIGN KEY ("part_id") REFERENCES "public"."multipart_parts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "multipart_parts" ADD CONSTRAINT "multipart_parts_upload_id_multipart_uploads_upload_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."multipart_uploads"("upload_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "multipart_uploads" ADD CONSTRAINT "multipart_uploads_bucket_id_buckets_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."buckets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "object_chunks" ADD CONSTRAINT "object_chunks_object_id_objects_id_fk" FOREIGN KEY ("object_id") REFERENCES "public"."objects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "objects" ADD CONSTRAINT "objects_bucket_id_buckets_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."buckets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "access_keys_access_key_uidx" ON "access_keys" USING btree ("access_key");--> statement-breakpoint
CREATE UNIQUE INDEX "buckets_name_uidx" ON "buckets" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "multipart_part_chunks_part_sequence_uidx" ON "multipart_part_chunks" USING btree ("part_id","sequence");--> statement-breakpoint
CREATE INDEX "multipart_part_chunks_part_offset_idx" ON "multipart_part_chunks" USING btree ("part_id","byte_offset");--> statement-breakpoint
CREATE UNIQUE INDEX "multipart_parts_upload_number_uidx" ON "multipart_parts" USING btree ("upload_id","part_number");--> statement-breakpoint
CREATE INDEX "multipart_uploads_bucket_key_idx" ON "multipart_uploads" USING btree ("bucket_id","key");--> statement-breakpoint
CREATE INDEX "multipart_uploads_initiated_idx" ON "multipart_uploads" USING btree ("initiated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "object_chunks_object_sequence_uidx" ON "object_chunks" USING btree ("object_id","sequence");--> statement-breakpoint
CREATE INDEX "object_chunks_object_offset_idx" ON "object_chunks" USING btree ("object_id","byte_offset");--> statement-breakpoint
CREATE UNIQUE INDEX "objects_bucket_key_uidx" ON "objects" USING btree ("bucket_id","key");--> statement-breakpoint
CREATE INDEX "objects_bucket_key_idx" ON "objects" USING btree ("bucket_id","key");