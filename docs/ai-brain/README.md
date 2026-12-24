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
- **`workflows/`**: the research and design workflow scripts that produced all this, so any step can be re-run.

## State on 2026-12-24

- **Branch:** `claude/sleepy-hypatia-isr1bj`. It holds the Claude client (`apps/bot/src/lib/claude.ts`), about 170 bug fixes, the deploy fixes and the brain. It is not merged into `main`; that needs the owner's OK.
- **The brain is built and integrated:** all 8 packages, in `apps/bot/src/lib/agent/`, with 79 tools, `/ask`, approval cards and Undo. How to use it, its settings and the way back are in [`docs/ai-agent.md`](../ai-agent.md).
- **Not done yet:** a run of the practice questions against the real Claude (`pnpm --filter @knox/bot exec tsx scripts/agent-eval.ts --yes`; it costs a few dollars), and a first try in a real server.
- **The bot runs on the owner's Windows PC (Node 24):**
  - Checkout: `D:\zaru verce\knox-bot\knox-bot`.
  - Settings: `D:\zaru verce\project-envs\knox-bot.env`. It holds `ANTHROPIC_API_KEY`, `AI_DAILY_BUDGET_USD=5`, and the owner's models: `CLAUDE_PLAN_MODEL` / `CLAUDE_SCAN_MODEL` = `claude-sonnet-5-5`, `CLAUDE_CHAT_MODEL` / `CLAUDE_MODERATION_MODEL` = `claude-haiku-5-5`.
  - A launcher, `_tools\zaru-bot\run-zaru.ps1`, restarts the bot when it stops.
  - **Install** with `pnpm install --frozen-lockfile`. `@discordjs/opus` is optional now, so its native build may fail without breaking the install.
  - **Build** with `pnpm -r --filter "@knox/bot..." run build`, because turbo can't find pnpm through corepack on that PC.

## How a new session should continue

1. Read this file, `docs/ai-agent.md`, and §0, §5 and §7 of `design.md`. Wave 2 is listed in §2.10 and §5.
2. After a change, build packages/shared, packages/config and packages/db; run `pnpm --filter @knox/bot lint`, `pnpm --filter @knox/web exec tsc --noEmit -p tsconfig.json`, and the bot, shared, config and web tests. Set `TEST_DATABASE_URL` to a Postgres, or the tests of the database code are skipped.
3. Commit in small steps and push to `claude/sleepy-hypatia-isr1bj`.
4. Deploy on the PC: `git pull`, `pnpm install --frozen-lockfile`, the build command above, then restart the bot. The new database tables are created automatically when the bot starts. `AI_AGENT=off` in the settings file brings back the planner and chat from before in one line.

## Rules to keep

- **The repo is public.** Keep vulnerability details, keys and cookies out of commits and commit messages.
- Every Claude call goes through `lib/claude.ts`, so the $5/day cap and the per-job models keep working.
- Never push to `main` without the owner's OK.
