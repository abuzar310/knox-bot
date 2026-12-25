# ZARU's AI

Anyone in a server can ask ZARU anything, and staff can have it run the server in plain words, in any language. Both are one Claude tool-use loop with two sets of tools:

| | Who | What it can do |
| --- | --- | --- |
| **Answers** | everyone | answers questions, searches the web, looks at images, looks up what that person may see in the server, keeps their own reminders and notes |
| **Staff work** | the owner, admins and mods, in ZARU's home server | all of that, plus nearly everything in the server that their own rank and Discord permissions allow |

It needs `ANTHROPIC_API_KEY`. With another AI provider, or with `AI_AGENT=off`, ZARU keeps the instruction planner and chat it had before.

## Talking to it

| You write | What happens |
| --- | --- |
| `zaru, …` or `@ZARU …` | the usual way, for a question or an instruction |
| a reply to one of ZARU's answers | the talk goes on, without its name in front: a day for the person who asked, ten minutes for others when they name ZARU or ask it something. "thanks" gets a 👍 |
| `… @ZARU …` in the middle of a sentence | the same as a question. Anything that changes the server waits for a tap |
| `/ask question: … [file:] [private:True] [deep:True]` | for everyone. `file:` takes an image or a text file, `deep:True` thinks harder. Only you see the answer with `private:True`, and in read-only, announcement and rules channels |
| `/zaru do: … [file:]` | admins; mods write `zaru, …` instead. Only you see the answer where members can read along |
| any message in the AI channel | answers only. Staff write `zaru, …` there to change something |

In the music request channel every message is a song to play, replies and @mentions in the middle of a sentence too. Start with `zaru` or `@ZARU` there to ask something.

A command with its values stays a command: `zaru unlock #announcements` or `zaru kick @someone` do exactly what the slash command does. Anything said as a sentence ("zaru pls unlock #announcements") goes to the AI.

In the AI channel, messages you send right after each other count as one question.

"stop" while ZARU is still working on your request stops it, also when it is carrying out a card you approved. What is already done stays, with its Undo button.

When a slash command gets no answer (a limit, a lockdown, a `/safety` deny), only the person who used it sees why.

After a restart ZARU looks at the last 20 messages of each channel (not threads) and answers those from the last 15 minutes that start with the prefix, `?` or its name. A command (`?lock`, `zaru lock #general`) runs as that command. A sentence goes to the AI, and changes asked for that way wait for a tap, because they are late. @mentions and replies from that time stay unanswered; ask again.

An answer that a restart cut off says so. The steps that had already run are listed under it with their Undo button; ask again for the rest. A card that was being carried out stops at the next step and shows how far it got.

## Under an answer

The person who asked can press these for a day, three times for one question:

- **[Try again]** answers the same question anew.
- **[Think harder]** uses the stronger model, the one for staff work: twice a day per member, ten times a day per server. The button is left out where one model does both, and in servers that are neither home nor in `AI_AGENT_GUILDS`. It rests once half of the day's budget is spent.
- **[⋯]** opens a panel only you see: make this answer shorter, more detailed or simpler, and choose the language and the length of ZARU's answers to you from now on.

Telling it works too: "always answer me in Hindi", "keep your answers to me short", "go back to answering in my language". It counts for you alone.

A long answer continues in a thread under the question, where ZARU may create threads and write in them (**Create Public Threads** and **Send Messages in Threads**).

Ask "what goes on in #alerts?" and ZARU reads the last messages there itself, fifty for staff and twenty for members, and says what is posted, by whom and how often. Posts by webhooks and bots count too: it reads the text in their embeds. It needs **View Channel** and **Read Message History** there, and so does whoever asks.

ZARU reads images and text files (`.txt`, `.md`, `.json`, code, logs …): two text files per question, 1 MB each, up to 48,000 characters, and three images, 5 MB each (five for a staff request). It says so when it couldn't read all of a file. When staff attach a file to an instruction, every change waits on a card.

## What runs at once, and what asks first

ZARU's code decides this from what a step would do to the server, never from what the AI thinks of it:

- **At once, with an Undo button:** making things stricter (a lock, a lockdown, raid mode, slowmode), and ordinary single changes (a rename, a topic, a post, a new channel, a normal role for one member).
- **On a card, until the person who asked taps Approve:** giving power or access, lowering a protection, deleting, punishing anyone, and changing many things at once. The card shows exactly what will happen. Words never approve anything, and nobody can approve someone else's card.
- **Also on a card:** everything ZARU does after it has read what other people wrote (messages, web pages, files) in the same request.
- **Never:** changing the anti-nuke's settings, touching the channels ZARU logs to, or acting on someone at or above the person who asks.

