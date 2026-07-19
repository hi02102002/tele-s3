CREATE TABLE "telegram_garbage" (
	"id" uuid PRIMARY KEY NOT NULL,
	"telegram_chat_id" text NOT NULL,
	"telegram_message_id" bigint NOT NULL,
	"telegram_file_id" text NOT NULL,
	"delete_after" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_garbage_message_uidx" ON "telegram_garbage" USING btree ("telegram_chat_id","telegram_message_id");--> statement-breakpoint
CREATE INDEX "telegram_garbage_delete_after_idx" ON "telegram_garbage" USING btree ("delete_after");