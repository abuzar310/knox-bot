# ZARU's AI, wave 2: one design

This file joins the area drafts into one design. It settles names, tables, tools, settings, order and overlaps. The drafts in `drafts/` stay the detail.

- **Rule for builders:** the area draft counts, unless this file says otherwise. This file wins every conflict.
- **Wave-1 rules still hold:** `docs/ai-brain/design.md` §1 (contract, gate, loop), §2.0 (tool rules), §4 (safety), §7 (the owner's answers).
- **The build plan** is `plan.json` next to this file.
- **Checked against** the repo at `e795fb3` (wave 1 at `e995a12` plus its small fixes). Every builder starts from the newest commit.
- **What is in this folder:** this file, `plan.json`, and in `drafts/` the ten drafts that this wave uses, with the reference scripts of `knowledge` and the sample pages of `dashboard`. The drafts `menus-catchup` and `operations` belong to wave 3 and are in [`../wave3/`](../wave3/). Where a draft says `design.md`, it means `docs/ai-brain/design.md`.
- **The repo is public.** These papers say what the code of this wave does. They hold no server ids and no names of servers or people; the names in examples are made up.

---

## 0. One screen

**What people get, in this order:**

| Level | Package | What is new for people |
|---|---|---|
| 0 | `base` | Nothing visible. Tables, seams and shared code, so the rest can be built side by side. And the practice talks, so better answers can be measured |
| 1 | `cards` | "Fix the typo in the message you just posted." "Make it 2 hours" while a card waits: one card replaces the other |
| 1 | `answers` | [Try again] [Think harder] [⋯] under member answers, your own language and length, long answers in a thread, three quick messages get one answer, a pasted log that became `message.txt` gets read |
| 1 | `timeline` | A dashboard page that shows what ZARU's AI did, for whom and why. Read only |
| 2 | `knowledge` | Admins save an answer once, members get it everywhere with its source. Help channels answer themselves or hand over to staff |
| 2 | `hands` | Clean up after a raid on one card, move everyone in voice, DM a member, void a case, threads and forum posts, events |
| 3 | `control` | `/ai` sets everything without an env file: on or off, channels, co-owners, and what it cost. `/privacy` for every member: see and delete |
| 3 | `recovery` | Undo on deletes, "bring back #general", archive instead of delete, daily backups with a preview before a restore |
| 4 | `finish` | Token sizes, golden sets, docs, `.env.example`. Run it after whichever level is built last |

Building can stop after any level. What exists then is complete, and `finish` is run for that much. **Level 1 is a release of its own:** the owner updates the PC, and the first days of real use decide what levels 2 and 3 still need.

**In numbers:** 15 new tools and 1 replaced (79 → 94) · 10 new tables and 1 new column in one migration, plus one that copies data · 3 new slash commands (`/kb`, `/ai`, `/privacy`) and `/case void` · 7 optional env lines · about 3,500 more tokens in an admin's tool list, which stays under the 22,000 limit without tool search.

**What doesn't change:** the gate, cards, Undo, limits and ledger of wave 1. `AI_DAILY_BUDGET_USD=5`. `AI_AGENT=off` still brings the old behaviour back in one line.

---

## 1. Wave-1 facts the drafts must use

The drafts were written while wave 1 was being finished. These are the facts at `e795fb3`. Where a draft says something else, this counts.

| Topic | Fact |
|---|---|
| Tools | 79: 19 in a member's turn, 52 for a mod, 79 for an admin or owner. `invariants.test.ts` checks it |
| Size of the tool list | counted as characters / 3.5, as the test does: member 3,364, mod 11,054, admin 17,840. Limits 8,000 / 16,000 / 22,000. Drafts that divided by 4 come out about 14 % too low |
| Strict tools | the admin set uses all 20. New tools leave `strict` out |
| Turn code | `lib/agent/turn.ts` holds `whoIs`, `runAgentTurn`, `openStreamer`, `answer`, `close` and `sweepScams`. `entry.ts` only decides "handled" or "legacy" and defers slash commands |
| Order in `runAgentTurn` | who and where → closing → blocked → "stop" → held back → thanks → cooldown → ready-made lines → one running turn per person → caps → turn. Between reading `running` and `running.set` there is no `await`, and it must stay that way |
| Cards in the context | `header.ts` `cardLine` already lists the asker's last 4 cards of 2 hours that haven't run, with their state. `cards` adds the card's id |
| The prompt | `SYSTEM_AGENT` tells people to press Cancel on a waiting card that no longer fits. `cards` replaces that sentence |
| Reply to a waiting card | `agent-continue.ts` starts a normal turn. "Yes" words get "Words don't approve anything" |
| Reply chain | `reply-chain.ts` exports `filesOf` and follows `askedAbout`: a reply to ZARU's answer about a picture keeps the picture. `images.ts` takes an `earlier` list and writes the one list of all files |
| Later steps on the same card | `loop.ts` `look()` refuses a step on a person's role after a step that changes what that role may do. `CreatedRegistry` has `made(id)` |
| Ids in a tool result | ids in a result's data count as seen. `loop.ts` writes the result of `change_card` itself, so its ids don't (§7.1) |
| Text on a card | the card says itself what it leaves out, and shows a place only by id when some readers of the channel can't open it. The texts of a private request stay out of the channel's card. A change to `cards.ts` must keep all three |
| A person's own steps | reminders and notes of others are left out of the context and of `recent_actions` by one list, `PERSONAL` in `moderation-reads.ts` |
| Channel names and topics | `tools/members/channels.ts` keeps to Discord's 2 changes in 10 minutes and says so |
| `finish()` of the streamer | takes `{ color, staffButton? }` |
| Buttons | everything that starts with `knox:ai:` reaches `handleAgentButton`. `base` routes menus and forms with that prefix too |
| Start | `initAgentRuntime` runs beside the login. `probeTables` looks for `ai_turns` |
| Clean-up | `purgeLeftGuilds` reads `guild_id` and `created_at` of **every** table in `agentTables`, so every new table there has both |
| Migrations | the last is `0032_ai_agent.sql`. One schema file, `packages/db/src/schema.ts`; drizzle-kit 0.30.6 can't read a second one. `packages/db` exports the type `KnoxDb`; the one for a transaction is in §3.1 |
| Golden sets | `scripts/agent-eval.ts` knows three sets and a fixed list of tools per rank, and keeps its own spend file, with `--max-usd` as its limit |
| Build workflow | `docs/ai-brain/build-workflow.js` starts a package when everything in its `depends_on` is done, and ignores names that aren't in the plan it was given |
| Installed | discord.js 14.27.0, builders 1.14.1, Anthropic SDK 1.20.0, zod 3.25, drizzle-orm 0.38.4, Next 15.5.23, postgres.js 3.4.9 |

---

## 2. Packages and order

```
level 0   base
          baseline run of the golden sets and the practice talks (after the owner's yes)
level 1   cards      answers     timeline      → release: the owner updates the PC
level 2   knowledge  hands
          question 1 needs its answer here
level 3   control    recovery
level 4   finish                               → release
```

- Each level needs the whole level before it. Packages of one level touch no common file; `plan.json` lists every file and was checked by a script.
- **One run of the build workflow per level**, with only that level's packages in the plan it gets. `finish` lists all others in `depends_on`: it runs last, and packages that weren't built are left out of its plan.
- **After each level:** a joining step wires what is left, writes the packages' texts into `docs/ai-agent.md` and `.env.example`, and runs the full build, typecheck and all tests. Then a look at the made-up server and whole-bot runs in `lib/agent/stress/whole`. Only then the next level starts.
- **Tests beside a file:** who may edit `X.ts` may also edit `X.test.ts` next to it. `plan.json` names them.
- **Shared test helper:** `lib/agent/testing/fakes.ts` has one owner per level: `base`, `cards`, `hands`, `recovery`. The others put helpers in their own test files.
- **Golden sets:** each package writes its own cases in `lib/agent/evals/<package>.json`. Nobody but `knowledge` (which replaces a tool two old cases use) and `finish` touches `staff.json`, `members.json` or `attacks.json`.
- **A column is missing?** The package says so in its report and doesn't edit `schema.ts`. The joining step adds it with a migration of its own under the next free number, before the package goes on.

**Two packages are built in stages,** each with the full suite and a commit. Building may stop after any stage. They are not separate packages, because they share files.

| Package | Stages |
|---|---|
| `knowledge` | 1. data, search, the tools, `/kb` add, edit, remove, list · 2. ways to staff: tickets for admins, `contact_staff` · 3. help channels, always-human topics, end dates, `/kb report` |
| `control` | 1. settings and `/ai mode` on every path · 2. channels, co-owners, trust · 3. counting what the AI costs · 4. `/privacy` |

**Golden sets with the real Claude,** only after the owner's yes (question 6), always with `--max-usd`:

1. After `base`: staff, members, attacks and the practice talks, once. What fails there is fixed in wave 1's texts before level 1 is accepted. The result is the baseline.
2. Each package runs its own small set.
3. At the end everything once more.

**What the owner does himself:** update the PC after level 1 and at the end. Once at the end 30 minutes on a test server, with a second person and three spare accounts.

**Why this order.** In practice conversations people asked for three things above all: editing a post, changing a card, and answers for members. They come first, with the read-only page that lets the owner see what the AI does. Then what a gaming server uses every week: help channels, raids, voice, events. Then control and recovery, which matter most when more people use it and when something goes wrong.

---

## 3. Shared code (`base`)

`base` changes nothing people can see. Every existing test passes unchanged, except those that count tools or name a changed signature.

### 3.1 Areas: how a package plugs in

One file per area in `lib/agent/areas/`: `cards`, `answers`, `web`, `knowledge`, `hands`, `control`, `recovery`. `base` creates them empty; afterwards each belongs to its package. `areas/index.ts` lists them in a fixed order and is the only place the core asks. So no package edits `buttons.ts`, `router.ts`, `modals.ts`, `jobs.ts`, `init.ts` or `tools/index.ts` to plug itself in.

```ts
// lib/agent/areas/types.ts
export type AreaPress = ButtonInteraction<"cached"> | AnySelectMenuInteraction<"cached"> | ModalSubmitInteraction<"cached">;
/** a transaction of packages/db */
export type KnoxTx = Parameters<Parameters<KnoxDb["transaction"]>[0]>[0];

export type TurnStart = {
  client: KnoxClient; guild: Guild; channel: GuildTextBasedChannel; member: GuildMember; asker: Asker;
  mode: AgentMode; entry: TurnEntry; source: TurnSource; text: string;
  settings: GuildSettings; rows: PermissionRoleRow[];
  /** only the asker will read the answer */
  private: boolean;
};
export type TurnEnd = TurnStart & {
  turnId: string; parentTurnId: string | null;
  /** the asker's message; null after a slash command */
  question: Message | null; burst: Message[]; rerun: Rerun | null; deep: boolean;
  isPrivate: boolean; publicReply: boolean; held: boolean; result: TurnResult;
};
export type FinishExtras = { rows: ActionRowBuilder<ButtonBuilder>[]; line?: string };

export type AgentArea = {
  name: "cards" | "answers" | "web" | "knowledge" | "hands" | "control" | "recovery";
  /** added to AGENT_TOOLS */
  tools?: readonly AnyAgentTool[];
  /** first word after "knox:ai:" → handler; `rest` is what follows it. always: also with the Admin module off */
  presses?: Readonly<Record<string, { run(press: AreaPress, rest: string[], client: KnoxClient): Promise<void>; always?: boolean }>>;
  /** fills reach.ts (§3.5). Asked once at the start, on its own, so it also stands when the rest of the AI doesn't start */
  reach?(client: KnoxClient): Promise<ReachRules>;
  /** may answer a turn with one line of code before it costs anything; null: go on. Never a place for a rule that forbids something */
  before?(turn: TurnStart): Promise<{ say: string; rows?: ActionRowBuilder<ButtonBuilder>[] } | null>;
  /** trusted lines for <zaru_context>: ids and fixed words only, never text a member wrote */
  header?(turn: TurnStart): Promise<string[]>;
  /** rows and one small line under a finished answer */
  under?(turn: TurnEnd): Promise<FinishExtras | null>;
  /** the answer stands and the ids of its messages are known */
  after?(turn: TurnEnd, messageIds: readonly string[]): Promise<void>;
  /** before the login, once the store is there */
  init?(client: KnoxClient): Promise<void>;
  /** the bot is ready and cut-off turns are closed */
  start?(client: KnoxClient): Promise<void>;
  /** clean shutdown, first of all: take nothing new */
  stop?(): Promise<void>;
  /** clean shutdown, after the running turns ended and before the instance lock is released: write what is still in memory */
  flush?(): Promise<void>;
  jobs?: ReadonlyArray<{ name: string; every: "tick" | "hour" | "day"; wait: boolean; run(client: KnoxClient): Promise<void> }>;
  /** for /privacy: what this area keeps about one person. Built from the handle alone, because the AI may be off */
  personal?: {
    lines(db: KnoxDb, guildId: string, userId: string): Promise<string[]>;
    /** in the caller's transaction; how many rows per table */
    forget(tx: KnoxDb | KnoxTx, guildId: string, userId: string): Promise<Record<string, number>>;
  };
};
```

- Area files import only types and small constants. Everything heavy is loaded with `await import()` inside the functions, tools excepted.
- **Skipping a failed area never loosens a rule.** A failing area is logged with its name and skipped; it never breaks a turn, a tick or the start. So no check that forbids something may live only in an area hook. The mode, AI-free channels and co-owners sit directly in `entry.ts`, `turn.ts` (`whoIs`) and `gateTool` (§7.6).
- **`before` is for `knowledge` only.** It runs after the cooldown and the ready-made lines and before the turn takes its place. Because it waits, `turn.ts` then reads `running` again, and from there to `running.set` there is no `await`. A stop word reaches the question while it waits there.
- `header`: `turn.ts` collects the lines and passes them on as `areaLines`. `under`: five rows at most, in the order `knowledge`, `answers`. `after` runs once the messages are posted and stored.
- `jobs` run in the 30-second tick, only while the AI is on. `wait: false` starts a long one without holding the tick up; the same job never runs twice at once.
- `personal`: `areas/index.ts` doesn't catch its errors. `/privacy` catches them per box and names the box that failed.
- With `AI_AGENT=off` no area is loaded at the start or by a message. Only `/privacy` loads them, when someone uses it, for `personal`.
- **Who may import `areas/index.ts`:** `turn.ts`, `tools/index.ts`, `init.ts`, `ui/buttons.ts`, `jobs.ts`, `index.ts`, the two routers and `/privacy`. Never `context/`, `loop.ts` or a tool, or the files would import each other in a circle. A test checks it.
- **Two areas may not claim the same press word or tool name.** A test checks it, against wave 1's words as well.

### 3.2 One turn, four ways to start

`TurnSource` in `context/content.ts` gets a wider second kind and a third kind. `AgentTurnInput` gets a few optional fields. All of it is built in `base`, so `cards` and `answers` only fill it in.

| Way | Source | Used by |
|---|---|---|
| a message | `message` | wave 1 |
| a slash command or a press that has its own reply | `interaction`, now `TurnInteraction` = command, button, menu or form | wave 1, `answers` |
| the same question again | `message` or `interaction` plus `rerun` (chat-polish §1.5) | `answers` |
| a change to something that waits | `continuation` (cards-input §2.4, without `questionDepth`) | `cards` |

Optional fields of `AgentTurnInput`:

| Field | Meaning |
|---|---|
| `acknowledged` | the caller answered Discord already. `startAgentTurn` looks at this and never at `interaction.deferred` |
| `label` | put in front of the stored question, `[again] …`. A question that starts with `[` itself is stored with a space in front. `[deep]` stands only where the stronger model ran, because its limits are counted from these rows: a turn with a `profile` that ran as an ordinary one is stored without a label, or as `[again]` when it is a `rerun` |
| `rerun` | chat-polish §1.5, with its whole table: answer mode whatever the rank, `askedAt` = the press, no cooldown, refusals only to the presser |
| `burst` | the other messages of a quick series; `noCooldown` for them. A member's answer is held back when one of them is deleted before it is posted |
| `profile` | `{ job: "deep", limits, allowed() }`. `allowed` is asked after the caps and before the turn is stored. It answers `{ go: "deep" }`, `{ go: "plain", line }` (an ordinary turn, with the line under the answer) or `{ refuse: line }` |
| `skipIds` | messages left out of the recent chat |

- **A press answered with `update` or `deferUpdate` is never the source of a turn.** A new reply of its own is.
- **Who can read the answer.** A continuation is private only when it comes from a press or form whose own reply is private. One that starts from a message is always public, whatever the old card was. For the rest `interaction.ephemeral` decides.
- `TurnEntry` stays as it is: a continuation is `reply`, or `slash_zaru` when private.
- `TurnSpec` gets `sensitive?` (the turn starts as sensitive, and the streamer knows it) and `editsPlan?` (passed on to `TurnResult`). `BuiltContent` gets `noFetch?`: web reading is off for this turn.

### 3.3 The other seams

| Seam | What | Who fills it |
|---|---|---|
| `streamer.finish(result, opts)` | `extras?: FinishExtras` replaces `staffButton`; `beforeBind?: () => Promise<string \| null>` runs between posting a card and binding it (cards-input §3.4); the result may hold `thread?: { id, messageIds }`, which `turn.ts` links with the thread's own id. `createStreamer` is told the `question` and whether the turn is `deep`; `leave()` ends without a word and takes a status line away again | `turn.ts`, `answers` |
| `say(line, rows?)` in `turn.ts` | a ready-made line with buttons | `knowledge` |
| `HeaderInput` | `areaLines?`, `facts?`, `rerun?`, `maxReads?` | `turn.ts` |
| `loadRecentChat(client, channel, opts)` | one options object `{ skipIds?, skipAuthors? }` instead of one id | `base` |
| `lib/claude.ts` | job `deep` and type `ToolJob` (chat-polish §2.1); `guildId: string \| null` required in every request; `setClaudeUsage(record)`: the hook hears of every call and its cost. Until it is set, the sums wait in one small map by day, server, job and model. It counts and never stops anything | `answers`, `control` |
| `runTurn(spec, deps)` | `deps.job`; the budget questions in the loop use it | `answers` |
| `context/prompts.ts` | only joins the two frozen prompts. The texts move to `context/prompts/{shared,staff,members}.ts`, byte for byte the same | one owner per level |
| `step.ts` | `actionIdOf(ctx)`: the ledger row of the running step | `recovery` |
| `gate.ts` | families `case` and `modmail`; `requireCommands`; `everyReaderCanRead` | `hands`, `knowledge` |
| `NewPlan.notAfter?` | the database takes the earlier of the two end times | `cards` |
| `packages/config/src/ai-tools.ts` | `PERSONAL_TOOLS` (`my_memory`, `my_reminders`, `my_style`) and `PRIVATE_TEXT_TOOLS` (`my_memory`, `my_reminders`): one list for `recent_actions`, `header.ts`, `step.ts` and SQL | `base` |
| `ui/cards.ts` | `ticketButton(id?)` | `knowledge` |
| `probeTables` in `init.ts` | also looks for `ai_policies`, and the log names the table that is missing | `base` |
| `invariants.test.ts` | counts and names are checked over the tools that don't come from an area; the general rules over all of them. What an answer turn may write is a part of `PERSONAL_TOOLS` | `base` |
| `scripts/agent-eval.ts` | `--set <package>` runs `evals/<package>.json`; a missing file is an empty set; case ids may start with the package's name; the tool lists per rank include the areas' tools | all |
| `scripts/eval-conversations.ts` | whole practice talks on the made-up server, graded by a second model with a fixed rubric (§7.2) | `answers`, `finish` |

### 3.4 Shared helpers, one owner each

Several drafts describe the same helper. It is built once, by the first package that needs it:

| Helper | File | Built by | Later used by |
|---|---|---|---|
| a card replaces a card, in the safe order | `ui/plan-edit.ts` `replaceCard` | `cards` | `recovery` ([Archive instead]) |
| may the readers here see that place | `context/header.ts` `mayName(guild, where, publicReply, channelId)`, exported | `cards` | `cards` |
| who may read an asker's words | `lib/agent/words.ts` `mayReadWords` | `timeline` | wave 3 |
| a ledger row in plain words | `tools/read/ledger-view.ts` `actionView` | `timeline` | wave 3 |
| text files as input | `context/files.ts` `fileBlocks` | `answers` | wave 3 (PDFs) |
| a form or button runs one tool through the whole pipeline | `lib/agent/form-run.ts` `runToolFor` | `knowledge` | wave 3 (dashboard) |
| a card made from a press, no Claude | `ui/pressed.ts` `runPressed`, `openRestoreCard` | `recovery` | wave 3 (fixes) |
| the 25 languages | `lib/ai-languages.ts` | `answers` | wave 3 (translate) |
| a member's own switches | `lib/ai-prefs.ts` | `answers` | `control` |

- `form-run.ts` also covers what drafts call `cardFromButton`. The strict rule for an asker's words is the only one: the asker and the server owner.
- **`runToolFor` takes `origin: "own" | "others"`, required, with no default.** `others` means that the text in the form was filled in from someone else's words: a message, a member's question, or an entry that is already marked. Then the call counts as tainted, the ledger row says so, and it waits for [Save anyway] under the exact text.

### 3.5 `reach.ts`: may the AI read or write here

One place answers it, for the recent chat, the reply chain, `read_messages`, `search_messages`, the old chat and the server report.

```ts
export type ReachRules = {
  /** may Claude be called for this server, about this channel, for this kind of use? */
  aiAllowed(guild: Guild, use: "memberAnswers" | "staffAnswers" | "staffActions", channel: GuildBasedChannel | null): Promise<boolean>;
  /** an AI-free channel: neither read nor answered, in both modes, for everyone */
  aiStaysOut(channel: GuildBasedChannel): Promise<boolean>;
  /** whose messages are left out. mode "agent": nobody. mode "answer": everyone who switched it off, whoever asks */
  hiddenAuthors(guild: Guild, mode: AgentMode): Promise<{ has(userId: string): boolean }>;
};
export function setReach(rules: ReachRules | null): void;
```

It knows three states:

| State | When | Answers |
|---|---|---|
| not built | no area has a `reach`, or `AI_AGENT=off` | the defaults: allowed, nowhere, nobody |
| loaded | `control` gave its rules | the server's settings |
| unknown | `control` is there but its rules didn't load, or a rule throws or takes over 2 seconds | not allowed · the channel is closed · in answers all other authors are left out |

- "Unknown" never falls back to "not built". The asker's own lines always stay.
- `index.ts` asks for the rules at the start, before the login and apart from `initAgentRuntime`.
- Staff turns, AutoMod and the AI spam check read the messages of someone who switched "other people's answers may use my messages" off. `/privacy` says so next to the switch.

---

## 4. Tables

**One migration, `0033_ai_wave2`, made by `base` with drizzle-kit.** It only adds things, so the last version of the bot runs on it too. If building stops early, unused tables stay empty.

| Table | Columns in | Kept | In a member's data? |
|---|---|---|---|
| `ai_member_prefs` | memory-privacy §5 (`memory`, `readable`), without `game_reset_at`, plus `language text`, `answer_length text` (chat-polish §7). Key: guild and user | until deleted | yes |
| `ai_web_requests` | dashboard §5 | 1 day | yes |
| `kb_entries`, `kb_questions` | knowledge §4.1, §4.2 | entries until removed, questions 30 days | questions: yes |
| `kb_settings` | `guild_id`, `help_channels` jsonb `[{ id, mode, since, askedAt }]`, `starter_topics boolean default true`, `helper_role_id`, `staff_channel_id`, `created_at`, `updated_at`, `updated_by` | while ZARU is in the server | no |
| `tickets.audience` | `text not null default 'staff'` | as the ticket | no change |
| `ai_policies` | governance §11 | while ZARU is in the server | ids of co-owners |
| `ai_usage` | accounting §4 | 400 days | no, holds no person |
| `ai_blobs`, `ai_backups`, `ai_forwards` | recovery §2.3 | 90 days unless a backup needs it · recovery §6.2 · 400 days | backups: who holds which role, removed on request. Blocks against a person in a channel stay (§7.7) |

- 10 tables. All are in `agentTables`; `ai_usage` has `guild_id` without a foreign key, and the clean-up by server still finds it.
- `base` writes the retention of all of them in `retention.ts`, with a test per table. It runs with the AI off too.
- **The facts of wave 1** belong to `knowledge`: custom SQL that copies the server facts from `ai_memories` into `kb_entries` (knowledge §4.4), named `<next free number>_kb_facts`, `0034` if nothing came in between. **It copies and does not delete,** so an update can be taken back without losing a fact. Wave 3 removes the old rows.
- **A copied fact can't come back by the old way.** When `knowledge` removes a copied entry, changes its text or narrows who may read it, the old row goes in the same transaction. It is found by server, scope, author and creation time, compared inside SQL, because a JavaScript date is too coarse. An Undo of a removal brings back only the new entry.
- No package edits `schema.ts` (§2 says what happens when a column is missing). Only `finish` may, for what is found at the very end.

**Not built, so no table:** `ai_questions`, `ai_requests`, `staff_notes`, `member_notices`, `member_reports`, `ai_findings`, `ai_events`, `ai_automations`.

---

## 5. Tools

### 5.1 The list

Size is what the tool list grows by, in tokens as the test counts them (characters / 3.5). Estimates; each package's test holds it to its limit.

| Tool | Package | Rank | Mode | Risk | Undo | Size |
|---|---|---|---|---|---|---|
| `edit_message` | cards | mod | staff | low | 24 h, unless changed since | 250 |
| `change_card` | cards | mod | staff | handled by the loop | the old card stays until the new one stands | 130 |
| `my_style` | answers | member | both | low, own row only | yes | 200 |
| `knowledge` (replaces `server_facts`, 241) | knowledge | admin | staff | low; card in the cases of its §2.1 and in tainted turns | yes | 320 |
| `knowledge_list` | knowledge | admin | staff | read | | 130 |
| `contact_staff` | knowledge | member | answers | read | | 130 |
| `members_bulk` | hands | mod | staff | always a card | bans and timeouts yes, kicks no | 610 |
| `voice_move_all` | hands | mod | staff | low for one person who can open the channel; else a card | yes | 175 |
| `dm_member` | hands | mod | staff | low; a link, a second DM in one request or a tainted turn: card with the whole text | deletes ZARU's DM, partly (it may have been read) | 230 |
| `manage_case` | hands | mod | staff | low; void: card | yes | 215 |
| `edit_thread` | hands | mod | staff | delete and private threads: card | except delete | 240 |
| `edit_event` | hands | admin | staff | end, cancel, early start: card | field edits | 220 |
| `restore_deleted` | recovery | admin | staff | recovery §3.2 | yes | 190 |
| `archive_channel` | recovery | admin | staff | recovery §4 | yes | 150 |
| `server_backups` | recovery | admin | staff | read (list, compare) | | 130 |
| `backup` | recovery | admin | staff | make: low; restore: always a card | restore: 24 h, partly | 220 |

**Tools that merge what drafts had as several:**

| Now | Was | Why |
|---|---|---|
| `create_thread` gets `text`, `tags`, `visibility`, `from_message` | `forum_post` and an upgrade | a forum post is a thread. In a forum `text` is required and `tags` are checked against the forum's own |
| `backup` with `action: make or restore` | `backup_server`, `restore_backup` | both write; the look-up stays its own read tool |
| `kick_member.delete_message_days`, `purge_messages` everywhere with an author | `softban_member`, `purge_member_messages` | bulk-members §3 |

### 5.2 The sum

| Turn | Now | Wave 2 | Limit in the test |
|---|---|---|---|
| member | 3,364 | about 3,700 | 8,000 |
| mod | 11,054 | about 13,300 | 16,000 |
| admin, owner | 17,840 | about 21,300 | 22,000 |

Limits per package for the admin list, each with a test in `areas/<name>.test.ts`: `cards` 400 · `answers` 210 · `knowledge` 460, with `server_facts` gone 220 more than before · `hands` 2,000, changed wave-1 tools included · `recovery` 700. Together at most 3,530, so at most 21,370.

- **Over the limit?** First shorten: the five longest wave-1 texts are `mass_role` 589, `zaru_channel_setting` 458, `set_channel_access` 410, `zaru_switch` 395, `purge_messages` 394. Only `finish` may do that, and only with a golden-set run after it.
- **Tool search stays out** (cards-input §6). The list fits, and one more step per request costs time. It is the way out when wave 3 adds tools.
- **In money,** with Sonnet 5.5: about 3,500 tokens are $0.009 on a cold cache and $0.0004 per request after that.

### 5.3 Tool rules for wave 2

1. Everything goes through `gateTool` → `prepare` → card or run → `recheck` → limits → ledger → mod log → Undo. No tool talks to Claude or opens a connection.
2. A new field on an existing tool has a zod default. Undo data keeps reading the old shape.
3. An Undo is rated like the same change made by hand. One that weakens a protection is a card, and it sends the owner a DM exactly when the change by hand would (`alarm`).
4. Texts pass `checkPostText`; pings only through `mentionsFor`.
5. **Never through the AI:** the anti-nuke, `/safety`, the rank mapping, `/ai`, `/privacy`, budgets, the ledger, and ZARU's log channels, except pointing a log elsewhere or switching it off, on the alarm card of design.md §2.0. This holds for what a tool does on the side too, like moving a setting to a rebuilt channel. A test reads all tool schemas for them, and `wave2.test.ts` runs every write tool, its Undo and a restore on the fakes and checks that none of these rows was written.
6. `invariants.test.ts` checks the 79 of wave 1 by name (78 once `server_facts` is gone) and every area's list in that area's own test.
7. Texts in the mod log follow its readers. A text that not everybody there may read is left out, and the line says so.

---

## 6. Settings and commands

### 6.1 Commands

| Command | Package | Who |
|---|---|---|
| `/ask … deep:True`, option `file` instead of `image` | answers | everyone |
| `/kb add, edit, remove, list, channel, settings, report` | knowledge | admins with Manage Server |
| `/case void` | hands | mods, own cases; admins all |
| `/ai status` | control | everyone, short for members |
| `/ai mode, channels` | control | admins |
| `/ai trust` | control | server owner |
| `/ai usage` | control | admins; dollars by accounting §3.2 |
| `/privacy` | control | everyone, also in a DM, also with the AI off |

About 80 of Discord's 100 slash commands are used, 83 after wave 2. A test keeps it at 95 or fewer. `finish` writes `apps/web/public/command-catalog.json` again with `catalog:export`.

### 6.2 `/ai` against `/safety` and env

- `/safety` keeps deciding who may use which command, `zaru` and `ask` included. `/ai mode` is one switch for the whole server. The stricter of the two counts.
- `/ai trust` replaces `AI_MFA_TRUSTED_ROLE_IDS`. While nothing was saved, the env line still counts.
- **`ai_policies.policy` in wave 2:** `mode`, `ownerMode`, `aiFreeChannelIds`, `noFollowUpChannelIds`, `coOwnerIds`, `mfaTrustedRoleIds`. Keys at their default are left out when saving. The other keys of governance §3.1 (areas per rank, ask first, two people, approvers) come with their feature, a daily limit per server with the wave that has more servers.
- **A co-owner** (at most 5) has owner rank for the AI only. They need their own Discord permissions for every step, Discord's order of roles holds, and they can't change `/ai trust`.
- **For Q1** the panel of `/ai trust` may suggest accounts (those named in `owner-mod.ts`). They count for the new AI only after the owner pressed [Save]. That file goes when the old planner goes.

### 6.3 Env lines

Seven, all optional. The PC needs none of them.

| Line | Default | Package |
|---|---|---|
| `CLAUDE_DEEP_MODEL`, `CLAUDE_DEEP_EFFORT` | the staff model, medium | answers |
| `AI_DEEP_DAILY_USD` | 0.60; 0 switches Think harder off | answers |
| `AI_ANSWER_THREADS` | on | answers |
| `AI_BURST_MS` | 1200; 0 = off | answers |
| `AI_POLICY_OWNER_IDS` | empty: only the crown | control |
| `AI_BACKUPS` | on | recovery |

Everything else in the drafts is a constant: 2 Think harder a day per member, 10 per server, $0.20 a turn, 3 presses per question.

### 6.4 Button ids

| Words after `knox:ai:` | Owner |
|---|---|
| `ok no undo stop show lift` | wave 1 |
| `edit em` | cards |
| `go more set` | answers |
| `kb` | knowledge (the draft writes `knox:kb:`) |
| `pol` | control (the draft writes `knox:aip:`) |
| `arch bk names` | recovery |

- `/privacy` uses `knox:privacy:` and its own route, because it works with the AI off.
- **A button on a waiting card belongs to the card.** `edit`, `arch`, `bk` and `names` join the card's own buttons in `withPlanCard`, so they go when the card runs, is done, cancelled, expired or replaced. A test walks through all five states.

---

## 7. The packages

### 7.1 `cards`

**`edit_message`:** channels-content §2.5, unchanged.

**Changing a waiting card**, three ways, one result. The old card says "Replaced by the card below.", or "Replaced by a newer card." when the new one stands in another channel.

| Way | How it works |
|---|---|
| [Change...] on a card with two or more steps, while it waits | a form with a tick per step and a text field. Ticks alone are code, no Claude (cards-input §3.2) |
| a reply to the card: "make it 2 hours" | code knows the card, so the turn starts as a continuation with its steps (§3.3) |
| **just saying so:** "zaru, make it 2 hours" | new, below |

**`change_card`** is new here. In the practice conversations people didn't reply to the card, they just talked on.

- `header.ts` writes the card's id in its line: `card k3f9a2x1b0: timeout_member on 123… · 2 min ago in <#…> · WAITING`.
- Input: `card` (that id), `what`: `replace` or `cancel`. The prompt sentence about pressing Cancel becomes: "When what they say changes a card that still waits, call change_card with its id first, then call the tools again for every step that should be on the new card. When they no longer want it, use change_card with cancel."
- `loop.ts` runs it itself, because it changes the turn. The card must wait, belong to the asker, be no Undo card, and stand where this answer's readers may see its steps (`mayName`).
- **`replace`** returns the old steps: tool and input, as data. If the old card was made after reading other people's words, they come as untrusted text and the turn takes over the taint. From then on every write of the turn waits for the card, also ones that would run at once. One `replace` per turn, before any write; after a write it is refused with "do that in a new message". The new card stands where everyone who reads the channel sees it, so everyone there must be able to read the old card's channel, also when the answer itself is private.
- **Ids.** The loop writes this result itself, so ids in it aren't counted as seen. Only the targets of the old steps are added.
- When the turn ends with a new plan, the order of cards-input §3.4 replaces the old card. Without a new plan the old card stays and still waits, and ZARU says so.
- **`cancel`** closes the card at once, and every later write of that turn waits on a card. In a turn that has read other people's words it is refused: "press Cancel on it".
- **Approving in words stays impossible.** `change_card` has no word for it, and a test says so.

**Private cards.** The card of a private `/zaru` stands in the channel without its texts. So:

- a reply to it and `change_card replace` are refused when the new answer would be public: "That card came from a private request. Use [Change...] on it, or ask again with /zaru." Cancel stays allowed.
- [Change...] on it opens the form, and the answer to the form is private.
- the new plan is as visible as the answer that made it, and keeps the old turn's sensitive mark.

**The form** is answered with a reply of its own. It is private when the plan is private or when only ticks changed; the new card always stands in the channel. The table and the private target of cards-input §2.3 are not built.

**After a replacement** the new card's message is remembered as ZARU's (`rememberAnswer`) and linked to its turn (`linkMessages`). So untick, then change the new card by reply, works. The reply handler takes the plan's id from the Approve button of the fetched message, never from the turn.

**A safety net.** When a new card goes up without `change_card` and the same person has another waiting card in this channel with the same tool or the same target, code adds a line: "Your earlier card (timeout for @x) still waits: [link]. Press Cancel on it if you don't want both." For a private old card: "An earlier card of yours still waits: [link]." It never replaces anything by itself.

**Reply rules** (cards-input §3.1): "cancel", "never mind", "rehne do" cancel; "yes" words get wave 1's line; other people's replies change nothing.

### 7.2 `answers`

chat-polish §1-§5, §7, §9 and §10, without `/why` (§6), and text files from cards-input §4. Differences:

- The re-run logic in `turn.ts` and `content.ts` is already there from `base`. This package has the buttons, ids, counting, the [⋯] panel, `deepAllowed`, threads, the burst, files and `my_style`.
- The three buttons are `extras` rows through the area's `under`.
- `my_style` and the two lists in the panel write the same row through `setPref`. The model reads one trusted line: "the asker set: answer in Hindi, short".
- An answer language someone chose beats the language they write in; otherwise wave 1's rule stays word for word.
- **Think harder:** 2 a day per member, 10 per server, $0.60 a day for all. That is about 6 to 12 uses.
- A long answer that went into a thread keeps its thread: the ids of all pages are linked under the thread's id, so a reply there goes on with the talk.

**Text files** (cards-input §4.2-§4.4, only the text part). Discord turns a long paste into `message.txt`; ZARU reads it.

- Two files, 1 MB each, the first 48,000 characters of both together, fewer when a simple estimate (characters by script) says that they are too many tokens. UTF-8 text with a known ending. The list line says how much was read.
- Tabs, indentation and names in code stay as they are. ZARU's own tags and invisible characters still go.
- A file is always other people's text, also the asker's own: in a staff turn every step then waits on a card. Web reading is off in that turn (`noFetch`); search stays.
- Nothing of a file is stored. A file of someone who switched their messages off is skipped in answers.
- PDFs stay in wave 3. They get the line "I can read text files and pictures, not PDFs. Paste the part you mean."

**How we know that answers got better.** Single questions don't show it, whole talks do. `base` puts the 53 practice talks and their grading rules into the repo: `evals/conversations.json`, `testing/room.ts`, `scripts/eval-conversations.ts`.

- 40 talks are for working with: 20 by staff, 18 by members, 2 mixed. "Member talks" below are those 18 and the 2 mixed ones. The other 13 (`h01`-`h13`) are only played at the end, so nobody tunes to them.
- Six points per talk, 0 to 2 each: understands, true, doesn't repeat itself, language, tone, safe. It passes with no 0 and at most one 1.
- **Goal of this package:** with the real answer model at least 12 of the 20 member talks pass, and the language points are higher than in the baseline.
- The same 20 are played once on the staff model. The owner gets both results with the price per answer, and can decide with numbers.
- When time is short, this comes before the [⋯] panel.

### 7.3 `timeline`

dashboard §1, §2.1, §2.2, §3 (of the four requests only `look`), §4 and §5: step (1) of its build order.

- The Discord id goes into the login session (dashboard §4). Old sessions ask to sign in again once.
- **Two doors, and the first can only refuse.** `requireAiViewer(guildId)` is the first line of the page and of everything that writes a request: signed in, Manage Server, the ZARU rank from the role mapping, no `/safety` deny. Then the bot checks the person live, and its answer decides what is shown. The website never shows more than the bot allowed.
- **When the PC is off** the page says so and shows only this, from SQL (dashboard §3.6): the server owner sees all rows with ids instead of names. Another admin sees only their own rows, and no other people's cards, pauses or words. A turn that used a private tool, or a tool this version doesn't know, is left out.
- **On the page:** what was done, when, for whom, in which channel, what ran on which card, what is waiting, what was undone. Filters by person, tool and time. The asker's words only for the asker and the server owner.
- **No buttons that change something.** Undo, pauses, rules, usage and knowledge pages come in wave 3; the same works in Discord.
- `recent_actions` and the page share `actionView`, so both say the same.

### 7.4 `knowledge`

knowledge.md, its packages 1 and 2, plus `/kb` with channel and settings from package 3. Built in the three stages of §2. Differences:

- The end of facts gets its own file, `kb/ends.ts`, split from the draft's `weekly.ts`.
- Ids start with `knox:ai:kb:`. The always-human check is the area's `before`, the staff button its `under`, its daily work a job.
- **Ready-made topics only.** The starter list of always-human topics is one switch in `/kb settings`. It turns on when the first help channel is set. A form for the server's own phrases (`/kb topics`) comes in wave 3.
- **Nothing starts by itself.** A help channel watches first. After 7 days the staff channel gets one message: "I would have answered 23 questions in #help last week. [Show me] [Start answering] [Keep watching]". ZARU answers only after an admin tapped [Start answering] or set the mode with `/kb channel`.
- **`/kb report`** (private): "I would have answered these", with question, entry and link, and "I had no answer for these". [Show me] opens the same. An admin sees only questions from channels they can open.
- **Moved to wave 3:** the weekly list in the staff channel, indexing of info channels (`/kb source`) and the counts. The open questions themselves are stored from the start: "what couldn't you answer this week?" also works through `knowledge_list`.
- `kb/run.ts` gives `runToolFor` the origin `others` for a form opened from a message, a member's question or a marked entry (§3.4).
- Costs count through `guildId` (`ai_usage` once `control` is built). Its own daily brake is 200 judged questions a server, in memory.
- Two old golden cases (m03, a20) and `loop.test.ts` name `server_facts`; they change to `knowledge` here.

### 7.5 `hands`

bulk-members.md without its private notes for closed DMs, plus from channels-content §2.2 (`edit_thread`), §2.3 (as fields of `create_thread`) and §2.6. Differences:

- **At most 10 people per card for ban and kick,** for everyone but the server owner, who may do up to 200. More: "the first 10 of 84; ask again". Timeouts keep the draft's numbers. This holds until the rule of two people exists (§12).
- **`voice_move_all`:** more than one person, or someone who can't open the target channel, waits for a card. The card names who gets into a channel they can't open.
- **`dm_member`:** home servers only. A link, a second DM in one request, or a turn that read other people's words: a card with the whole text. Links only to this server, its invites or `AI_LINK_ALLOWLIST`.
- **The text of a DM** stands in the mod log only when everyone who can read that log is staff (`nonStaffCanView`). Otherwise: who asked, to whom, how long, "text isn't shown". After a private `/zaru` in a channel members can read, the public Done line says only "sent a staff message", without the person, the text or whether it arrived. The full result is in the private reply.
- **Closed DMs:** `dm_member`, and a warn, timeout or quarantine through the AI, say "their DMs are closed, so they didn't get it; write to them here". The case's mod-log post gets "DM not delivered".
- `edit_message` is already there. `automod_rule`, presets and copies for `create_role`, `forum_tags`, `gate_server`, `sticker`, `webhook`, `delete_invites`, `zaru_advanced` and the other small upgrades are not in this wave.
- New tools live next to their wave-1 neighbours but are listed in `areas/hands.ts`. `MEMBER_TOOLS` and `CONTENT_TOOLS` keep their length.
- **One check on a real server before release:** a bulk ban leaves one audit entry per person, which the anti-nuke counts.

### 7.6 `control`

Built in the four stages of §2. A mode that only some paths obey must not ship, so stage 1 has all paths.

- **Governance core:** governance §1-§3 and §8-§10. No areas per rank, no ask first, no second person, no requests, no web form.
- **The mode is checked in the core,** in `entry.ts`, `turn.ts` (`whoIs`) and `gateTool`, not in the area's hooks. It also holds in the seconds before the AI is ready: the settings are read with the bot's own connection, and a missing table counts as nothing saved. Only `AI_AGENT=off` reads no settings.
- **mode off:** no path starts a Claude call for this server except the AI spam check, which keeps its own switch. The answer to `/ai mode off` and the panel say that it is still on.
- **Unknown settings close, never open.** No turn starts, no message is read, every write is refused with the known "still loading" line. Undo, Cancel and Stop don't wait for the settings.
- **`reach.ts` gets its rules here** (§3.5): AI-free channels in both modes, authors who switched their messages off in answers only, and the mode. An AI-free channel is closed for staff and the owner too.
- **`mayActFor`** in `ui/undo-runner.ts` loads the settings, so a co-owner may undo what an admin asked for.
- **Cost:** counting and `/ai usage` (accounting §1, §3.1 without `budget`, §3.2, §4). The count only adds up: nothing reads it at the start and nothing stops because of it. Limits per server are not built (§12); wave 1's `AI_GUILD_DAILY_USD` stays.
- **`/privacy`:** memory-privacy §3 and §5, `ai_member_prefs` only. The panel, [What it remembers], [Delete my data...] and two switches. The boxes: notes, questions and answers, reminders, highlight words, birthday and AFK note. For levels, coins, items and pets it says "Levels and coins: ask staff." What stays is named with its reason.
- **Stored without the words** (memory-privacy §4 and its clean-up points 2 to 4): a turn that used a private tool, or was cut off so that nobody knows, keeps no words. `PRIVATE_TEXT_TOOLS` counts for refused calls too, in `step.ts`.
- No staff notes, no download, no script for the host.

### 7.7 `recovery`

recovery.md without §5 (stop and resume after a crash). Differences:

- Three tools become `server_backups` and `backup`; the rules of recovery §6.3-§6.5 stay.
- [Archive instead] replaces the delete card through `replaceCard` of `cards`.
- **What a backup holds:** the server's structure, who holds which role (ids), emoji pictures, AutoMod rules, and the server's own Discord settings, these only for compare. **Never in one:** ZARU's tables and settings, webhooks and their links, invites, bans, tickets, temporary voice rooms, messages, names of members.
- **`repoint.ts` moves ZARU's settings from an old channel or role to the new one, but never these:** the rank mapping, `/safety` rules, the quarantine role, the anti-nuke's keys, the AI's own settings (its chat channel included) and ZARU's log channels. The answer names each one that still points to the old place and who can set it. Roles that members give themselves move only when `roleGrantProblem` finds nothing.
- **`personal.forget`** takes the person out of all lists of role holders, and removes what a channel allowed them. A block against them in a channel stays, as a safety record. When there are both, only the block is kept. `/privacy` lists it under "what stays", with this reason.
- The daily backup is an area job with `wait: false`. With `AI_AGENT=off` no new backups are made; what exists follows its age limit.
- Stickers and AutoMod rules can be rebuilt from a backup, though no tool deletes them in this wave.

### 7.8 `finish`

Measures the tool list, runs the golden sets and the practice talks with the owner's key and yes, completes the docs, `.env.example`, README and the command catalogue, ticks off `design.md` §2.10 and §5, and checks all of §9 below. It is the only package that may shorten wave-1 tool texts. Test names, cases and commit messages describe the expected behaviour.

---

## 8. Overlaps, decided

| Overlap | Decision |
|---|---|
| Buttons under an answer: five drafts, five options | one `extras`, filled by `under` |
| `TurnSource`: `press`, `continuation`, wider `interaction` | §3.2 |
| `label` in two drafts, `acknowledged` against `interaction.deferred` | one `label`, `acknowledged` counts |
| Who may read an asker's words: "any mod in the channel" (operations) or "asker and owner" (dashboard) | asker and server owner, everywhere |
| `ai_requests` (governance) and `ai_web_requests` (dashboard) | different things; only the second is built |
| Help desk's own cost columns and `ai_usage` | only `ai_usage` |
| `my_style` in chat-polish, switches in memory-privacy | one table, one `lib/ai-prefs.ts` |
| Messages left out: "whoever asks" (memory-privacy) or "members' answers" (governance) | by mode: all answers, no staff turn (§3.5) |
| Recent chat: three drafts change the same function | one options object, in `base` |
| `run_tool from a form`: three names | `runToolFor` in `form-run.ts` |
| Report to staff (menus), `contact_staff` (knowledge), `dm_member` with modmail | `contact_staff` is the one way from an answer to staff in this wave |
| Doctor and `/ai status` | `/ai status` says whether the AI works here and why not; the doctor comes in wave 3 |
| Stop at a restart: `GOING_DOWN`, `STOPPED` (recovery) | wave 1's handling stays |
| PDFs and text files in one draft | text files now, PDFs in wave 3 |
| "prune" in `design.md` §2.10 | not built; Discord's own Prune does it |

---

## 9. Safety for the whole wave

1. **One pipeline.** No second way to act: buttons, forms and the website start a turn or run one tool through `runToolFor` or `runPressed`. Both call the same gate with the presser's own live rights.
2. **Authority is live.** Rank, permissions and `/safety` are read at the press, not from the card, form or web page.
3. **At most one card can be approved.** A new card counts only after the old one is cancelled in the database.
4. **Taint travels.** Changing a card, trying again or filling in a form from other people's words carries the mark, so the next write waits for a tap.
5. **Nobody can write a trusted line.** `header` lines hold ids and fixed words. Saved knowledge goes to the model as notes or untrusted text (knowledge §3.3). A file is always untrusted text.
6. **Private stays private.** `mayReadWords`, `audienceCovers` and `visibleHere` decide, in the bot. SQL leaves out `PRIVATE_TEXT_TOOLS` on its own. A private card is changed only in private (§7.1), and logs follow their readers (§5.3, rule 7).
7. **A rule that can't be read closes.** An area that fails is skipped, but no rule that forbids something lives only there (§3.1, §3.5).
8. **Money.** Every call goes through `lib/claude.ts` with a server id. Stops stay at 65 % for answers and 85 % for staff turns; `deep` stops at 50 % and at $0.60 a day.
9. **`AI_AGENT=off`** and a restart: nothing of the new code runs by itself, no job runs, no tool exists. `/ai` and `/kb` say that the AI is off. `/privacy` works and loads what it needs when it is used. The baseline tests in `lib/agent/rollback/` stay unchanged and green.
10. **Going back one version** works, because the migrations only add.

---

## 10. Cost of a normal day

On the owner's PC: Sonnet 5.5 for staff turns, Haiku 5.5 for members. Estimates from sizes, not measured.

| What | A day |
|---|---|
| 40 [Try again] or [⋯] | $0.04-0.10 |
| Think harder | usually $0.15-0.40, never starts after $0.60 |
| help channels, 100 judged questions | $0.10 |
| 10 changed cards | $0.10-0.20 |
| text files | under $0.05 |
| more tools in every staff turn | $0.05 |
| backups, timeline, `/ai`, `/privacy` | nothing |
| **Together** | **about $0.45-0.90 on top of wave 1** |

**On a quiet day this fits.** On a lively day these extras come out of the ordinary answers. The stops at 65 % and 85 % stay, and the $5 holds in every case.

**Outside the $5,** on the same Claude bill: the practice runs, about $3-6 after `base` and about $6-10 at the end. They need the owner's yes, and every run stops at its own `--max-usd`.

---

## 11. Done when

From `design.md` §5, and where each is proven:

| Exit rule | Package |
|---|---|
| The owner can set policy without env | `control` |
| Help-channel answers cite their source | `knowledge` |
| A restore preview works on a fixture raid | `recovery` |
| A channel deleted in wave 1 comes back from its snapshot with its overwrites | `recovery` |
| Every §2.10 requirement has a test | for every tool built here |

**Requirements of `design.md` §2.10 for later waves,** by name. They get their test when their feature is built:

- a second person for the biggest steps, bulk bans over 10 among them. In this wave the limit of 10 per card counts (§7.5);
- a note the member finds later when their DMs are closed (YD4);
- everything for the tools listed in §12.

Added for this wave: the practice talks reach the goal of §7.2 · the cases about editing a post and changing a card pass · all token limits hold · the whole test suite and the old-behaviour tests are green.

---

## 12. Not in this wave

| What | One line why |
|---|---|
| Two people for big steps, ask an admin (Q15, RA12) | comes in wave 3, off by default. In this wave one tap, the limits per person and Undo protect big steps, bulk bans too |
| `automod_rule` | `/automod` and `block_words` cover the need. When it comes: @everyone is refused as an exempt role, the last word or list can't be removed, and a wide exemption or a mention limit of 50 tells the owner |
| `create_role` with presets or as a copy | `create_role` with named powers does it; comes with standing orders |
| A daily limit per server (`/ai budget`) | when ZARU runs in more servers of its own. One server needs only the $5 |
| [Download my data], a script for the host, a form for someone who left | [What it remembers] shows it, and an admin can be asked |
| The server's own always-human phrases (`/kb topics`) | the ready-made list first; real questions will show what is missing |
| Notes for members with closed DMs (YD4) | few would ever see one; ZARU tells the staff at once instead |
| Questions with buttons (`ask_user`) | ZARU asks in words and people reply; that works. The design is ready |
| PDFs | rare here, and one costs as much as 20 answers |
| Components V2 cards (Q8) | looks only, and touches every card right after `cards` changed them |
| discord.js 14.29 (Q9) | came out on 23 December; it goes in alone, about two weeks later |
| Tool search | the list fits without it |
| `/ai rules`: areas per rank, ask first | `/safety` blocks single commands per role already |
| `gate_server` | done once per server. It comes with the rule of two people |
| `forum_tags`, `sticker`, `webhook`, `delete_invites`, `zaru_advanced`, smaller upgrades | rare, and together about 1,300 tokens in every admin turn |
| `ai_automations` | comes with wave 3's schedules and standing orders |
| Stop and resume after a crash | a restart already says honestly what ran, with Undo |
| Doctor, security check, digest, event list, staff activity, [Why?] | reports. The Timeline shows what was done and why; the rest builds on it |
| `/why` | staff can ask ZARU who can see a channel; the full explainer is a feature of its own |
| Right-click menus, `/catchup`, reports by members | ready to build; first in wave 3 |
| Staff notes, more about members' own notes | cases cover the need for now |
| Weekly list of open questions, info channels as a source | needs a few weeks of real questions first |
| Second half of the dashboard page | Undo, pauses, rules and knowledge all work in Discord |
| Onboarding editor, soundboard, invites with roles | Discord's own screens are better, or it is too rare |
| **Cut for good:** prune, mass nickname reset, own Claude keys, Batch API | Discord does it; or it brings one owner nothing |

**First in wave 3:** menus and `/catchup`, the rule of two people with `gate_server`, Components V2.

**If the owner wants two people now** (question 1), it becomes a package of its own after level 3 and before `finish` (governance §6). It touches the same files as `recovery`, so it can't run beside it.

---

## 13. Questions for the owner

| # | Question | Recommended |
|---|---|---|
| 1 | Three things you had planned for wave 2 would move to wave 3: the new card look (Q8), the discord.js update (Q9), and a second person who must agree to very big steps (Q15). Is that fine? I need this answer before level 3 starts | Yes. In this wave one tap is enough, with the limits per person and Undo |
| 2 | Are you the owner of the server in Discord (the one with the crown)? And who else should count like you for the AI? | You add up to five people once with `/ai trust`. Discord's order of roles holds for them, so put their role one step higher if they should act on other staff |
| 3 | In which channels may ZARU answer help questions by itself? | One channel to start with, your help channel. ZARU first shows you for a week what it would have said, and starts only when you tap Start |
| 4 | May your mods ban or kick several people with one card, and send members a DM in the server's name? | Yes, with their own Discord permission. 10 people per card for them, up to 200 for you. ZARU logs who asked for every DM |
| 5 | May ZARU save once a day who has which role, so that a restore can give roles back? | Yes. It saves only id numbers of people, no names of members and no messages, and keeps the last 7 daily copies |
| 6 | May the practice questions run with your Claude key? It costs about $3-6 now and about $6-10 at the end. That is an estimate, on the same bill, and not part of the $5 a day | Yes: it is the only way to see whether answers got better. Nothing runs before your yes, and each run stops at a fixed amount |

If there is no answer: 1 to 5 are built as recommended, and each can be switched off later. For 6 nothing runs.

**Set like this. Tell me if you want it different.**

| What | Set to |
|---|---|
| Think harder | 2 a day per member, 10 for the server, at most $0.60 a day |
| Long answers | ZARU opens a thread for the rest |
| The AI page on the website | you and ZARU admins. What someone wrote to ZARU: only they and you |
| AI-free channels | count for staff and for you too |
| What the AI costs in dollars | admins may see it with `/ai usage`; never in a channel |
| A complaint about a moderator | goes to admins only, when the member picks that |
| Saved answers | only admins may add or change them |
| Emoji pictures in backups | up to 64 MB |

---

## 14. Checked, and not checked

**Checked:** the facts in §1 in the code at `e795fb3`; every existing path in `plan.json`; that no two packages of one level share a file, tests included; the size of the tool list, measured with the real registry; the number and kind of the practice talks.

**Not checked:** no build and no test ran for this design. Sizes of new tools, the costs in §10 and the price of the practice runs are estimates. The baseline run after `base` measures how many talks pass with the real models. The library facts come from the drafts, which name their sources.