Every step is checked against the asker's own rank, Discord permissions, role position and `/safety` denies when it is asked for, and again when it runs. Every step is written to the log channel with the asker's name, and there are hourly limits per person on bans, deletions and other heavy changes. Cards wait 10 minutes.

**Many people at once:** "ban everyone who joined in the last 10 minutes" makes one card with the exact accounts. Staff, bots, protected members and anyone at or above you or ZARU are left out and named. One card bans or kicks up to 10 people, for the server's owner up to 200; ask again for the rest. Everyone is checked once more when you tap Approve.

**Messages to members:** "dm @name that their ticket is solved" sends a DM in the server's name. It never names who asked; the log channel does. A link, or a second DM in one request, waits for a card with the whole text. Links may go to this server, its own invites and the sites in `AI_LINK_ALLOWLIST`. A DM has up to 1,500 characters. One person can have three sent in ten minutes, and a member gets at most one an hour. If the member's DMs are closed, ZARU says so. This works in ZARU's home server.

**More it can do for staff:** remove someone and delete their last days of messages, delete everything one person wrote in all channels, move everyone from one voice channel to another, correct a case or void a warn that was a mistake (also with `/case void`), open forum posts with tags and private threads, rename, archive, lock, pin or tag a thread, and for admins move, start, end or cancel an event.

**A card that waits can be changed:** press **[Change…]** to take steps out or to write what should be different, reply to the card, or just say it in the same channel ("make it 2 hours"). A new card takes the old one's place; after steps were only taken out, it has just the time the old one had left. "cancel" as a reply closes it. After a cancel, whatever else that same request asks for waits on a card too.

ZARU can also correct a post it made for staff: "fix the typo in the message you just posted". That has Undo, and the old and the new text go to the mod log. A post made for someone of equal or higher rank stays as it is, and so does newer text that someone put there after the card was made.

Undo is offered for 24 hours. A deleted channel, role or emoji comes back too, with its settings, permissions and people, but with a new id and without its messages; the card says so first. After those 24 hours, ask ZARU to bring it back.

ZARU works best with anti-nuke on: it then counts what staff do through the AI in the same way as what they do by hand. See `/antiraid`.

**Servers that require 2FA for moderation:** Discord doesn't tell ZARU who has 2FA switched on, so there only the server's owner moderates through the AI. Pick the roles you trust in `/ai trust` to let them do it too.

## Archive, bring back, backups

Only admins can do this.

- **Archive in place of deleting:** "archive #old-event" hides a channel from members under the category Archive. Staff who see it keep it, and nothing in it is gone. "put #old-event back" opens it again. A card that only deletes one channel has the button **[Archive instead]**. A channel that ZARU's AI stays out of because of its category has to be on the list of `/ai channels` itself first, and the same goes for moving it to another category.
- **Bring something back:** "bring back #memes" works for channels, categories, roles, emojis, stickers and AutoMod rules that were deleted through ZARU in the last 90 days, or that are in a backup. Messages never come back. ZARU's settings follow to the new channel or role. ZARU ranks, `/safety` rules, the quarantine role, log channels, the AI chat and modmail channels, the lists of `/ai channels` and `/ai trust`, and the help channels with their role and staff channel don't: ZARU names them, and you set them again.
- **Backups:** once a day ZARU saves the server's roles, channels, permissions, emojis, stickers, AutoMod rules and who has which role. "make a backup" saves one now, "what changed since yesterday?" compares, and "put everything back" shows a card with what is missing. A restore never deletes anything newer. If it was stopped, or there were more than 1,000 people to give roles to, ask again for the rest.
- **After a raid:** when many channels or roles are gone at once, ZARU keeps the last good backup for 30 days and writes to the log channel, with the button **[Preview restore]**. Nothing runs before the server's owner has approved the card, or an admin when it is only a few things.

A role with a ZARU rank and a protected role are brought back only for the server's owner. A role that can moderate comes back without its people when another admin asks. The limits per minute and hour hold for admins here too, so bringing back a whole server is the owner's.

## Saved answers and help channels

Admins save an answer once, and ZARU uses it everywhere, with a link to where it came from when everyone who reads along can open that place. In chat: "zaru, remember for the members: movie night is on Friday at 9 pm", or reply to a message with "save this as the answer to how do I get verified". What was saved as a fact about the server before this update is in the list too. There is room for 500.

