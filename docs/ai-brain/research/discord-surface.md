# ZARU: Discord control surface inventory (December 2026)

Research for the "owners and mods can ask ZARU to do anything" redesign. Research only: no repository file was changed.

**Sources**
- Installed typings: `apps/bot/node_modules/discord.js` **14.27.0** (`typings/index.d.ts`) and `discord-api-types` **0.38.53** (route list in `_generated_/rest/v10/interfaces.d.ts`), `@discordjs/builders` 1.14.1.
- ZARU today: `apps/bot/src/lib/assistant/actions.ts` (82 action types), `execute.ts`, `run.ts`, `context.ts`, `visibility.ts`, `chat.ts`; intents in `apps/bot/src/client.ts`; tables in `packages/db/src/schema.ts`.
- Web, read on 2026-12-24: Discord developer change log (entries through 17 Dec 2026), docs.discord.com resource pages (Guild, Channel, Message, Auto Moderation), discord.js GitHub releases 14.27.0 (15 Jul 2026), 14.28.0 (30 Oct 2026), 14.29.0 (23 Dec 2026) and PRs #11459 (message search), #11537 (voice channel status), #11590 (invite roles and target users), #11758 (Dec 2026 components).

## Key findings

1. **The AI fully covers under a quarter of what a bot can do.** Of the 239 capabilities below (3 are impossible for any bot), ZARU's AI has 54 fully (23%), 37 partly, and 145 not at all (61%). The gaps are mostly *reads*: it cannot query the audit log, message history, the ban list, invites, webhooks, AutoMod rules, events, or members beyond a 300-member snapshot, so it cannot answer "who did X" or "what did Y say".
2. **Upgrade discord.js 14.27.0 → 14.29.0 before building tools.** 14.29.0 (released 23 Dec 2026) adds `guild.searchMessages()` (server-wide message search), `voiceChannel.setStatus()` and `guild.requestChannelInfo()` (voice channel status), the Dec 2026 components (overflow menu, collapsible, colour picker, thumbnail size) and `GuildScheduledEvent#setImage`. 14.28.0 added invite `roles` and `targetUsersFile` (and `permissions`/`appPermissions` on channels resolved in interactions). On 14.27 these need raw `client.rest` calls (`Routes.guildMessagesSearch`, `Routes.channelVoiceStatus` exist in discord-api-types 0.38.53). The Oct 2026 permission-lookup endpoints appear in neither release note nor in 0.38.53's routes, so they need literal paths on any version.
3. **2025-2026 platform changes already break or weaken current ZARU actions** (details in "Mismatches in today's actions"): pins need `PinMessages`, emoji creation needs `CreateGuildExpressions`, event creation needs `CreateEvents` (all enforced for bots since 23 Feb 2026); prune needs `ManageGuild` too (and `Administrator` under the new `PRUNE_REQUIRES_ADMIN` feature); request-all-members is limited to 1 per guild per 30 s (Oct 2025); channel obfuscation (live 16 Nov 2026) makes channels ZARU can't view arrive as `___hidden___`.
4. **New bot powers worth a tool** (2025-2026): Search Guild Messages (Mar 2026), Get Member/Role Permissions for guild and channel (Oct 2026), invites that grant roles or only admit listed users (Jan/Sep 2026), voice channel status (documented Apr 2026), incident actions = pause invites/DMs for up to 24 h, bulk ban (200), role member counts (Dec 2025), gradient role colours and guild tags (Jul 2025), AutoMod member-profile rule with "block member interaction", per-server bot avatar/banner/bio (Sep 2025), paginated pins (Jun 2025), Components V2 (Apr 2025) and modal labels, selects, file upload (2025), radio/checkbox groups (Feb 2026), colour picker (Dec 2026), channel/role position audit-log events (Oct 2026).
5. **Not possible for any bot** (the AI should say so instead of trying): own, create, delete or transfer a server, or set its MFA level (apps lost guild ownership in Jul 2025); edit other people's messages; change slash-command permissions in Discord without a user OAuth2 Bearer token; see channels ZARU lacks View Channel on; read presence without the privileged Presence intent (off in ZARU); bulk-delete messages older than 14 days (one-by-one only); act on members above ZARU's top role or time out admins/the owner; edit Membership Screening (API removed from docs as unstable).

## Counts per area

| area | rows | Yes | Partial | No | not possible | read | low | confirm |
|---|---|---|---|---|---|---|---|---|
| Server settings | 23 | 8 | 1 | 13 | 1 | 1 | 0 | 21 |
| Security | 7 | 4 | 1 | 2 | 0 | 1 | 0 | 6 |
| Channels | 20 | 10 | 2 | 8 | 0 | 2 | 15 | 3 |
| Overwrites | 9 | 3 | 4 | 2 | 0 | 2 | 5 | 2 |
| Threads | 10 | 1 | 0 | 9 | 0 | 1 | 8 | 1 |
| Forums | 5 | 0 | 0 | 5 | 0 | 0 | 5 | 0 |
| Roles | 17 | 6 | 2 | 9 | 0 | 3 | 7 | 7 |
| Moderation | 12 | 5 | 1 | 6 | 0 | 0 | 6 | 6 |
| Member lookup | 9 | 0 | 5 | 4 | 0 | 9 | 0 | 0 |
| Bans | 6 | 2 | 0 | 4 | 0 | 1 | 1 | 4 |
| Voice & stage | 12 | 4 | 1 | 7 | 0 | 2 | 6 | 4 |
| Send | 15 | 3 | 5 | 7 | 0 | 0 | 15 | 0 |
| Manage messages | 13 | 1 | 4 | 8 | 0 | 2 | 4 | 7 |
| Read & search | 6 | 0 | 1 | 5 | 0 | 6 | 0 | 0 |
| Polls & reactions | 3 | 0 | 0 | 3 | 0 | 2 | 1 | 0 |
| Invites | 7 | 1 | 0 | 6 | 0 | 2 | 4 | 1 |
| Webhooks | 5 | 0 | 0 | 5 | 0 | 1 | 3 | 1 |
| Events | 8 | 1 | 0 | 7 | 0 | 2 | 5 | 1 |
| AutoMod | 9 | 0 | 4 | 5 | 0 | 2 | 1 | 6 |
| Expressions | 8 | 2 | 1 | 5 | 0 | 2 | 3 | 3 |
| Onboarding & welcome | 5 | 0 | 0 | 4 | 1 | 2 | 0 | 2 |
| Templates & widget | 4 | 0 | 0 | 4 | 0 | 1 | 2 | 1 |
| Audit log | 2 | 0 | 0 | 2 | 0 | 2 | 0 | 0 |
| Integrations & commands | 7 | 0 | 3 | 3 | 1 | 3 | 1 | 2 |
| DMs | 3 | 1 | 1 | 1 | 0 | 1 | 1 | 1 |
| Bot profile | 4 | 0 | 0 | 4 | 0 | 0 | 2 | 2 |
| Forms & UI | 2 | 0 | 1 | 1 | 0 | 0 | 2 | 0 |
| ZARU data | 8 | 2 | 0 | 6 | 0 | 5 | 3 | 0 |
| **Total** | **239** | **54** | **37** | **145** | **3** | **55** | **100** | **81** |

("—" risk on the 3 rows that are not possible.)

Risk key: **read** = no change; **low** = one reversible change; **confirm** = destructive, mass, or server-wide (needs a Yes/No card and, where possible, a snapshot taken first so it can be undone).
"ZARU AI today" says whether the planner (`ACTION_TYPES` in actions.ts, run by execute.ts) or its read context (`serverContext` in context.ts, `visibilityBrief`, the last 10 channel messages) covers it. "slash" means a slash command or library already exists in the repo and could be wrapped as a tool cheaply.

