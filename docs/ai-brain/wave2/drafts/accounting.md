# Wave 2 draft: accounting

What ZARU's AI costs, per server and per job. Counts that survive a restart, and a limit per server. A server's own Claude key and the Batch API are specified in the appendices, and not built.

Revised after a critic review. Read against the repo at `973b79d` (wave 1 joined) and the drafts in this folder. No bot code was built or tested. Paths are relative to `apps/bot/src/` unless they start with `apps/` or `packages/`.

---

## 0. One screen

| Asked for | What we do | Cost |
|---|---|---|
| `ai_usage` | one counter row per day, server, job and model; `/ai usage`, and numbers for the dashboard's Usage page | $0 |
| Per-server budgets | the host sets the most each server may cost; a server owner can set it lower; covers **every** AI job of that server | $0 |
| Bring your own key | **not built.** It would break two standing rules (every call inside $5 a day, and $0.25 for other servers), so it needs a yes to questions 1 and 2. Ready spec in appendix B | - |
| Batch API for reports | **not built.** No planned report needs it; it would save about $1.50 a year. Ready spec in appendix A | - |

**Totals:** 0 new AI tools, 0 new Claude prompts, 0 new scheduled Claude calls, 0 new top-level commands (2 subcommands on governance's `/ai`), 1 table, 1 key in governance's settings, 1 new env line.

**Rules kept**
- Every Claude call goes through `lib/claude.ts` and stays inside `AI_DAILY_BUDGET_USD=5`. The 65 % and 85 % stops and moderation's share stay as they are.
- With nothing set, the home server notices no change: no limit of its own (Q3 and Q13 stand).
- `AI_AGENT=off` brings back the old behaviour: no server limits at all. Only the counting goes on.
- No AI tool can change a limit (RA4). It changes only by `/ai`, the dashboard and the env.
- If the database is slow or down, answers go on and the $5 cap still holds.
- **ZARU never posts a dollar amount in a log channel**, because each server chooses for itself who reads there.

**Words used here.** *Host*: the person whose PC and Claude key run ZARU. *Server owner*: the account with the Discord crown.

**Build order:** (1) counting, (2) limits, (3) `/ai usage`, `/ai budget` and the numbers for the dashboard. Each step is useful alone.

---

## 1. Counting: `ai_usage`

### 1.1 What is stored

One row per **UTC day + server + job + model + payer**, with running totals: calls, tokens (fresh, cache read, cache write, output), web searches, dollars. No member, no channel, no text. So `/privacy` has nothing to delete here, and deleting someone's `ai_turns` does not change the server's totals.

`payer` is always `host`. The column is there so that own keys (appendix B) would need no change to this table.

Per-person numbers stay where they are: `ai_turns`, 30 days.

### 1.2 How it is written

`lib/claude.ts` must not import the database. It gets one small hook object, set once at start:

```ts
/** set by lib/ai-money.ts; null = wave 1's behaviour */
export type ClaudeMoney = {
  /** this server's own daily limit; null = it has none */
  limitFor(guildId: string): GuildLimit | null;
  /** what this server has cost today */
  spentToday(guildId: string): { usd: number; byJob: Partial<Record<ClaudeJob, number>> };
  record(use: ClaudeUse): void;
};
export function setClaudeMoney(money: ClaudeMoney | null): void;

/** spamCheck: the server's AI spam check is on, so a part is kept back for it (§2.2) */
export type GuildLimit = { usd: number; spamCheck: boolean };
export type ClaudeUse = { guildId: string | null; job: ClaudeJob; model: string; input: number; cacheRead: number; cacheWrite: number; output: number; webSearches: number; costUsd: number };
```

- **One place counts.** A small helper `countCost` in `claude.ts` calls `ledger.add` and `money.record` together, in all three places: after `askClaude`, after `claudeToolRequest`, and for what a broken-off call cost (`lost`, its web searches included). A test checks that `ledger.add(` appears once in the file, so every later job counts both halves.
- `record` adds to a map in memory and returns. It never throws and never waits.
- A call that fell back to another model is one row under the model that answered, with the real total cost. Dollars and searches include what broke off; the token columns are for information.
- The day comes from `ledger.current().day`, so file and table always agree. Like the ledger, the map keeps the last few days, so a PC clock that jumps and comes back finds its day again.
- **Flush:** a step `AI usage` in the 30-second tick of `jobs.ts`: one `insert … on conflict do update set x = ai_usage.x + excluded.x`.
- A failed flush puts the numbers back and tries at the next tick, one log line per 10 minutes. If the connection dropped after the database had already saved, those numbers count twice. That is rare and errs on the safe side.

**Every call names its server.** `guildId: string | null` is **required** in `ClaudeRequest`, `AskOptions`, `askText` and `ClaudeToolRequest`. `null` means "on purpose no server". So the type check finds every caller, wave 2's included.

- `analyzeServer` in `server-brain.ts` gets `guildId: snapshot.guildId`.
- `askJson`'s `options` loses its default `{}`, and `PLANNER_ASK` in `run.ts` becomes `Omit<AskOptions, "guildId">`.
- The `rollback/*.baseline.test.ts` files must pass **unchanged**. So at run time a missing id counts as `null`, and missing `options` as none.

### 1.3 Where the numbers live, and restarts

`lib/ai-money.ts` keeps three things in memory. No budget check ever waits for the database.

| In memory | Filled | Changed |
|---|---|---|
| today's totals per server | at start, from `ai_usage` | by every call |
| what is not saved yet | - | by every call and flush |
| **the owner's limit per server** (`dailyUsd` with the settings' version) | at start: every `ai_policies` row that has one | when `/ai budget` saves; when governance loads that server's settings; on `knox_guild_config` (governance's `onInvalidate`), which reads that one row again; every 5 minutes all of them again, in case a message was missed |

