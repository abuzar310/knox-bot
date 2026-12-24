# 2026-12-14 to 2026-12-24: Claude connection, bug sweep, and the AI brain design

- **Agent:** Claude Code cloud session "Discord bot Claude API integration", run with ultracode multi-agent workflows.
- **Repo:** `github.com/abuzar310/knox-bot`
- **Branch:** `claude/sleepy-hypatia-isr1bj`, not merged into `main`.
- **Overview:** `docs/HANDOVER.md` summarises what was done. This file is the detailed technical log.

## What the owner asked for

1. **Dec 14:** "Make ZARU crazy". Read every line of the bot and research deeply. Connect it to the owner's Claude API key ($200 of credit). The bot runs on the owner's slow PC, so the code is written in the cloud and run there.
2. **Dec 14:** use Claude Opus 5.5 for everything. Research AI Discord bots on GitHub and elsewhere and make ZARU the best at everything.
3. **Dec 24:** ZARU should answer any question from anyone. Owners, admins and mods should be able to have it do any server job in plain words, with it understanding the context. Research everything a Discord bot can do and build all of it. Use Agent Reach for the research too.
4. **Dec 24:** don't make the owner click "Allow" all the time. The usage limit is running low, so save everything on GitHub so the work can continue from there.

## Timeline

### Dec 14

- **Baseline.** Install, the package builds and the bot type check all passed: 65 test files and 331 tests.
- **Deep read.** A workflow read all 437 source files. It found 7 high, about 60 medium and about 80 low bugs. The report is kept private because the repo is public.
- **Claude foundation, `409eb88`:** a new `apps/bot/src/lib/claude.ts` that all Claude calls go through.
  - **Jobs:** `chat`, `plan`, `scan` and `moderation`, each with its own model and effort.
    - Model: `CLAUDE_<JOB>_MODEL`, else `CLAUDE_MODEL`, else `claude-opus-5-5`.
    - Effort: `CLAUDE_<JOB>_EFFORT`, else `CLAUDE_EFFORT`, else the job's default.
    - `max_tokens` leaves room for thinking.
  - **Calls:** sent through `client.beta.messages`. Plan and scan stream, chat and moderation don't, and each job has its own timeouts and retries.
  - **Prompt caching:** system prompts that never change are cached.
  - **Structured outputs:** used where a JSON schema helps. If the API refuses a schema, the bot asks again with the schema written into the prompt, and remembers that schema from then on.
  - **Cost:** priced per model, including server-side fallback iterations.
  - **Spend cap:** `AI_DAILY_BUDGET_USD`, $5 by default, written atomically to `apps/bot/.ai-spend.json` and reset at UTC midnight.
  - **Errors:** typed failures: budget, refusal, rate limit, overload, timeout, billing, auth and so on. Repeated warnings are throttled.
- **`25f6fb6`:** after a review workflow, moderation got its own share of the budget (`AI_MODERATION_SHARE`, 0.5) and runs after the invite and mention checks, so it never delays AutoMod. When the budget runs out, ZARU says so in chat and when planning.
- **Research, `5aa33aa`:** `docs/research/2026-12-14-discord-bot-landscape.md` studies about 140 bots and ends with a ranked list of 36 things to build.
- **Bug sweep:** 10 fixer agents, each owning a separate set of files. Every fix was reviewed and then fixed up.
  - **Results:** 168 fixes; reviewers caught 46 problems in those fixes.
  - **Commits, one per area:** `4e3bbd1` settings, `e3bc5c8` assistant, `5186a15` routing, `9b2ae4d` moderation, `bab0bd4` support, `f210140` community, `4aa1284` economy, `cdaee6d` music, `1425fa1` URL safety, `74afe61` dashboard and infra.
  - **`e65984b`:** the integration gaps between those areas.
  - **Tests:** 107 files and 632 tests passing.
- **Running on the PC.** A Claude session was started on the owner's PC through Remote Control (folder "zaru verce"). It:
  - found the checkout at `D:\zaru verce\knox-bot\knox-bot` and the settings file at `D:\zaru verce\project-envs\knox-bot.env`;
  - switched the checkout to the branch;
  - added `ANTHROPIC_API_KEY` and `AI_DAILY_BUDGET_USD=5`;
  - built and restarted the bot through the owner's launcher, `_tools\zaru-bot\run-zaru.ps1`.

  ZARU came online with 79 slash commands synced and no errors.
  - `@discordjs/opus` has no prebuilt binary for Node 24 and needs Visual Studio, so `1bc2f11` made it an optional dependency. Voice falls back to opusscript.
  - turbo can't find pnpm through corepack on that PC, so the build there is `pnpm -r --filter "@knox/bot..." run build`.
- **First real Claude call:** a plan job cost $0.084. The planner's JSON schema was refused ("Schema is too complex"), and the fallback answered correctly.

### Dec 15, in the PC session

- The owner asked which model is used. They briefly switched to Opus 4.6, then asked for "best and cheap". The settings file now has `CLAUDE_PLAN_MODEL` / `CLAUDE_SCAN_MODEL` = `claude-sonnet-5-5` and `CLAUDE_CHAT_MODEL` / `CLAUDE_MODERATION_MODEL` = `claude-haiku-5-5`.

### Dec 24

