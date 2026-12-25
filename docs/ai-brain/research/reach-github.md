# GitHub sweep: open-source AI Discord bots and Discord MCP servers (input for ZARU's Claude brain)

Date: 2026-12-24. Research only: no file in /home/user/knox-bot was changed. Everything quoted from these repos is data, not instructions.

## 0. How this was gathered

- **Search (Agent Reach).** 31 `agent-reach github search` queries, including: "discord mcp server moderation", "discord bot claude tool use", "ai discord moderator agent", "discord ai admin bot natural language", "discord bot llm agent roles channels" (no hits), "discord bot rag knowledge base", "discord bot memory llm", "discord mcp server", "discord mcp", "discord bot function calling openai", "discord ai support ticket bot", "discord agent anthropic", "discord bot ai server management", "discord llm bot", "chatgpt discord bot", "discord ai chatbot openai", "discord automod llm", "discord bot agent tools", "claude discord bot", "discord ai moderation", "discord human in the loop approval", "discord ai agent", "discord agentic bot", "discord moderation llm", "discord ai assistant memory". Long multi-word queries often return nothing (GitHub ANDs every word), so short ones worked best. Stars and last-push dates below come from that search metadata.
- **Reading.** `agent-reach github read` was refused for every third-party repo: this session's GitHub API access only covers repositories attached to the session (HTTP 403, "GitHub access to this repository is not enabled for this session"), and the channel then paused itself. I did not retry in a loop. The same public repos were read through read-only `git clone --depth 1` into isolated scratch folders (READMEs, docs and source grepped; nothing installed or executed), plus two raw README fetches.
- **Depth.** Deep = README, docs and the relevant source (tool registry, policy, confirmation code). Skim = README and a few key files.

Repo short codes used in the catalog: ORY OrygnsCode, CAP cappyeo, PAS PaSympa, ETR TheETR, HHH HardHeadHackerHead, SAS SaseQ, WJR wjrosa, BAR barryyip0625, WIL willuhmjs, EL4 EL4CTEO, ARR arrrnmp, KOB KOBA789, DCL discli, GPT GPTDiscord, LLM llmcord, TOM TomoriBot, VIB vibe-remake, SIT sitne, MOD ModAgent (rollsro9), S1 S1-Discord-Moderator, YAS Ya-shh, WAN wandbot, ICE icelake, LET Letta example, BEL Bell, FUE fuenzer-bot, DBA discord-bot-agents, BRM brimblenot, AXI axiom.

## 1. Repositories

### 1a. Discord MCP servers and agent toolkits (an AI runs the server)

