# ZARU's new AI brain: handoff

This folder lets any Claude Code session pick up the work on ZARU's new AI brain where it stopped.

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

- **Branch:** `claude/sleepy-hypatia-isr1bj`. It holds the Claude client (`apps/bot/src/lib/claude.ts`), about 170 bug fixes and the deploy fixes. It is not merged into `main`; that needs the owner's OK.
- **The brain is not built yet. The `core` package is about two thirds done** and saved on the branch: 17 files in `apps/bot/src/lib/agent/`, plus the optional `guessFromNames` parameter in `apps/bot/src/permissions/resolve.ts`. They type-check with zero errors, and nothing in the bot imports them yet, so the bot runs exactly as before.
  - **Written:** `types`, `errors`, `flags`, `sanitize`, `perm-words`, `runtime`, `policy`, `audit`, `registry`, `gate`, `resolve`, `access-diff`, `assets`, `undo-kit`, `batch`, `rest-guard`, `velocity`.
  - **Still to do in `core`:** `step.ts`; the edits to `apps/bot/src/lib/assistant/execute.ts` (`runLegacyAction`) and `apps/bot/src/lib/anti-nuke.ts` (agent-tag attribution); the testing helpers (`testing/fakes.ts`, `testing/memory-store.ts`, `testing/store-contract.ts`); and every `core` test.
  - **Then the other 7 packages.** Run `build-workflow.js` with the fold-in step skipped, because `design.md` already includes it. Tell the `core` builder to finish the existing files rather than start over.
- **The bot runs on the owner's Windows PC (Node 24):**
  - Checkout: `D:\zaru verce\knox-bot\knox-bot`.
  - Settings: `D:\zaru verce\project-envs\knox-bot.env`. It holds `ANTHROPIC_API_KEY`, `AI_DAILY_BUDGET_USD=5`, and the owner's models: `CLAUDE_PLAN_MODEL` / `CLAUDE_SCAN_MODEL` = `claude-sonnet-5-5`, `CLAUDE_CHAT_MODEL` / `CLAUDE_MODERATION_MODEL` = `claude-haiku-5-5`.
  - A launcher, `_tools\zaru-bot\run-zaru.ps1`, restarts the bot when it stops.
  - **Install** with `pnpm install --frozen-lockfile`. `@discordjs/opus` is optional now, so its native build may fail without breaking the install.
  - **Build** with `pnpm -r --filter "@knox/bot..." run build`, because turbo can't find pnpm through corepack on that PC.

## How a new session should continue

1. Read this file and §0, §6 and §7 of `design.md`.
2. Run the build with the Workflow tool (ultracode), passing the packages from `plan.json`:
   `Workflow({ scriptPath: "docs/ai-brain/build-workflow.js", args: { skip_fold_in: true, packages: <the "packages" array from plan.json> } })`
3. When it finishes, check everything: build packages/shared, packages/config and packages/db; run `pnpm --filter @knox/bot lint`, `pnpm --filter @knox/web exec tsc --noEmit -p tsconfig.json`, and the bot, shared, config and web tests. Commit one package at a time and push to `claude/sleepy-hypatia-isr1bj`.
4. Deploy on the PC: `git pull`, `pnpm install --frozen-lockfile`, the build command above, then restart the bot. The new database tables are created automatically when the bot starts. `AI_AGENT=off` in the settings file brings back today's behaviour in one line.

## Rules to keep

- **The repo is public.** Keep vulnerability details, keys and cookies out of commits and commit messages.
- Every Claude call goes through `lib/claude.ts`, so the $5/day cap and the per-job models keep working.
- Never push to `main` without the owner's OK.