## Inventory

| # | area | capability | discord.js call (14.27 unless noted) | bot permission needed | risk | how to undo | ZARU AI today |
|---|---|---|---|---|---|---|---|
| S1 | Server settings | Read server profile: name, owner, counts, boosts/tier, verification, filter, notification level, features, description, locale, vanity, system/rules/updates/safety/AFK channels, NSFW level, limits | `guild` fields, `guild.fetch()`, `guild.fetchVanityData()`, `guild.fetchPreview()` | none (vanity: ManageGuild) | read | — | Partial: context has name, counts, boosts, tier, verification, owner, created, AFK/system channel, emoji names only |
| S2 | Server settings | Rename server | `guild.setName(name, reason)` | ManageGuild | confirm | `setName(previous)` | Yes: set_server_name |
| S3 | Server settings | Server icon | `guild.setIcon(image)` | ManageGuild | confirm | re-upload saved `guild.iconURL({ size: 4096 })` | Yes: set_server_icon (no confirm, old icon not kept) |
| S4 | Server settings | Server banner | `guild.setBanner(image)` | ManageGuild; BANNER feature (boost level 2) | confirm | re-upload saved banner | No |
| S5 | Server settings | Invite splash / discovery splash | `guild.setSplash()`, `guild.setDiscoverySplash()` | ManageGuild; INVITE_SPLASH / DISCOVERABLE | confirm | re-upload saved image | No |
| S6 | Server settings | Server description | `guild.edit({ description })` | ManageGuild (Community) | confirm | edit back | No |
| S7 | Server settings | Verification level | `guild.setVerificationLevel()` | ManageGuild | confirm | previous level | Yes: set_verification |
| S8 | Server settings | Explicit media filter | `guild.setExplicitContentFilter()` | ManageGuild | confirm | previous level | Yes: set_content_filter |
| S9 | Server settings | Default notifications | `guild.setDefaultMessageNotifications()` | ManageGuild | confirm | previous level | Yes: set_notifications |
| S10 | Server settings | System messages channel | `guild.setSystemChannel()` | ManageGuild | confirm | previous channel | Yes: set_server_channel (system) |
| S11 | Server settings | System message toggles (join, boost, setup tips, join sticker replies, role-sub messages) | `guild.setSystemChannelFlags()` | ManageGuild | confirm | restore old flags | No |
| S12 | Server settings | Rules / community-updates channel | `guild.setRulesChannel()`, `guild.setPublicUpdatesChannel()` | ManageGuild (Community) | confirm | previous channel | Yes: set_server_channel (rules, updates) |
| S13 | Server settings | Safety-alerts channel | `guild.setSafetyAlertsChannel()` | ManageGuild (Community) | confirm | previous channel | No |
| S14 | Server settings | AFK voice channel | `guild.setAFKChannel()` | ManageGuild | confirm | previous channel | Yes: set_server_channel (afk) |
| S15 | Server settings | AFK timeout (1, 5, 15, 30, 60 min) | `guild.setAFKTimeout(seconds)` | ManageGuild | confirm | previous value | No |
| S16 | Server settings | Preferred locale | `guild.setPreferredLocale()` | ManageGuild (Community) | confirm | previous locale | No |
| S17 | Server settings | Boost progress bar | `guild.setPremiumProgressBarEnabled()` | ManageGuild | confirm | toggle back | No |
| S18 | Server settings | Turn Community on/off | `guild.edit({ features: [...guild.features, 'COMMUNITY'] })` | Administrator; needs rules + updates channels, verification at least Low, media filter on all | confirm | remove the feature | No |
| S19 | Server settings | Discovery listing on/off | `guild.edit({ features })` with DISCOVERABLE | Administrator; discovery requirements | confirm | remove the feature | No |
| S20 | Server settings | Raid-alert notifications on/off | `guild.edit({ features })` with RAID_ALERTS_DISABLED | ManageGuild | confirm | toggle back | No |
| S21 | Server settings | Server widget on/off and its invite channel | `guild.setWidgetSettings({ enabled, channel })` | ManageGuild | confirm | previous settings | No |
| S22 | Server settings | ZARU leaves the server | `guild.leave()` | none | confirm | owner re-invites ZARU | No (keep owner-only) |
| S23 | Server settings | Transfer ownership, MFA level, delete or create a server | `setOwner`, `setMFALevel`, `guild.delete`, `guilds.create` are deprecated: apps can't own guilds since Jul 2025 | — | — | — | Not possible |
| X1 | Security | Pause invites and/or DMs for up to 24 h (Discord "security actions") | `guild.setIncidentActions({ invitesDisabledUntil, dmsDisabledUntil })` | ManageGuild | confirm | `setIncidentActions({ invitesDisabledUntil: null, dmsDisabledUntil: null })` | No |
| X2 | Security | Pause invites with no end time | `guild.disableInvites(true)` (INVITES_DISABLED feature) | ManageGuild | confirm | `guild.disableInvites(false)` | Partial: only inside raid_mode |
| X3 | Security | Read raid / DM-spam detection and pause state | `guild.incidentsData` | none | read | — | No |
| X4 | Security | Lock every public channel | ZARU `lockdownGuild()` | ManageChannels + ManageRoles | confirm | end_lockdown (ZARU stores prior overwrites) | Yes: lockdown_server, end_lockdown |
| X5 | Security | Raid mode (ZARU join gate, invites paused) | ZARU `enableRaidMode()` | ManageGuild (+KickMembers for the gate) | confirm | raid_mode off | Yes: raid_mode |
| X6 | Security | Hide the whole server behind a role | overwrites on every top-level channel | ManageRoles | confirm | no stored state; reverse by hand | Yes: gate_server (no snapshot) |
| X7 | Security | ZARU protection switches (anti-phishing, anti-invite, anti-spam, AI moderation, avatar join gate, auto-decancer) | ZARU settings | — | confirm | toggle back | Yes: set_feature |
| C1 | Channels | List channels with type, category, position, topic, slowmode, NSFW, limits | `guild.channels.cache`, `guild.channels.fetch()` | ViewChannel per channel: since 16 Nov 2026 unseen channels arrive as `___hidden___` with flag 1<<17 over the gateway and are omitted over REST | read | — | Partial: id, name, kind, category, voice count; hidden channels not filtered |
| C2 | Channels | Create text, voice, category, announcement, stage or forum channel | `guild.channels.create({ name, type, parent, topic, permissionOverwrites })` | ManageChannels (announcement, stage, forum need COMMUNITY) | low | delete it | Yes: create_channel, create_category |
| C3 | Channels | Create media channel | `guild.channels.create({ type: ChannelType.GuildMedia })` | ManageChannels (Community) | low | delete it | No |
| C4 | Channels | Rename | `channel.setName()` | ManageChannels | low | rename back | Yes: rename_channel |
| C5 | Channels | Topic | `channel.setTopic()` | ManageChannels | low | old topic | Yes: set_topic |
| C6 | Channels | Move into a category, or out of every category | `channel.setParent(category or null, { lockPermissions })` | ManageChannels | low | `setParent(previous)` | Partial: move_channel (into a category only) |
| C7 | Channels | Position of one channel | `channel.setPosition()` | ManageChannels | low | old position | Yes: set_channel_position |
| C8 | Channels | Reorder many channels at once | `guild.channels.setPositions([{ channel, position, parent }])` | ManageChannels | confirm | restore saved positions | No |
| C9 | Channels | Clone | `channel.clone({ name })` | ManageChannels | low | delete the copy | Yes: clone_channel |
| C10 | Channels | Delete channel or category | `channel.delete(reason)` | ManageChannels | confirm | not reversible (messages gone); recreate from a saved snapshot | Yes: delete_channel |
| C11 | Channels | Slowmode | `channel.setRateLimitPerUser(seconds)` | ManageChannels | low | set 0 | Yes: set_slowmode |
| C12 | Channels | Age-restricted | `channel.setNSFW()` | ManageChannels | low | toggle back | Yes: set_nsfw |
| C13 | Channels | Voice user limit, bitrate, region | `setUserLimit()`, `setBitrate()`, `setRTCRegion()` | ManageChannels | low | old values | Yes: set_user_limit, set_bitrate, set_voice_region |
| C14 | Channels | Video quality (auto / 720p) | `channel.setVideoQualityMode()` | ManageChannels | low | old value | No |
| C15 | Channels | Convert text to announcement and back | `channel.setType(ChannelType.GuildAnnouncement)` | ManageChannels; NEWS feature | low | `setType(ChannelType.GuildText)` | No |
| C16 | Channels | Follow an announcement channel into another channel | `newsChannel.addFollower(target)` | ManageWebhooks in the target channel | low | delete the follower webhook | No |
| C17 | Channels | Thread defaults (auto-archive, thread slowmode) | `channel.setDefaultAutoArchiveDuration()`, `channel.edit({ defaultThreadRateLimitPerUser })` | ManageChannels | low | old values | No |
| C18 | Channels | Channel flags (require a forum tag, hide media download options) | `channel.edit({ flags })` | ManageChannels | low | old flags | No |
| C19 | Channels | Sync permissions with the category | `channel.lockPermissions()` | ManageRoles | confirm (drops custom overwrites) | restore saved overwrites | Yes: sync_permissions (no confirm, no snapshot) |
| C20 | Channels | Channel activity (messages per day) | ZARU `channelDailyMessages` table | — | read | — | No |
| P1 | Overwrites | Who can see / post in a channel (role or member) | `channel.permissionsFor(member or role)`; REST `GET /channels/{id}/permissions/member/{user}` and `/permissions/role/{role}` (Oct 2026, literal path on 0.38.53) | ViewChannel (+Connect for voice) | read | — | Partial: visibilityBrief answers "who can see" only |
| P2 | Overwrites | Allow, deny or reset one permission for a role or member | `channel.permissionOverwrites.edit(target, { Flag: true, false or null })` | ManageRoles (ZARU can only grant flags it holds) | low | edit back to the recorded value | Yes: set_permission (one flag per action) |
| P3 | Overwrites | Several permissions in one change | `permissionOverwrites.edit(target, { ViewChannel: true, SendMessages: true, AttachFiles: false })` | ManageRoles | low | revert | Partial: one flag per action, 10 actions max |
| P4 | Overwrites | Lock / unlock a channel | `permissionOverwrites.edit(everyone, { SendMessages: false or null })` | ManageRoles | low | unlock | Yes: lock_channel, unlock_channel |
| P5 | Overwrites | Private to one role / open again | `edit(everyone, { ViewChannel: false })` + role allow | ManageRoles | low | open_channel (role overwrite stays) | Yes: restrict_channel, open_channel |
| P6 | Overwrites | Remove an overwrite entirely | `channel.permissionOverwrites.delete(target)` | ManageRoles | low | recreate from snapshot | No |
| P7 | Overwrites | Copy every overwrite from another channel | `channel.permissionOverwrites.set(source.permissionOverwrites.cache)` | ManageRoles | confirm | restore snapshot | No |
| P8 | Overwrites | Apply one change to every channel in a category or the server | loop `permissionOverwrites.edit()` | ManageRoles | confirm | restore snapshot | Partial: only gate_server and lockdown_server |
| P9 | Overwrites | Show what is set on a channel | `channel.permissionOverwrites.cache` | ViewChannel | read | — | Partial: visibility facts only |
| T1 | Threads | Public thread in a text channel | `channel.threads.create({ name, autoArchiveDuration })` | CreatePublicThreads | low | delete the thread | Yes: create_thread (text channels only) |
| T2 | Threads | Private thread (and whether members can invite) | `channel.threads.create({ type: ChannelType.PrivateThread, invitable })` | CreatePrivateThreads | low | delete | No |
| T3 | Threads | Thread from a specific message | `message.startThread({ name })` | CreatePublicThreads | low | delete | No |
| T4 | Threads | List active and archived threads | `guild.channels.fetchActiveThreads()`, `channel.threads.fetchArchived()` | ReadMessageHistory (private archived: ManageThreads) | read | — | No |
| T5 | Threads | Archive / unarchive | `thread.setArchived(true or false)` | ManageThreads (or thread owner) | low | inverse | No |
| T6 | Threads | Lock / unlock | `thread.setLocked(true or false)` | ManageThreads | low | inverse | No |
| T7 | Threads | Rename, slowmode, auto-archive time | `thread.setName()`, `setRateLimitPerUser()`, `setAutoArchiveDuration()` | ManageThreads | low | old values | No |
| T8 | Threads | Add / remove a member | `thread.members.add(user)`, `thread.members.remove(user)` | SendMessagesInThreads / ManageThreads | low | inverse | No |
| T9 | Threads | Delete a thread | `thread.delete()` | ManageThreads | confirm | not reversible | No |
| T10 | Threads | ZARU joins or leaves a thread | `thread.join()`, `thread.leave()` | — | low | inverse | No |
| F1 | Forums | New forum post (title, first message, tags) | `forum.threads.create({ name, message, appliedTags })` | SendMessages in the forum | low | delete the post | No |
| F2 | Forums | Manage forum tags (add, rename, emoji, mod-only, remove) | `forum.setAvailableTags(tags)` | ManageChannels | low (removing a tag strips it from posts) | set the old list (tag ids change) | No |
| F3 | Forums | Tag a post | `thread.setAppliedTags(tagIds)` | ManageThreads (or post owner) | low | old tags | No |
| F4 | Forums | Pin / unpin a post | `thread.pin()`, `thread.unpin()` | ManageThreads | low | inverse | No |
| F5 | Forums | Forum defaults (reaction, sort, layout, require tag, post slowmode) | `setDefaultReactionEmoji()`, `setDefaultSortOrder()`, `setDefaultForumLayout()`, `setDefaultThreadRateLimitPerUser()`, `edit({ flags })` | ManageChannels | low | old values | No |
| R1 | Roles | List roles with permissions, colours, hoist, mentionable, icon, member counts | `guild.roles.cache`, `guild.roles.fetchMemberCounts()` (Dec 2025) | none | read | — | Partial: id, name, cached count, managed, position |
| R2 | Roles | Who has a role | `role.members` (needs the member cache) | none | read | — | Partial: through the 300 members in context |
| R3 | Roles | Create role (name, colour, hoist, mentionable) | `guild.roles.create({ name, colors, hoist, mentionable })` | ManageRoles | low | delete it | Yes: create_role |
| R4 | Roles | Create role with permissions | `guild.roles.create({ permissions })` | ManageRoles (only flags ZARU holds) | confirm (grants power) | delete it | No |
| R5 | Roles | Rename, recolour, hoist, mentionable | `role.edit({ name, colors, hoist, mentionable })` | ManageRoles | low | edit back | Yes: edit_role (sends deprecated `color`) |
| R6 | Roles | Change a role's permissions | `role.setPermissions(bits)` | ManageRoles (only flags ZARU holds; role below ZARU) | confirm | `setPermissions(previous bitfield)` | No |
| R7 | Roles | Gradient / holographic colours | `role.setColors({ primaryColor, secondaryColor, tertiaryColor })` | ManageRoles; ENHANCED_ROLE_COLORS | low | old colours | No |
| R8 | Roles | Role icon or emoji | `role.setIcon(image or emoji)`, `role.setUnicodeEmoji()` | ManageRoles; ROLE_ICONS (boost level 2) | low | `setIcon(null)` | No |
| R9 | Roles | Move one role above/below another | `role.setPosition(n)` | ManageRoles | low | old position | Yes: move_role |
| R10 | Roles | Reorder many roles | `guild.roles.setPositions([{ role, position }])` | ManageRoles | confirm | restore positions | No |
| R11 | Roles | Delete role | `role.delete()` | ManageRoles | confirm | not reversible: recreate and re-add holders from a snapshot | Yes: delete_role |
| R12 | Roles | Give / take one role from one member | `member.roles.add(role)`, `member.roles.remove(role)` | ManageRoles | low | inverse | Yes: give_role, remove_role |
| R13 | Roles | Give / take a role from everyone | `guild.members.fetch()` then loop (fetch-all: 1 per guild per 30 s since Oct 2025) | ManageRoles | confirm | inverse over the saved list | Yes: give_role_all, remove_role_all (humans, up to 500) |
| R14 | Roles | Role for a filtered group (has role X, joined after a date, no roles, boosters, bots) | filter members, then add/remove | ManageRoles | confirm | inverse over the saved list | No |
| R15 | Roles | Replace a member's whole role list | `member.roles.set(roles)` | ManageRoles | confirm | `member.roles.set(previous)` | No |
| R16 | Roles | Lock an emoji to roles | `emoji.roles.set(roles)` | ManageGuildExpressions | low | `emoji.roles.set([])` | No |
| R17 | Roles | Effective permissions of a role (server or channel) | `role.permissions`, `role.permissionsIn(channel)`; REST `GET /guilds/{id}/permissions/role/{role}` (Oct 2026) | none | read | — | No |
| M1 | Moderation | Warn (ZARU case, DM, escalation) | ZARU `createCase()`, `applyWarnEscalation()` | ModerateMembers | low | no void-case action | Yes: warn |
| M2 | Moderation | Time out for up to 28 days, or until a date | `member.timeout(ms)`, `member.disableCommunicationUntil(date)` | ModerateMembers (not admins or the owner) | confirm | `member.timeout(null)` | Yes: timeout (minutes only) |
| M3 | Moderation | Remove a time-out | `member.timeout(null)` | ModerateMembers | low | — | Yes: untimeout |
| M4 | Moderation | Kick | `member.kick(reason)` | KickMembers | confirm | can't force back; send a new invite | Yes: kick |
| M5 | Moderation | Set / reset a nickname | `member.setNickname(nick or null)` | ManageNicknames | low | old nickname | Yes: set_nickname |
| M6 | Moderation | Bulk nickname reset, dehoist, decancer | loop `setNickname()` | ManageNicknames | confirm | restore saved nicknames | No (slash /decancer) |
| M7 | Moderation | Quarantine / release (ZARU) | ZARU `quarantineMember()`, `releaseMember()` | ManageRoles | confirm | release | No (slash /quarantine) |
| M8 | Moderation | Temporary role, removed automatically | ZARU `tempRoles` | ManageRoles | low | remove early | No (slash /temprole) |
| M9 | Moderation | Temporary ban, lifted automatically | ZARU `/tempban` | BanMembers | confirm | unban | No (slash /tempban) |
| M10 | Moderation | Let a member skip verification | `member.setFlags(GuildMemberFlags.BypassesVerification)` | ManageGuild, or ManageRoles, or Moderate + Kick + Ban | low | remove the flag | No |
| M11 | Moderation | Prune inactive members (preview count first, include roles) | `guild.members.prune({ days, roles, dry: true })` then without `dry` | KickMembers + ManageGuild (Administrator if PRUNE_REQUIRES_ADMIN, Aug 2026) | confirm | not reversible | Partial: prune_inactive (no preview, no roles; checks KickMembers only) |
| M12 | Moderation | Add a user who authorised ZARU (OAuth guilds.join) | `guild.members.add(user, { accessToken })` | CreateInstantInvite | low | kick | No (needs an OAuth flow) |
| L1 | Member lookup | Look up any member, not only the 300 in context | `guild.members.fetch(id)` | none (GuildMembers intent, on) | read | — | Partial: 300 cached members |
| L2 | Member lookup | Search members by name prefix | `guild.members.search({ query, limit })` (up to 1000) | none | read | — | Partial: names are resolved internally |
| L3 | Member lookup | Join date, account age, boosting since, pending screening, rejoined, onboarding done, AutoMod-flagged name or tag, time-out end | `member.joinedAt`, `user.createdAt`, `member.premiumSince`, `member.pending`, `member.flags`, `member.communicationDisabledUntil` | none | read | — | No |
| L4 | Member lookup | Server tag a member wears | `user.primaryGuild` | none | read | — | No |
| L5 | Member lookup | Lists: newest joins, new accounts, boosters, timed-out, bots, members without roles | filter `guild.members.cache` | none | read | — | Partial: roles, voice, time-out of 300 members |
| L6 | Member lookup | A member's effective permissions | `member.permissions`, `member.permissionsIn(channel)`; REST `GET /guilds/{id}/permissions/member/{user}` (Oct 2026) | none | read | — | Partial: only the asker's own powers |
| L7 | Member lookup | Online status and activity | presences (privileged GuildPresences intent, off) | — | read | — | No (intent off) |
| L8 | Member lookup | Who invited a member, invite counts | ZARU `inviteJoins` table | — | read | — | No (slash /invites) |
| L9 | Member lookup | A member's activity, level, coins and full case history | ZARU `memberDailyMessages`, `memberProfiles`, `modCases` | — | read | — | Partial: 15 most recent cases server-wide |
| B1 | Bans | Ban a member with a reason | `member.ban({ reason })` | BanMembers | confirm | `guild.bans.remove(user)` | Yes: ban |
| B2 | Bans | Ban and delete their last 0-7 days of messages | `member.ban({ deleteMessageSeconds })` | BanMembers | confirm | unban (messages stay deleted) | No |
| B3 | Bans | Ban by user ID, for someone not in the server | `guild.bans.create(userId, { reason })` | BanMembers | confirm | unban | No (resolveMember needs a member) |
| B4 | Bans | Bulk ban up to 200 IDs | `guild.bans.bulkCreate(ids, { deleteMessageSeconds })` | BanMembers + ManageGuild | confirm | unban each from the saved list | No |
| B5 | Bans | Unban | `guild.bans.remove(user, reason)` | BanMembers | low | ban again | Yes: unban |
| B6 | Bans | Ban list with reasons, or check one ban | `guild.bans.fetch()`, `guild.bans.fetch(user)` | BanMembers | read | — | No (used inside unban only) |
| V1 | Voice & stage | Who is in which voice channel, muted, streaming, on camera | `guild.voiceStates.cache`, `channel.members` | none | read | — | Partial: channel and member names only |
| V2 | Voice & stage | Server mute / unmute | `member.voice.setMute(true or false)` | MuteMembers | confirm (mute) | unmute | Yes: voice_mute |
| V3 | Voice & stage | Server deafen / undeafen | `member.voice.setDeaf(true or false)` | DeafenMembers | confirm (deafen) | undeafen | Yes: voice_deafen |
| V4 | Voice & stage | Move a member to another voice channel | `member.voice.setChannel(channel)` | MoveMembers (+Connect on the target) | low | move back | Yes: voice_move |
| V5 | Voice & stage | Disconnect a member | `member.voice.disconnect()` | MoveMembers | confirm | can't pull them back | Yes: voice_disconnect |
| V6 | Voice & stage | Move, mute or disconnect everyone in a channel | loop over `channel.members` | MoveMembers / MuteMembers | confirm | move back from the saved list | No |
| V7 | Voice & stage | Set voice channel status text | 14.29 `voiceChannel.setStatus(text)`; on 14.27 REST `PUT Routes.channelVoiceStatus(id)` | SetVoiceChannelStatus (+ManageChannels when ZARU isn't connected) | low | `setStatus(null)` | No |
| V8 | Voice & stage | Read voice status and session start time | 14.29 `guild.requestChannelInfo()` (gateway op 43) | none | read | — | No |
| V9 | Voice & stage | Start, edit or end a Stage | `guild.stageInstances.create(channel, { topic, sendStartNotification })`, `.edit()`, `.delete()` | ManageChannels + MuteMembers + MoveMembers | low | end the stage | No |
| V10 | Voice & stage | Invite to speak / move to audience | `member.voice.setSuppressed(false or true)` | MuteMembers | low | inverse | No |
| V11 | Voice & stage | Play a soundboard sound | `voiceChannel.sendSoundboardSound(sound)` | Speak + UseSoundboard (+UseExternalSounds); ZARU must be connected there | low | — | No |
| V12 | Voice & stage | Join voice and play, skip or stop music | @discordjs/voice + ZARU music | Connect + Speak | low | stop / leave | No (slash /music) |
| W1 | Send | Post text with safe pings | `channel.send({ content, allowedMentions })` | SendMessages (+MentionEveryone for @everyone) | low | delete it | Yes: send_message |
| W2 | Send | Embed with title, description, image | `channel.send({ embeds })` | SendMessages + EmbedLinks | low | delete it | Yes: send_embed |
| W3 | Send | Rich embed: fields, colour, thumbnail, footer, author, several embeds | `EmbedBuilder` | SendMessages + EmbedLinks | low | delete it | No |
| W4 | Send | Attach files (20 MiB default since Sep 2026) | `channel.send({ files })` | AttachFiles | low | delete it | Partial: the instruction's attachments or one image URL |
| W5 | Send | Reply to a specific message | `message.reply()` | SendMessages + ReadMessageHistory | low | delete it | No |
| W6 | Send | Forward a message to another channel | `message.forward(channel)` | SendMessages; ZARU must be able to read the content (Apr 2026) | low | delete the forward | No |
| W7 | Send | Silent post / no link previews | `channel.send({ flags: MessageFlags.SuppressNotifications })`, `SuppressEmbeds` | SendMessages | low | delete it | No |
| W8 | Send | Components V2 layout (container, section, text, media gallery, file, separator; overflow menu and collapsible from Dec 2026) | `channel.send({ components, flags: MessageFlags.IsComponentsV2 })` with `ContainerBuilder` etc. (new Dec 2026 parts need 14.29) | SendMessages | low | delete it | No |
| W9 | Send | Button / select panels (role picker, verify, links) | `channel.send({ components })` + ZARU handlers | SendMessages (+ManageRoles for role buttons) | low | delete the panel | Partial: ticket_panel, start_giveaway (slash /rolemenu, /selfrole) |
| W10 | Send | Poll with up to 10 answers, 32 days, multi-select, emoji answers | `channel.send({ poll: { question, answers, duration, allowMultiselect } })` | SendMessages + SendPolls | low | end or delete it | Partial: send_poll (single choice, no emoji) |
| W11 | Send | Stickers, text-to-speech, voice message | `send({ stickers })`, `send({ tts: true })`, voice messages (14.27) | UseExternalStickers / SendTTSMessages / SendVoiceMessages | low | delete it | No |
| W12 | Send | Post under a custom name and avatar (webhook persona) | `webhook.send({ username, avatarURL })` | ManageWebhooks | low | `webhook.deleteMessage(id)` | No |
| W13 | Send | Schedule or repeat a post | ZARU `scheduledPosts` table | SendMessages | low | delete the schedule | Partial: schedule_message (no list or cancel action) |
| W14 | Send | Personal reminder | ZARU `reminders` table | — | low | cancel it | Partial: remind (no cancel) |
| W15 | Send | Giveaway, sticky note, ticket panel, tag, auto-reply, social feed | ZARU tables | SendMessages / ManageGuild | low | the matching remove action | Yes: start_giveaway, set_sticky, remove_sticky, ticket_panel, create_tag, delete_tag, add_auto_response, remove_auto_response, add_feed, remove_feed |
| E1 | Manage messages | Open a message by link or ID | `channel.messages.fetch(id)` | ViewChannel + ReadMessageHistory | read | — | No |
| E2 | Manage messages | Edit any of ZARU's own messages | `message.edit({ content, embeds, components })` | own message | low | edit back | Partial: edit_last (latest only; embed description only) |
| E3 | Manage messages | Delete one message | `message.delete()` | ManageMessages (for others' messages) | confirm | not reversible (log a copy first) | No |
| E4 | Manage messages | Bulk delete up to 100 recent messages (under 14 days) | `channel.bulkDelete(messages, true)` | ManageMessages + ReadMessageHistory | confirm | not reversible | Yes: purge (scan up to 100, member filter, keep newest N) |
| E5 | Manage messages | Purge by words, links, invites, attachments, bots, embeds or time window | fetch + filter + `bulkDelete()`, or `guild.searchMessages()` (14.29) | ManageMessages | confirm | not reversible | Partial: only the scam-image sweep and the member filter |
| E6 | Manage messages | Delete one member's messages in every channel | 14.29 `guild.searchMessages({ authorIds })` then delete per channel | ManageMessages | confirm | not reversible | No |
| E7 | Manage messages | Pin / unpin a specific message | `message.pin()`, `message.unpin()` | PinMessages (Manage Messages no longer grants it, 2026) | low | inverse | Partial: pin_last (no unpin; checks ManageMessages) |
| E8 | Manage messages | List pinned messages | `channel.messages.fetchPins()` | ViewChannel + ReadMessageHistory | read | — | No |
| E9 | Manage messages | React to a specific message | `message.react(emoji)` | AddReactions (+UseExternalEmojis) | low | remove own reaction | Partial: react_last |
| E10 | Manage messages | Remove reactions (one user, one emoji, all) | `reaction.users.remove(user)`, `reaction.remove()`, `message.reactions.removeAll()` | ManageMessages | confirm (all) | others' reactions can't be restored | No |
| E11 | Manage messages | Publish an announcement to followers | `message.crosspost()` | SendMessages (own) or ManageMessages; 10 per channel per hour | low | can't unpublish; delete | No (auto-publish module exists) |
| E12 | Manage messages | Hide link previews / strip attachments | `message.suppressEmbeds()`, `message.removeAttachments()` | ManageMessages | confirm (strip) | unsuppress; stripping is not reversible | No |
| E13 | Manage messages | Move a conversation to another channel | re-post (forward or webhook) + delete originals | ManageMessages + ManageWebhooks | confirm | not reversible | No |
| Q1 | Read & search | Recent messages in the channel where ZARU was asked | `channel.messages.fetch({ limit })` | ReadMessageHistory | read | — | Partial: last 10, that channel only |
| Q2 | Read & search | Read another channel or a time window | `channel.messages.fetch({ before, after, around, limit })` (100 per page) | ViewChannel + ReadMessageHistory | read | — | No |
| Q3 | Read & search | Search the whole server: words, author, channel, mentions, has link/image/file/poll, pinned, date range, by relevance | 14.29 `guild.searchMessages(options)`; on 14.27 REST `GET Routes.guildMessagesSearch(id)` (Mar 2026) | ReadMessageHistory + Message Content intent (on); answers 202 with `retry_after` while indexing | read | — | No |
| Q4 | Read & search | Summarise a channel, thread or day | fetch + model summary | ReadMessageHistory | read | — | No |
| Q5 | Read & search | Last deleted message (snipe) | ZARU snipe cache | — | read | — | No (slash /snipe) |
| Q6 | Read & search | Read thread and forum-post messages | `thread.messages.fetch()` | ReadMessageHistory | read | — | No |
| O1 | Polls & reactions | End a poll early | `message.poll.end()` | ZARU's own poll | low | can't reopen | No |
| O2 | Polls & reactions | Poll results and who voted for what | `poll.answers`, `answer.voters.fetch()` | ReadMessageHistory | read | — | No |
| O3 | Polls & reactions | Who reacted with an emoji | `reaction.users.fetch()` | ReadMessageHistory | read | — | No |
| I1 | Invites | List invites with inviter, uses, limits, expiry, channel, granted roles | `guild.invites.fetch()` | ManageGuild | read | — | No (slash /invites tracks joins) |
| I2 | Invites | Create an invite (expiry up to 7 days or never, up to 100 uses, temporary, unique) | `channel.createInvite({ maxAge, maxUses, temporary, unique })` | CreateInstantInvite | low | delete it | Yes: create_invite (no temporary; uses not capped at 100) |
| I3 | Invites | Invite that gives roles on join | 14.28 `channel.createInvite({ roles })`; REST `role_ids` (Jan 2026) | CreateInstantInvite + ManageRoles (roles below ZARU) | low | delete it | No |
| I4 | Invites | Invite only listed users can accept (up to 1000; add or remove one later) | 14.28 `createInvite({ targetUsersFile })`; REST `target_user_ids` and target-user endpoints (Sep 2026) | CreateInstantInvite; ManageGuild to edit the list | low | delete it | No |
| I5 | Invites | Delete one invite, or all of them | `guild.invites.delete(code)` | ManageGuild (or ManageChannels on that channel) | confirm (all) | a new invite gets a new code | No |
| I6 | Invites | Vanity URL code and uses | `guild.fetchVanityData()` | ManageGuild | read | — | No |
| I7 | Invites | Invite to watch a stream or open an activity | `createInvite({ targetType, targetUser or targetApplication })` | CreateInstantInvite | low | delete it | No |
| H1 | Webhooks | List webhooks (server or channel, creator, type) | `guild.fetchWebhooks()`, `channel.fetchWebhooks()` | ManageWebhooks | read | — | No |
| H2 | Webhooks | Create a webhook | `channel.createWebhook({ name, avatar })` | ManageWebhooks | low | delete it | No |
| H3 | Webhooks | Edit a webhook (name, avatar, channel) | `webhook.edit({ name, avatar, channel })` | ManageWebhooks | low | edit back | No |
| H4 | Webhooks | Delete webhooks | `webhook.delete()` | ManageWebhooks | confirm | not reversible (the URL is lost) | No |
| H5 | Webhooks | Send, edit or delete webhook messages | `webhook.send()`, `webhook.editMessage()`, `webhook.deleteMessage()` | the webhook token | low | delete | No |
| N1 | Events | List events with interested counts | `guild.scheduledEvents.fetch({ withUserCount: true })` | ViewChannel for channel events | read | — | No (events are not in context) |
| N2 | Events | Create an event (voice, stage, external) | `guild.scheduledEvents.create({ name, scheduledStartTime, entityType, channel, entityMetadata })` | CreateEvents (required for bots since 23 Feb 2026) | low | delete it | Yes: create_event (checks ManageEvents) |
| N3 | Events | Cover image and repeating schedule | `create({ image, recurrenceRule })`; 14.29 `event.setImage()` | CreateEvents | low | edit back | No |
| N4 | Events | Edit name, time, description, place or channel | `event.edit({ ... })` | CreateEvents (own) or ManageEvents | low | edit back | No |
| N5 | Events | Start or end an event | `event.setStatus(GuildScheduledEventStatus.Active or Completed)` | ManageEvents | low | — | No |
| N6 | Events | Cancel or delete an event | `event.setStatus(Canceled)`, `event.delete()` | ManageEvents | confirm | recreate | No |
| N7 | Events | Who is interested | `event.fetchSubscribers({ withMember: true })` | none | read | — | No |
| N8 | Events | Event invite link | `event.createInviteURL()` | CreateInstantInvite | low | — | No |
| A1 | AutoMod | List rules (trigger, words, actions, exemptions) | `guild.autoModerationRules.fetch()` | ManageGuild | read | — | No |
| A2 | AutoMod | Keyword rule: wildcard words (1000), regex (10), allow list; 6 per server | `autoModerationRules.create({ triggerType: Keyword, triggerMetadata: { keywordFilter, regexPatterns, allowList } })` | ManageGuild | confirm | disable or delete the rule | Partial: block_words keeps one keyword rule (no regex, allow list or per-channel) |
| A3 | AutoMod | Preset word lists (profanity, sexual content, slurs) | `triggerType: KeywordPreset` | ManageGuild | confirm | delete the rule | No (slash /automod setup) |
| A4 | AutoMod | Spam and mention-spam rules with raid protection | `triggerType: Spam`, `MentionSpam` with `mentionTotalLimit`, `mentionRaidProtectionEnabled` | ManageGuild | confirm | delete the rule | No (slash /automod setup) |
| A5 | AutoMod | Member-profile rule (names, nicknames, bios, tags) that blocks the member from interacting | `triggerType: MemberProfile`, `eventType: MemberUpdate`, action `BlockMemberInteraction` | ManageGuild | confirm | delete the rule | No |
| A6 | AutoMod | Rule actions: block with a message, alert a channel, time out up to 4 weeks | `actions: [...]` | ManageGuild (+ModerateMembers for time-out) | confirm | edit the rule | Partial: fixed inside block_words |
| A7 | AutoMod | Exempt roles (20) and channels (50) | `rule.setExemptRoles()`, `rule.setExemptChannels()` | ManageGuild | low | old lists | Partial: staff roles exempted automatically |
| A8 | AutoMod | Enable, disable or delete any rule | `rule.setEnabled()`, `rule.delete()` | ManageGuild | confirm (delete) | enable / recreate | Partial: ZARU's blocked-words rule only |
| A9 | AutoMod | See AutoMod hits | `autoModerationActionExecution` event (AutoModerationExecution intent, off) or audit-log types 143-146 | ManageGuild / ViewAuditLog | read | — | No |
| Z1 | Expressions | List emojis, stickers, soundboard sounds | `guild.emojis.cache`, `guild.stickers.fetch()`, `guild.soundboardSounds.fetch()` | none | read | — | Partial: up to 100 emoji names |
| Z2 | Expressions | Add an emoji | `guild.emojis.create({ attachment, name, roles })` | CreateGuildExpressions (required for bots since 23 Feb 2026) | low | delete it | Yes: create_emoji (checks ManageGuildExpressions) |
| Z3 | Expressions | Rename or role-lock an emoji | `emoji.edit({ name, roles })` | ManageGuildExpressions (others' emojis) | low | edit back | No |
| Z4 | Expressions | Delete an emoji | `emoji.delete()` | ManageGuildExpressions | confirm | re-upload (save the image first) | Yes: delete_emoji |
| Z5 | Expressions | Who uploaded an emoji or sticker | `emoji.fetchAuthor()`, `guild.stickers.fetchUser(sticker)` | ManageGuildExpressions | read | — | No |
| Z6 | Expressions | Add, edit or delete stickers | `guild.stickers.create({ file, name, tags })`, `.edit()`, `.delete()` | CreateGuildExpressions / ManageGuildExpressions | confirm (delete) | delete / re-upload | No |
| Z7 | Expressions | Add, edit or delete soundboard sounds | `guild.soundboardSounds.create({ file, name, volume, emojiName })`, `.edit()`, `.delete()` | CreateGuildExpressions / ManageGuildExpressions | confirm (delete) | delete / re-upload | No |
| Z8 | Expressions | ZARU's own app emojis (usable in every server) | `client.application.emojis.create()` | app owner | low | delete | No |
| G1 | Onboarding & welcome | Read onboarding (prompts, options, default channels, mode) | `guild.fetchOnboarding()` | none | read | — | No |
| G2 | Onboarding & welcome | Edit onboarding (on/off, mode, 7+ default channels, prompts that give roles or channels) | `guild.editOnboarding({ prompts, defaultChannels, enabled, mode })` | ManageGuild + ManageRoles | confirm | `editOnboarding(saved object)` | No |
| G3 | Onboarding & welcome | Read the welcome screen | `guild.fetchWelcomeScreen()` | ManageGuild when it is off | read | — | No |
| G4 | Onboarding & welcome | Edit the welcome screen (on/off, description, up to 5 channels with emoji and text) | `guild.editWelcomeScreen({ enabled, description, welcomeChannels })` | ManageGuild (Community) | confirm | restore the saved screen | No |
| G5 | Onboarding & welcome | Membership screening (rules gate) | `/guilds/{id}/member-verification` is unstable and undocumented | — | — | — | Not possible |
| K1 | Templates & widget | Create a server template (structure snapshot) | `guild.createTemplate(name, description)` | ManageGuild | low | `template.delete()` | No (slash /setup) |
| K2 | Templates & widget | List, sync, edit or delete templates | `guild.fetchTemplates()`, `template.sync()`, `.edit()`, `.delete()` | ManageGuild | low | — | No |
| K3 | Templates & widget | Widget settings and public widget data | `guild.fetchWidgetSettings()`, `guild.fetchWidget()` | ManageGuild (settings) | read | — | No |
| K4 | Templates & widget | Apply a ZARU server blueprint | ZARU `applyServerTemplate()` | ManageChannels + ManageRoles | confirm | remove what it created | No (slash /setup) |
| U1 | Audit log | Read the audit log, filtered by action, user, before/after (100 per page) | `guild.fetchAuditLogs({ type, user, limit, before, after })` | ViewAuditLog | read | — | No |
| U2 | Audit log | Answer "who deleted, created or renamed X", "who banned, kicked or timed out Y", "who changed this role", "who moved Z", "who made this webhook or invite", channel/role reorders (new types 16 and 33, Oct 2026), voice status changes, AutoMod hits | entry `executor`, `target`, `changes`, `reason`, `extra` | ViewAuditLog | read | — | No (ZARU posts these to its log via `guildAuditLogEntryCreate`; the AI can't query them) |
| Y1 | Integrations & commands | List bots and integrations (Twitch, YouTube, other apps) | `guild.fetchIntegrations()` | ManageGuild | read | — | No |
| Y2 | Integrations & commands | Remove an integration (removes that bot and its webhooks) | `integration.delete()` | ManageGuild | confirm | the owner re-adds the app | No |
| Y3 | Integrations & commands | Kick or ban another bot | `member.kick()` / `member.ban()` on the bot | KickMembers / BanMembers | confirm | re-add through OAuth | Partial: kick/ban work when ZARU outranks it |
| Y4 | Integrations & commands | List ZARU's commands | `guild.commands.fetch()`, `client.application.commands.fetch()` | — | read | — | Partial: "Commands" line in the prompt |
| Y5 | Integrations & commands | Read who may use each command (Server Settings → Integrations) | `client.application.commands.permissions.fetch({ guild })` | — | read | — | Partial: used by command-permissions.ts, not offered to the AI |
| Y6 | Integrations & commands | Change command permissions in Discord | `commands.permissions.set({ token, ... })` needs a user OAuth2 Bearer token | — | — | — | Not possible (ZARU's /safety access overrides are the substitute) |
| Y7 | Integrations & commands | Create, edit or delete custom server slash commands at runtime | `guild.commands.create()`, `.edit()`, `.delete()` | applications.commands scope | low | delete the command | No |
| D1 | DMs | DM one member | `user.send({ embeds })` | none (fails when DMs are closed) | low | delete ZARU's DM | Yes: dm_member |
| D2 | DMs | Read DMs sent to ZARU | DirectMessages intent (on) | — | read | — | Partial: the modmail module |
| D3 | DMs | DM a whole role or the server | loop `send()` | none | confirm (mass; spam-flag risk) | can't unsend | No (keep off by default) |
| BP1 | Bot profile | ZARU's nickname in this server | `guild.members.editMe({ nick })` | ChangeNickname | low | reset | No |
| BP2 | Bot profile | ZARU's avatar, banner and bio in this server (Sep 2025) | `guild.members.editMe({ avatar, banner, bio })` | none | low | set null | No |
| BP3 | Bot profile | Status and activity text (every server) | `client.user.setPresence()` | — | confirm (global) | revert | No (bot-owner only) |
| BP4 | Bot profile | Global username or avatar | `client.user.setUsername()`, `client.user.setAvatar()` (rate-limited) | — | confirm (global) | revert | No (bot-owner only) |
| UI1 | Forms & UI | Modal forms: text inputs, string/user/role/channel selects, file upload, radio group, checkbox group, checkbox, text display, colour picker (Dec 2026) | `interaction.showModal(modal)` with `LabelBuilder`, `FileUploadBuilder`, `RadioGroupBuilder`, `CheckboxGroupBuilder` | interaction only | low | — | No (chat replies can't open forms) |
| UI2 | Forms & UI | Richer confirm cards (Components V2) | `send({ components, flags: MessageFlags.IsComponentsV2 })` | SendMessages | low | — | Partial: Yes/No buttons only |
| ZD1 | ZARU data | Activity stats: top chatters, busiest channels, messages per day | ZARU `memberDailyMessages`, `channelDailyMessages`, `guildDailyStats` | — | read | — | No (slash /stats) |
| ZD2 | ZARU data | Levels, XP, coins, shop | ZARU `memberProfiles`, `shopItems`, `shopPurchases`, `shopInventory` | — | read | — | No (slash /rank, /eco) |
| ZD3 | ZARU data | Open tickets, applications, modmail threads | ZARU `tickets`, `applications`, `modmailThreads` | — | read | — | No |
| ZD4 | ZARU data | Quarantines, appeals, temp roles | ZARU `quarantines`, `quarantineAppeals`, `tempRoles` | — | read | — | No |
| ZD5 | ZARU data | Suggestions, highlights, starboard, confessions | ZARU `suggestions`, `highlights`, `starboardMap`, `confessions` | — | read | — | No |
| ZD6 | ZARU data | Cancel a scheduled post or reminder | delete the `scheduledPosts` / `reminders` row | — | low | recreate | No (ids are in context but there is no cancel action) |
| ZD7 | ZARU data | Give or take coins and XP | ZARU economy | — | low | the inverse amount | Yes: give_coins, take_coins, give_xp |
| ZD8 | ZARU data | ZARU's own settings (log channels, welcome texts, switches) | ZARU settings | — | low | set back | Yes: configure, set_feature, set_text (summary in context) |

## Mismatches in today's actions (from 2025-2026 platform changes)

These are existing ZARU actions whose permission checks or behaviour no longer match Discord. They belong in the tool redesign whatever else changes.

1. **pin_last** maps to `ManageMessages` (actions.ts `PERMISSION_FOR`). Pinning has needed `PinMessages` since the split (Aug 2025; Manage Messages stopped granting it in early 2026). A bot without Administrator and without Pin Messages fails; a mod who has Pin Messages but not Manage Messages is refused.
2. **create_emoji** maps to `ManageGuildExpressions`; bots need `CreateGuildExpressions` since 23 Feb 2026.
3. **create_event** maps to `ManageEvents`; bots need `CreateEvents` since 23 Feb 2026.
4. **prune_inactive** checks `KickMembers` only (asker and bot). Discord needs `KickMembers` + `ManageGuild`, and `Administrator` when the server turns on `PRUNE_REQUIRES_ADMIN` (Aug 2026). It also runs without the free dry-run count (`prune({ dry: true })`), so the confirm card can't say how many will go.
5. **give_role_all / remove_role_all** call `guild.members.fetch()` with no options: the request-all-members gateway call is limited to once per guild per 30 s (since Oct 2025), so a second bulk role change in quick succession can stall or fail.
6. **Channel obfuscation** (live 16 Nov 2026): `serverContext()` lists `guild.channels.cache`, so channels ZARU can't view reach the model as `___hidden___` (flag 1<<17, not defined in discord-api-types 0.38.53). Filter by `channel.viewable` or the flag bit, and say "I can't see that channel" instead of naming it.
7. **ban** goes through `subject()` → `resolveMember()`, so a user who already left (or never joined) can't be banned by ID; `guild.bans.create(id)` works for them.
8. **edit_role** sends the deprecated `color` field (Jul 2025 introduced `colors`); it can't set gradients or permissions.
9. **create_invite** clamps uses at 1,000,000 in `sanitizePlan`; Discord's maximum is 100, so larger numbers fail.
10. **No snapshot before change**: set_server_icon (no confirm, old icon discarded), sync_permissions (no confirm, custom overwrites dropped) and gate_server (confirm but no record) can't be undone by ZARU.
11. **The one-shot plan schema** puts all 82 action types and every argument into one object, which is what hit the production "400 Schema is too complex". Splitting the surface into per-area tools, each with a small input schema, makes every schema a fraction of that size.

## The 25 missing capabilities that matter most for "owners and mods can ask ZARU anything"

Ranked by how often an owner or mod would ask and how much it unlocks. Row ids point into the table.

1. **Audit-log reader** (U1-U2): "who deleted #general", "who banned Rahul", "who changed the Mods role".
2. **Message history and server-wide search** (Q2-Q4, Q6; `guild.searchMessages`): "what did X say about Y", "find the message with the link", "summarise #general today".
3. **Act on any message by link or ID** (E1-E3, E7-E10, W5, W6): fetch, delete, pin/unpin, react, reply, forward, remove reactions; today only "the last message".
4. **Smart purge** (E5, E6, E13): by words, links, invites, attachments, bots or time window, one member across every channel, beyond 100, move a conversation.
5. **Ban by ID, bulk ban, ban with history deletion, ban list** (B2-B4, B6).
6. **Role permission editing** (R4, R6): "give Mods ban permission", "remove Administrator from the Helper role".
7. **Effective-permission reader** (P1, P9, L6, R17; Oct 2026 endpoints): "can X see #staff", "why can't Y talk", "what can the Member role do".
8. **Member lookup beyond the 300-member snapshot** (L1-L5): join date, account age, booster, pending, flags, server tag, newest joins, new accounts.
9. **AutoMod rule manager** (A1-A8): list, create, edit, disable and delete every trigger type, including the member-profile rule and "block member interaction".
10. **Incident actions** (X1, X3): pause invites and DMs for up to 24 h; read raid and DM-spam detection.
11. **Invite manager** (I1, I3-I5): list with uses and inviter, delete one or all, invites that grant roles, invites only listed users can use.
12. **Webhook manager** (H1-H5): list and delete (a common nuke vector), create, post as a persona.
13. **ZARU's own power tools through chat** (M6-M9): quarantine/release, temp role, temp ban, bulk decancer and dehoist (libraries already exist).
14. **Thread manager** (T2-T9): private threads, thread from a message, archive, lock, rename, delete, add/remove members.
15. **Forum manager** (F1-F5): posts, tags, require-tag, pinned posts, defaults.
16. **Scheduled-event lifecycle** (N1, N3-N8): list, edit, start, end, cancel, delete, interested users, cover image, repeats (and fix the CreateEvents check).
17. **Bulk voice control, voice status and Stage** (V6-V10): "move everyone to Lounge", "mute everyone in Stage", set the VC status, start and end a stage, speakers.
18. **Overwrite tooling** (P3, P6-P8): several flags at once, remove an overwrite, copy a channel's permissions, apply across a category.
19. **Remaining server settings** (S4-S6, S11, S13, S15-S21): banner, splash, description, system-message toggles, safety-alerts channel, AFK timeout, locale, boost bar, Community, Discovery, raid alerts, widget.
20. **Onboarding and welcome-screen editor** (G1-G4).
21. **Rich posts and panels** (W3, W8-W10, O1-O2): embeds with fields and colours, Components V2 announcements, role-picker buttons and menus, full polls, ending polls and reading results.
22. **ZARU data reader** (L8, L9, ZD1-ZD6): activity stats, levels and coins, invite joins, tickets, applications, modmail, quarantines; cancel scheduled posts and reminders.
23. **Expressions manager** (Z3, Z5-Z7): emoji rename and role-lock, stickers, soundboard sounds, who uploaded what (and fix the CreateGuildExpressions check).
24. **Integrations and bot manager** (Y1, Y2): list installed bots and integrations, remove one.
25. **Channel extras** (C6, C8, C14-C18): take a channel out of its category, bulk reorder, text to announcement, follow an announcement channel, video quality, thread defaults, channel flags.

## Notes for the tool design

- **Gateway intents now**: Guilds, GuildMembers, GuildMessages, MessageContent, GuildInvites, GuildVoiceStates, GuildMessageReactions, DirectMessages, GuildScheduledEvents, GuildModeration. Worth adding for the tools above: AutoModerationConfiguration and AutoModerationExecution (A9), GuildExpressions (emoji, sticker and soundboard updates), GuildMessagePolls (vote events), GuildWebhooks and GuildIntegrations (change events for anti-nuke). GuildPresences is privileged and only needed for "who is online".
- **Bot invite permissions**: ZARU's install link should include PinMessages, CreateGuildExpressions, CreateEvents, SetVoiceChannelStatus, ViewAuditLog, ManageWebhooks, ManageThreads and ManageEvents (or Administrator), or the matching tools fail with "Missing Permissions".
- **Undo**: every `low` and `confirm` row has an undo path only if the old value is recorded first (old name, overwrites, role permissions, positions, icon URL, onboarding object, role holders). A per-action "before" snapshot next to ZARU's audit record makes "undo that" possible; Discord itself keeps no history to restore from.
- **Message search** needs the Message Content intent (ZARU has it) and Read Message History, only returns channels ZARU can see, and answers 202 with `retry_after` while a server is first indexed (14.29's `searchMessages()` handles the retry).
- **Mass actions** (R13, R14, V6, D3, E6, B4, I5) should report progress and stop on the first permission error, and stay behind confirm cards with a count.