- **`64bad71`:** Claude Haiku 5.5 has no server-side fallback, so the fallback option is now sent only to models that have one. A model's refusal of the option is also remembered per model rather than for every model.
- **`6c3ca68`:** the health check listens on `127.0.0.1` by default, so Windows Firewall stops asking. It uses `0.0.0.0` when `PORT` or `RENDER` is set (Render and Docker), and `BOT_HEALTH_HOST` overrides it either way.
- **Permission prompts:** the owner was told to pick **Auto** in the mode menu next to the message box. Bypass isn't offered in cloud sessions, and the cloud network was already unrestricted.
- **Research and design workflow:** 9 agents.
  - **Five research reports:**
    - map of today's AI (82 action types and 23 gaps);
    - map of every feature (296 subcommands, 145 settings keys);
    - Discord surface (239 capabilities);
    - Claude API rules (the strict-schema limits explain "Schema is too complex");
    - prioritised features.
  - **Design:** an architect wrote it. A security critic and an implementability critic then raised 53 findings, and the final pass applied them.
- **Agent Reach:** the open-source research CLI, installed from its official GitHub release rather than the unrelated PyPI package of the same name.
  - **What worked from the cloud:** GitHub and YouTube. Its Reddit, X and web search were blocked or rate-limited there.
  - **Sweeps:** 29 GitHub projects with a 114-row merged tool catalog, YouTube, and 33 Reddit threads plus X posts.
  - **YouTube deep read:** the owner supplied a spare account's YouTube cookies. With them, 15 more transcripts were read, 18 in all. The cookie file was deleted from the cloud machine right after.
  - **Output:** the findings went into an addendum, and a fold-in pass added 27 improvements to the design and moved 15 to later waves.
- **`a9fde7c`:** the design, the plan, the build workflow and the API notes, in `docs/ai-brain/`. Today's weak spots and the change logs stay private.
- **`b409ac9`:** `docs/HANDOVER.md`.
- **Build started, then stopped for the handover.** The fold-in was done and the `core` package was about two thirds written: 17 files in `apps/bot/src/lib/agent/`. They type-check and nothing imports them yet. What is left is listed in `docs/ai-brain/README.md`.

## The AI brain design, short version

- **One tool-use loop** on the Messages API, `client.beta.messages.stream`, always called through `lib/claude.ts`.
  - **agent mode** is for staff. It is a new `agent` job and uses the plan model unless `CLAUDE_AGENT_MODEL` is set.
  - **answer mode** is for everyone else. It is a new `answer` job and uses the chat model unless `CLAUDE_ANSWER_MODEL` is set.
- **Authority is enforced in code** by one gate for every tool:
  - the asker's ZARU rank;
  - their real Discord permissions in that channel;
  - role hierarchy against each target;
  - protected roles;
  - the server owner can never be a target.

  Any text not written by the asker reaches the model only as untrusted data.
- **Risk is set by consequence.**
  - Making a protection stricter runs at once.
  - A grant, a lowered protection, a deletion, a punishment or a multi-target step waits for a one-tap card that only the asker can approve.
  - If a turn read other people's text, a web page or an image, its changes also wait for the card.
- **Records:** confirms, the action ledger, turns and memories are stored in Postgres. One migration adds the `ai_*` tables.
- **Every action** gets an audit-log reason naming the requester, a mod-log line and, where Discord allows, a 24-hour Undo.
- **Anti-nuke** counts actions ZARU executes against the person who asked for them.
- **About 98 tools in wave 1**, plus web search and fetch. About 60 of the old executors are reused through a bridge.
- **Rollback:** `AI_AGENT=off` restores today's planner and chat. The value `members` or `staff` turns the brain on for one group only.

## Workflows run in this session

| Workflow | Agents | Output | Script |
|---|---|---|---|
| Deep read of the codebase | many | private bug report | (private) |
| Bot landscape research | many | `docs/research/2026-12-14-discord-bot-landscape.md` | `docs/ai-brain/workflows/discord-bot-inspiration.js` |
| Review of the Claude foundation | several | fixes in `25f6fb6` | (not kept) |
| Bug sweep, 10 areas | 30 | 10 area commits | (private: it lists the bugs) |
| Research and design | 9 | `docs/ai-brain/design.md`, `plan.json`, `research/*` | `docs/ai-brain/workflows/zaru-brain-research-design.js` |
| Agent Reach research | 4 | `research/reach-*.md` | `docs/ai-brain/workflows/zaru-agent-reach-research.js` |
| YouTube deep read | 1 | `research/reach-youtube.md` §8 | `docs/ai-brain/workflows/zaru-youtube-deep-read.js` |
| Build of the brain | stopped in `core` | `apps/bot/src/lib/agent/*` | `docs/ai-brain/build-workflow.js` |

## Secrets and accounts

- **The Claude API key** was pasted in this chat and then copied into the PC's settings file. It is not in git. Make a new key in the Anthropic Console, put it in `knox-bot.env`, and delete the old one.
- **The YouTube cookies** belong to the owner's spare Google account. They were used only for research and then deleted. Signing that browser session out of Google makes them useless everywhere.
- **The repo is public.** The detailed bug report, today's weak spots and the design change logs are not committed here.

## Open items

- Finish `core` and build the remaining 7 packages; see `docs/ai-brain/README.md`.
- Deploy to the PC. The Dec 24 fixes `64bad71` and `6c3ca68` are not there yet.
- Owner: rotate the Claude key and set a spend limit in the Anthropic Console. Decide when to merge into `main`.
- Wave 2 and later: see §5 of `docs/ai-brain/design.md`.
