# ZARU handover: everything done from Dec 14 to Dec 24, 2026

All of this work is on the branch `claude/sleepy-hypatia-isr1bj`. It has not been merged into `main` yet; merging needs the owner's OK.

## In one line

ZARU went from a bot with a basic AI to a Claude-powered bot with about 170 bug fixes and a $5/day AI budget. Its new "AI brain" answers everyone and works for staff. It is built and was practised with the real Claude; next is a first try in the real server.

## By the numbers

- **Commits:** about 160 on the branch, changing about 700 files.
- **Tests:** the bot's suite grew from 331 to more than 3,500.
- **Commands:** 83 slash commands. New are `/ask`, `/ai`, `/kb` and `/privacy`.
- **AI tools:** 94 things ZARU's AI can look up or do. The first version had 79.
- **Practice with the real Claude:** 268 single questions and 53 long talks. The results are in [`ai-brain/README.md`](./ai-brain/README.md).
- **Research:** about 140 other Discord bots, 29 open-source AI Discord projects, 18 YouTube video transcripts and 33 Reddit threads plus posts on X.
- **Design:** the new brain was reviewed by 2 critics (53 fixes applied) and updated with 27 more improvements from the extra research.

## What happened, step by step

**Dec 14: understand, connect Claude, fix.**
1. **Read the whole bot:** every one of its 437 source files. The detailed bug report is kept private because this repo is public.
2. **Connected Claude:** commits `409eb88` and `25f6fb6`.
   - Every AI job goes through one client, `apps/bot/src/lib/claude.ts`.
   - Each job (chat, plan, scan, moderation) has its own model and effort, set by env lines.
   - Spending stops at $5 a day, tracked in `apps/bot/.ai-spend.json`. Moderation gets its own share of the budget and never holds up AutoMod.
   - When the budget is used up, ZARU says so instead of failing silently.
3. **Research report:** `docs/research/2026-12-14-discord-bot-landscape.md` (`5aa33aa`) covers what the best Discord bots do and a ranked list of what would make ZARU the best.
4. **Bug sweep:** about 170 fixes in 10 areas. A reviewer checked every area and the problems it found were fixed.
   | Commit | Area |
   |---|---|
   | `4e3bbd1` | Settings: loads and saves are safe, and concurrent edits no longer undo each other |
   | `e3bc5c8` | Staff assistant |
   | `5186a15` | Message and button routing |
   | `9b2ae4d` | Moderation, anti-nuke and tempbans |
   | `bab0bd4` | Tickets, modmail, applications and confessions |
   | `f210140` | Auto-setup, templates, giveaways and invites |
   | `4aa1284` | Economy exploits and level rewards |
   | `cdaee6d` | Music |
   | `1425fa1` | URL safety and feeds |
   | `74afe61` | Dashboard permissions and deploy setup |
   | `e65984b` | The gaps between areas |
5. **Running on the owner's PC:** a Claude session on the PC switched the bot to this branch. It put the Claude key and the $5 cap in the bot's settings file, built the bot and restarted it: ZARU came back online with 79 commands and no errors.
   - `1bc2f11` made the native voice package optional, because it can't build on that PC.

**Dec 15: cheaper models.** On the owner's request, the PC session switched the models:
- Sonnet 5.5 for planning and scanning;
- Haiku 5.5 for chat and moderation.

**Dec 24: small fixes, then the next big step.**
- `64bad71`: Haiku 5.5 has no fallback model, so the bot no longer asks for one.
- `6c3ca68`: the health check listens only on the PC itself, so Windows Firewall stops asking for permission.
- **Second research round:** what ZARU does today, everything Discord lets a bot control, the exact Claude API rules and the best AI-bot features, plus Agent Reach sweeps of GitHub, YouTube and Reddit/X.
- **The new AI brain was designed:** one Claude tool-use loop.
  - **Anyone can ask anything.** ZARU uses web search, image understanding and server facts, and only shows each person what they are allowed to see.
  - **The owner, admins and mods can have ZARU do almost any server job** in plain words, with 79 tools to start with, but only within their own rank and Discord permissions.
  - **Safety net:** actions that loosen protection, delete things or punish people wait for a one-tap confirm card; making the server stricter runs at once.
  - **Traceability:** there is an Undo button, a full audit log, and anti-nuke counts every action against the person who asked for it.
  - **Rollback:** `AI_AGENT=off` brings back today's behaviour in one line.
- `a9fde7c`: the design, the 8-package build plan, the build workflow and the API notes are in `docs/ai-brain/`.
- **The AI brain was built**, then practised with the real Claude and improved.
- **Its second wave was built on top.** What came with it is in the next part.

## What is in now

| Part | What it brings | Example |
|---|---|---|
| Answers | everyone can ask anything, in any language, and ask again with a button | `/ask question:how do black holes form?` |
| Staff work | staff say what they want in plain words; big steps wait for a tap, and most changes have Undo | `zaru, make a private channel raid-plans for @Raiders` |
| Cards | a waiting card can be changed, and a post ZARU made can be corrected | write `make it 2 hours` |
| Saved answers | admins save an answer once, and ZARU uses it everywhere | `/kb add` |
| Help channels | ZARU watches a channel first, and answers there once an admin says so | `/kb channel channel:#help` |
| Talk to staff | a button that turns a member's words into a ticket or modmail | press **[Talk to staff]** |
| More hands for staff | many people on one card, DMs from the staff, voice, cases, threads, forum posts, events | `zaru, ban everyone who joined in the last 10 minutes` |
| Recovery | deleted channels, roles and emojis come back, a channel can be archived in place of deleting it, and a backup is made every day | `zaru, bring back #memes` |
| Control | who may use the AI, where, and what it costs | `/ai mode set:staff`, `/ai usage` |
| Privacy | every member sees and deletes what ZARU keeps about them | `/privacy` |
| Dashboard | the page **AI** shows what ZARU did, for whom and why. It only shows | open a server, then **AI** |

