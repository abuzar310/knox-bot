CREATE TABLE "ai_backups" (
	"id" serial PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_by" text,
	"note" text,
	"counts" jsonb NOT NULL,
	"hash" text NOT NULL,
	"size" integer NOT NULL,
	"data" "bytea" NOT NULL,
	"blob_ids" text[] DEFAULT '{}' NOT NULL,
	"keep_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_blobs" (
	"guild_id" text NOT NULL,
	"id" text NOT NULL,
	"mime" text NOT NULL,
	"size" integer NOT NULL,
	"data" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_blobs_guild_id_id_pk" PRIMARY KEY("guild_id","id")
);
--> statement-breakpoint
CREATE TABLE "ai_forwards" (
	"guild_id" text NOT NULL,
	"old_id" text NOT NULL,
	"new_id" text NOT NULL,
	"kind" text NOT NULL,
	"action_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_forwards_guild_id_old_id_pk" PRIMARY KEY("guild_id","old_id")
);
--> statement-breakpoint
CREATE TABLE "ai_member_prefs" (
	"guild_id" text NOT NULL,
	"user_id" text NOT NULL,
	"memory" boolean DEFAULT true NOT NULL,
	"readable" boolean DEFAULT true NOT NULL,
	"language" text,
	"answer_length" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_member_prefs_guild_id_user_id_pk" PRIMARY KEY("guild_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "ai_policies" (
	"guild_id" text PRIMARY KEY NOT NULL,
	"policy" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"logged_version" integer DEFAULT 0 NOT NULL,
	"owner_id" text,
	"owner_told" text,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_usage" (
	"id" serial PRIMARY KEY NOT NULL,
	"day" text NOT NULL,
	"guild_id" text NOT NULL,
	"job" text NOT NULL,
	"model" text NOT NULL,
	"payer" text DEFAULT 'host' NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"web_searches" integer DEFAULT 0 NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_web_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "kb_entries" (
	"id" serial PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"kind" text NOT NULL,
	"question" text DEFAULT '' NOT NULL,
	"body" text NOT NULL,
	"phrasings" text[] DEFAULT '{}' NOT NULL,
	"phrased_at" timestamp with time zone,
	"search" "tsvector" DEFAULT ''::tsvector NOT NULL,
	"fold_version" integer DEFAULT 0 NOT NULL,
	"audience" text NOT NULL,
	"author_id" text NOT NULL,
	"saved_by" text NOT NULL,
	"origin_tainted" boolean DEFAULT false NOT NULL,
	"source_channel_id" text,
	"source_message_id" text,
	"source_changed_at" timestamp with time zone,
	"valid_until" timestamp with time zone,
	"reminded_at" timestamp with time zone,
	"uses" integer DEFAULT 0 NOT NULL,
	"helped" integer DEFAULT 0 NOT NULL,
	"not_helped" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kb_questions" (
	"id" serial PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"message_id" text,
	"user_id" text,
	"turn_id" text,
	"question" text,
	"gist" text DEFAULT '' NOT NULL,
	"outcome" text NOT NULL,
	"posted" boolean NOT NULL,
	"topic" text,
	"entry_ids" integer[] DEFAULT '{}' NOT NULL,
	"reply_message_id" text,
	"first_reply_at" timestamp with time zone,
	"staff_reply_id" text,
	"staff_reply_by" text,
	"handoff_at" timestamp with time zone,
	"handoff_ref" text,
	"helped" boolean,
	"closed_by_entry" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kb_settings" (
	"guild_id" text PRIMARY KEY NOT NULL,
	"help_channels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"starter_topics" boolean DEFAULT true NOT NULL,
	"helper_role_id" text,
	"staff_channel_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "audience" text DEFAULT 'staff' NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_backups" ADD CONSTRAINT "ai_backups_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_blobs" ADD CONSTRAINT "ai_blobs_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_forwards" ADD CONSTRAINT "ai_forwards_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_member_prefs" ADD CONSTRAINT "ai_member_prefs_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_policies" ADD CONSTRAINT "ai_policies_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_web_requests" ADD CONSTRAINT "ai_web_requests_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kb_entries" ADD CONSTRAINT "kb_entries_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kb_questions" ADD CONSTRAINT "kb_questions_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kb_settings" ADD CONSTRAINT "kb_settings_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_backups_guild" ON "ai_backups" USING btree ("guild_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_usage_key" ON "ai_usage" USING btree ("day","guild_id","job","model","payer");--> statement-breakpoint
CREATE INDEX "ai_usage_guild" ON "ai_usage" USING btree ("guild_id","day");--> statement-breakpoint
CREATE INDEX "ai_web_requests_due" ON "ai_web_requests" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "ai_web_requests_person" ON "ai_web_requests" USING btree ("guild_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "kb_entries_guild" ON "kb_entries" USING btree ("guild_id","kind","audience");--> statement-breakpoint
CREATE INDEX "kb_entries_search" ON "kb_entries" USING gin ("search");--> statement-breakpoint
CREATE UNIQUE INDEX "kb_entries_page" ON "kb_entries" USING btree ("guild_id","source_message_id") WHERE kind = 'page';--> statement-breakpoint
CREATE INDEX "kb_entries_source" ON "kb_entries" USING btree ("guild_id","source_message_id") WHERE kind = 'saved' AND source_message_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "kb_entries_ends" ON "kb_entries" USING btree ("valid_until") WHERE valid_until IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "kb_questions_turn" ON "kb_questions" USING btree ("turn_id");--> statement-breakpoint
CREATE INDEX "kb_questions_guild" ON "kb_questions" USING btree ("guild_id","created_at");--> statement-breakpoint
CREATE INDEX "kb_questions_user" ON "kb_questions" USING btree ("guild_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "kb_questions_message" ON "kb_questions" USING btree ("guild_id","message_id");