| Command | What it does |
| --- | --- |
| `/kb add` | opens a form: the question (empty for a plain fact), the answer (up to 1,800 characters), who may be told (members, or staff only), and the last day it is true (`2027-01-31` or `30d`, optional) |
| `/kb edit id` | the same form, filled in |
| `/kb remove id` | removes an answer, with Undo |
| `/kb list [search] [page]` | the saved answers: who may be told, until when, how often each was used and whether it helped |
| `/kb channel channel [mode]` | makes a text channel or forum a help channel, at most five. `watch` (the default) posts nothing and only notes what ZARU would say, `answer` answers there, `off` makes it an ordinary channel again |
| `/kb settings` | without options: what is set, and what doesn't work right now. `helper_role` is pinged when ZARU has no answer, at most once in 10 minutes per channel. `staff_channel` is where staff hear about the help channels (otherwise the log channel); members must not be able to read it. `topics`: appeals, reports, payments and hacked accounts always go to staff (on by default). `clear` takes the helper role or the staff channel away |
| `/kb report` | the last 7 days: what ZARU would have answered, and what it had no answer for, with buttons to answer that now |

**A help channel, step by step**

1. An admin picks it with `/kb channel`. ZARU watches and posts nothing.
2. After 7 days staff get one message: "I would have answered 23 questions in #help last week", with **[Show me]**, **[Start answering]** and **[Keep watching]**. `/kb report` shows the same at any time.
3. An admin presses **[Start answering]**, or sets `mode: answer`. ZARU never starts by itself.
4. From then on ZARU answers a question there when a saved answer fits, in the asker's language, with "From: …" under it and **[Solved]** and **[Still need help]**. Links, channels, commands, numbers and times have to stand in the saved answer or in the question; otherwise ZARU quotes the saved answer word for word.
5. Without a fitting answer it says "I don't have a saved answer for that." with **[Talk to staff]**, at most once in 30 minutes for each member. It stays quiet on chat, on messages to someone else, and during raid mode or a lockdown, and it never answers staff.
6. In a forum it answers the opening post, and what its author adds until another person has replied.

Two days before a saved answer ends, staff are asked whether to keep it.

**[Talk to staff]** opens a form with the member's own words in it. Nothing is sent until they send it. It becomes a ticket, or modmail where there are no tickets. For a ticket they can choose "Admins only" when the server has an admin role set in ZARU: moderators can't open it, and logs they can read say only that ticket #N was closed. One open request at a time, 30 minutes apart, three a day.

**Who may do what:** `/kb`, saving answers and the buttons for staff are for admins with **Manage Server**; `/safety` can take `/kb` away from someone. In a help channel ZARU needs **View Channel**, **Send Messages** (in a forum **Send Messages in Threads**), **Embed Links** and **Read Message History**. `/kb` works in ZARU's home server and the servers in `AI_AGENT_GUILDS` whenever ZARU's AI runs. Help channels also need the Community module, and `AI_AGENT` on for members.

## On the dashboard

The page **AI** of a server on the dashboard shows what ZARU did through the AI: each request with its steps, who asked, who approved, whether Undo is still open, the cards that wait, and whose AI actions are paused. It only shows; it changes nothing.

It opens for the server's owner and for ZARU admins with **Manage Server**. The running bot decides what each of them sees: a channel you can't open stays out of it, and so do other people's reminders and notes. What someone wrote to ZARU is shown to them and to the server's owner, except when the request touched private notes. While ZARU is offline, the page shows your own steps in full and of the others only what kind of step it was.

Everyone signs in once more after this update, because the page has to know which Discord account is looking. The website and the bot use the same database, and `DATABASE_URL` on the bot's side should be a direct or session-mode address: with another one the bot looks for the page's questions only every two seconds.

## Switches for a server's admins

Every answer to `/ai` is private.

| Command | Who | What it does |
| --- | --- | --- |
| `/ai status` | everyone | whether the AI works here, for whom, and why not. Staff see more than members |
| `/ai mode` | admins with **Manage Server** | `on`; `answers`: questions only; `staff`: staff only; `off`: no question, order or button of this server reaches Claude any more. With `off` and `answers` no daily backup is made either; the ones that exist go by their age. The AI spam check keeps its own switch (`/antiraid ai`). Admins can't go past what the owner chose last |
| `/ai channels` | the same | channels and categories where the AI neither answers nor reads, for the owner too, and channels where a plain reply to ZARU gets no answer |
| `/ai trust` | the server's owner | up to five **co-owners**: they count as owner for the AI only, still need their own Discord permissions for every step, and can't change this list. And up to five roles that may moderate through the AI where the server requires 2FA; once saved, this list replaces `AI_MFA_TRUSTED_ROLE_IDS`. After a change of owner both lists rest until the new owner saves them |
| `/ai usage` | admins with **Manage Server** | what the AI cost today, in 7 and in 30 days, and for what |