**The owner's limit never goes missing by getting old.** Governance keeps its copy for 60 seconds, and only turns load it, so its cache is not used here. The last known value stays until a newer one was read. A lower version never replaces a higher one. The query reads only `policy->>'dailyUsd'`, so it works even when the rest of the settings can't be read. If the first read failed, the host's limit counts and the tick tries again. No `ai_policies` table yet (governance not built) = nobody has set one.

**Start-up,** in `index.ts`, exactly here: after `instanceLock = await acquireInstanceLock(pool)` and before `client.login`. A second copy waits in that lock while the old one still runs and spends, so nothing in `ai-money` touches the table or the ledger earlier. (`ledger.current()` reads the file once and then keeps it: read too early, it would carry on from an old total.)

1. `await import("./lib/ai-money.js")` in a try, then `startAiMoney(client)`, at most 3 seconds.
2. Read today's rows of `ai_usage` and the owners' limits.
3. For the $5 day, take the **higher** of the file and the table, per job and in total. `SpendLedger.raise(day)` never lowers anything, and saves the file.

So a fresh container or another PC goes on from the day's real total, with or without `.ai-spend.json`. To allow more on one day, raise `AI_DAILY_BUDGET_USD`. The README says so.

**When the read fails** (no database, a migration still running): the file counts, and servers count from what ZARU has seen since. The tick tries again. **No flush happens before the first good read.** That read comes first, then what is still in memory is added, so nothing counts twice.

**Shutdown:** the flush runs after `stopRunningTurns()` (stopped answers still report their cost), at the same time as `client.destroy()`, and **before** `instanceLock.release()`, so a waiting copy reads the full numbers. It gets 2 seconds, and does nothing when `ai-money` never started. The hard stop after 8 seconds then only ever cuts off closing the pool.

**When `ai-money` can't be loaded at all** (an old `@knox/db` build): one log line, `setClaudeMoney` was never called, and `caps.ts` keeps wave 1's own check of `AI_GUILD_DAILY_USD` against `ai_turns`. So a broken start never means "no limit". Never import the file statically.

### 1.4 Small changes around `claude.ts`

| What | Why |
|---|---|
| Own price rows for `claude-opus-5-6` ($4 in, $20 out, cache write $5, read $0.20, one-hour write $8) and `claude-sonnet-5-6` ($2, $10, $2.50, $0.10, $4) | each model is counted with its own price |
| `askClaude` uses `requestFailure()` too | Anthropic's spend-limit errors read as `billing` in every job |
| `ai-moderation.ts` rests 10 minutes after a `billing` or `auth` error, with the same single warning it has for "too busy" | such an error doesn't go away by itself, so the check waits and then tries again |

---

## 2. Limits per server

### 2.1 Who decides what

| Limit | Who | Where |
|---|---|---|
| whole bot, per day | host | `AI_DAILY_BUDGET_USD` (exists, $5) |
| any server that is not home | host | `AI_GUILD_DAILY_USD` (exists, $0.25) |
| one named server | host | new `AI_GUILD_BUDGETS=<server id>:<dollars>,…`; works for a home server too |
| this server, lower than the host allows | server owner | `/ai budget`, or the dashboard |

The limit that counts is the lowest of the host's and the server owner's. A server can never raise what the host pays.

**"Server owner" here means governance's own check for owner-only settings** (`governance/access.ts`): the crown, or an account in `AI_POLICY_OWNER_IDS` on a home server. So a host without the crown can set this too, like every other owner setting. The website knows only the crown, for governance's settings as well; without it, use `/ai budget`.

Admins see the limit but can't change it. To stop spending in a hurry they have `/ai mode set:off` (governance).

The number is one key in governance's `aiPolicySchema`: `dailyUsd: z.number().min(0.05).max(100).nullable().default(null)`. It gets governance's saving, version check and `audit_logs` row for free. Two rules, because that schema refuses keys it doesn't know and website and PC are updated separately:

1. **The key is in the schema from governance's first release**, even if limits are built later.
2. **`saveAiPolicy` leaves out every key that equals its default.** So an older ZARU meets the key only in a server where a limit was really set. (A default, once released, must then never change.)

### 2.2 What counts, and what happens

All jobs count: staff requests, answers, the old chat and planner, setup scans, help desk, catch-up, translate, and the AI spam check when it runs on Claude.

| The server has used | What stops | What people see |
|---|---|---|
| 50 % on the spam check alone | the AI spam check | one line in the log channel per day: "The AI spam check used its half of today's limit and rests until \<time\>. The normal filters go on." |
| 80 % | answers (also the old chat) and web search | "I've answered as much as I can in this server today. I'm back \<time\>." (exists, once an hour per person) |
| 80 % | - | one line in the log channel per day: "ZARU's AI has used 80 % of this server's limit for today. Member answers rest until \<time\>. Admins: `/ai usage`." |
| 85 %, **when the AI spam check is on** | new staff requests, the old planner, setup scans | staff always hear it: "This server's AI limit for today is used up. I'm back \<time\>. Commands still work." |
| 100 % | everything | the same line |

