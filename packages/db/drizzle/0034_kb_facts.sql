-- The server facts of ai_memories become entries of the knowledge base. They are copied, not moved: the version before
-- still finds its own. fold_version 0: the bot writes their search words when it starts.
INSERT INTO "kb_entries" ("guild_id", "kind", "question", "body", "audience", "author_id", "saved_by", "origin_tainted", "source_message_id", "fold_version", "last_used_at", "created_at", "updated_at")
SELECT "guild_id", 'saved', '', "text", "audience", "author_id", "author_id", "origin_tainted", "source_message_id", 0, "last_used_at", "created_at", "created_at"
FROM "ai_memories" WHERE "scope" = 'server'
ORDER BY "id";