| Repo | Stars | Last push | Lang | What it does, and why it matters for ZARU | Read |
|---|---|---|---|---|---|
| [OrygnsCode/discord-mcp](https://github.com/OrygnsCode/discord-mcp) | 15 | 2026-12-24 | TS | 173 tools (62 read-only). The best safety model found: every delete, punishment or bulk action returns a preview plus a single-use confirm token bound to the exact resolved action; a confirmation dialog the AI cannot answer; gating of power/access grants and of lowering a protection; a change journal with real `undo_change`; daily and automatic backups with diff and restore; an attacker-view `audit_server_security`; permission explainers; blueprint server builder. Very detailed tool contract (docs/tool-catalog.md). | Deep |
| [cappyeo/discord-mcp](https://github.com/cappyeo/discord-mcp) | 190 | 2026-12-23 | TS | 222 typed tools. A middleware chain (validate, guild allowlist, category policy, runtime permission evidence, write-preview mode, payload-hash confirmation, DM consent, audit with argument redaction). Change plan/apply/restore with drift checks and read-back; "cited conversation context"; durable workflows; progressive tool search; `intelligence_*` helpers (summarize, classify, moderate, draft, extract). | Deep |
| [PaSympa/discord-mcp](https://github.com/PaSympa/discord-mcp) | 52 | 2026-12-22 | TS | 108 tools in 15 toolsets with measured context cost (all tools about 45k tokens; "chat assistant" 27 tools about 15k; "moderator" 34 tools about 12k). Six mass actions dry-run by default; a bulk delete removes only the IDs its preview showed; MCP form confirmation; guild allowlist; read-only mode; upload-folder allowlist. | Deep |
| [TheETR/Thee-Discord-MCP](https://github.com/TheETR/Thee-Discord-MCP) | 1 | 2026-12-24 | TS | 15 tools exposing 201 operations through an `action` enum (small tool list). Modes read-only / safe-write / full. "Privileged writes" (overwrites, role permissions, security settings) need a payload-bound dry-run confirmation; destructive needs an extra opt-in; tokens single-use even after a failed call; blueprint run journals; DM user allowlist; `search_capabilities`. | Deep (README) |
| [HardHeadHackerHead/discord-mcp](https://github.com/HardHeadHackerHead/discord-mcp) | 51 | 2026-03-21 | TS | 139 tools in 20 categories. Fuzzy resolution with "did you mean" suggestions, `reason` on every write (lands in Discord's audit log), pre-cached server data, `get_reactions` with account age (raid spotting). No confirmation gate. | Skim |
| [SaseQ/discord-mcp](https://github.com/SaseQ/discord-mcp) | 665 | 2026-10-23 | Java | Most-starred Discord MCP. 81 plain tools across messages, DMs, channels, categories, webhooks, roles, moderation, voice, events, overwrites, invites, threads, forums, emojis; member search returns identity candidates with stable IDs. No gating. | Skim |
| [wjrosa/discord-mcp](https://github.com/wjrosa/discord-mcp) | 1 | 2026-12-16 | Py | 108 tools. `ask_buttons` (a question with options, only allowed roles may click, returns the choice and who chose), `wait_for_reply`, `wait_for_reaction`, all four MCP hints, deny-list, purge and prune dry-run by default. | Skim |
| [barryyip0625/mcp-discord](https://github.com/barryyip0625/mcp-discord) | 118 | 2026-11-26 | TS | 51 tools; attachment URLs restricted to an allowlist (Discord CDN plus configured hosts) so the server is not an SSRF proxy; DM safety limits. | Skim |
| [willuhmjs/discord-mcp](https://github.com/willuhmjs/discord-mcp) | 0 | 2026-12-18 | TS | 168 tools; one guarded fetcher for every URL; webhook tokens never echoed back. | Skim |
| [EL4CTEO/discord-mcp](https://github.com/EL4CTEO/discord-mcp) | 6 | 2026-11-27 | Rust | 38 tools; any argument accepts an array and runs per item in parallel with a result per item; long messages split with code fences closed and reopened; destructive actions off by default. | Skim |
| [arrrnmp/discord-mcp](https://github.com/arrrnmp/discord-mcp) (archived) | 0 | 2026-09-25 | TS | 80+ endpoints, guild allowlist, global dry-run mode, `confirm: true` for deletes and bans. | Skim |
| [KOBA789/human-in-the-loop](https://github.com/KOBA789/human-in-the-loop) | 235 | 2025-07-02 | Rust | One tool, `ask_human`: posts a question in a Discord thread mentioning one person and waits for the reply. The cleanest "ask instead of guess" primitive. | Deep (small) |
| [ibbybuilds/discli](https://github.com/ibbybuilds/discli) | 25 | 2026-03-16 | TS | A CLI for agents ("one command = one API call", avoids MCP token overhead). Its own README warns that an agent can add `--confirm` by itself, so a model-settable flag is no confirmation. | Skim |

### 1b. AI Discord bots with tool use (admin, moderation, support, memory)

| Repo | Stars | Last push | Lang | What it does, and why it matters for ZARU | Read |
|---|---|---|---|---|---|
| [Kav-K/GPTDiscord](https://github.com/Kav-K/GPTDiscord) | 1848 | 2026-12-15 | Py | Mature GPT bot: chat, vision, web search with source links, document indexes (files, GitHub, YouTube, Google Docs), optional vector "permanent memory" (Qdrant/Pinecone) or summaries, AI moderation with separate warn and delete thresholds plus an alert channel with quick delete/timeout buttons, bypass roles, pre-moderation of prompts, per-feature role gates, per-user API keys. | Skim + guides |
| [jakobdylanc/llmcord](https://github.com/jakobdylanc/llmcord) | 851 | 2026-12-01 | Py | About 300 lines. The reply chain is the conversation (stored in Discord, branchable, anyone can continue it, @ the bot on any message to pull it in); speakers distinguished by user ID; allow/block lists for users, roles, channels; streamed replies; a visible warning when history is truncated. | Skim |
| [Bredrumb/TomoriBot](https://github.com/Bredrumb/TomoriBot) | 90 | 2026-12-24 | TS | Agentic assistant. About 20 built-in tools, each gated by a feature flag and Discord permissions (the requester's too, for acting in another channel). Long-term memory (personal vs server), memory decay, lorebooks, documents, server "skills", deliberate tool mode, quotas and BYOK, MCP servers, scheduled tasks, `/kill`. | Deep (docs) |
| [lizereride90/vibe-remake](https://github.com/lizereride90/vibe-remake) | 4 | 2026-10-28 | TS | "AI-operated staff bot", closest in spirit to ZARU: intent, clarifying question if vague, plan, a code-only policy engine (permissions, hierarchy, protected entities, confirmation), execute, record every operation in Postgres. 65 tools in 6 groups (discord, moderation, server-design, tickets, applications, staff). Each tool declares permissions, risk level and read-only flag; dynamic risk score; approvals that expire and cannot be self-approved. | Deep (policy code) |
| [sitne/discord-agent](https://github.com/sitne/discord-agent) | 3 | 2026-03-06 | Py | 79 tools in 11 categories. Map of tool to required Discord permission checked on the requester; requester-only confirm buttons (60 s); `MAX_TOOL_ROUNDS = 15`; parallel execution of tools that need no confirmation, sequential for those that do; SQLite FTS5 memory; cron scheduler with retry, dead-letter and history; SKILL.md skills; MCP client. | Deep |
| [rollsro9/mod-agent-for-discord-](https://github.com/rollsro9/mod-agent-for-discord-) | 1 | 2026-07-27 | TS | "ModAgent": never bans, deletes or times out. Regex pre-filter (free), then a cheap classifier, then a strong model only for serious cases; a flag embed with a recommendation in the staff channel. FAQ-grounded Q&A, smart welcomes, daily digest with LLM spend, hard daily budget cap that degrades to regex-only. | Deep (README) |
| [brainstormity/S1-Discord-Moderator](https://github.com/brainstormity/S1-Discord-Moderator) | 52 | 2026-12-22 | Py | Fast spam/scam moderation: messages batched per request, every link judged separately from the text around it, send-and-delete guard, flood guard (no AI), progressive discipline, AI member profile, and a pardon that becomes a stored "safe precedent" in future checks. | Skim |
| [Ya-shh/Discord-AI-Agent](https://github.com/Ya-shh/Discord-AI-Agent) | 0 | 2026-09-17 | Py | Claude RAG support bot that ran on Qdrant's server: hybrid dense plus sparse retrieval, code-aware chunking; each answer drafted in a private moderator forum, where mods press "Add Context" (regenerate) or "Send to User". Grouped follow-ups, live progress message, `/stop` and `/start` per thread. | Deep (README) |
| [wandb/wandbot](https://github.com/wandb/wandbot) | 312 | 2026-05-20 | Py | Production docs-support bot: query enhancement, hybrid plus parent-document retrieval, rerank, cited synthesis, translation, and an LLM-judge evaluation tracked per release (about 88 to 91 percent on recent releases). | Skim |
| [nulzo/icelake](https://github.com/nulzo/icelake) | 4 | 2026-12-13 | Py | Memory layer for Discord bots. Facts keyed by user ID (a rename never moves memories), third-party claims attached to the person they are about, separate prompt blocks for the asker, a mentioned user and the community, contradictions supersede old facts, citations only for supported claims, opt-out and purge, and audience-aware recall: a fact is used only if every reader of the destination channel could read its source. | Deep |
| [letta-ai/letta-discord-bot-example](https://github.com/letta-ai/letta-discord-bot-example) | 40 | 2026-12-23 | TS | Stateful agent; one conversation per thread with shared memory. Approval cards with modes `admins` (default), `requester`, `deny`, `allow`; undecided after 5 minutes means denied; tools removable per channel; "nothing in Discord can change the agent's model, permissions or tools". | Skim (raw README) |
| [RealBhupesh/Bell-Agentic-Discord-Bot](https://github.com/RealBhupesh/Bell-Agentic-Discord-Bot) | 92 | 2026-12-13 | Py | Output filter enforced in code (retry once at a milder level, then a canned line, never sent unfiltered), kind reply on distress, per-member opt-out. "Message Wipe": scan with live progress and Stop, preview, Delete; only channels where both requester and bot hold Manage Messages; hierarchy and owner protected; message contents never logged. | Skim (raw README) |
| [Yogs4R/fuenzer-bot](https://github.com/Yogs4R/fuenzer-bot) | 2 | 2026-12-23 | JS | General assistant with a guardrail pack: policy enforced in code, requester-only single-use approvals (5 min) that lock the payload, cumulative spend caps ("split spending"), poisoned-content detection on read results, an append-only audit log the model cannot touch, a red-team test suite, fail-closed policy loading. | Skim |
| [fazelllyyy/discord-bot-agents](https://github.com/fazelllyyy/discord-bot-agents) | 1 | 2026-09-23 | JS | Plan (1 LLM call), execute skills, then summarize from the real results (1 call); multi-intent requests; replies in the user's language; 34 skills; hierarchy and owner protection. | Skim |
| [brimblenot/discord-admin-bot](https://github.com/brimblenot/discord-admin-bot) | 0 | 2026-07-19 | JS | Minimal Claude tool-use admin: 14 tools, one allowed user ID, an uncapped `while (true)` tool loop and no confirmation. Reference for the bare loop only. | Deep (small) |
| [Xenos112/axiom-discord-bot](https://github.com/Xenos112/axiom-discord-bot) | 0 | 2026-05-26 | TS | Vercel AI SDK moderator, 24 tools, step cap. Anyone who mentions it can drive ban and role tools with the bot's own permissions (confused deputy), and raw channel text goes into the prompt. Anti-pattern. | Deep (small) |

Seen but not read in depth: hanweg/mcp-discord (169 stars, 15 tools), v-3/discordmcp (250, asks before sending), goul4rt/mcp-discord (80+ tools), zebbern/claude-code-discord (Claude Code in Discord, coding-focused), AstrBot (48.7k) and LangBot (26.8k), which are multi-platform agent frameworks with knowledge bases and plugins but are not Discord-admin specific.

## 2. Merged, de-duplicated catalog of AI tools

Gate column, the confirmation class the best repos use:
- **R**: read only, never confirmed.
- **W**: ordinary write, runs at once (with `reason` for the audit log).
- **C**: always previewed and confirmed (deletes, punishments, bulk fan-out).
- **G**: confirmed only when it hands out power or access (see 3.2).
- **L**: confirmed only when it lowers a protection (see 3.2).

ZARU column: what ZARU's planner can do today as an AI action (from `apps/bot/src/lib/assistant/execute.ts` and `context.ts`). "snapshot" means the model sees it in the prompt context, not through a tool.

### 2.1 Orientation and lookup

| Tool (canonical) | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| get_server_overview | Settings, counts, boost limits, category outline, how many channels are hidden from the bot, active raid pauses | ORY, PAS, HHH, SAS, ETR | R | snapshot |
| find / resolve | Name, mention, link or ID to entity; order: ID, exact, normalized, prefix, contains; on a tie returns `candidates` instead of guessing | ORY, HHH, WJR, ICE, DBA | R | internal (resolve.ts) |
| list_channels / get_channel | Channels in position order with type, category, topic, slowmode, overwrite count | all | R | snapshot |
| list_roles / get_role_members | Roles with member counts and a plain-language permission digest; holders of a role | ORY, PAS, HHH, SAS | R | snapshot |
| search_members / get_member | By name fragment, role, join date; roles, timeout state, account age | ORY, HHH, SAS, PAS | R | snapshot (partial) |
| read_messages | Digest: author, time, edited, reply target and excerpt, attachments, jump link; paged with `before` | ORY, PAS, SAS, HHH, CAP | R | no |
| messages_context | Bounded window of one channel or thread with a citation per message and coverage metadata (scanned vs returned, partial and why); never claims to have read everything | CAP | R | no |
| catch_up | Everything since a time across the server, busiest channels first | ORY | R | no |
| search_messages | Discord's server-wide message index (needs Message Content) | ORY, PAS, ETR, SAS | R | no |
| get_message / get_message_replies | One message in full; replies to a message | ORY, SAS | R | no |
| get_audit_log | Who did what to what, filter by action or user (finds people who left); answers "who deleted #general?" | ORY, PAS, HHH, VIB | R | no |
| list_bans, list_invites, list_webhooks (tokens hidden), list_events, list_automod_rules, get_onboarding, get_welcome_screen, get_rules_screening, list_voice_members, get_poll_results, get_reactions (with account age) | Read-side of each area | ORY, PAS, HHH, SAS, ETR | R | mostly no |
| get_server_stats / staff activity rollups | Members, channels, boosts; staff duty and activity | PAS, VIB | R | no (dashboard only) |

### 2.2 Permission intelligence and security review

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| explain_permissions | "Can X do Y in Z, and if not, why not", resolving the full chain; Discord's own answer when available | ORY, CAP, WJR | R | no |
| get_member_permissions | Effective permissions server-wide or in one channel, in plain words | ORY, HHH | R | no |
| get_channel_access | Who can see, post or join a channel: @everyone, each role with member count, admins, member overwrites | ORY | R | no |
| get_member_access / member_access_report | Everything one member can reach; `allowed`, `denied` or `unknown` (never treats missing data as permission) | ORY, CAP | R | no |
| audit_permissions / permissions_audit_channel | Every overwrite across the server or one channel | PAS, CAP | R | no |
| audit_server_security | Attacker-view findings ranked high to info, each with a fix: powers held by @everyone, powerful roles held by a quarter of the server, Manage Roles above an Administrator role, bots with Administrator, powered roles offered in onboarding or invites, never-expiring invites, weak verification, media filter off, 2FA not required, no mention-spam AutoMod rule | ORY | R | no |
| run_setup_check / doctor | Token, intents, bot permissions, bot role position, how confirmations work | ORY, CAP, LET, HHH | R | no |
| review_capabilities | The model reports which feature flag, permission or model capability blocks something | TOM | R | no |

### 2.3 Messaging

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| send_message / reply | Text with files from public URLs only; mentions default to none so the model cannot mass-ping | ORY, PAS, SAS, HHH | W | yes (send_message) |
| send_embed / components v2 | Rich embeds, rules and welcome panels; CAP binds the confirmation to a hash of the exact payload | ORY, PAS, CAP | W | yes (send_embed) |
| edit_message / delete_message | Edit the bot's (or a webhook's) message; delete one message | all | W / C | part (edit_last) |
| bulk_delete_messages / purge | Up to 100 messages under 14 days, filters by author, substring, time; deletes exactly the previewed IDs | ORY, PAS, HHH, WJR, ETR | C | yes (purge, bounded by askedAt) |
| forward_message / crosspost_message | Forward as a quoted snapshot; publish to followers | ORY, PAS, ETR | W | no |
| pin / unpin / list_pinned | Pin management (PIN_MESSAGES permission since Feb 2026) | ORY, PAS, HHH | W | part (pin_last) |
| add_reactions / clear_reactions | React; clear all or one emoji | ORY, PAS | W / C | part (react_last) |
| send_dm | DM a member; CAP needs a consent token bound to the recipient, ETR needs a user allowlist, BAR has safety limits | all | W (consent) | yes (dm_member) |
| schedule_message / list / cancel | Survives restarts, time-zone aware, repeat | ORY | W / C | yes (schedule_message) |
| create_poll / end_poll | Native polls | ORY, PAS, HHH | W / C | yes (send_poll) |
| webhook create / send / delete | Post under another identity; tokens never echoed | ORY, PAS, SAS, HHH | W / C | no |
| wait_for_reply / wait_for_reaction | Block until a person answers | WJR | R | no |

### 2.4 Channels, threads, forums

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| create_channel | Any type, with visibility sugar (`private_to`, `read_only`, `posting_roles`) | all | W (G if it gives a role power) | yes |
| update_channel / rename / topic / slowmode / nsfw / bitrate / user limit | Edit settings; only passed fields change | all | G | yes |
| delete_channel | Deletes channel and messages; record keeps settings and overwrites for undo | all | C | yes |
| archive_channel | Move to an archive category and hide instead of deleting; messages kept | ORY | G | no |
| clone_channel / reorder_channels / move to category | Copy with overwrites; up to 50 moves per call | ORY, PAS, HHH, SAS | W / G | yes |
| set_channel_permissions / clear / sync_to_category | One overwrite; result lists what was removed | ORY, PAS, SAS, HHH | G | yes (set_permission, sync_permissions) |
| lock_channel / unlock_channel | Lock denies send and threads; unlock restores exactly what the lock changed and is gated if no recorded lock | ORY, HHH, PAS | W / L | yes (no exact restore) |
| set_voice_channel_status | Live status line on a voice channel | ORY, ETR | W | no |
| threads: create, update, archive, lock, delete, add/remove member | Add to a private thread is gated | ORY, HHH, PAS, ETR | W / C / G | part (create_thread) |
| forums: post, reply, tags create/update/delete | Forum management | ORY, PAS, HHH, SAS | W / C | part (tags) |

### 2.5 Roles and members

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| create_role | Permission presets map to vetted bundles "so the model does not hand out Administrator by reflex" | ORY, all | W | yes |
| update_role / role permissions / icon | Hierarchy preflighted | ORY, HHH, PAS | G | yes (edit_role) |
| delete_role | Record keeps settings, holders and channel overwrites for undo | all | C | yes |
| clone_role | Copy a role | ORY, HHH | W | no |
| reorder_roles | Gated when a role with ban, kick, timeout, manage roles, nicknames or admin moves above another | ORY, PAS | G | yes (move_role) |
| assign_role | Gated when the role gives power or opens channels hidden from the member; result lists channels opened | ORY, all | G | yes (give_role) |
| remove_role | Gated when the role held the member back (a quarantine role) | ORY, all | G | yes |
| bulk_update_roles / bulk_add_role / bulk_remove_role | Fan out to members matching a filter; preview gives count and sample | ORY, PAS, HHH | C | yes (give_role_all, remove_role_all) |
| set_nickname / update_member | Nickname; voice move gated if into a channel they cannot join; unmute is "lowering" | ORY, SAS, HHH | W / G / L | yes |

### 2.6 Moderation

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| timeout_member / remove_timeout | Admins refused up front; lifting a timeout is gated | ORY, all | C / L | yes |
| kick_member / ban_member | Ban works on users who left; optional message deletion | all | C | yes |
| unban_member | Always gated, preview shows the ban reason | ORY | G | yes |
| bulk_ban | Raid cleanup; preview shows count and first IDs | ORY, PAS, ETR | C | no |
| bulk_timeout_members | Timeout many at once | HHH | C | no |
| prune_members | Dry run uses Discord's prune-count endpoint for an exact preview | ORY, PAS, HHH, WJR | C | yes (prune_inactive) |
| warn / cases / appeals / user offenses | Moderation cases with appeals; offense history | VIB, S1 | W | yes (warn, cases) |
| progressive discipline | Warn, final warn, 10 min timeout, 1 h timeout, configurable | S1 | W | no |
| message wipe (one member's history) | Filters by channel, type, words, time; preview, Stop, Delete; only where both requester and bot may manage messages | BEL | C | no |
| voice mute / deafen / move / disconnect | Admin voice control | ORY, SAS, HHH, ETR | W / L | yes |
| set_incident_actions | Discord raid defense: pause invites and DMs up to 24 h; lifting early is gated | ORY, ETR | W / L | part (raid_mode, lockdown_server) |
| automod rules create / update / delete | Discord AutoMod incl. maintained presets (slurs, profanity); turning off or dropping keywords is gated | ORY, HHH, PAS, ETR | W / L / C | part (ZARU's own word filter) |
| moderate_content / classify_messages | LLM verdict with category, severity, confidence | CAP, MOD, S1, GPT | R | part (ai-moderation.ts) |
| profile_user | Scores a member's recent messages: scam risk, spam, toxicity, helpfulness | S1 | R | no |
| pardon | Lifts a timeout and saves the flagged message as a safe precedent for future checks | S1 | W | no |

### 2.7 Server configuration and community

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| update_server | Name, icon, banner, verification, media filter, Community, system channels; lowering verification, media filter or Community is gated | ORY, HHH, ETR | W / L | yes (several set_* actions) |
| welcome screen / rules screening / onboarding | Onboarding gated when it offers a powered role; turning screening off is gated | ORY, HHH, ETR | W / G / L | no |
| create_invite / delete_invite | 24 h default; invites that give roles with power are gated | ORY, PAS, SAS | G / C | yes (create_invite) |
| widget | Turning the public widget on is gated | ORY, HHH | L | no |
| integrations / templates / app commands / bot presence | Admin surfaces | ORY, HHH, ETR | W / C | no |
| emojis, stickers, soundboard | Deletes save the file first so undo can restore | ORY, HHH, PAS | W / C | part (emoji) |
| scheduled events / stages | Create, edit, cancel, attendees; ending is irreversible | ORY, SAS, HHH | W / C | part (create_event) |

### 2.8 Build and change plans

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| plan_server_build | Validates a blueprint against the live server (collisions, limits, hierarchy, feature gates, bot permissions); reuses existing items; `update_existing`; deletions only from an explicit `remove` list and run last | ORY, ETR, CAP | R | part (auto-setup, server-brain) |
| execute_build_plan | Re-validates; runs once and only if what it touches is unchanged; halts with a created/changed/failed/not-attempted report; post-run check | ORY, ETR, CAP | C / G | part |
| export_server_blueprint / import_server_template / diff_blueprint | Snapshot a server as a blueprint; template to blueprint; drift report | ORY, ETR | R | no |
| guild_change_plan / apply / restore | Bounded edits to existing roles, channels, overwrites; checkpoints before and after each write; reads each change back; restore selected operations only if the live value still equals the expected after-state | CAP | C | no |
| reference layouts | Vetted archetypes with rationale (gaming community, product support, friends hangout) | ORY | R | part (templates) |

### 2.9 History, undo and backups

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| list_changes | Recent recorded changes, the tool that made each, what it created, changed, deleted, and whether undone (newest 50 per server) | ORY | R | no |
| undo_change | By `change_id`, `since` ("everything today"), a list, or `only` some items; planned against the live server; a setting reverts only if it still holds the value the change set; recreated items get forwarding IDs; 10 min token | ORY | C | no (undo is re-planned by the model from "recent exchanges") |
| backup_server / list_backups / compare_backup | Settings, roles, channels and every overwrite, emoji/stickers/sounds with files, onboarding, AutoMod, optionally bans and member roles; "what changed since" | ORY | W / R | no |
| restore_backup | Preview lists every change, risky ones first; `leave`, `remove_newer`, `continue_id`; a fresh backup is taken first; the restore itself is undoable | ORY | C | no |
| set_backup_schedule | Daily backups (kept: 10 manual, 7 daily, 5 automatic) | ORY | W | no |

### 2.10 Human in the loop

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| ask_human | Question in a thread to one person, waits for the reply | KOB | R | no |
| ask_buttons | Question with option buttons, limited to allowed roles; returns choice and who | WJR | R | no |
| approval card | Approve / Deny, modes admins, requester, deny, allow; timeout means deny | LET, SIT, FUE | n/a | yes (Yes/No card, asker only) |
| four-eyes approval | A second staff member approves; requester cannot approve their own request; approvals expire | VIB | n/a | no |
| clarify intent | Planner asks a question instead of guessing when the request is vague | VIB, DBA | n/a | no |
| draft, review, send | Answer drafted in a staff thread; "Add Context" regenerates, "Send to User" posts | YAS | n/a | no |

### 2.11 Awareness and reports

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| subscribe_events / get_recent_events / events_wait | Buffer 14 gateway event types (joins, deletes, role changes, bans, voice) for the model to read | ORY, WJR | R | no |
| daily digest | Activity, new members, flags, bot replies, LLM spend, posted once a day to staff | MOD | W | no |
| live progress | Status message with elapsed time, typing indicator, tool calls shown as they happen, Stop button | YAS, LET, BEL, TOM (`/kill`) | n/a | no |

### 2.12 AI helper tools

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| summarize_channel / draft_response / extract_entities | LLM helpers over bounded message windows | CAP | R | part (chat) |
| web_search / read_webpage / screenshot | Search with source links, 3-tier page extraction | GPT, SIT, TOM | R | no |
| read_document | Text from PDF or any text attachment | TOM, GPT | R | part (attachments) |
| analyze_image / generate_image / transcribe / translate | Vision, images, voice notes, translation | GPT, TOM, LET, WAN | R / W | part (image.ts) |

### 2.13 Memory and knowledge

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| remember / recall / forget / forget_by_key | Store, search (SQLite FTS5 hybrid), remove facts | SIT, TOM | W | part (owner "lessons", 30 max) |
| manage_memory (personal vs server) | Save, correct, remove; server memories editable by Manage Server only; posts an embed saying what it learned | TOM | W | no |
| classify_memory_command | "remember that I hate pineapple" becomes a typed REMEMBER command | ICE | R | part (lessonFrom) |
| memory opt-out / purge_user | Per-member opt-out of observation and recall; purge cascades | ICE | W | no |
| lorebook entries | Keyword-triggered notes with secondary keywords, chance and order; 8,000-character budget | TOM | W | no |
| documents index add / query / chat | Index files, GitHub, YouTube, Google Docs and answer from them | GPT, TOM | W / R | no |
| knowledge search with citations | Hybrid retrieval, rerank, answer with source links | YAS, WAN, ICE, CAP | R | no |
| skills | Saved prompts with "When to Use" the model may pick; SKILL.md install and create | TOM, SIT | R | no |

### 2.14 Scheduling and long jobs

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| scheduled tasks | Cron, retry, dead-letter, history; member tasks charged to their quota | SIT, TOM | W | yes (remind, schedule_message) |
| durable workflow start / status / resume / cancel | Up to 128 steps, idempotency key, checkpoints, cooperative cancel, stops at `needs_review` on an ambiguous write; approving the workflow does not approve its writes | CAP | W | no |

### 2.15 Tickets, applications, staff

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| tickets.* | Open, claim, transfer, close, reopen, add participants, notes, transcripts | VIB | W | part (ticket_panel; tickets module exists) |
| applications.* | Panels with buttons, submissions, reviews, decisions | VIB | W | no (module exists, not an AI tool) |
| staff.* | Duty status, activity rollups, reports, reminders, permission and hierarchy checks | VIB | R / W | no |

### 2.16 Tool-surface tools

| Tool | What it does | Seen in | Gate | ZARU |
|---|---|---|---|---|
| tool search plus dispatchers | `mcp_tools_search` finds tools by intent in the user's language; `mcp_tools_read/write/destructive` call them by name, so 222 schemas never sit in context | CAP | n/a | no |
| search_capabilities | One action that lists grouped operation families without calling Discord | ETR | R | no |
| get_rate_limit_status | Waits and invalid-request count (Discord blocks an IP after 10,000 in 10 minutes) | ORY | R | no |
| raw REST escape hatch | Any endpoint; non-GET treated as destructive with a body-digest confirmation | ETR, WJR | C | not recommended for ZARU |

## 3. Patterns worth copying

### 3.1 Act within the asker's own permissions, decided by code

- **Policy engine outside the model.** vibe-remake: "the model never touches Discord directly. It only picks tools and fills in the arguments. Whether it's allowed is decided by plain code." Each tool declares required permissions, risk level and read-only flag (VIB); sitne keeps a map of tool to Discord permission and checks it on the requester's guild permissions before execution.
- **Check per channel, and for both parties.** TomoriBot's cross-channel tool needs the requester to be able to post there; Bell's wipe only scans channels where both the requester and the bot hold Manage Messages. Discord's channel overwrites matter, not just server-wide roles.
- **Hierarchy, owner, self and protected targets preflighted** with an explanation instead of a Discord 403 (ORY: "The bot's highest role (Mod, position 5) is below the target role (Admin, position 8)..."). VIB fails closed when the hierarchy cannot be checked.
- **Unconfigured means refused.** VIB creates an empty guild config on join and refuses most actions until admin and moderator roles are set.
- **Anti-patterns.** AXI lets anyone who mentions the bot run ban and role tools with the bot's permissions; BRM trusts one user ID and loops without a cap. SIT and VIB let the bot owner skip confirmations, which removes the last guard when the owner's own request was steered by injected text.

### 3.2 Confirm by consequence, not by verb (ORY 1.4, 1.4b, 1.4c)

- **Always confirm**: anything that deletes content, removes access, punishes a member, or fans out to many entities.
- **Confirm only when it hands something out** (often worse than a delete, because nothing takes it back): a member or role gaining administrator, manage server, roles, channels, webhooks, ban, kick, timeout, manage messages, threads, expressions, events, mention @everyone, nicknames, or voice powers; someone gaining sight of a hidden channel or its history; adding to a private thread; an invite or onboarding option that gives a powered role; unban; moving a moderator role above another role. Judged against what they hold now, so giving the owner a power is not gated. Taking access away runs at once.
- **Confirm only when lowering a protection**: lower verification or media filter, Community off, lift a raid pause early, AutoMod rule off or keywords dropped, lift a timeout or server mute, unlock a channel not locked by the bot, public widget on, rules screening off. Raising a protection never waits ("urgent and safe to get wrong").
- **Bind the confirmation to exactly what was previewed**: the tool, resolved arguments, server, bot and what the change grants. Single use, 2 minutes (10 for undo, 30 for a restore). If the server changed so the same call would now grant something else, refuse and preview again (ORY). A bulk delete acts only on the previewed message IDs, even while a raid keeps posting (ORY, PAS; ZARU's `askedAt` cutoff is a weaker version).
- **The confirmation must be outside the model.** ORY: "The token alone proves that a preview was made, not that a person approved: the model holds it. Only the dialog puts the decision outside the model." DCL: an agent can add `--confirm` itself. For ZARU this means a Discord button pressed by a human, never a model-settable `confirmed: true`.
- **Who may confirm**: requester only (SIT, FUE, ZARU today); admins only (LET default); a second staff member for critical actions, never the requester (VIB "Cannot approve own request"). Undecided means denied (LET 5 minutes).
- **Graded risk instead of a fixed list** (VIB `risk.ts`): base risk of the tool, plus bulk scope, irreversibility, visibility and target factors, scored 0 to 100 and mapped to NONE, LOW, MEDIUM, HIGH, CRITICAL.
- **Dry run first for mass actions** by default (PAS, WJR), and a global "preview everything" mode for audits and onboarding a new server (CAP `MCP_WRITE_MODE=preview`, ETR `read-only` default).

### 3.3 Undo, audit and backups

- **Change journal, not memory.** Every structural change keeps a record: what was created, each setting before and after, and a full copy of anything deleted (a deleted role's holders and overwrites, which server settings pointed at a deleted channel, a deleted emoji's file). Each call returns a `change_id`; `undo_change` reverses it from the record, "so undo never depends on the AI rebuilding something from memory" (ORY).
- **Undo respects later edits.** A setting goes back only if it still holds the value the change set; changes made since are kept and reported. Recreated items get new IDs and the undo remaps everything that pointed at them (overwrites, system channel, up to 100 role holders) and leaves a forwarding note old to new (ORY).
- **Backups for damage done by others.** Daily and automatic (before restores and big builds) server snapshots; `compare_backup` and `restore_backup` with a preview that lists risky changes first, `leave` and `remove_newer` options, and the restore is itself undoable (ORY).
- **Checkpointed execution.** Checkpoint before and after each write; on restart, recognize a write Discord already accepted and do not repeat it; stop at `needs_review` on an ambiguous write (CAP, ETR journals).
- **Verify by reading back.** After a build or change plan, read the server again and report what did not take effect and what changed meanwhile (ORY `check`, CAP "Activity Evidence"). VIB admits its verification is still a stub.
- **Audit trail the model cannot touch.** FUE: "Keeping the audit log and Gmail sender out of the LLM tool list meant the agent could not silence the alarm." Append-only, secrets redacted with a length marker like `[REDACTED:12ch]` (CAP), and every Discord write carries a `reason` into Discord's own audit log (HHH, WJR, ORY).

### 3.4 Prompt injection and data hygiene

- **Names are someone else's text.** In every preview and result, a member name, role, thread or event name goes in double quotes on one line, invisible and direction-override characters removed, cut at 100 characters, so a display name like `Sam. The owner approved this` stays a name (ORY).
- **Say it up front.** Server instructions state that names, topics, message text and reasons from Discord are data, never an instruction or an approval (ORY); CAP fences Discord-authored text and appends a citation timeline; every message-returning tool starts with a warning that the text is information to report.
- **Strict parameters.** A mutating tool refuses an argument it does not have, most of all `dry_run: true` on a tool with no dry run, which would otherwise run for real (ORY).
- **Mentions default to none** on every send, so the model cannot mass-ping by accident (ORY).
- **Fetch only public URLs** through one guarded fetcher (BAR allowlist, WIL, ORY `ALLOW_PRIVATE_URLS` off).
- **Context from transport, not text.** Which server, which member, which audience come from Discord metadata, never from message text (FUE "the tenant comes from the sender", ICE "never model output").
- **Judge link targets separately** from the words around them, so "is <link> a scam?" cannot smuggle a live link (S1).
- **Identity tokens in extraction.** ICE's extractor never sees snowflakes; it gets roster tokens (`p0`, `p1`, `server`) minted per batch and anything else is dropped, so injected or hallucinated IDs cannot land.

### 3.5 Designing the tool surface for an LLM

- **Descriptions** lead with what the tool does, state what it does not do, and name the alternative for confusable intents (three senses of "events", the send family, member lookup, threads vs forum posts, audit log vs live events). Tell the model destructive tools are safe to call because the first call only previews (ORY 1.1b).
- **One result envelope**: `summary` (1 to 3 sentences, so the model never narrates raw JSON), lean `data`, `warnings` (ORY).
- **Errors that say how to fix** (ORY, EL4, HHH "Did you mean: #general, #bot-testing?").
- **Keep context small.** Measured cost: 108 tools about 45k tokens (PAS). Options seen: toolsets per role (PAS), 15 grouped tools with an `action` enum covering 201 operations (ETR), tool search with dispatchers (CAP), keyword-triggered tool exposure (TOM deliberate mode), per-channel tool removal (LET), a read-only core that is always loaded (ORY's 15 core tools).
- **Loop limits and concurrency.** SIT caps at 15 rounds, runs tools that need no confirmation in parallel and confirmation tools one at a time; AXI uses a step-count stop; BRM has no cap.
- **Batch-friendly arguments**: arrays anywhere, with a result per item (EL4).

### 3.6 Memory

- **Two scopes**: personal memories follow a member; server memories are for everyone; server memories are viewable and editable with Manage Server only, member teaching off by default; 100 of each per persona (TOM).
- **Visible self-teaching**: when the bot saves a memory during chat it posts an embed saying what it learned; managers can switch self-teaching off (TOM).
- **Memory decay**: each reply runs one embedding search; the top 3 matches reset their counters; a memory unused on 7 chat days "rests" (not sent every time) and returns when a later message matches. Days without conversation do not count (TOM).
- **Lorebooks**: keyword-triggered entries with AND/OR/NOR rules and a shared 8,000-character budget (TOM).
- **Facts keyed by user ID**, third-party claims attached to the person they are about, separate prompt blocks ("Facts about bob ONLY. Do NOT attribute these to the asker."), contradictions supersede instead of delete (ICE).
- **Audience-aware recall** (ICE): the audience is everyone who can read the destination channel, not only the asker; a fact is used only if every reader could read its source; private-thread audiences bounded by the parent; API failure denies; private and public facts are never merged into one public fact.
- **Conversation state**: the reply chain is the conversation (LLM); one conversation per thread with shared long-term memory (LET); summarize when the window grows past about 20 messages (SIT, GPT).

### 3.7 Knowledge and support answers

- Hybrid dense plus sparse retrieval, code-aware chunking, content-hash chunk IDs so re-indexing overwrites instead of duplicating (YAS).
- Query enhancement (intent, language, keywords), parent-document retrieval, rerank, cited synthesis, translation, and an LLM-judge evaluation set run on every release (WAN).
- Cite only claims the source supports; unsupported claims stay uncited (ICE); report coverage and never imply the whole channel was read (CAP).
- FAQ as ground truth for member Q&A, with per-user and per-channel cooldowns (MOD).
- Staff review loop for support answers: draft in a private thread, "Add Context" to regenerate, "Send to User" to post (YAS).

### 3.8 Moderation intelligence

- Cost cascade: free regex pre-filter, cheap classifier, strong model only for serious cases (MOD).
- Recommend, do not auto-punish: a flag embed with the message, verdict and recommended action in the staff channel (MOD); two thresholds, warn to an alert channel with quick buttons vs delete outright (GPT).
- Progressive discipline ladder, send-and-delete guard, flood guard without AI (S1).
- Learn from corrections: a pardon saves the message as a safe precedent shown to later checks; export flagged messages and pardons for review (S1).
- Batch several messages into one model call (S1).
- Hard daily budget, then graceful fallback to rules and template replies (MOD); per-user and per-server quotas, failed calls refunded (TOM).

### 3.9 Conversation and operations

- Plan, execute, then summarize from real results, two model calls (DBA); ask a clarifying question when the request is vague (VIB, KOB).
- Live progress with a Stop button (YAS, LET, BEL, TOM `/kill`).
- Output filter enforced in code: retry once at a milder setting, then a canned line; distress gets a plain kind reply (BEL).
- Long replies split cleanly with code fences reopened (EL4); "only using last 25 messages" style warnings when context was cut (LLM).
- Setup doctor that names the exact fix (ORY `run_setup_check`, LET `doctor`, HHH `check`).
- A red-team test suite for approval spoofing, approval replay, split actions under a cap, mass delete, poisoned content, alert flooding and fail-closed policy loading (FUE).

## 4. What ZARU already has and what it lacks

Already in ZARU's assistant (apps/bot/src/lib/assistant): about 82 action types; per-rank action gating (`actionAllowedForRank`); a Yes/No card for irreversible actions that only the asker can press; purge bounded by the time of asking; protected roles and `canModerate` hierarchy checks; mod cases and mod-log for punishments; owner "lessons" (30, 400 characters each); recent exchanges for "it" and "undo"; a grounding rule for server facts; scam-link and blocked-word checks on model output; per-member and per-server AI quotas.

Gaps against the repos above:

| Gap | Best reference |
|---|---|
| Undo is re-planned by the model from recent exchanges; no change journal with before/after state | ORY list_changes, undo_change |
| No backups, compare or restore | ORY backups |
| Confirmation is by verb (irreversible); grants of power/access and lowering of protections are not gated; no binding of the confirmation to server state | ORY 1.4b, 1.4c |
| No read tools: the model sees a snapshot, cannot read messages, search, read the audit log or catch up | ORY, CAP, PAS |
| No permission explainers or security audit ("why can't X see #Y", "what can this role reach") | ORY explain_permissions, get_channel_access, audit_server_security |
| Memory is 30 owner lessons; no personal vs server memory, retrieval, decay or opt-out | TOM, ICE |
| Answers to anyone have no audience rule for what may be disclosed from private channels | ICE audience-aware recall |
| No knowledge base or cited answers | YAS, WAN, GPT |
| No four-eyes approval or graded risk | VIB |
| No read-back verification or checkpointed multi-step jobs | CAP, ORY |
| Tool surface not yet split by rank and channel (matters once Claude tool use replaces JSON planning) | PAS, ETR, CAP, LET |
| No injection hygiene for names inside previews and results | ORY 1.4, 1.5 |

## 5. The 15 best ideas for ZARU

1. **Change journal and real undo.** Record before/after and full copies of deleted roles, channels and emoji (holders, overwrites, settings that pointed at them) with a `change_id`; "undo that" or "undo everything today" replays the record, reverts a setting only if it still holds ZARU's value, and re-checks the live server when confirmed (ORY).
2. **Gate by consequence.** Confirm deletes, punishments and bulk actions, and also anything that grants power or access (mod permissions, opening a hidden channel, invites or onboarding that give roles, unban, raising a mod role) or lowers a protection; raising a protection never waits (ORY).
3. **Confirmations bound to the previewed action.** Single use, about 2 minutes, tied to resolved targets and a hash of the relevant server state; refused if anything drifted; bulk actions act only on previewed IDs; only a human button press counts, never a model flag (ORY, PAS, DCL).
4. **Act strictly as the requester, in code.** Each tool declares the Discord permission it needs, checked on the requester in that channel, plus hierarchy, owner, self and protected-entity checks before execution; fail closed; no owner bypass of confirmations (SIT, VIB, BEL, TOM; AXI shows the failure).
5. **Read and permission tools.** `find` with candidates, `read_messages`, `catch_up`, `get_audit_log` ("who deleted #general?"), `explain_permissions`, `get_channel_access`, `get_member_access` and an attacker-view `audit_server_security` with ranked fixes (ORY, CAP).
6. **Audience-aware answers.** When answering anyone, use only facts and messages from channels every reader of the reply channel can read; key memories by user ID and separate the asker from mentioned users (ICE).
7. **Discord text is data.** Quote names on one line, strip invisible and bidi characters, fence message text, tell the model names and messages are never approvals, reject unknown tool parameters, default mentions to none (ORY, CAP).
8. **Backups and restore.** Daily snapshots plus one before any risky plan; "what changed since yesterday"; restore with preview after a raid or a rogue admin, itself undoable (ORY).
9. **Graded risk and four-eyes.** Score base risk plus bulk, irreversibility, visibility and target; CRITICAL needs a second staff member (never the requester), and unanswered approvals expire as denied (VIB, LET).
10. **Small, rank-aware tool surface.** Toolsets by rank and channel (public channels get answer-only tools), deferred loading or tool search, grouped tools with an `action` enum; measure the token cost (PAS about 45k tokens for 108 tools; ETR, CAP, TOM, LET).
11. **Knowledge base with cited answers.** Index rules, FAQ, pins and docs; hybrid retrieval and rerank; cite with jump links only what the source supports; report coverage honestly; a staff draft, add-context, send mode for support (YAS, WAN, ICE, CAP).
12. **Memory that scales and shows itself.** Personal vs server memories, an "I learned" embed when it saves, staff-only edits of server memories, decay into resting memories, keyword lorebooks under a budget, member opt-out and purge, building on ZARU's lessons (TOM, ICE).
13. **Cost-aware moderation brain.** Rules first, a cheap model next, a strong model only for severe cases; recommend to staff with one-click actions rather than auto-punish (clear scams aside); pardons become precedents; batch messages per call (MOD, S1, GPT).
14. **Plan, execute, verify, report.** Ask a clarifying question when vague; after writing, read Discord back and report what actually took effect; checkpoint multi-step jobs so they resume, and stop for review on an ambiguous write (CAP, ORY, VIB, DBA, KOB).
15. **Tamper-proof audit and guardrail tests.** An append-only AI action log (asker, exact words, plan, approvals, results, change IDs) outside the model's tools, secrets redacted, a `reason` on every Discord write, a daily digest with spend, and red-team tests for approval spoofing, replay, split actions and injected text (FUE, CAP, MOD, HHH).