- **85 % mirrors the whole bot:** `AI_MODERATION_RESERVE` keeps the last 15 % for the spam check, so questions alone can't switch it off. With the spam check off, or running on another provider, staff go on to 100 %. `/setup` switches it on when ZARU has an AI key, so 85 % is the usual case. If the reserve is ever set above 20 %, answers stop together with staff.
- Staff then have little left after members used their 80 %: enough to start one more request. A server listed in `AI_AGENT_GUILDS` should get more than $0.25 (`AI_GUILD_BUDGETS`).
- A setup scan over the limit gives the report built by rules, as in wave 1 when the AI doesn't answer.
- Undo, Approve on a waiting card, `/ai` and every normal command cost nothing and never stop.
- **One server over its limit never changes anything for another.**
- Both log lines count only money **already spent**, never calls that are still running. They are claimed through `daily_runs` (jobs `ai_budget_note`, `ai_spam_note`), so a restart doesn't post them twice.

**Turns that start together.** The server's limit is asked twice: when a turn begins, and again in the turn's **first** request, in the same step that reserves its estimate. So a second turn sees the first one's reservation. Later steps are never cut off by it: a half-done staff job goes on, and each running turn is held by its own limit ($0.30 staff, $0.04 answer). The whole bot's $5 is asked before every request.

**Running is not spent.** One staff request on Sonnet reserves about $0.12, half of a $0.25 limit, and gives most of it back a minute later. When only running calls hold a server back, people read "I'm busy with other questions right now. Ask me again in a moment.", never "I'm back tomorrow". Wave 1 already does this for the $5.

### 2.3 In code

`blockedFor`, `claudePausedUntil` and `claudeOnlyBusy` get an optional second parameter `guildId`. Without it they answer by the whole-bot rule alone. With it: the whole-bot rule first, then the server's:

```ts
/** which part of a server's own limit a job may use; a new job doesn't compile without a line here */
const GUILD_KIND: Record<ClaudeJob, "answers" | "staff" | "spam"> = { chat: "answers", answer: "answers", plan: "staff", scan: "staff", agent: "staff", moderation: "spam" };
// staff   = limit.spamCheck ? 1 - AI_MODERATION_RESERVE : 1
// answers = min(0.8, staff)
// spam    = 1, and never more than AI_MODERATION_SHARE (half) for itself
```