It all counts at once and after a restart, without a change in `.env`. When these settings can't be read, the AI rests; Undo, Cancel and Stop keep working.

| To … | Do this |
| --- | --- |
| give the AI to staff only | `/ai mode set:staff` |
| let someone ask but not act | `/safety`: deny `zaru` for them |
| turn the AI off in the server | `/ai mode set:off` |
| keep it out of a channel | `/ai channels` |
| tell ZARU about the server | "zaru, remember for the members: the tournament is on Sunday", or `/kb add`. An answer is for members or for staff only |

Members who joined under 10 minutes ago, accounts younger than 7 days, and everyone but staff during raid mode or a lockdown get no answers. A lockdown counts as over when its channels are open again, also when they were opened by hand.

To have a link checked without posting it live, members can use `/ask private:True` or write it as `example[.]com`.

## Settings on the host

All are optional lines in `.env` (or the settings file ZARU is started with); without them the defaults below apply. Restart ZARU after a change.

**The switch**

| `AI_AGENT` | Everyone's questions | Staff instructions |
| --- | --- | --- |
| `on` (default) | new AI | new AI |
| `members` | new AI | the planner from before |
| `staff` | the chat from before | new AI |
| `off` | the chat from before | the planner from before |

With `off` there is no `/ask`, and none of the AI's requests, tools or buttons are loaded. Two small helpers (for the log channel and for cleaning up names) are shared with the code from before, and what the AI had stored is still deleted on time (see Privacy). A value ZARU can't read counts as `off`, with one warning in the log.

With `members`, `/ask` answers staff too. Staff work that still waits on a card from before the change can't be approved any more; Undo keeps working, because it only takes changes back. With `staff`, people who aren't staff, staff who are denied `zaru` and staff outside the home server keep what they had before.

> Some coding tools set a variable called `AI_AGENT` in the terminals they open, and it can win over the line in `.env`. ZARU ignores the name of such a tool that it knows and uses the line in `.env`. If the log says that `AI_AGENT` has a value ZARU doesn't know, start ZARU from an ordinary terminal, or set `AI_AGENT=on` in that one first.

**Models**

| Variable | Default | |
| --- | --- | --- |
| `CLAUDE_AGENT_MODEL`, `CLAUDE_AGENT_EFFORT` | `CLAUDE_PLAN_*`, then `CLAUDE_MODEL`, then Claude Opus 5.5 / `medium` | staff work |
| `CLAUDE_ANSWER_MODEL`, `CLAUDE_ANSWER_EFFORT` | `CLAUDE_CHAT_*`, then `CLAUDE_MODEL`, then Claude Opus 5.5 / `medium` | answers |
| `CLAUDE_DEEP_MODEL`, `CLAUDE_DEEP_EFFORT` | as for staff work / `medium` | [Think harder] and `/ask deep:True` |
| `CLAUDE_EFFORT` | each job's own | how hard Claude thinks in every job that has no line of its own: `low`, `medium`, `high`, `xhigh` or `max` |
| `AI_WEB` | `on` | web search and reading web pages |
| `AI_SEARCH_COUNTRY`, `AI_SEARCH_TIMEZONE` | `IN`, `Asia/Kolkata` | where searches are made from |
| `AI_STRICT_TOOLS` | `on` | Claude's strict tool schemas for a few risky steps; ZARU checks every input itself either way |
| `AI_PROGRESS_NOTES` | `off` | short notes on what ZARU is doing (beta, Opus and Sonnet) |
| `AI_CACHE_TTL` | `5m` | `1h` when staff requests are usually far apart |

**Servers**

| Variable | Default | |
| --- | --- | --- |
| `AI_HOME_GUILDS` | the server with the Owner role | ids of the servers that get everything. If there is none, every server counts as home |
| `AI_AGENT_GUILDS` | none | ids of other servers whose staff may work with it too |
| `AI_GUILD_DAILY_USD` | `0.25` | dollars a day for each server that isn't home |

**Money and limits** (days are UTC days)