Everything about these is in [`ai-agent.md`](./ai-agent.md): how to use them, the settings, the limits and the privacy note.

## What is running on the owner's PC now

- **Checkout and version:** `D:\zaru verce\knox-bot\knox-bot` on this branch, at `1bc2f11` as of Dec 15. Everything newer arrives with the next update.
- **Settings file:** `D:\zaru verce\project-envs\knox-bot.env`. It holds the Claude key, `AI_DAILY_BUDGET_USD=5`, Sonnet 5.5 for plan/scan and Haiku 5.5 for chat/moderation.
- **Launcher:** `_tools\zaru-bot\run-zaru.ps1` keeps the bot running.

## How to update

**The PC first, then the website.** The website's new page needs the tables and the answers of the new bot.

**1. The PC**

```
git pull
pnpm install --frozen-lockfile
pnpm -r --filter "@knox/bot..." run build
```

Then restart the bot. It adds the new database tables and the new slash commands by itself. The first start can take a little longer.

**2. A look at the bot**

- The log says "ZARU's AI is ready".
- `/ai status` in the server says that the AI works, and for whom.
- `@ZARU why is the sky blue?` gets an answer.

**3. The website**

- Deploy it from the same version of this branch. It uses the same database and needs no new settings.
- Everyone signs in once more, because the page **AI** has to know which Discord account is looking.
- Open a server on the dashboard, then **AI**.

**4. Set it up once**

- `/ai trust`: add the people who should count like the owner for the AI. Only the server's owner can do this.
- `/ai channels`: pick the channels where the AI stays out.
- `/kb add`: save the answers people ask for most.
- `/kb channel channel:#help`: ZARU watches for a week, shows what it would have said, and starts when an admin presses **[Start answering]**.

**If something is wrong**

- **Turn the AI off in one server:** `/ai mode set:off`. It counts at once.
- **Go back to the planner and chat from before:** put `AI_AGENT=off` in the settings file and restart. Nothing is lost.
- **Go back one version:** check out the commit from before, then install, build and restart as above. The database can stay as it is: the updates only add tables and columns, and take nothing away. What was saved in the meantime is there again after the next update. An older version has only one kind of ticket: before you start it, close the admins-only tickets and delete their channels. A fact about the server that you tell the older version has to be saved again with `/kb add` after the next update.

## What comes next

1. **Update the PC, then the website,** as above.
2. **Try it in the real server:** questions from members, and plain-language jobs from staff. [`ai-brain/README.md`](./ai-brain/README.md) has a list of things to try on a test server, with a second person and a few spare accounts.
3. **Owner to-dos:**
   - Make a new Claude API key in the Anthropic Console and delete the old one, because the old one was pasted in chats.
   - Set a monthly spend limit there.
   - Decide when to merge this branch into `main`.
4. **Wave 3** (design §5):
   - first: right-click menus, `/catchup` to read what you missed, reports by members, and a second person who agrees to very big steps;
   - then: smarter moderation, an incident commander, jobs on a schedule, and the remaining modules in plain words.

To practise with the real Claude again: `pnpm --filter @knox/bot exec tsx scripts/agent-eval.ts --yes`. It costs a few dollars and needs a key in the environment.

## Owner decisions on record (Dec 24)

- **Mods and bans:** mods may ban or unban through ZARU if they have Discord's Ban Members permission, always on a confirm card.
- **Budget:** stays at $5/day. Member answers pause at 65% of it and staff jobs at 85%.
- **Anti-trick rule:** in a staff turn where ZARU read other people's messages, a web page or an image, changes wait for one tap.
- **Other servers:** they get member answers only, capped at $0.25/day.
- **Local search:** web search uses India and Kolkata time.
- **Deletions:** a card that deletes a channel, role or emoji says first what can't come back. Undo makes the thing again with a new id; the messages stay gone.
- **Design questions:** the full list of questions and answers is in §7 of `docs/ai-brain/design.md`, and for the second wave in §13 of `docs/ai-brain/wave2/design-wave2.md`.

**Set like this in the second wave, until the owner wants it different:**

- **Many people on one card:** mods and admins ban or kick up to 10 with their own Discord permission, the server's owner up to 200.
- **DMs from the staff:** the member doesn't see who asked for it; the log channel does.
- **Think harder:** twice a day per member, ten times per server, at most $0.60 a day.
- **Costs:** admins see them with `/ai usage`, never in a channel.
- **Co-owners:** nobody, until the owner adds them with `/ai trust`.
- **Saved answers:** only admins add or change them.
- **Backups:** one a day, for servers where the AI does staff work. They hold the server's setup and which member ids have which role, no messages. `AI_BACKUPS=off` stops them.

## Private notes (encrypted)

`docs/private-notes.tar.gz.enc` holds what shouldn't be readable in a public repo: the detailed bug report, the design change logs, notes on today's weak spots, the bug-sweep scripts and the YouTube transcripts. It is AES-256 encrypted. The passphrase was given to the owner in the chat, not stored here. To open it:

```
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in docs/private-notes.tar.gz.enc -out private-notes.tar.gz
tar -xzf private-notes.tar.gz
```

Don't commit the unpacked folder to this public repo.
