CREATE TABLE "ai_actions" (
	"id" serial PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"turn_id" text,
	"plan_id" text,
	"step" integer NOT NULL,
	"tool" text NOT NULL,
	"requester_id" text NOT NULL,
	"approver_id" text,
	"input" jsonb,
	"summary" text NOT NULL,
	"risk" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"result_summary" text,
	"undo" jsonb,
	"undo_state" text DEFAULT 'none' NOT NULL,
	"undo_expires_at" timestamp with time zone,
	"undone_by" text,
	"undone_at" timestamp with time zone,
	"undo_note" text,
	"undoes_action_id" integer,
	"target_ids" text[] DEFAULT '{}' NOT NULL,
	"created_ids" text[] DEFAULT '{}' NOT NULL,
	"progress_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"snapshot" jsonb,
	"audit_reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_holds" (
	"id" serial PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"user_id" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lifted_by" text,
	"lifted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ai_memories" (
	"id" serial PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"scope" text NOT NULL,
	"subject_id" text,
	"text" text NOT NULL,
	"author_id" text NOT NULL,
	"audience" text DEFAULT 'staff' NOT NULL,
	"origin_tainted" boolean DEFAULT false NOT NULL,
	"source_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ai_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"requester_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"instruction" text NOT NULL,
	"steps" jsonb NOT NULL,
	"tainted" boolean NOT NULL,
	"taint_sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"card_channel_id" text,
	"card_message_id" text,
	"asked_at" bigint NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reply_visibility" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"results" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_turn_messages" (
	"message_id" text PRIMARY KEY NOT NULL,
	"turn_id" text NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_turns" (
	"id" text PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"user_id" text NOT NULL,
	"mode" text NOT NULL,
	"entry" text NOT NULL,
	"parent_turn_id" text,
	"question" text NOT NULL,
	"status" text,
	"answer" text,
	"model" text,
	"requests" integer,
	"tools" jsonb,
	"web_searches" integer,
	"cost_usd" double precision,
	"tainted" boolean,
	"sensitive" boolean,
	"plan_id" text,
	"ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_velocity" (
	"id" serial PRIMARY KEY NOT NULL,
	"guild_id" text NOT NULL,
	"requester_id" text NOT NULL,
	"kind" text NOT NULL,
	"established" integer NOT NULL,
	"fresh" integer NOT NULL,
	"action_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_actions" ADD CONSTRAINT "ai_actions_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_holds" ADD CONSTRAINT "ai_holds_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_memories" ADD CONSTRAINT "ai_memories_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_plans" ADD CONSTRAINT "ai_plans_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_turn_messages" ADD CONSTRAINT "ai_turn_messages_turn_id_ai_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."ai_turns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_turn_messages" ADD CONSTRAINT "ai_turn_messages_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_turns" ADD CONSTRAINT "ai_turns_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_velocity" ADD CONSTRAINT "ai_velocity_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_actions_guild" ON "ai_actions" USING btree ("guild_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_actions_requester" ON "ai_actions" USING btree ("guild_id","requester_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_actions_plan" ON "ai_actions" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "ai_actions_turn" ON "ai_actions" USING btree ("turn_id");--> statement-breakpoint
CREATE INDEX "ai_actions_target_ids" ON "ai_actions" USING gin ("target_ids");--> statement-breakpoint
CREATE INDEX "ai_actions_created_ids" ON "ai_actions" USING gin ("created_ids");--> statement-breakpoint
CREATE INDEX "ai_holds_user" ON "ai_holds" USING btree ("guild_id","user_id");--> statement-breakpoint
CREATE INDEX "ai_memories_subject" ON "ai_memories" USING btree ("guild_id","scope","subject_id");--> statement-breakpoint
CREATE INDEX "ai_plans_due" ON "ai_plans" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "ai_plans_guild" ON "ai_plans" USING btree ("guild_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_turn_messages_turn" ON "ai_turn_messages" USING btree ("turn_id");--> statement-breakpoint
CREATE INDEX "ai_turns_user" ON "ai_turns" USING btree ("guild_id","user_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_turns_guild" ON "ai_turns" USING btree ("guild_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_velocity_requester" ON "ai_velocity" USING btree ("guild_id","requester_id","created_at");