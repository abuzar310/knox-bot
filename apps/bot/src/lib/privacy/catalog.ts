// Every table that names a person, and what /privacy says about it: which box deletes it, or why it stays. A table with
// a person's id and no entry fails catalog.test.ts, so whoever adds one decides what happens to it.
import { KEEP } from "../agent/retention.js";

export type BoxId = "notes" | "questions" | "reminders" | "highlights" | "birthday";

/** the boxes of the form, in its order. label and hint: what Discord shows, at most 100 characters each */
export const BOXES: ReadonlyArray<{ id: BoxId; label: string; hint: string }> = [
  { id: "notes", label: "What ZARU remembers about me", hint: "All your notes, and older questions they were told in" },
  { id: "questions", label: "My AI questions and answers", hint: "Also your roles in server backups, and the language and length you chose. Daily limits stay" },
  { id: "reminders", label: "My reminders", hint: "All of them" },
  { id: "highlights", label: "My highlight words", hint: "All of them" },
  { id: "birthday", label: "My birthday and AFK note", hint: "Both" },
];

/** what nobody deletes here, with the reason people read */
export const STAYS = {
  levels: { what: "Levels and coins, items, pets and message counts", why: "ask staff" },
  staff: { what: "Moderation cases, quarantines, appeals, tickets, modmail and applications", why: "staff need them when somebody comes back" },
  ledger: { what: "What ZARU's AI did for staff, asked by you or done to you, and its limits", why: `the safety record, ${KEEP.actions} days` },
  posted: { what: "Suggestions and confessions", why: "they are posted, and staff can look up who broke a rule in one" },
  setup: { what: "What you set up or entered on the server: tags, feeds, giveaways, saved answers and the like", why: "the server works with it" },
  roles: { what: "Who invited you, and roles that come back or end by themselves", why: "the server works with it" },
  backups: { what: "Blocks against you in a channel, also inside channel backups", why: "a safety record" },
} as const;
export type StayId = keyof typeof STAYS;

type Entry = {
  /** the columns that hold a person's id */
  people: readonly string[];
  /** the box that deletes it */
  box?: BoxId;
  /** why it stays, or part of it */
  stays?: StayId;
};

/** by the table's name in the database */
export const CATALOG: Readonly<Record<string, Entry>> = {
  ai_memories: { people: ["subject_id", "author_id"], box: "notes" },
  ai_turns: { people: ["user_id"], box: "questions" },
  ai_member_prefs: { people: ["user_id"], box: "questions" },
  ai_web_requests: { people: ["user_id"], box: "questions" },
  kb_questions: { people: ["user_id", "staff_reply_by"], box: "questions" },
  reminders: { people: ["user_id"], box: "reminders" },
  highlights: { people: ["user_id"], box: "highlights" },
  member_profiles: { people: ["user_id"], box: "birthday", stays: "levels" },

  shop_inventory: { people: ["user_id"], stays: "levels" },
  shop_purchases: { people: ["user_id"], stays: "levels" },
  lottery_tickets: { people: ["user_id"], stays: "levels" },
  animals: { people: ["user_id"], stays: "levels" },
  member_daily_messages: { people: ["user_id"], stays: "levels" },

  mod_cases: { people: ["target_id", "moderator_id"], stays: "staff" },
  quarantines: { people: ["user_id"], stays: "staff" },
  quarantine_appeals: { people: ["user_id", "decided_by"], stays: "staff" },
  tickets: { people: ["opener_id", "claimed_by"], stays: "staff" },
  modmail_threads: { people: ["user_id"], stays: "staff" },
  modmail_blocks: { people: ["user_id", "blocked_by"], stays: "staff" },
  applications: { people: ["user_id", "reviewer_id"], stays: "staff" },

  ai_actions: { people: ["requester_id", "approver_id", "undone_by"], stays: "ledger" },
  ai_plans: { people: ["requester_id", "decided_by"], stays: "ledger" },
  ai_velocity: { people: ["requester_id"], stays: "ledger" },
  ai_holds: { people: ["user_id", "lifted_by"], stays: "ledger" },
  audit_logs: { people: ["actor_id"], stays: "ledger" },

  suggestions: { people: ["user_id"], stays: "posted" },
  confessions: { people: ["user_id"], stays: "posted" },

  invite_joins: { people: ["member_id", "inviter_id"], stays: "roles" },
  sticky_roles: { people: ["user_id"], stays: "roles" },
  temp_roles: { people: ["user_id", "granted_by"], stays: "roles" },

  guilds: { people: ["owner_id"], stays: "setup" },
  command_overrides: { people: ["allow_id"], stays: "setup" },
  custom_tags: { people: ["author_id"], stays: "setup" },
  giveaways: { people: ["host_id", "entries"], stays: "setup" },
  temp_voice_channels: { people: ["owner_id"], stays: "setup" },
  feed_subscriptions: { people: ["created_by"], stays: "setup" },
  sticky_messages: { people: ["created_by"], stays: "setup" },
  scheduled_posts: { people: ["created_by"], stays: "setup" },
  application_forms: { people: ["created_by"], stays: "setup" },
  shop_items: { people: ["created_by"], stays: "setup" },
  auto_responses: { people: ["created_by"], stays: "setup" },
  guild_playlists: { people: ["owner_id"], stays: "setup" },
  kb_entries: { people: ["author_id", "saved_by"], stays: "setup" },
  kb_settings: { people: ["updated_by"], stays: "setup" },
  ai_policies: { people: ["owner_id", "owner_told", "updated_by"], stays: "setup" },

  ai_backups: { people: ["created_by"], stays: "backups" },
};

/** what the panel says ZARU keeps, with how long. An area of the AI adds its own lines (AgentArea.personal) */
export const KEPT_LINES: readonly string[] = [
  "Notes you asked it to keep, highlight words, birthday and AFK note: until you delete them",
  `Your questions and its answers, shortened: ${KEEP.turns} days`,
  "Reminders: until they fire",
  "Levels, coins, items, pets and message counts: ask staff",
  `What it did for staff: ${KEEP.actions} days. Of a DM from staff that is who got it and how long it was. Cards that asked for an OK: ${KEEP.plans} days`,
];
