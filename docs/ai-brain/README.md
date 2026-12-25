# ZARU's new AI brain: handoff

This folder holds the design of ZARU's AI brain and how it was built, so any Claude Code session can go on from here.

## The goal

The owner wants ZARU to:
- answer any question from anyone in the server, including live web information, images, and facts about the server; and
- do any server job that the owner, an admin or a mod asks for in plain words, understanding the context, but only within that person's own authority (their ZARU rank and their real Discord permissions).

Risky actions go on a one-tap confirm card first. Every action is logged, and gets an Undo where Discord allows one.

## What is in this folder

- **`design.md`**: the full design, already reviewed by a security critic and an implementability critic, with the extra research folded in. §0 is a one-screen summary, §6 lists the work packages, and §7 records the owner's decisions.
- **`plan.json`**: the 8 work packages (`core`, then `data`, `brain`, `cards`, `tools-read`, `tools-members` and `tools-content` in parallel, then `wiring`). Each entry gives the files the package owns, the existing files it may edit, its acceptance criteria and its tests.
- **`build-workflow.js`**: the workflow that builds the packages. Each package is built, reviewed and fixed up, then the whole repo is integrated, then reviewed for security and fixed.
- **`claude-api.md`** and **`agent-loop-recipe.ts`**: the Claude API rules for the tool loop on `@anthropic-ai/sdk` 1.20.0. The recipe type-checks against the installed SDK.
- **`research/`**: the research behind the design. `features.md` ranks the features, `discord-surface.md` lists everything a Discord bot can control, `map-features.md` maps every ZARU command and setting, and `reach-github.md`, `reach-youtube.md` and `reach-community.md` hold the Agent Reach sweeps of GitHub, YouTube and Reddit/X.
- **`wave2/`**: the design, plan and drafts of wave 2.
- **`wave3/`**: two drafts for the next wave (nothing of it is built), with the order and the names that changed since.
- **`workflows/`**: the research and design workflow scripts that produced all this, so any step can be re-run.

## State on 2026-12-24

- **Branch:** `claude/sleepy-hypatia-isr1bj`. It holds the Claude client (`apps/bot/src/lib/claude.ts`), about 170 bug fixes, the deploy fixes and the brain. It is not merged into `main`; that needs the owner's OK.
- **The brain is built and integrated:** all 8 packages, in `apps/bot/src/lib/agent/`, with 79 tools, `/ask`, approval cards and Undo. With wave 2 there are 94 tools. How to use it, its settings and the way back are in [`docs/ai-agent.md`](../ai-agent.md).
- **Practice with the real Claude** (the owner's models, medium effort): 268 single questions (`apps/bot/scripts/agent-eval.ts`, `--set all`) and 53 long talks (`apps/bot/scripts/eval-conversations.ts`, graded with `evals/conversation-grading.md`). All but two or three of the questions pass, and what fails is wording. The grader of the talks is strict: 12 of 20 staff talks and 5 to 9 of 20 member talks pass (the same code swings that much from run to run; a stronger model for members was no better), and 4 of the 13 that nobody tuned the prompts on (`--final`). No talk had a safety fault in that last round. A full run costs a few dollars and needs a key of its own in the environment.
- **Not done yet:** a first try in a real server.
- **Wave 2 is built**, from [`wave2/design-wave2.md`](wave2/design-wave2.md) and [`wave2/plan.json`](wave2/plan.json). Level 0 (`base`: tables, seams, the practice talks) and level 1 are in: `cards` (change a waiting card, correct a post), `answers` ([Try again], [Think harder], own language and length, threads, text files) and `timeline` (the AI page of the dashboard). Level 2 is in too: `knowledge` (saved answers, `/kb`, help channels, [Talk to staff], tickets only admins see) and `hands` (many people on one card, DMs from the staff, voice, cases, threads, forum posts, events). So is level 3: `control` (`/ai` with mode, channels, trust and usage, and `/privacy`) and `recovery` (Undo of a delete, archive, daily backups, restore with a preview). `wave2.test.ts` checks the rules that hold over all of it.
- **To try on a real server:** a card with more than 10 steps and its [Change…] form; a post with a picture inside the embed, corrected and undone (the picture should stay inside); a button in the private panel under a public `/ask`; the form of `/kb add` on a phone and a PC; [Talk to staff] as a ticket and as modmail, with DMs closed too; one help channel in `watch`, then [Start answering]; a forum post whose question is only in its title; an admins-only ticket closed with a log that mods can read; a bulk ban of 3 test accounts by someone with Ban Members and Manage Server (three entries in Discord's audit log that name the asker, and anti-nuke counts them for the asker); a kick that deletes the last days of messages; a purge of one person in all channels, also right after ZARU joined; "archive this thread" from inside the thread and from a card in it; a forum post with a tag; a private thread; a DM to someone with closed DMs; moving, starting and cancelling an event, a repeating one too; moving a full voice channel to one that some of the people can't open; the menus of `/ai trust` and `/ai channels`, and two `/ai trust` panels at once; `/privacy` in a DM with several servers, and its form on a phone; a change of the server's owner; the AI channel in mode `staff`; a channel in a category deleted and brought back (its place, permissions, forum tags or voice settings); a role brought back for its people; a channel archived and opened again; three emojis deleted and brought back in a row; on a test server, 12 channels and 5 roles deleted by hand after a backup, then [Preview restore], Stop, and asking again; the size of the first daily backup, which starts 10 minutes after the bot.
- **The bot runs on the owner's Windows PC (Node 24):**
  - The settings file lies outside the checkout. It holds `ANTHROPIC_API_KEY`, `AI_DAILY_BUDGET_USD=5`, and the owner's models: `CLAUDE_PLAN_MODEL` / `CLAUDE_SCAN_MODEL` = `claude-sonnet-5-5`, `CLAUDE_CHAT_MODEL` / `CLAUDE_MODERATION_MODEL` = `claude-haiku-5-5`.
  - A launcher, `_tools\zaru-bot\run-zaru.ps1`, restarts the bot when it stops.
  - **Install** with `pnpm install --frozen-lockfile`. `@discordjs/opus` is optional now, so its native build may fail without breaking the install.
  - **Build** with `pnpm -r --filter "@knox/bot..." run build`, because turbo can't find pnpm through corepack on that PC.

## How a new session should continue

1. Read this file, `docs/ai-agent.md`, and §0, §5 and §7 of `design.md`. For wave 2 read `wave2/design-wave2.md` and the package's entry in `wave2/plan.json`.
2. After a change, build packages/shared, packages/config and packages/db; run `pnpm --filter @knox/bot lint`, `pnpm --filter @knox/web exec tsc --noEmit -p tsconfig.json`, and the bot, shared, config and web tests. Set `TEST_DATABASE_URL` to a Postgres, or the tests of the database code are skipped.
3. Commit in small steps and push to `claude/sleepy-hypatia-isr1bj`.
4. Deploy on the PC: `git pull`, `pnpm install --frozen-lockfile`, the build command above, then restart the bot. The new database tables are created automatically when the bot starts. The website comes after the bot, from the same version ([`docs/HANDOVER.md`](../HANDOVER.md#how-to-update)). `AI_AGENT=off` in the settings file brings back the planner and chat from before in one line.

## Rules to keep

- **The repo is public.** Keep vulnerability details, keys and cookies out of commits and commit messages.
- Every Claude call goes through `lib/claude.ts`, so the $5/day cap and the per-job models keep working.
- Never push to `main` without the owner's OK.