| Variable | Default | |
| --- | --- | --- |
| `AI_DAILY_BUDGET_USD` | `5` | everything ZARU spends on Claude in a day |
| `AI_STAFF_RESERVE` | `0.2` | the part of it that answers leave for staff |
| `AI_MODERATION_RESERVE` | `0.15` | the part that answers and staff work leave for AI moderation |
| `AI_TURN_USD_AGENT`, `AI_TURN_USD_ANSWER` | `0.30`, `0.04` | the most one request may cost |
| `AI_MEMBER_DAILY_ANSWERS` | `40` | answers for one member a day |
| `AI_MEMBER_DAILY_SEARCH_ANSWERS` | `8` | of those, answers with a web search |
| `AI_GUILD_DAILY_SEARCHES` | `100` | web searches in one server a day |
| `AI_STAFF_DAILY_TURNS` | `150` | requests of one staff member a day |
| `AI_ANSWERS_PER_GUILD`, `AI_ANSWERS_PER_HOST` | `3`, `8` | answers at the same time, in one server and in all |
| `AI_AGENT_TURNS_PER_GUILD` | `2` | staff requests at the same time in one server |
| `AI_CHANNEL_ANSWERS_PER_MIN` | `6` | answers in one channel a minute; more get a ⏳ |
| `AI_DEEP_DAILY_USD` | `0.60` | what [Think harder] may cost a day, all servers together; `0` turns it off |
| `AI_ANSWER_THREADS` | `on` | long answers continue in a thread |
| `AI_BURST_MS` | `1200` | how long ZARU waits for your next message in the AI channel, 0 to 4000; `0` answers each message at once |
| `AI_NEW_MEMBER_MINUTES`, `AI_NEW_ACCOUNT_DAYS` | `10`, `7` | how long new members and new accounts wait |

Two limits are fixed: 60 answers an hour for one member, and 1,500 a day in one server.

**Actions**

| Variable | Default | |
| --- | --- | --- |
| `AI_CONFIRM_TTL_MIN` | `10` | minutes a card waits |
| `AI_UNDO_HOURS` | `24` | hours Undo is offered |
| `AI_BACKUPS` | `on` | the daily backup of each server where the AI does staff work; `off` stops only the daily ones |
| `AI_MFA_TRUSTED_ROLE_IDS` | none | roles that may moderate through the AI in a server that requires 2FA, until `/ai trust` is saved there |
| `AI_POLICY_OWNER_IDS` | none | accounts that count as the server's owner for `/ai`, in the servers of `AI_HOME_GUILDS` only |
| `AI_LINK_ALLOWLIST` | none | domains ZARU may link to without having opened the page, and staff may link to in a DM that ZARU sends for them |
| `AI_LOG_EXPIRED` | `off` | also write expired cards to the log channel |

## Updating and going back

```bash
git pull
pnpm install --frozen-lockfile
pnpm -r --filter "@knox/bot..." run build
```

Then restart ZARU. It adds the new database tables by itself and registers `/ask` on its first start. The last command builds the shared packages first and then the bot; building the bot alone is not enough.

**The bot first, then the website.** When ZARU is back online, deploy the website from the same version: its AI page needs the bot's new tables and answers. An update only adds to the database, so the version before still works with it. An older version has only one kind of ticket: before you start it, close the admins-only tickets and delete their channels.

If the new AI can't start (the tables are missing, a package wasn't rebuilt), ZARU writes one error to the log, starts with "ZARU's AI could not start", says what to do, and keeps working with the planner and chat from before. When only the database doesn't answer yet, for example because the PC has just been switched on, the AI starts by itself as soon as it does.

To go back, put `AI_AGENT=off` in `.env` and restart. Cards and Undo buttons that are still in the channels then say that the AI is off. Nothing else changes, and nothing is lost: set it back to `on` to continue.

## Privacy

**What ZARU's AI reads** when someone asks it something: their message with its images and files, the message it replies to, for an answer the last 10 messages of the channel at most, and what it looks up to answer. It looks up only what the person asking may see themselves. It doesn't read along otherwise; AI moderation is a separate switch (`/antiraid ai`).

**Where that goes:** to Anthropic's API, under the account of the person who hosts ZARU, to write the answer. A web search sends the search words. When ZARU runs on another provider (the chat and planner from before), the text goes to that one instead.

**What ZARU stores**, in its own database:

