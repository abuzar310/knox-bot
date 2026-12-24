# ZARU handover: everything done from Dec 14 to Dec 24, 2026

All of this work is on the branch `claude/sleepy-hypatia-isr1bj`. It has not been merged into `main` yet; merging needs the owner's OK.

## In one line

ZARU went from a bot with a basic AI to a Claude-powered bot with about 170 bug fixes and a $5/day AI budget. Its next big upgrade, a new "AI brain" that can answer anything and act for staff, is built; it still needs a first run with the real Claude and in the real server.

## By the numbers

- **Commits:** 18 on the branch, changing 256 files: about 20,000 lines added and 1,700 removed.
- **Tests:** the bot's suite grew from 331 to 636, all passing at the last full run.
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

## What is running on the owner's PC now

- **Checkout and version:** `D:\zaru verce\knox-bot\knox-bot` on this branch, at `1bc2f11` as of Dec 15. The Dec 24 fixes are not deployed yet.
- **Settings file:** `D:\zaru verce\project-envs\knox-bot.env`. It holds the Claude key, `AI_DAILY_BUDGET_USD=5`, Sonnet 5.5 for plan/scan and Haiku 5.5 for chat/moderation.
- **Launcher:** `_tools\zaru-bot\run-zaru.ps1` keeps the bot running.
- **To update:**
  1. `git pull`
  2. `pnpm install --frozen-lockfile`
  3. `pnpm -r --filter "@knox/bot..." run build`
  4. Restart the bot.

## What comes next

1. **Check the AI brain against the real Claude.** It is built (`docs/ai-agent.md` says how to use it): `pnpm --filter @knox/bot exec tsx scripts/agent-eval.ts --yes` asks it the practice questions, for a few dollars.
2. **Deploy it to the PC** and try it: `@ZARU` questions from members, and plain-language jobs from staff.
3. **Owner to-dos:**
   - Make a new Claude API key in the Anthropic Console and delete the old one, because the old one was pasted in chats.
   - Set a monthly spend limit there.
   - Decide when to merge this branch into `main`.
4. **Later waves** (design §5): a dashboard AI page, a knowledge base, right-click AI menus, smarter moderation, an incident commander, and AI access to every remaining module.

## Owner decisions on record (Dec 24)

- **Mods and bans:** mods may ban or unban through ZARU if they have Discord's Ban Members permission, always on a confirm card.
- **Budget:** stays at $5/day. Member answers pause at 65% of it and staff jobs at 85%.
- **Anti-trick rule:** in a staff turn where ZARU read other people's messages, a web page or an image, changes wait for one tap.
- **Other servers:** they get member answers only, capped at $0.25/day.
- **Local search:** web search uses India and Kolkata time.
- **No undo for deletions yet:** the first version can't undo deleted channels, roles or emojis, and the card says so first.
- **Design questions:** the full list of questions and answers is in §7 of `docs/ai-brain/design.md`.

## Private notes (encrypted)

`docs/private-notes.tar.gz.enc` holds what shouldn't be readable in a public repo: the detailed bug report, the design change logs, notes on today's weak spots, the bug-sweep scripts and the YouTube transcripts. It is AES-256 encrypted. The passphrase was given to the owner in the chat, not stored here. To open it:

```
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in docs/private-notes.tar.gz.enc -out private-notes.tar.gz
tar -xzf private-notes.tar.gz
```

Don't commit the unpacked folder to this public repo.
