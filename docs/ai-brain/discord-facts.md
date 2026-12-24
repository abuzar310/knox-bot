# Discord facts the AI brain relies on

Checked on 24 December 2026 against Discord's own docs (repository [discord/discord-api-docs](https://github.com/discord/discord-api-docs), commit `391bea7`), the discord.js 14.27.0 source and discord-api-types 0.38.53. "Docs silent" means Discord doesn't say; those points are in the check list at the end.

## Permissions

| Fact | Source |
|---|---|
| Order of the math: @everyone, roles, then in the channel @everyone, all roles together, the member. The owner and Administrator skip channel permissions. | [Permission overwrites](https://docs.discord.com/developers/topics/permissions#permission-overwrites) |
| Without View Channel nothing else in the channel works. Without Send Messages, mentioning everyone, files and embeds don't work either. Without Connect, other permissions in a voice or stage channel (such as Manage Channels) don't work. | [Implicit permissions](https://docs.discord.com/developers/topics/permissions#implicit-permissions) |
| Threads use the parent channel's permissions, but writing needs Send Messages in Threads. | [Threads](https://docs.discord.com/developers/topics/permissions#inherited-permissions-threads) |
| A timed-out member keeps only View Channel and Read Message History. The owner and administrators are exempt. | [Timed out members](https://docs.discord.com/developers/topics/permissions#permissions-for-timed-out-members) |
| A bot can only change roles below its own top role, and only give permissions it has. | [Hierarchy](https://docs.discord.com/developers/topics/permissions#permission-hierarchy) |
| When a server requires 2FA, the permissions marked `*` work for a bot only if the bot owner's account uses 2FA. Timeout Members and Pin Messages are not marked `*`. | [2FA](https://docs.discord.com/developers/topics/oauth2#two-factor-authentication-requirement) |
| Since 23 February 2026: pinning needs Pin Messages, a new emoji or sticker needs Create Expressions, a new event needs Create Events. The older "Manage" permission alone is no longer enough. | [Change log, 24 Nov 2025](https://docs.discord.com/developers/change-log) |
| Since the same day people need Bypass Slowmode to skip slowmode. Bots are never slowed down. | [Change log, 24 Nov 2025](https://docs.discord.com/developers/change-log) |

## Channels

| Fact | Source |
|---|---|
| Changing a channel needs Manage Channels. Changing its permissions in the same request also needs Manage Roles. | [Modify Channel](https://docs.discord.com/developers/resources/channel#modify-channel) |
| Changing one permission entry (the separate request) needs Manage Roles. | [Edit Channel Permissions](https://docs.discord.com/developers/resources/channel#edit-channel-permissions) |
| A bot may only allow or deny permissions it has in the server or in the parent channel, unless it has a Manage Roles entry in that channel. | [Edit Channel Permissions](https://docs.discord.com/developers/resources/channel#edit-channel-permissions) |
| When a channel is created, only server administrators can set Manage Roles in its permissions. | [Create Guild Channel](https://docs.discord.com/developers/resources/guild#create-guild-channel) |
| In the reorder request, moving a channel to another category needs Manage Channels on the channel and on the new category, and View Channel. Copying the new category's permissions also needs Manage Roles. One move per request. For a move through Modify Channel the docs only name Manage Channels. | [Modify Channel Positions](https://docs.discord.com/developers/resources/guild#modify-guild-channel-positions) |
| A channel is "synced" when its permissions equal its category's. A change to the category then reaches it; a change to the channel ends the sync. | [Permission syncing](https://docs.discord.com/developers/topics/permissions#permission-syncing) |
| Whether a new channel made through the API takes over its category's permissions by itself: docs silent. | step 6 below |
| Since 16 November 2026 a bot gets channels it can't view without details: the name is `___hidden___`, flag `1 << 17` is set, and the only permission entry denies View Channel to @everyone. The channel list request leaves them out. | [Obfuscated channels](https://docs.discord.com/developers/resources/channel#channel-object-obfuscated-channels) |
| Limits: 500 channels, 50 in a category, names 1-100 characters, topic 1,024 (forum and media 4,096), slowmode up to 21,600 seconds. | [Modify Channel](https://docs.discord.com/developers/resources/channel#modify-channel), [error codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes#json) |
| User limit: 99 in voice, 10,000 in stage. Bitrate: stage up to 64 kbps; voice 96, 128, 256 or 384 kbps by boost level. | [Modify Channel](https://docs.discord.com/developers/resources/channel#modify-channel) |
| Stage channels are listed as a Community feature; announcement channels need the `NEWS` feature. | [Guild features](https://docs.discord.com/developers/resources/guild#guild-object-guild-features) |
| The rules channel and the community updates channel can't be deleted while Community is on. | [Delete Channel](https://docs.discord.com/developers/resources/channel#deleteclose-channel) |
| An archived thread must be opened before it can be changed. In a locked thread only people with Manage Threads can write or edit. | [Threads](https://docs.discord.com/developers/topics/threads#locked-threads) |

## Members and roles

| Fact | Source |
|---|---|
| A timeout lasts 28 days at most and is refused for administrators and the owner. | [Modify Guild Member](https://docs.discord.com/developers/resources/guild#modify-guild-member) |
| Voice mute and deafen only work while the member is in voice. A move needs Move Members and Connect. | [Modify Guild Member](https://docs.discord.com/developers/resources/guild#modify-guild-member) |
| A ban can delete up to 7 days of messages. The ban list comes in pages of 1,000, by user id. | [Guild bans](https://docs.discord.com/developers/resources/guild#get-guild-bans) |
| Nicknames have 1-32 characters, and extra spaces are removed. | [Nicknames](https://docs.discord.com/developers/resources/user#usernames-and-nicknames) |
| Member search finds names that start with the text. | [Search Guild Members](https://docs.discord.com/developers/resources/guild#search-guild-members) |
| The full member list can be asked for once per 30 seconds per server. | [Request Guild Members](https://docs.discord.com/developers/events/gateway-events#request-guild-members) |
| At most 250 roles. A new role starts with @everyone's permissions unless others are given. | [Create Guild Role](https://docs.discord.com/developers/resources/guild#create-guild-role) |
| Role member counts leave out @everyone. | [Member counts](https://docs.discord.com/developers/resources/guild#get-guild-role-member-counts) |

## Messages

| Fact | Source |
|---|---|
| Bulk delete takes 2-100 messages, none older than 2 weeks and none twice. | [Bulk Delete](https://docs.discord.com/developers/resources/message#bulk-delete-messages) |
| Without Read Message History, reading a channel gives an empty list, not an error. A voice channel's chat also needs Connect. | [Get Channel Messages](https://docs.discord.com/developers/resources/message#get-channel-messages) |
| Replying to a message needs Read Message History. | [Create Message](https://docs.discord.com/developers/resources/message#create-message) |
| A message request may be 25 MiB in total; one file 20 MiB by default. | [Create Message](https://docs.discord.com/developers/resources/message#create-message), [uploads](https://docs.discord.com/developers/reference#uploading-files) |
| All embeds of one message together: 6,000 characters. | [Embed limits](https://docs.discord.com/developers/resources/message#embed-object-embed-limits) |
| An edit that doesn't say who may be mentioned is read again with the default rules, so ZARU always says it. | [Edit Message](https://docs.discord.com/developers/resources/message#edit-message) |
| Message search needs Read Message History, gives 25 results per page, leaves out age-restricted channels by default, and answers 202 while Discord still builds its index. | [Search Guild Messages](https://docs.discord.com/developers/resources/message#search-guild-messages) |
| A poll can only be ended by its author. Up to 32 days; question 300 characters, answers 55. | [Polls](https://docs.discord.com/developers/resources/poll#end-poll) |
| Up to 250 pins in a channel. | [Error codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes#json) |

## Server, events and emojis

| Fact | Source |
|---|---|
| Pausing invites or DMs needs Manage Server and lasts 24 hours at most. `null` ends the pause. | [Incident actions](https://docs.discord.com/developers/resources/guild#modify-guild-incident-actions) |
| "Invites paused" also exists as a separate server feature, `INVITES_DISABLED`, without an end time. | [Guild features](https://docs.discord.com/developers/resources/guild#guild-object-guild-features) |
| A voice event needs Create Events, View Channel and Connect in the channel. A stage event needs Create Events, Manage Channels, Mute Members and Move Members there. | [Event permissions](https://docs.discord.com/developers/resources/guild-scheduled-event#guild-scheduled-event-permissions-requirements) |
| An event somewhere else needs a place and an end time. At most 100 planned or running events. | [Scheduled events](https://docs.discord.com/developers/resources/guild-scheduled-event) |
| An emoji may be 256 KiB: JPEG, PNG, GIF, WebP or AVIF. | [Emojis](https://docs.discord.com/developers/resources/emoji#create-guild-emoji) |
| An invite lasts up to 7 days, or forever with 0, and has up to 100 uses, or no limit with 0. | [Create Channel Invite](https://docs.discord.com/developers/resources/channel#create-channel-invite) |
| Audit-log reasons: 1-512 URL-encoded characters. Entries stay 45 days. | [Audit log](https://docs.discord.com/developers/resources/audit-log) |

## Buttons and speed limits

| Fact | Source |
|---|---|
| A button press or command must be answered within 3 seconds. Its token then works for 15 minutes. | [Interactions](https://docs.discord.com/developers/interactions/receiving-and-responding) |
| Button ids have 1-100 characters and are unique in a message. | [Custom id](https://docs.discord.com/developers/components/reference#anatomy-of-a-component-custom-id) |
| "Typing…" ends after 10 seconds. | [Typing](https://docs.discord.com/developers/resources/channel#trigger-typing-indicator) |
| 50 requests per second in total. 10,000 answers of 401, 403 or 429 in 10 minutes lead to a block. Limits for single actions aren't published; bots must read them from the answers. | [Rate limits](https://docs.discord.com/developers/topics/rate-limits) |

## Check list for a small test server

Use a new server with a second account of yours in it. Give ZARU's role the permissions it needs, but **not** Administrator, unless a step says so. After each step, look in Discord itself, not only at ZARU's answer.

1. Turn on Community in the server settings. Make a text, a voice, a stage, a forum and an announcement channel through ZARU. Each should have the right type.
2. Turn on "Require 2FA for moderation" and kick the second account through ZARU as the owner. If Discord refuses, switch on 2FA for the account that owns the bot. Invite the second account again and turn the setting off.
3. Rename a text channel to `New Test Room`. Look at the name Discord shows, then press Undo.
4. Move a channel to the bottom of a category that has text and voice channels. Check its place, then press Undo.
5. Make a role, move it above another role, then press Undo.
6. Make a category that @everyone can't see. Ask ZARU for a channel in it. The second account must not see the channel, not even for a moment.
7. Hide one channel from ZARU. Ask ZARU to list the channels, and then to give the second account a role that is used in the hidden channel. Read what ZARU says.
8. Lock a text channel. The second account can't write in it or in its threads; ZARU still can. Press Undo and compare the permissions with before.
9. Take Connect away from @everyone in a voice channel. ZARU must still be able to change the channel afterwards. Press Undo.
10. Close Send Messages for @everyone in a channel, then ask ZARU to let one role write there.
11. Start a server lockdown. Try to write with the second account in a text channel, a thread, a forum post and a voice chat. End the lockdown and check that everything is as before.
12. Time out the second account for 5 minutes and then for 28 days. End it early. Then give the account Administrator and try again: ZARU should say why it can't.
13. Set a nickname with three spaces in the middle, then press Undo.
14. Write 5 messages with the second account and let ZARU delete 3. Check that exactly those are gone, and that pinned messages stay.
15. Pin a message, add an emoji and make a voice event and a stage event. Then take Pin Messages, Create Expressions and Create Events away from ZARU and try again: it should name the missing permission.
16. Add an emoji by hand in Discord while ZARU is running, and ask ZARU to react with it.
17. Pause invites for an hour and try to join with an invite. Resume them and try again.
18. Ask ZARU to search for a word in a new channel, in a thread, and in an age-restricted channel.
19. Ask for something with a reason of 200 Hindi characters. The reason must be complete in Discord's audit log.
20. Restart ZARU. Then press an old Undo button, remove an old reaction from a self-role message, and reply to an old message with "zaru, what does this say?".