| What | How long |
| --- | --- |
| each request: who, where, the first 300 characters of the question and 500 of the answer, what it cost | 30 days |
| which messages are ZARU's answers | 7 days |
| approval cards | 30 days |
| changes made for staff, with what is needed to undo them | 90 days |
| backups of a server: roles, channels, permissions, emojis, stickers, AutoMod rules, and which member ids have which role; no messages and no names of members | daily ones 14 days (at most 7), ones somebody asked for 90 days (at most 10), the copy before a restore 7 days (at most 5). The last good one is kept for 30 days after many things were gone at once |
| pictures of emojis and stickers, for bringing them back | 90 days after they were last saved, or as long as a backup needs them |
| which new channel or role stands for a deleted one | 400 days |
| counters for the hourly limits | 2 days |
| pauses after too many heavy changes, once they are lifted | 90 days |
| the language and length a member chose for their answers, and their two switches in `/privacy` | until they go back to automatic |
| what the AI cost: sums per day, server, kind of work and model, without names | 400 days |
| the choices of `/ai` | as long as ZARU is in the server |
| what the dashboard's AI page asked the bot | 5 minutes, and an empty line for a day |
| questions about the server that ZARU answered in a help channel, had no answer for, or passed to staff, also while it only watches: the words, channel and member | 30 days; a message, thread or channel that is deleted while ZARU's AI runs takes it along at once. `/privacy` deletes it at any time |
| notes a member asked it to keep, and answers admins saved about the server | until someone removes them; a saved answer with a last day isn't used after it |

Questions asked with `/ask` and answers only the asker saw are also kept in memory for a day, so that the buttons under them work; a restart clears them. What stands in an attached file isn't stored.

**`/privacy`** is for every member, in a server and in a DM with ZARU, also with the AI off. It shows what ZARU reads and keeps about them, and has two switches: whether ZARU remembers things about them, and whether answers to other people may use their messages (staff requests, AutoMod and the AI spam check still read them). The switches are there when it is used in the server itself; in a DM it asks which server is meant when there are several. **[Delete my data…]** deletes what they tick: notes, questions and answers (with their roles and channel access in server backups), reminders, highlight words, birthday and AFK note. There is no Undo for it. A later backup lists the roles the person has then. What stays is listed with the reason, for example moderation cases. Limits of the day stay used up. A question that used private notes or reminders is kept without its words.

**Removing single things:** members ask "zaru, what do you remember about me?" and have it forget any of their notes, or all of them at once; admins can remove saved answers the same way, or with `/kb remove`. Deleting a question in a help channel while ZARU's AI runs deletes what ZARU stored of it too. When ZARU is removed from a server, everything its AI stored about it is deleted 30 days after the last use.

## For developers

- The code is in `apps/bot/src/lib/agent`: `entry.ts` (the only file the rest of the bot calls), `turn.ts` (one request from start to end), `loop.ts` (the tool-use loop), `step.ts` and `gate.ts` (checks and execution), `tools/` (the tools), `ui/` (cards and buttons), `init.ts` (start-up). The design is in [`ai-brain/design.md`](./ai-brain/design.md).
- The rest of the bot imports only `entry.ts`, `flags.ts` and `runtime.ts` of that folder statically, and two helpers that need nothing else of it, `audit.ts` and `sanitize.ts`. So `AI_AGENT=off` loads no turn, tool or button; only `retention.ts`, with `store-db.ts`, is loaded once a day to delete old records. `init.test.ts` checks this.
- `lib/agent/rollback/` holds tests of how the bot behaves with `AI_AGENT=off`. Change them only when that behaviour is meant to change, and say so above.
- `lib/agent/invariants.test.ts` checks rules that hold for the whole set of tools. A new tool belongs in one of the arrays that `tools/index.ts` joins.
- The tests of the database code need a Postgres: `TEST_DATABASE_URL=postgres://… pnpm --filter @knox/bot test`. Without it they are skipped.
- `pnpm --filter @knox/bot exec tsx scripts/agent-eval.ts --yes` asks the real Claude a set of requests on a made-up server and grades what it did. It costs money. `--tokens --yes` counts the tokens of each tool set, `--set` and `--only` pick cases, and `--check` is free.
- `scripts/eval-conversations.ts` plays 40 long talks with it, 20 with members and 20 with staff, and writes them down to be graded by `evals/conversation-grading.md`. `--dry-run` is free.
- Wave 2 lives in `lib/agent/areas`: one file per area with its tools, buttons, header lines, start-up and clean-up. The words the dashboard uses for a tool are in `packages/config/src/ai-web.ts`; a tool that is missing there stays hidden.
- ZARU's fixed lines (refusals, cards, buttons) are in English; what Claude writes follows the asker's language.