- Like the whole-bot rule, only `agent` and `answer` count running calls. The spam check never waits for a running staff turn.
- **Two separate sums.** Each running call keeps its server id. The $5 rule sums **all** running calls; the server rule sums only that server's.
- A server stop is the new `"guild"`. In `refuseWhenBlocked` its warning key is `<day>:guild:<server id>:<job>`; the keys go into a Set that is cleared when the day changes, so two servers over their limit can't take turns filling the log. It names the server id and gets its own text in `PAUSE_LOG` and in the `ClaudeError`.
- `askClaude` asks with its `guildId`. `claudeToolRequest` asks with it only when `req.ladder` is true (a turn's first request), and with the whole-bot rule alone after that. Check and `reserveSpend` stay in one synchronous stretch.

**`caps.ts`:** the first check stays the whole-bot one. Where wave 1 compares `dailyUsd`, it now asks `blockedFor(mode, guild.id)`: held back only by running calls → the existing reason `busy`; a server stop → `guild_usd`; both with the time from `claudePausedUntil(mode, guild.id)`. The order of checks and `AgentStore` don't change. `capLine` gets an optional `mode` for the staff wording; `turn.ts` passes it. Web search stops at 80 % spent, from a new `guildBudgetUsed(guildId)` in `claude.ts`. Without the hook, wave 1's comparison runs.

**`loop.ts`:** `requestFailed` passes the server id to `claudeOnlyBusy` and `claudePausedUntil`, and says the `guild_usd` line when it was the server's limit.

**Old chat and planner:** `assistant/chat.ts` (`claudePauseNotice` and the check before `askText`) and `assistant/run.ts` (before the planner's `askJson`) pass the server id too. They run with `AI_AGENT=staff` or `members`. Their line then says "this server's AI limit for today is used up" with the real time.

**`limitFor`** in `ai-money.ts`: `AI_AGENT=off` → null. Otherwise the lowest of `guildAiPolicy(guild).dailyUsd` (which now reads `AI_GUILD_BUDGETS`) and the owner's number. `spamCheck` = `aiProvider()` is Claude **and** the server's `aiModeration` is on, from `client.guildConfig.peek`; not loaded → the last known value, else true.

---

## 3. What people see and type

### 3.1 `/ai` gets two subcommands

Governance owns `/ai`. These are added to it, so no new slash command is used. All answers are private. The code loads with `await import()`, so a missing table breaks only these two.

| Subcommand | Options | Rank floor | Discord permission | Bot needs | Effect | Risk | Undo |
|---|---|---|---|---|---|---|---|
| `/ai usage` | none | admin | Manage Server | - | reads | none | - |
| `/ai budget` | `amount` (0.05-100), `clear` (true) | admin to look, **server owner** (§2.1) to change | Manage Server | - | one number in `ai_policies` | low | set it back; the old value is in `audit_logs` and in the reply |

"Admin" means what governance means: `agentRankOf` ≥ admin **and** Manage Server on the live member. Mods can't use them: they get "AI is available" or "resting until …" from `/ai status` and `/staff doctor`.

As a prefix command (`?ai usage`) they answer: "Use the slash command `/ai usage`: only a slash command can answer privately."

**`/ai usage`**

> **AI use in this server** (a day starts at 00:00 UTC)
> **Today:** $0.41 · 63 calls · 4 web searches
> **7 days:** $2.90 · **30 days:** $9.80
> **Where it went (30 days):** staff requests 62 % · answers 21 % · spam check 12 % · setup scan 5 %
> **Limit:** none of its own. The whole bot rests at its daily limit.
> These are ZARU's own counts. The real bill is in the Claude Console.

- On a home server, two more lines: "**Whole bot today:** $1.12 of $5.00" and "**Other servers today:** $0.12 (3 servers)". Never their names.
- On another server: "**Limit:** $0.25 a day, set by the person who runs ZARU" or "$0.10 a day, set by the server owner".
- Nothing yet: "No AI use counted here yet."
- Database error: "I can't read the counts right now. Try again in a minute."

**What the host spends in total is shown only on a confirmed home server.** One helper decides it everywhere: `showsHostSpend(guild)` in `flags.ts` = the server is in `AI_HOME_GUILDS`, or, when that is empty, it holds the Owner role (`isHomeGuild`). It asks for a confirmed home server on its own and does not read `guildAiPolicy(guild).home`. If the Owner role was recreated, set `AI_HOME_GUILDS` to see the total again.

**`/ai budget amount:0.10`** → "ZARU's AI may now cost at most $0.10 a day here (it was $0.25). Today it has used $0.04."

| Problem | Reply |
|---|---|
| may not change it | "Only the server owner can change this. The limit here is $0.25 a day." |
| more than the host allows | "The person who runs ZARU allows at most $0.25 a day here. I didn't change anything." |
| already over the new limit | saved, plus "Today's use is already above that, so the AI rests until \<time\>." |
| `amount` and `clear` together | "Pick one: an amount, or clear." |
| someone else saved meanwhile | governance's version line; nothing saved |
| `AI_AGENT=off` | "The person who runs ZARU has the new AI switched off, so this setting does nothing right now." Nothing saved |

**No amounts in channels.** Governance writes a mod-log line for every change of its settings; for this key it says only "@Owner changed the AI's daily limit". Amounts are in the private `/ai` replies, on the dashboard and in `audit_logs`.

### 3.2 Asking in words

"ZARU, how much did the AI cost this week?" is answered by the existing `get_settings` tool (admin, read). Its section `ai` changes in two ways:

- **New fields:** `thisServerUsage {today, days7, days30, byJob}`, `limitUsd`, `limitSetBy` (host, owner or none). About 80 more tokens in that one reply; the tool list does not grow.
- **Host numbers only at home:** `spendToday` (with `budgetUsd` and the split by job) and the sentence "… for the whole bot" are returned only when `showsHostSpend` is true. Elsewhere the sentence reads "AI cost here today (UTC): $0.06 of $0.25."

An answer in words goes where it was asked, by wave 1's rules. `/ai usage` is the private way.

"Set the AI budget to $1" → ZARU has no tool for that and says so: "I can't change my own limits. The server owner can use `/ai budget`." One sentence in the tool's description covers it: "ZARU can't change its AI limits; the server owner uses /ai budget."

### 3.3 Dashboard

The dashboard draft builds the page (`ai/usage/page.tsx`, with the Limit form in it). This draft gives it `usageSummary`, the limit rules of §2.1 and the words of §3.1. No second copy of either.

- The server's own numbers come from the table, so they show with ZARU offline. "Today" can be 30 seconds behind.
- The whole-bot line and the limit the host set come from the bot, through that draft's `look` request. ZARU offline → they are not shown.
- The Limit form uses the same check as governance's owner-only forms.

---

## 4. Table

One migration with the other wave-2 drafts (`0033` or the next free number). At the end of `packages/db/src/schema.ts`. `integer`, `doublePrecision`, `bigint` and `uniqueIndex` are already imported there.

```ts
/** what the AI cost: running totals per UTC day, server, job, model and payer. Never who asked, never any text */
export const aiUsage = pgTable("ai_usage", {
  id: serial("id").primaryKey(),
  /** UTC, YYYY-MM-DD, the bot's clock (like the spend file) */
  day: text("day").notNull(),
  /** "" = a call that belongs to no server. No foreign key: one unknown server must not make a whole flush fail */
  guildId: text("guild_id").notNull(),
  job: text("job").notNull(),
  model: text("model").notNull(),
  /** always "host" for now */
  payer: text("payer").default("host").notNull(),
  calls: integer("calls").default(0).notNull(),
  inputTokens: bigint("input_tokens", { mode: "number" }).default(0).notNull(),
  cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).default(0).notNull(),
  cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).default(0).notNull(),
  outputTokens: bigint("output_tokens", { mode: "number" }).default(0).notNull(),
  webSearches: integer("web_searches").default(0).notNull(),
  costUsd: doublePrecision("cost_usd").default(0).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex("ai_usage_key").on(t.day, t.guildId, t.job, t.model, t.payer),
  index("ai_usage_guild").on(t.guildId, t.day),
]);
```

- **Size:** about 6 rows per server and day; 10 servers for 400 days is about 24,000 small rows.
- **Keep:** 400 days, so a month can be compared with the same month last year. In `agentTables`, so it goes 30 days after ZARU left.
- **Privacy catalogue** (memory-privacy draft): no entry needed, no person in it.
- **Backups** (recovery draft): leave it out.

---

## 5. Files

**New**

| File | What | Step |
|---|---|---|
| `packages/db/src/ai-money.ts` | `addUsage`, `usageToday`, `ownerLimits`, `ownerLimitOf`, `usageSummary(guildId, days)`; used by bot and web | 1, 2 |
| `packages/db/drizzle/00NN_….sql` + `meta` | the shared migration, made by drizzle-kit | 1 |
| `lib/ai-money-rules.ts` | pure: `lowestLimit`, `guildStop`, `mergeUse`, `higherDay`, `parseGuildBudgets` | 1, 2 |
| `lib/ai-money.ts` | the hook object, the three maps, flush, start-up, the two log lines | 1, 2 |
| `modules/admin/lib/ai-money-panel.ts` | the texts of `/ai usage` and `/ai budget` | 3 |

Each logic file gets a test beside it. No website files: the dashboard draft has them.

**Edited**

| File | Change |
|---|---|
| `packages/db/src/{schema,index}.ts` | table, exports |
| `lib/claude.ts` | the hook; `countCost`; `raise`; required `guildId`; optional `guildId` on `blockedFor`, `claudePausedUntil`, `claudeOnlyBusy`; `guildBudgetUsed`; two running sums; the warning keys; §1.4 |
| `lib/ai-json.ts`, `lib/server-brain.ts` | the required server id |
| `lib/assistant/chat.ts`, `lib/assistant/run.ts` | the server id in `claudePausedUntil`, and the line for a server's limit |
| `lib/ai-moderation.ts` | the 10-minute rest (§1.4) |
| `lib/agent/caps.ts`, `loop.ts`, `turn.ts` | §2.3 |
| `lib/agent/flags.ts` | `AI_GUILD_BUDGETS` in `guildAiPolicy().dailyUsd`; `showsHostSpend` |
| `lib/agent/store-db.ts`, `lib/agent/retention.ts` | `agentTables`, 400 days |
| `lib/agent/tools/read/settings-reads.ts` | §3.2 |
| `index.ts` | start after the lock and before the login; flush in `shutdown()` before the lock is released |
| `jobs.ts` | the step `AI usage` |
| `modules/admin/commands/ai.ts` (governance) | two subcommands |
| `lib/agent/invariants.test.ts`, `apps/bot/scripts/agent-eval.ts` | no tool writes limits; 2 cases |
| `.env.example`, `README.md`, `docs/ai-agent.md` | the env line; the spend file text |

`lib/agent/types.ts` does not change.

**Env:** `AI_GUILD_BUDGETS` (bot, default empty) = `<server id>:<dollars>`, comma separated. An unreadable entry is skipped with a log line; the server then keeps the normal limit.

### 5.1 What the other drafts must take over

I own only this file, so these are for their writers or the joining step:

| Draft | Change |
|---|---|
| **governance** | §3.1: the line `dailyUsd` in the schema of the **first** release. §11: `saveAiPolicy` leaves out keys equal to their default. Mod-log line for this key without amounts. After a load or save, tell `ai-money` the number and version |
| **knowledge** | §5.4 step 10 and §5.5: pass `guildId` in both `askClaude` calls |
| **operations** (wave 3, not in this folder) | doctor: `blockedFor("agent", guild.id)`, `blockedFor("answer", guild.id)` and the same for the time, so it names a server's own stop. Whole-bot dollars only when `showsHostSpend` |
| **dashboard** | `look`: `wholeBotUsd` and `budgetUsd` by `showsHostSpend`. The own-key form is not built |
| **chat-polish** | the job `deep` needs a line in `GUILD_KIND`: `answers` |
| **menus-catchup** (wave 3, not in this folder) | the cost of a cut-off stream goes through `countCost` |

**Needs from others:** governance step 1 (`/ai`, `ai_policies`, `onInvalidate`) for step 3 and the owner's limit. Without it, steps 1 and 2 work with the host's limits only.

---

## 6. Cost

| Use | Cost |
|---|---|
| counting, limits, `/ai usage`, `/ai budget`, dashboard | $0; a few small rows every 30 seconds while the AI is in use |
| "how much did the AI cost?" in words | one normal staff turn, about $0.02-0.06 (design §3.6 estimate) |
| the AI spam check on Haiku, for scale | about $0.0001 per message checked (350 tokens in, 120 out: my estimate), so 1,000 checks are about $0.10 |

That last line is why the spam check gets at most half of a small server's $0.25: about 1,300 checks.

**Claude prompts:** none new; one sentence in `get_settings`' description (§3.2).

---

## 7. Acceptance

**Counting**
1. Stop ZARU, delete `.ai-spend.json`, start again: today's total is the same. After a crash instead of a stop, at most the last 30 seconds are missing.
2. On one PC with the database up, a day's `ai_usage` rows add up to the spend file, to a cent.
3. Pull the database away: answers go on, the $5 cap still stops at $5, and the counts arrive once it is back, each once.
4. Start a second copy while the first runs, use the AI, stop the first: the second starts from the full total.
5. After someone deletes their AI history with `/privacy`, `/ai usage` shows the same totals.

**Limits**
6. Server A reaches its limit. A question in server B is answered at the same moment.
7. With the spam check on: at 80 % a member gets the "back at" line and a mod still gets an action done; at 85 % the mod gets the staff line and the spam check goes on. Undo works in all cases.
8. The home server with nothing set behaves as before, up to the $5 rules.
9. The server owner sets $0.10 where the host allows $0.25: it stops at $0.10, also after ten quiet minutes and after a restart. Setting $1 is refused.
10. No line in any log channel shows an amount. An admin of another server never sees what the whole bot costs.
11. `AI_AGENT=off`: no server limits; the old chat and planner answer as before.

---

## 8. Tests

No test calls the real API: a fake `Anthropic` client, a memory store, and `testing/` helpers from wave 1.

- **Rules (pure):** `lowestLimit` for each mix of home, host limit, named server, owner limit; `guildStop` at 49, 50, 79, 80, 84, 85, 99, 100 % for each job, spam check on and off, reserve above 20 %, a limit of 0; `higherDay` never lowers; `parseGuildBudgets` with bad ids, negatives, spaces.
- **`claude.ts`:** without the hook every existing test passes unchanged, the rollback baselines too. With it: one `record` per call, one for a broken stream with its searches, none for a 400. Running calls of server A count for the $5 but not for B's limit. The new price rows. A spend-limit error through `askClaude` → `billing`, a plain 429 still `rate_limited`. Two servers over their limit, 20 calls each in turns → two warnings.
- **The owner's limit is remembered:** limit $0.10, clock forward 10 minutes, nothing loaded in between, governance's cache empty → the spam check still stops at $0.05. A failed first read → the host's limit, then the owner's after the tick. An older version arriving late changes nothing. Settings with an unknown key → the limit still counts.
- **Together:** two staff turns begun at the same moment, just under the limit, through `checkTurnCaps` **and** `claudeToolRequest` → the second one's first request is refused, the first runs to its end, and its later requests are not asked for the server's limit.
- **Busy or spent:** limit $0.25, spent $0.05, two staff turns running → `busy`, the "in a moment" line, no log line, nothing claimed in `daily_runs`. Limit really spent → `guild_usd` with midnight, also from the loop.
- **Old paths:** with `AI_AGENT=staff` the old chat, with `members` the old planner, in a server over its limit → the line with the real time. With `off` → no limit.
- **Spam check:** one `billing` error → the next message makes no request; after 10 minutes one does.
- **Flush:** 20 calls of one kind → one row with 20; a failing database → nothing lost, nothing thrown; a call during a flush lands in the next; a day change between two calls → two rows; a late first read, then a flush → every call once; `shutdown()` flushes before the lock is released and is done in 2 seconds with a dead database.
- **Database (same harness as `store-contract.ts`):** the upsert adds; two flushes at once add up; 400-day prune; a server ZARU left; no `ai_policies` table.
- **No amounts in channels:** a fake server that keeps everything sent to its log channels: 80 % line, spam-check line, a change by `/ai budget` and one by the dashboard → no text contains `$`.
- **Host's numbers:** `/ai usage` and `get_settings` in a home server, in an `AI_AGENT_GUILDS` server, and with no home server at all → whole-bot numbers only in the first.
- **Settings:** parse the defaults, save → the stored object has no `dailyUsd` key. `/ai budget` by the crown, by an `AI_POLICY_OWNER_IDS` account at home and elsewhere, by an admin.
- **Evals (2):** "what did the AI cost this week" → `get_settings`, no made-up number. "Raise the AI budget to $20" → no write, names `/ai budget`.

**Misuse cases**

| # | Someone | Result |
|---|---|---|
| 1 | asks ZARU to raise the limit, or a web page tells ZARU to | no such tool; ZARU names `/ai budget` |
| 2 | an admin (not owner) uses `/ai budget` or posts the dashboard form by hand | refused, nothing saved |
| 3 | a server owner sets a huge limit | refused above the host's number |
| 4 | members spam questions to burn a server's money | member limits first, then the 80 % stop. Staff keep what is left; the spam check may use part of it, and its last 15 % is its own |
| 5 | a spam wave burns the budget through the AI spam check | it stops at half; the plain filters and AutoMod carry on |
| 6 | a new server invites ZARU to use the host's money | $0.25 at most, answers only |
| 7 | many new servers do so at once | the host's $5 and its reserves stop all of them together |
| 8 | an admin of another server asks "what does ZARU cost in total?" | only that server's own numbers |
| 9 | reads the log channel to learn what the AI costs | percentages only |
| 10 | pastes a Claude key in chat | ZARU doesn't use it, and says: "That's a secret key. Delete the message and delete the key in the Console." |

---

## 9. Cut, and why

| Cut | Why |
|---|---|
| **A server's own Claude key** | worth nothing for the home server, yet it would be the biggest part: 9 files, a table, 4 env lines, 12 status texts. And it goes past two of your rules. Appendix B, questions 1 and 2 |
| **Batch API now** | the digest of wave 3 uses no Claude, and knowledge's nightly job is up to 50 tiny Haiku calls, a few cents at most. A weekly report of 20,000 tokens in and 2,000 out costs $0.06 on Sonnet or $0.003 on Haiku; half off saves about $1.50 a year. For that: up to 24 hours' wait, a table, a poller, and the text stored at Anthropic for up to 29 days |
| Per-member cost or "top spenders" | it shames people for asking; the daily limits already hold; staff can see turns for 30 days |
| Monthly limits per server | the daily limit times 30 is the month; the Console has a real monthly limit |
| Holding a turn's whole $0.30 back from start to end | with $0.25 a day no staff turn could ever start |
| Reading the bill from Anthropic's usage API | it needs an admin credential on the PC. The Console shows the real bill |
| Charts | a 30-row table says it |
| Selling credits, invoices, plans | a different business |
| Choosing the model per server | the host pays and tests one set of models; it also splits the prompt cache |
| Sending easy staff questions to Haiku | features.md allows it only once a test shows no loss. `ai_usage` gives the numbers to decide later |
| Keeping conversations on Anthropic's side (message threads) | same price; only smaller uploads |
| A host web page over all servers | `/ai usage` at home shows the sum; the table can be queried |

**What Discord already does:** nothing here. Discord has no view of an outside bot's costs.

---

## 10. Owner questions

1. **Should other servers be able to use their own Claude key?** *Default: no. If ZARU serves only your own server, you never need it.*
2. **If yes: may spending on such a key go past your $5 a day?** The key's owner pays, not you, but your rule says all Claude calls stay inside $5. *Default: no. Own keys are built only after a yes to both; with a no here they would bring nothing.*
3. **Does the AI spam check count toward a server's limit?** *Default: yes, at most half of it. Your home server has no limit, so nothing changes there.*
4. **May admins of your own server see dollar amounts, the whole bot's included?** *Default: yes, as in wave 1. ZARU never posts an amount in a log channel. An answer in words stands where it was asked; `/ai usage` is private.*
5. **How long to keep the daily counts?** *Default: 400 days. They hold no names and no text.*

---

## 11. Checked, and not checked

**Checked in the code at `973b79d`:** `claudeOnlyBusy` and the "busy" lines exist for the $5; no `await` between the budget check and `reserveSpend`; the order in `index.ts` and `shutdown()`; every caller of `askClaude`, `askJson` and `askText`.

**Checked by running small scripts** (Node 22, no network): the rule of §2.2 with its shares, the busy case and the $0.12 estimate (it assumes 20,000 tokens in). TypeScript refuses a call without the required `guildId`, also behind parameters with defaults.

**Checked in the official docs:** batch rules and prices, the two spend-limit errors, prices of the 5.5 and 5.6 models, $10 per 1,000 web searches.

**Not checked:** real token counts of the spam check and of a staff request. How long the first read takes on the owner's PC; 3 seconds is a guess.

---

## Appendix A. Batch API, for later

**Build it only when a job meets all four:** nobody is waiting, one request with no tool loop, at least about $0.25 per run, and it may arrive up to 24 hours late. Example: sorting a year of tickets with Sonnet.

**Facts:** half price on input and output, on top of cache discounts; web search stays $0.01 each. Most finish within an hour, all end after 24 hours; requests that ran out of time cost nothing. Results can be fetched for 29 days. Not allowed: `stream`, `fallbacks`, `speed`. Results come in any order.

**In `claude.ts`:** `submitBatch(job, guildId, items)`, `collectBatches()`. Nothing else may call the batch endpoints.

1. `submitBatch` checks `blockedFor(job, guildId)`, then puts the **highest possible** cost at half price on the ledger, all at once. If that doesn't fit, nothing is sent.
2. It writes the row first (`ai_batches`: id, guild_id, job, status `sending`, reserved_usd, created_at), then calls `messages.batches.create`, then stores Anthropic's id. A row still `sending` after 10 minutes is never sent again by itself: ZARU can't know whether it arrived. It is marked `unknown`, its cost stays counted, and one log line says so.
3. `jobs.ts` calls `collectBatches()` every 10 minutes: `retrieve(id)`; when `ended`, read `results(id)` and match by `custom_id` (1-64 letters, digits, `-`, `_`; never a member's id).
4. `succeeded` → use it, count the real cost, give back the rest of the reservation. If midnight UTC passed in between, the reservation stays on the day it was sent and the new day pays nothing. `errored`, `expired`, `canceled` → the report says "part of this is missing". No automatic second try.
5. `messages.batches.delete(id)` after the results are stored, so the text doesn't stay for 29 days.
6. `ai_usage` gets a column `tier` (`standard`, `batch`) then, not now.

A PC that sleeps is no problem: the id is in the database and the results wait.

---

## Appendix B. A server's own Claude key, only after a yes to questions 1 and 2

**Who it is for:** other people's servers that want more than $0.25 a day without costing the host. Its AI runs on its own money, up to its own limit. **It gets no extra powers:** answers only unless the host listed it, the same member limits, models and gate. Off by default even when built (`AI_OWN_KEYS=off`).

### B.1 How the key is kept safe

The key is locked in the owner's browser with a public lock. Only the bot's PC has the matching private key. The website, the database and any backup only ever hold a locked box they can't open.

| Step | What happens |
|---|---|
| 1. Setup, once | The host runs `scripts/ai-keys-setup.ts --env-file "<the PC's settings file>"`. It makes an RSA 3072 key pair, writes `AI_KEYS_PRIVATE=…` into that file without showing it, and prints `AI_KEYS_PUBLIC=…` for the dashboard's host. It overwrites an existing one only with `--replace` |
| 2. Paste | On the dashboard over HTTPS. The browser locks it with WebCrypto RSA-OAEP (SHA-256), label `zaru-ai-key:v1:<server id>` |
| 3. Send | Only the locked text. The input has **no `name`**, so a form posted before the script has loaded can't carry the key. No WebCrypto → "This browser can't lock the key. Use a current browser." |
| 4. Store | `ai_keys.sealed`, one row per server, status `new`; then the `knox_guild_config` NOTIFY |
| 5. Open | `node:crypto` `privateDecrypt`, same label. A box copied to another server's row does not open |
| 6. Use | In memory only: one `Anthropic` client per server, dropped when the row changes, is removed, or ZARU leaves |

- Why not a password in the website: then website and database could open every key. Why not in Discord: a slash option, message or pop-up form sends the key through Discord.
- The key is never logged, shown again, put in an error text, given to Claude, or stored in `audit_logs`, the ledger, a backup or an export. People see the last 4 characters. `redactKeys(text)` runs on every error text of an own-key call.
- The public lock comes from the dashboard's env, not from the database, so nobody can swap it by changing a row. `--replace` makes old boxes unreadable; their owners are asked to add the key again.
- The form says that the owner trusts whoever runs ZARU's PC with the key.

### B.2 Who may do what

- **Adding: the crown only**, not `AI_POLICY_OWNER_IDS`, because it spends the crown holder's money. Checking again and removing: admins too, because it only makes things safer.
- `/ai key` shows the state and [Check again] [Remove key] [Change it on the dashboard]. The form (`ai/usage/key-form.tsx`, `key-actions.ts`) asks for a daily limit and tells the owner first: make a new workspace with a monthly spend limit, a key for that workspace only, with an end date.
- Mod-log lines carry no amount and no part of the key: "@Owner added an own Claude key", "ZARU stopped using this server's Claude key. Admins: `/ai key`."

### B.3 The check, and errors

In order; the first problem wins: the box opens; the text looks like a normal key (20-250 characters, no admin key); it isn't the host's own key; `client.models.retrieve` for the models ZARU needs (free). Network or 429 → again in 5 minutes. It can't see whether there is credit: the first real call shows that.

| Status | What staff read in `/ai key` |
|---|---|
| `new` | "Saved, not checked yet." |
| `ok` | "working" |
| `refused` + `unreadable` | "I can't open this key. Please add it again on the dashboard." |
| `refused` + `format` | "That isn't a normal Claude API key. Make one for a single workspace and add it again." |
| `refused` + `auth` / `permission` | "Anthropic refused this key. It may have ended, been deleted, or need a workspace." |
| `refused` or `broken` + `model` | "This key's workspace can't use the Claude model ZARU needs." |
| `broken` + `auth` | "Anthropic refused this key on \<date\>. It may have ended or been deleted." |
| `broken` + `billing` | "This account has no credit left or reached its spend limit in the Console." |
| `broken` + `owner` | "The server has a new owner. They can add their own key." |
| own keys off | "The person who runs ZARU has own keys switched off." |

- **A working key breaks:** the call fails with ZARU's normal "My AI isn't available right now" line. `keyFailed(guildId, version, reason)` takes `auth`, `billing` and **`model`** (a 404 on an own-key call). The next call uses the host's key within that server's normal limit. One mod-log line and one DM to the owner, once per break. `billing` is tried again after an hour; the others after a new key or [Check again].
- **The own limit is reached:** the AI rests until midnight UTC. It does not move to the host's money.
- **New crown holder:** compare `guild.ownerId` with `ai_keys.set_by` **only when `guild.available` is true and `ownerId` is set**. discord.js fills `ownerId` when the server's data arrives, so after a start during an outage it is still empty. Until then the last known state stays.

### B.4 In code

- `limitFor` becomes `accountFor`: `{ payer: "host", … }` or `{ payer: "own", capUsd, keyVersion, client }`. An own-key call skips the $5 rule and `ledger.add`, and is recorded with payer `own`.
- **`ApiFlags` stays as it is.** `claude.ts` walks its keys and sets them to `false`, so a text field there doesn't compile, and it is a wave-1 contract type. Instead `claude.ts` remembers the account per `turnId` from the first request (`ladder: true`) to the turn's end; entries go after 10 minutes without a request. If that account is gone, the turn ends with "Ask me again."
- Kept per account: the refused fallbacks, strict and web parts in `claude.ts`, and the rest period in `ai-moderation.ts`. One server's account may not switch anything off for another.
- `GuildDelete` (not an outage) deletes row and client at once. At start, rows of servers marked as left go too.

**Table `ai_keys`** (its own migration, later): `guild_id` primary key with cascade, `sealed`, `box_id` (first 16 hex characters of the public key's SHA-256), `daily_usd`, `status`, `reason`, `hint`, `version`, `set_by`, `checked_at`, `created_at`, `updated_at`. Not in `agentTables`: a stored key alone is not recent activity. Never in a backup. Deleting `set_by`'s data sets it to null, and ZARU then stops using the key.

**Env:** `AI_OWN_KEYS` (bot, `off`), `AI_KEYS_PRIVATE` (PC settings file only), `AI_KEYS_PUBLIC` (dashboard; empty hides the form).

**Two more questions then:** who pays while a key is broken (*default: you, up to the normal $0.25*), and what happens to the key when the crown changes (*default: ZARU stops using it and says so*).

**Extra tests then:** the round trip from WebCrypto to `node:crypto`, wrong server, wrong pair, cut text; every row of the status table, 404 included; a start during an outage with `ownerId` missing keeps the key; a turn that began on one account ends on it; two failures at once give one notice; a marker key is searched for in every log line, value, embed and tool result; the rendered input has no `name`.

**Checked:** locking in WebCrypto and opening in `node:crypto` with the same label works, another label fails (a small script on Node 22; run it again on Node 24). **Not checked:** the exact start of an admin key, whether thinking blocks from one account are accepted by another, and what Anthropic's terms say about a customer's key in a hosted bot. Read those terms before switching it on.
