# AGENTS.md

Rules for coding agents working in this repo. They add to the rules that are already here and never loosen them:

- `README.md`: stack, local quick start, Discord setup, the manual end-to-end checklist and deploys.
- `docs/session-history/`: the log each session leaves for the next one, with its own rules (`docs/session-history/README.md`). Start from `docs/session-history/CURRENT.md`.

Words such as orchestrator, checkpoint and definition of done are explained in [docs/agent-playbook.md](docs/agent-playbook.md). The playbook also says which practices need a tool or setting that this repo doesn't have yet.

## Build and test

Found in `package.json`, the app and package `package.json` files, `README.md` and `.github/workflows/checks.yml`. None of these was run when this file was written (2026-12-21), so each is **not verified** until someone runs it and notes the result.

| What | Command |
|---|---|
| Install (pnpm 10, Node 22 or later) | `pnpm install --frozen-lockfile` |
| Local Postgres | `docker compose up -d postgres` |
| Database client and migrations (local database) | `pnpm db:generate`, then `pnpm db:migrate` |
| Bot, dev mode | `pnpm --filter @knox/bot dev` |
| Dashboard, dev mode | `pnpm --filter @knox/web dev` |
| Build everything (Turbo) | `pnpm build` |
| Lint everything | `pnpm lint` |
| Tests (Vitest) | `pnpm test` |
| Register slash commands with Discord | `pnpm --filter @knox/bot register` |

- CI (`.github/workflows/checks.yml`) installs, builds the shared packages, lints the bot, typechecks the dashboard and runs the shared, config and bot tests, on pushes to `main` and on pull requests.
- `register` changes the live Discord application's commands. `pnpm uptime:sync` changes the UptimeRobot account. Both are in the ask-first list.

## Safeguards

- **Secrets.** `DISCORD_TOKEN`, `DISCORD_CLIENT_SECRET`, `DATABASE_URL`, `SESSION_SECRET` and `AUTH_SECRET` go in `.env` (names in `.env.example`). This repo is public: never commit them, and never paste them into `docs/session-history/`.
- **Live servers.** The bot moderates real Discord servers. Test in a private test server with a separate test bot token.
- **Database.** Migrate only the local Docker Postgres. The production database is Render's.
- **Production** is the Render Blueprint in `render.yaml`.
- **Ask the owner first** before you:
  - push to `main` or merge into it
  - deploy, or change Render, UptimeRobot (`pnpm uptime:sync`) or the Discord application (`register`)
  - run anything against the production database
  - change CI, hooks or tool settings
  - force-push or delete a branch.

## Delegating

- **Delegate** independent work that touches different files and can be checked on its own, such as:
  - a bot module in `apps/bot` next to a dashboard page in `apps/web`, when they don't share packages
  - new tests for an existing package
  - research while you build.
- **Brief each helper:** its branch, the files it may touch, the commands to run, and what to report.
- **Review:** have a second agent review the diff of anything that touches moderation, permissions, the database schema or auth.
- **Do it yourself** when the job is:
  - a small fix or a lookup
  - changes to `packages/db` (schema and migrations) or `packages/shared`, which both apps use
  - the final check of a claim you are about to make.

## Checkpoints (before compaction, a handoff, or a long step)

1. Commit the working state on your own branch (never `main`). The message says what works and what doesn't. Push when the session allows it.
2. Write down:
   - what changed
   - the commands you ran and their results
   - decisions and the reasons for them
   - what's left and any open questions.

   Write the session file in `docs/session-history/` and point `CURRENT.md` at it, as that folder's README says.
3. Keep scratch output (logs, local database dumps) out of git. Say where it is if the next session needs it.

## Before saying "done"

- Run the checks that cover what you changed. Report each one as passed, failed (with the output) or not run (with the reason). A check you couldn't run is "not verified", never "passed".
- **Any code:** `pnpm lint`, `pnpm test` and `pnpm build`.
- **Bot behaviour:** the README's manual end-to-end checklist in a test server, or "not verified in Discord".
- **Dashboard UI:** screenshots before and after.
- Read your own diff as a reviewer would. Make sure no secret, `.env` file, private data or scratch output is staged.
- Update any docs the change makes wrong: `README.md`, `docs/session-history/`.
