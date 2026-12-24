# Wave 2 draft: the dashboard AI page

What ZARU's AI did, with Undo; what it costs; who may use it; what it knows. All in the website people already use.

Read against the repo at `d1b7001`, where wave 1 is committed, and against the other drafts. No bot or website code was built or tested. Paths are relative to `apps/bot/src/` unless they start with `apps/` or `packages/`.

These files next to this one belong to the design, in `dashboard/`: `additions.css` (the new styles, ready to append) and `mock-timeline.html`, `mock-usage.html`, `mock-knowledge.html` (pages made with the real `globals.css`). The names and numbers in the mocks are made up.

---

## 0. One screen

| Asked for | What we build | Claude cost |
|---|---|---|
| Timeline with Undo | `/dashboard/<server>/ai`: every step the AI ran, grouped by request, with [Undo], [Undo all] and "undo everything from this person" | $0 |
| Holds | on top of the timeline: who is paused and why; the server owner can lift it | $0 |
| Usage | `/ai/usage`: the numbers of accounting's `/ai usage`, 30 days | $0 |
| Policy | `/ai/rules`: the settings of governance's `/ai`, with names instead of ids | $0 |
| Knowledge editor | `/ai/knowledge`: list, search, add, edit, remove; unanswered questions | $0; about $0.0005 per saved answer (knowledge draft, "also asked as") |
| Memory browser | on the same page: staff notes the viewer may read, and the owner's lessons, both read only. **Never a member's own notes** | $0 |
| How website and bot work together | one table as a letter box: the website puts a request in, the bot checks the person live and answers | $0 |

**Totals:** 1 new table, 4 pages, 4 kinds of request, 0 new AI tools, 0 new slash commands, 0 new Claude prompts, 0 new env lines, 0 new npm packages.

**The one idea that carries the page.** The website knows *who* is asking (Discord login). Only the bot knows *what they may do* (live roles, role order, channel access, `/safety`, 2FA, limits). So:

1. **The website never does an AI action itself.** It writes a request. The bot runs it through the same code as the Undo button and the `knowledge` tool: gate, risk, velocity, ledger, mod log, Undo.
2. **The website never decides what another person's row may show.** It asks the bot, which uses the same rule as `recent_actions`. The rule counts for pressing too: what you can't see, you can't undo here.
3. **No answer from the bot means no.** Nothing waits for later: a request that nobody took within a minute is dead.

**Rules kept**
- `AI_AGENT=off`: the bot never starts the listener. The pages open, say so, and every button answers "ZARU didn't answer".
- `lib/agent/types.ts` and `AgentStore` do not change.
- No AI tool can write anything of this page's settings (RA4).
- Cards are approved in Discord only. The page links to them.

---

## 1. Who sees what

**To open any AI page** a person must pass both:

| Check | By | How |
|---|---|---|
| Manage Server, and a ZARU admin | website | `canManageGuild`, then `checkRankMappingAccess` = "allowed", as the Permissions page does |
| no `/safety access` deny on `zaru`; for a save on Rules also none on `ai` | website | `commandDenied`, below |
| all of it, live | bot | `agentRankOf` ≥ admin, Manage Server, and `overrideDecision` isn't "deny" |

**`commandDenied`** is needed because Rules can be saved while the bot is off. It reads this server's `command_overrides` and answers in the same order as the bot's `overrideDecision`: a rule for the person beats a rule for a role, and deny beats allow. The server owner is never denied. An "allow" lets nobody in who isn't an admin.
- A rule for `@everyone` has the server's id as its role id and always counts. Discord's list of a member's roles leaves `@everyone` out.
- If a role rule could decide, the page fetches the roles with `getMemberRoleIds`, **for Administrators too**. Roles can't be read → "need-roles", and nothing opens or saves.

If the bot says no, the page shows only the bot's line. "need-roles" shows the Permissions page's text about signing in again. Mods don't get the page: they have the Undo buttons, "zaru, what did you do today?" and [Why?] in the log channel.

| | Server owner | Another ZARU admin |
|---|---|---|
| Their own requests | everything | in full, as long as they can still open the channels it is about |
| Other people's steps | everything | what was done, without words that were typed for it (`withoutTyped`, wave 1's rule), and only when they can open every channel it is about. Of an error only the word Failed or Refused |
| What someone wrote to ZARU | shown, 30 days, unless the request used a private tool (§3.4) | not shown |
| Someone's own reminders and notes (`my_reminders`, `my_memory`) | not shown | not shown |
| Staff notes | all | by `noteAccess`; a refusal is silent |
| Usage in dollars | yes | yes, whole server only, never per person (accounting) |
| Undo | anything | their own, and people of strictly lower rank; only steps this table lets them see |
| Lift a pause | yes | no |
| Rules | all | mode, and channels they can open (governance §1) |

---

## 2. What people see

### 2.1 Around every page

"AI" comes right after "Overview" in `DashboardNav`. Under the title: tabs **Timeline · Knowledge · Usage · Rules**, and one line that says how things are:

| State | Line |
|---|---|
| the bot answered | "ZARU is online." |
| nobody took the question in 2.5 seconds (row still `pending`) | "ZARU didn't answer. It is offline, or its AI is switched off. You can read what is here; the buttons need ZARU." The buttons are greyed out |
| ZARU took it but isn't done (`running`) | the page waits up to 8 seconds, "ZARU is still looking…". After that: "ZARU is busy. Reload in a moment." |
| this server has the AI off | "ZARU's AI is off in this server. Undo still works. [Rules]" |
| the bot is older than the website | "ZARU on the PC is older than this page. Update it first." |

The page's frame shows at once; the part that waits for ZARU follows (`<Suspense>`, "Asking ZARU…").

### 2.2 Timeline (`mock-timeline.html`)

The server owner's view:

> **Waiting for a tap in Discord**
> @mina · 3 steps in #staff · ends in 6 minutes · [Open the card in Discord]
>
> **Paused by ZARU's safety limits**
> @leo · since 13:52 · 11 bans in a minute · [Lift the pause]
>
> Who [Everyone] · What [Everything] · Since [7 days] · [Show]
>
> **@mina** in #staff · today 14:05 · [Open in Discord]
> ✓ Done · created the channel #event-hosts · [Undo]
> ✓ Done · gave Send Messages in #event-hosts to @Event Host · [Undo]
> ✗ Failed · give @Event Host to @riya: ZARU's role is below it
> [Undo all 2]

- **One box per request.** Steps of one card are together (`plan_id`), steps that ran at once are together (`turn_id`). These are exactly the two groups the Undo buttons know (`p` and `t`).
- **State words**, always a sign and a word, never colour alone: ✓ Done · … Running · ✗ Failed · ✗ Refused · ↩ Undone ("by @mina at 13:58") · "Kept" when Discord can't bring it back · "Undo ended" after 24 hours.
- **Filters** (in the address, so a view can be shared with another admin): who asked; everything, can still be undone, failed or refused; today, 7, 30 or 90 days. 50 steps a page, [Older].
- **A step that stopped part-way** says so ("✗ Failed · did 12 of them") and may still have [Undo] for that part. An Undo that didn't work: "✓ Done · an undo was tried and failed", with [Undo] while the 24 hours last.
- **Filtered to one person:** "Undo everything @leo asked for in the last [24] hours" → always one card in Discord, never at once.
- **"2 more are about channels you can't open."** Same as `recent_actions`. [Undo all N] counts only the steps shown.
- **Where:** "in #staff" and [Open in Discord] stand only where the bot says this person can open the channel. Otherwise the page says "in a channel you can't open or that is gone", never an id or a link.
- Own request, or server owner: a line "wrote: '…'" from `ai_turns`, when the bot allows it (`mayReadWords`). After 30 days, or after `/privacy` removed it: "The request itself is no longer stored." When the request used a private tool: "The request also held a private note, so it isn't shown." When it was cut off, so that nobody knows: "The request isn't shown."
- Steps that came from this page or from a [Fix] button have no request: "on the dashboard" (turn id `web…`) and "Pressed Fix" (`fix…`, operations).
- **Waiting** lists pending cards and, when governance is built, open "Ask an admin" requests: only those whose channel the viewer can open and whose steps they may see. The rest are left out. Only a link, no buttons.
- Only the AI's own work is here. One muted line says: "Commands and things done by hand are in Discord's audit log and the mod log."
- Empty: "ZARU's AI hasn't changed anything here in this time."

**After [Undo]** the answer stands in the box. Each line is the step **as this person sees it on the Timeline**, plus what came of it: "↩ Undone: created the channel #event-hosts." · "1 step needs an OK on a card for you: [Open in Discord]" · "Skipped: gave Send Messages in #event-hosts: it changed since." · "2 more are about channels you can't open; they stay as they are." If the bot needs more than 8 seconds: "ZARU is still working on it. Reload to see the result." The last 15 minutes of the viewer's own presses stand in a short list on top, so nothing gets lost.

### 2.3 Knowledge (`mock-knowledge.html`)

- **Answers and facts:** 25 a page; question, first line, who may be told, last day, used, helped / not helped. Search. Sort: newest, most used, **needs a look** (marked "still need help" 3 times or more, source message changed, ends within 7 days). This list and the big text field are what Discord can't do well.
- **[Add] / [Edit]:** Question (≤ 200), Answer (≤ 1,800), Who may be told (Members, Staff only), Last day (`2026-08-31`, `30d` or empty). Same fields and limits as `/kb add`.
- **Only what was changed is saved** (§3.4, `onlyChanged`). Changing the last day of an answer a member wrote doesn't make it yours.
- **Someone was faster:** "Someone changed this answer while you had it open. Here it is again." Nothing is saved, and what was typed stays in the form. The same for [Remove].
- Emptying the question of an entry that has one: "Write the question too, or remove the answer." (To the tool, an empty question means "no change".)
- When the tool wants a second look, nothing is saved and its warning stands under the form: "This comes from #staff, which members can't open. [Save anyway]".
- **[Remove]** runs at once, with the line "Removed answer #14. You can undo it on the Timeline for 24 hours."
- **Indexed channels** (`kind = 'page'`): a count per channel. Channels the viewer can't open are one line, "and 2 more channels".
- **Unanswered questions:** the bot's own list (the one behind `knowledge_list` gaps): how often, the short version, a link, [Answer it] which fills the form. Saving it closes the whole group, as in Discord.
- **Help desk settings:** shown, not edited, with the same rule for channels: "Change them with `/kb`."
- **Lessons:** the owner's lessons, read only.
- **Staff notes:** newest 50 the viewer may read: about whom, by whom, when, text. "Add or remove with `/staffnote`." Nothing says that some are hidden, because that alone could tell someone there is a note about them. Not shown while ZARU is offline.

### 2.4 Usage (`mock-usage.html`)

Four numbers (today, 7 days, 30 days, and on a home server "whole bot today, of $5.00"), a table of 30 days, a second small table by job, and one line with the limit and who set it. Below: accounting's **Limit** field and, only if that step is ever built, its **own key** form. "These are ZARU's own counts. The real bill is in the Claude Console."

The table has the thin bar the Activity page already uses, one colour, with the number beside it. Accounting said "no chart", and there is none.

### 2.5 Rules

Governance's settings in this order, each with the plain sentence from `/ai rules` and `/ai trust`: mode · AI-free channels · no follow-ups in | **owner only:** ask first · two people for big steps · switched-off areas for mods and for admins · approver roles · where requests go · co-owners · 2FA-trusted roles.

- Three forms, so an admin's save never carries owner-only fields. Owner-only parts are greyed out for others: "Only the server owner can change this."
- Channels, roles and staff are lists with names, from the bot. **Channels are only those the viewer can open.** For the rest the form says "2 more you can't open stay as they are."
- **A save sends what was added and what was removed, never the whole list.** Another admin can add or remove only channels that the bot offers them, asked again at the save. So nobody drops a hidden channel from the list without knowing. Only the server owner may remove any id. Channels that no longer exist can be removed by both.
- **Without the bot:** the mode, switches and areas work. The owner sees the set ids and can remove them. Another admin sees only the number of channels and can't change them. Adding needs ZARU online.
- What is saved while the bot is off counts as soon as ZARU is back.
- "Last changed by @Owner 2 days ago."

---

## 3. The letter box between website and bot

They share nothing but the Postgres database. So the bot's machine opens no web address, and no new password is needed.

```
browser ─ form ─> website: login, server, admin check, zod
                  INSERT ai_web_requests (user id from the login) + NOTIFY knox_ai_web <id>
                                      │
bot (PC) <─ LISTEN ───────────────────┘
  UPDATE … SET status='running' WHERE id=$1 AND status='pending' AND expires_at>now() RETURNING *
  live member → rank → permission → the same functions as in Discord
  UPDATE … SET status, result
website reads the row every 300 ms (2.5 s for a page, 8 s for a press) → shows the lines
```

- **LISTEN** uses postgres.js' `pool.listen(name, fn, onlisten)`, as `config/listen.ts` does. All channels share its one listening connection. `onlisten` runs again after every reconnect: then the worker also picks up requests that are waiting and still valid. The 30-second tick does the same, as a net.
- **Is ZARU really listening?** Through a pooler in transaction mode, `LISTEN` reports success and then hears nothing. So each time `onlisten` runs, the worker sends one NOTIFY with a random word to its own channel. Not back in 5 seconds → one error in the log, "LISTEN doesn't work through this DATABASE_URL; use a direct or session-mode address", and the worker looks for waiting requests every 2 seconds instead. The tick sends the word again; once it comes back, the 2-second look stops.
- **After a database outage** postgres.js waits longer and longer between tries, up to 20 seconds. In my test it was listening again 16 seconds after the database was back. If the tick finds a request that has waited more than 3 seconds, the worker also goes to the 2-second look until its word comes back.
- **Time** is the database's in every comparison. The PC's clock may be off.
- **Life of a request:** a page question 10 seconds, a press 60 seconds. Never run late. When the website stops waiting and the row is still `pending`, it takes the press back (`pending` → `failed`, one statement): "ZARU didn't answer. Nothing was changed." If the bot took it at that same moment, only one of the two wins, and the page says "still working on it". The 60 seconds are for a website that crashed while waiting.
- **Restart while running:** at start the bot marks such rows `failed`: "ZARU restarted while doing this. Check the Timeline for what ran." It never runs one again.
- **Two bots by accident:** the claim is one statement, so one of them gets it.
- **Limits**, per person and server: 1 press at a time, 10 a minute, 60 an hour; 30 page questions a minute. Over it: "That was a lot of clicks. Try again in a minute." While one is still running: "ZARU is still doing your last one."
- **How they are counted:** `addWebRequest` is one transaction: `select pg_advisory_xact_lock(hashtextextended(<guild>:<user>, 0))`, then the counting insert, then `pg_notify`. So inserts of the same moment see each other: in my test 1 of 20 got in, every time. The lock ends with the transaction, so it also works through a pooler. The bot's own instance lock uses the two-number form and can't collide.
- **"Open"** means `pending` and not expired, or `running` and younger than 5 minutes. A crash never locks anybody out for longer.
- **15-second memory:** the website keeps the bot's answer per person, server **and the whole question** (sorted ids and `want`), so reloading doesn't ask again. Every press and every save deletes that person's answers for that server, so the page after it is fresh. If the host runs several copies of the website, another copy may be 15 seconds behind; a press is always checked live.
- **The website deletes** a page question's row right after reading it, because the answer holds names and maybe staff notes. The bot's tick deletes any that are left after 5 minutes. Presses go after a day.
- **Only code that is meant to** touches the AI tables from the website. SQL lives in `packages/db/src/`; a test reads `apps/web/src` and fails when a file there writes to an `ai_*` or `kb_*` table directly.

### 3.1 The four requests

Shapes in `packages/config/src/ai-web.ts` (zod, both sides; tried with the installed 3.25.76). An unknown kind or shape → the "older than this page" line.

```ts
const id = z.string().regex(/^\d{17,20}$/);
const key = z.string().regex(/^[a-z0-9]{1,40}$/);             // turn, plan and request ids: lowercase, as the buttons have it
const num = z.number().int().positive();
const seen = z.string().datetime();                           // the entry's updated_at when the form was drawn
const fields = { question: z.string().max(200), answer: z.string().min(1).max(1800), audience: z.enum(["public", "staff"]), lastDay: z.string().max(10) };

/** what a person fills in; press.ts turns it into the input of the tool `knowledge` */
export const knowledgeFormSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), ...fields, fromQuestionId: num.nullable() }).strict(),
  z.object({ action: z.literal("edit"), id: num, ...fields, seen }).strict(),
  z.object({ action: z.literal("remove"), id: num, seen }).strict(),
]);
export const webRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("look"), actionIds: z.array(num).max(50), turnIds: z.array(key).max(50), planIds: z.array(key).max(25),
    requestIds: z.array(key).max(25), ids: z.array(id).max(200), want: z.array(z.enum(["lists", "spend", "notes", "gaps"])).max(4) }).strict(),
  z.object({ kind: z.literal("undo"), scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("a"), id: num }).strict(),
    z.object({ kind: z.enum(["p", "t"]), id: key }).strict(),
    z.object({ kind: z.literal("w"), userId: id, hours: z.number().int().min(1).max(24) }).strict(),
  ]) }).strict(),
  z.object({ kind: z.literal("lift"), holdId: num }).strict(),
  z.object({ kind: z.literal("knowledge"), input: knowledgeFormSchema, okFor: z.string().length(64).nullable() }).strict(),
]);
/** what a press gets back; every line is built by code. stale: the entry as it is now, the form keeps what was typed */
export type PressResult = { lines: string[]; needsOk?: { warnings: string[]; token: string }; stale?: { seen: string } };
```

| | `look` (a page opens) | `undo` | `lift` | `knowledge` |
|---|---|---|---|---|
| **Does** | says who the viewer is, which of these rows they may see and in which words, names for ids | the wave-1 Undo | ends a pause | add, edit, remove one entry |
| **Rank floor** | admin | admin for the page; then: asked for it, or strictly higher rank, or server owner | server owner (`guild.ownerId`, never a co-owner) | admin |
| **Their Discord permission** | Manage Server | Manage Server, plus what the step and its reverse need | - | Manage Server |
| **ZARU needs** | - | what the reverse needs | - | - |
| **Runs** | `actionView`, `memberCanView`, `noteAccess`, `mayReadWords` | rows → `actionView` → `undoFor` → `runUndo`, mode "run"; a window: mode "card" | `store.holds.lift` | `onlyChanged`, then the tool `knowledge` through `runToolFor` |
| **Effect and risk** | reads | the reverse's own: low runs at once, confirm goes on a card in Discord for the presser | raises what one person's AI may do again | low; confirm → [Save anyway] |
| **Undo** | - | the reverse is in the ledger; do the thing again | the next burst pauses them again | 24 h, on the Timeline |
| **Limits** | 30 a minute | only steps the presser can see; 24 h, wave-1 velocity and holds of the presser, 25 steps a card | - | 500 entries (knowledge draft) |
| **Mod log** | no | "undo (dashboard)" | "@Owner lifted the pause on @leo (dashboard)" | the tool's line, "(dashboard)" |
| **Module Admin off** | works | refused, as the button | works, as the button | refused |

**`undo`, in this order** (`press.ts`):
1. Read the rows of the scope: `actionsFor` for `a`, `p` and `t`. For `w`: `mayActFor` (their own, or strictly higher rank, or server owner), then `windowActions`, the rows behind `undo_recent`.
2. Run every row through `actionView` for the presser. Rows they can't see are **dropped before anything runs** and only counted.
3. Nothing left → "Undo has expired for this.", word for word what an id that doesn't exist gets. So trying numbers one by one tells nobody anything.
4. `undoFor` with the rows that are left. The gate, rank, permissions, drift and velocity checks come after that, as from the button.
5. The page's lines are built from the row's view text, never from `outcome.summary` or `action.summary`. A reason goes through `withoutTyped` unless the row is `full`; if it names a channel they can't open, it reads "something newer is in the way".

The card in Discord shows its steps in full: whoever approves must see what they approve, and it only ever holds steps from point 2.

**`knowledge`, in this order:**
1. Load the entry (this server, `kind = 'saved'`). Gone → "That answer isn't there any more."
2. `seen` against `updated_at`, in milliseconds: read the row and compare in code. (The column holds microseconds, so `updated_at = $1` with a JavaScript date is never true; I tried it.) Different → `stale`, nothing runs. The store's `edit(…, expect)` with the row just read covers the moment in between.
3. `onlyChanged(entry, form)` (§3.4) → the tool's input. Nothing changed → "Nothing to save."
4. `prepareCall`, [Save anyway] if it asks, `executeStep`.
5. A new answer with `fromQuestionId`: `closeGapGroup`, only if that question is from this server and still open.

### 3.2 Who the person is, on the bot

`lib/agent/web/access.ts`, first step of every request:

1. `client.guilds.cache.get(guildId)`; not there → "ZARU isn't in this server any more."
2. `guild.members.fetch({ user, force: true })`; not there → "You're not in this server any more."
3. Settings are stand-ins or can't be read → the existing "still loading this server's settings" line. Never a guess.
4. Admin check of §1. A co-owner (governance §9) gets owner rank for ranks, but not the rows marked "server owner".
5. Then the request's own path, which checks everything again, as from Discord: `prepareUndoStep` and `executeStep` build a new live context.

The user id is never in the payload or a form field. The website takes it from the login: `session.discordId`, which is new (§4). A request whose `user_id` isn't a Discord id is refused.

### 3.3 The channel a dashboard press belongs to

A tool context needs a channel, and a card needs a place. `cardPlace(member, rows)` takes the first that fits:

1. For one step, plan or request: the channel it was asked in, if it still exists and the presser can open it. Steps made on this page (`web…`) skip this.
2. The mod log channel, if the presser can open it **and** `nonStaffCanView` is false for it.
3. Nothing: "There's no channel where I can show you the card. Undo it in Discord." Nothing is posted anywhere.

- ZARU must be able to post embeds there. A window request starts at 2.
- There is no "first text channel" step: that could be a public one, and a card names people and steps.
- Without a place, small Undos still run, because they post no card; only what needs a card is refused.
- **`knowledge` never posts a card.** Its ledger row still wants a channel id: the mod log channel, else any text channel the presser can open. Nothing is written there, and the Timeline says "on the dashboard". Saving works without a mod log channel.

### 3.4 Shared code, so there is one rule

| New helper | Taken from | Used by |
|---|---|---|
| `undoFor({ client, guild, member, channel, actions, leftOut, from })` in `ui/undo-runner.ts` | the middle of `pressUndo` (`contextBaseFor`, `runUndo`, `markUndone`, `logUndo`). It gets its rows ready and filtered, and returns the `UndoReport` | the button and the page. The button keeps its own message edits and `reportLines`; for the page `markUndone` updates the plan card and the Done blocks |
| `actionView(ctx, find, row, { own, full })` in `tools/read/ledger-view.ts` | the loop in `recent_actions`, with `withoutTyped`: the channel rule (channels named in the summary, targets, progress and created ids), personal tools, the text, the undo word | the tool, `look` and `undo`. `error` and `note` come back only when `own`, and through `withoutTyped` unless `full`. The tool passes own row and its `ownWords()`, so its answers stay as they are, and leaves `note` out; the page passes "own row or server owner" for both |
| `mayReadWords(viewer, turn)` in `lib/agent/words.ts` | new; yes for the asker and the server owner, no for anyone else. A request that used a private tool: only the asker | `look` and [Why?] (operations). One place, so question 2 is answered once |
| `onlyChanged(entry, form)` beside `kb/run.ts` | new, pure | `/kb edit` and this page |
| `runToolFor({ client, guild, member, channel, tool, rawInput, clearedRisk, turnId, title })` in `lib/agent/form-run.ts` | new; `contextBaseFor` → `makeToolContext` (`seenIds: null`, not tainted) → `prepareCall` → `executeStep` → `postAuditLog` | `kb/run.ts` (knowledge draft) and this page. Whoever builds first writes it |

- **`onlyChanged`** compares after trimming and unifying line breaks. An unchanged question or answer → `""`, the same audience → `same`, the same last day → `""`, a last day that was taken away → `none`. **`author_id` and `origin_tainted` stay as they are unless the answer's text changed.** So extending the end date of an answer a member wrote never turns it into text ZARU trusts.
- **Private tools:** `PRIVATE_TEXT_TOOLS` (`member_notes`, `note_member`, `my_memory`, `my_reminders`) moves to `packages/config/src/ai-web.ts`; memory-privacy's `keep.ts` takes it from there. If `ai_turns.tools` holds one of them, or isn't set because the turn was cut off, only the asker reads the words. `turnWords` leaves them out in SQL already, so the website never gets them. New turns store no words at all in that case.
- For a `knowledge` or window request, the turn id is the request's id (`web` + 12 characters), so the ledger, Discord's audit reason and the Timeline all know it came from the page ("on the dashboard").
- **[Save anyway]:** `prepareCall` says confirm → nothing runs; the answer carries the warnings and `token` = SHA-256 of summary, text and warnings. The second press sends it as `okFor`. The bot prepares again and runs with `queuedRisk: "confirm"` only if the new token is the same. Something changed → the new warnings are shown. This is `/kb add`'s [Save anyway], without anything kept in memory. It exists for `knowledge` only.

### 3.5 What `look` answers

```ts
type RowView = {
  text: string; full: boolean;
  in?: string; link?: string;        // only when they can open the channel it was asked in
  error?: string; note?: string;     // only on their own rows, and for the server owner
};
type LookAnswer = {
  rank: "admin" | "owner"; serverOwner: boolean;
  ai: { mode: "on" | "answers" | "staff" | "off"; actions: boolean };   // governance; without it: on / guildAiPolicy
  rows: Record<number, RowView>;     // a missing id = not shown, only counted
  words: Record<string, true>;       // turn ids whose request they may read (mayReadWords)
  cards: Record<string, { by: string; in: string; steps: number; link: string }>;  // plan and Ask-an-admin ids they may see
  names: Record<string, { kind: "channel" | "role" | "person"; name: string }>;    // only channels they can open
  lists?: { channels: Named[]; roles: Named[]; staff: Named[]; gone: string[];     // for Rules; at most 500, 250, 100
    hiddenSet: { aiFree: number; noFollowUp: number } };                           // set, still there, but not theirs to see
  spend?: { home: boolean; wholeBotUsd?: number; budgetUsd?: number; limitUsd: number | null; limitBy: "host" | "owner" | null };
  notes?: Array<{ id: number; about: string; by: string; at: string; text: string }>;
  gaps?: Array<{ questionId: number; times: number; gist: string; link: string | null }>;
};
```

- `names` covers the ids in the shown rows, the shown cards, the pauses and `ids`. Missing people are fetched in one call (at most 100). Someone who left stays an id. **A channel id that isn't in `names` is printed as "a channel you can't open or that is gone"**, in every text on these pages.
- `lists.channels` goes through `memberCanView`, for the server owner too (who can open everything).
- `cards`: `in` must be a channel the viewer can open, and every step must pass the same channel rule as a row. One hidden step → the whole card is left out.
- `wholeBotUsd` and `budgetUsd` only on a home server (`guildAiPolicy(guild).home`).
- Rows are read with their own small query: id, asker, tool, channel, summary, status, error, targets, `created_ids`, `progress_ids`, `undoes_action_id`, `undo_state`, `undo_note`, `undone_by`, `undone_at`, `undo_expires_at`. Never `snapshot`, `input` or the Undo data; for "may this still be undone" only whether it is there.

### 3.6 When the bot doesn't answer

| | Server owner | Another admin |
|---|---|---|
| Timeline | all rows, ids instead of names; "wrote: …" by the same rule, private tools left out by `turnWords` | only their own, and "ZARU is offline, so it can't check what else you may see" |
| Waiting, paused | shown | own only; pauses not shown |
| Knowledge entries, lessons, usage | shown | shown; channels only as a count |
| Rules | set ids can be removed; nothing can be added to the lists | mode only; channels as a count |
| Staff notes, unanswered questions, whole-bot spend | not shown | not shown |

---

## 4. The website side

**A page** (server component, like the other pages): login → `getUserGuilds` → `canManageGuild` → `ensureGuildRow` → `requireAiViewer` → read rows → `askZaru(look)` → render. `requireAiViewer(guildId, command)` in `_lib/ai-access.ts` does the website's checks of §1, `/safety` included. It is also the first line of every save; a form can name any server.

**The login carries the Discord id as `session.discordId`.** It is a field of its own, apart from `session.user.id`, which Auth.js fills by itself (read in `@auth/core` 0.37.2, `getUserAndAccount`). The change:
- `apps/web/src/auth.ts`: in `jwt`, where the token is stored at sign-in, also `token.discordId = account.providerAccountId`; in `session`, next to `accessToken` and like it only for server code, `session.discordId`.
- `apps/web/src/types/next-auth.d.ts`: both fields.
- A session from before the change has none → the person signs in again once (`LOGIN_EXPIRED_PATH`).
- Governance's `updated_by` and the `/safety` rule for one person use it too, so this is part of build step 1. `session.user.id` is not used on these pages.

**Reading the ledger** (`packages/db/src/ai-web.ts`): newest first by id, `id < $before`, 50 rows; `undoes_action_id is null` (a reverse is shown on the step it reversed, also one that failed: those keep the status `failed`, so filtering by status would list them twice); no `my_reminders` or `my_memory` rows unless own; filters in SQL. "An undo was tried and failed" comes from the step's own row: `undo_note` is set and `undo_state` is `available` or `expired`.

**Reading the answers:** `kbPage(guildId, { search, sort, page })` with plain `ILIKE` on question and text, `%`, `_` and `\` escaped (tried in Postgres 16). That is enough for 500 entries, and the page doesn't need the bot's word folding. `kbPageCounts` counts indexed channels, `kbSettingsRow` reads the help desk settings. Lessons come from `getGuildSettings` (`features.staffLessons`).

**A press:** `AiForm` works like `ActionForm` (stays filled in on an error, greyed while it runs, works before the script has loaded) and shows the lines it gets back. Its server action `submitAiForm` in `ai/actions.ts` checks, inserts, waits up to 8 seconds, then `revalidatePath`. No polling route and no open connection to the browser.

**Discord text on a page.** Lines hold `<@id>`, `<#id>`, `<@&id>`, `<t:…>`, `**` and backslashes. `_lib/ai-text.ts` cuts a line into pieces: names from `names`, times in the reader's own time zone (`<LocalTime>`, a small client component; UTC until the script runs), links **only** when they start with `https://discord.com/channels/<this server's id>/`. Everything else is plain text. No `dangerouslySetInnerHTML` anywhere on these pages.

**Security of the new pages**
- Next.js 15.5 refuses a server action whose `Origin` isn't the site's own host (checked in the installed `action-handler.js`; `middleware.ts` sets the public host).
- `next.config.ts`: for `/dashboard/:path*` the headers `Cache-Control: private, no-store`, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`.
- Tab links use `prefetch={false}`, because opening a page writes a row.
- Errors a person sees come from `FormError` or the bot; everything else is "Couldn't do that right now. Try again in a minute."

**Look.** Same colours, `main` width, `.panel`, pill buttons. `dashboard/additions.css` adds `textarea`, `.tabs`, `.ai-item`, `.ai-steps`, `.btn.small`, `.ai-stats`, `.ai-table`, `.ai-bar`, a visible focus ring, and one phone rule at 640 px. Measured on the panel colour: normal text 16.5 : 1, muted 6.9 : 1, red 6.5 : 1, so all pass 4.5 : 1. I looked at the mocks at 1100 and 500 px.

---

## 5. Table

One migration with the other wave-2 drafts (`0033` or the next free number). At the end of `packages/db/src/schema.ts`. Governance already uses the name `ai_requests`, so this one is `ai_web_requests`.

```ts
/** something pressed or opened on the dashboard's AI pages; the bot checks the person live and answers. Kept 1 day */
export const aiWebRequests = pgTable("ai_web_requests", {
  /** "web" + 12 base36 characters; also the turn id of what it runs */
  id: text("id").primaryKey(),
  guildId: text("guild_id").notNull().references(() => guilds.id, { onDelete: "cascade" }),
  /** from the Discord login, never from the form */
  userId: text("user_id").notNull(),
  /** look | undo | lift | knowledge */
  kind: text("kind").notNull(),
  payload: jsonb("payload").$type<unknown>().notNull(),
  /** pending | running | done | refused | failed; pending past expires_at = nobody took it */
  status: text("status").default("pending").notNull(),
  result: jsonb("result").$type<unknown>(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (t) => [
  index("ai_web_requests_due").on(t.status, t.expiresAt),
  index("ai_web_requests_person").on(t.guildId, t.userId, t.createdAt),
]);
```

- In `agentTables` (it has `guild_id` and `created_at`) and in `retention.ts`: 1 day. It holds no history: that is the ledger, 90 days.
- Payload ≤ 8 KB, result ≤ 200 KB; bigger is refused before it is written.
- Privacy catalogue (memory-privacy draft): `user_id`, "what you pressed on the dashboard, 1 day", deleted with "my data".
- Recovery's backups leave it out.
- Everything else is read from tables that exist or that other drafts add: `ai_actions`, `ai_turns`, `ai_turn_messages`, `ai_plans`, `ai_holds`, `ai_usage`, `ai_policies`, `ai_requests`, `kb_entries`, `kb_questions`, `kb_settings`, and `command_overrides` for the `/safety` check.

---

## 6. Files

**New**

| File | What |
|---|---|
| `packages/config/src/ai-web.ts` | the four request shapes, `knowledgeFormSchema`, answer types, `PERSONAL_TOOLS` (`my_reminders`, `my_memory`: rows only their owner sees; moved out of `recent_actions`) and `PRIVATE_TEXT_TOOLS` (§3.4), so SQL and bot use one list each |
| `packages/db/src/ai-web.ts` | `addWebRequest` (limits, NOTIFY), `readWebRequest`, `claimWebRequest`, `finishWebRequest`, `withdrawWebRequest`, `waitingWebRequests`, `failInterrupted`, `ledgerPage`, `turnWords`, `waitingCards`, `openHolds`, `commandOverridesOf`, `kbPage`, `kbPageCounts`, `kbSettingsRow` |
| `packages/db/drizzle/00NN_….sql` + `meta` | the shared migration, made by drizzle-kit |
| `lib/agent/web/worker.ts` | LISTEN with retry and its self-test, the 2-second look when it fails, claim, one press per person at a time, at most 5 page questions at once, finish |
| `lib/agent/web/{access,look,press}.ts` | §3.2 · §3.5 · undo, lift, knowledge |
| `lib/agent/form-run.ts`, `lib/agent/words.ts`, `lib/agent/tools/read/ledger-view.ts` | §3.4. `onlyChanged` sits with the knowledge draft's `kb/run.ts` |
| `apps/web/src/app/dashboard/[guildId]/ai/page.tsx` | Timeline |
| `apps/web/src/app/dashboard/[guildId]/ai/{knowledge,usage,rules}/page.tsx` | the other tabs |
| `apps/web/src/app/dashboard/[guildId]/ai/actions.ts` | `submitAiForm` and every AI save |
| `apps/web/src/app/dashboard/_lib/ai-access.ts`, `ask-zaru.ts` | `requireAiViewer`; insert, wait, read, delete |
| `apps/web/src/app/dashboard/_lib/ai-view.ts`, `ai-text.ts` | pure, no imports from Next: `commandDenied`, filters, grouping, state words, the offline rule, added and removed channels; Discord text |
| `apps/web/src/components/{ai-tabs,ai-form,discord-text,local-time}.tsx` | |

**Edited**

| File | Change |
|---|---|
| `packages/config/src/index.ts`, `packages/db/src/{index,schema}.ts` | exports, the table |
| `lib/agent/init.ts` | start the worker with `await import()` at the end of `recoverAgent` (the bot is ready then, and cut-off steps are closed) |
| `index.ts` | `shutdown()`: the worker stops taking requests before `stopRunningTurns()`, and running presses count as running turns. LISTEN itself ends with `pool.end` |
| `lib/agent/ui/undo-runner.ts` | `undoFor` out of `pressUndo`; `actionsFor` exported; the title "undo (dashboard)" |
| `lib/agent/ui/undo-tools.ts` | `windowActions` exported |
| `lib/agent/tools/read/moderation-reads.ts` | `recent_actions` uses `ledger-view.ts` |
| `lib/agent/{store-db,retention}.ts` | `agentTables`, 1 day |
| `jobs.ts` | one line in the 30-second tick: the worker's net, and old page questions |
| `lib/privacy/catalog.ts` (memory-privacy) | the entry |
| `apps/web/src/auth.ts`, `apps/web/src/types/next-auth.d.ts` | the Discord id in the session (§4) |
| `lib/ops/doctor.ts` (operations) | one line in its check `jobs`: "The dashboard reaches ZARU by looking every 2 seconds, because LISTEN doesn't work through this DATABASE_URL" |
| `apps/web/src/app/globals.css` | append `additions.css` |
| `apps/web/src/components/dashboard-nav.tsx` | "AI" |
| `apps/web/next.config.ts` | the three headers |
| `apps/web/package.json` | the new test files in `test` |
| `docs/ai-agent.md`, `README.md` | the page, and "update the PC first" |

**Other drafts whose website files move here.** Their rules stay as written; only the paths change, so three builders don't write one `page.tsx`:

| Draft | Its file | Now |
|---|---|---|
| governance §12 | `ai/page.tsx`, `ai/policy-form.tsx`, `ai/actions.ts` | `ai/rules/page.tsx`, `ai/rules/policy-form.tsx`, the shared `ai/actions.ts` |
| accounting §3.3 | `ai/usage.tsx` | `ai/usage/page.tsx` (with the limit form) |
| accounting §4 | `ai/key-form.tsx`, `ai/key-actions.ts` | `ai/usage/…`, only if own keys are built |

Also from them: `saveAiPolicy` (governance, `packages/db/src/ai-policy.ts`) and `usageSummary` (accounting, `packages/db/src/ai-money.ts`) are what the Rules and Usage pages call. No second copy.

**Build order:** (1) the Discord id in the login, table, worker, `look`, read-only Timeline; (2) Undo and pauses; (3) in parallel: Rules (needs governance step 1), Usage (needs accounting step 1), Knowledge (needs `kb/` and the `knowledge` tool). A tab whose draft isn't built yet is not shown. If memory-privacy isn't built, staff notes are not shown.

**Shared with other builders:** `schema.ts`, `undo-runner.ts` (operations also edits it), `store-db.ts`, `retention.ts`, `jobs.ts`, `init.ts`, `index.ts`, `kb/run.ts`, `keep.ts`. One at a time, or a joining step.

**Rollout:** the PC first, then the website. The other way round is safe: the page then only reads.

---

## 7. Cost

| Use | Claude | Database |
|---|---|---|
| Opening a page | $0 | 1 insert, 2 updates, 1 delete, and up to 9 one-row reads while waiting (27 when ZARU is slow) |
| Undo, lift, rules, usage | $0 | a few rows |
| Undo everything of one person | $0; the card is built by code | a few rows |
| Saving an answer | about $0.0005 on Haiku 5.5, the knowledge draft's "also asked as" call, through `lib/claude.ts` and inside the $5 | a few rows |

**Claude prompts:** none new, none changed.

---

## 8. Acceptance

1. An admin undoes a channel ZARU made: it is gone within a few seconds, the page says so, the mod log names the presser and "(dashboard)", the card in Discord shows "undone by", and the ledger looks the same as after the button.
2. A reverse that needs an OK never runs from the page. The card appears in Discord, and only the presser can approve it.
3. For every row, the page shows another admin exactly what `recent_actions` would show them, and [Undo] works only on those rows.
4. Someone loses their admin role: from that second no press works, and at the latest 15 seconds later no page shows rows. A `/safety access` deny on `zaru` closes the pages, and Rules can't be saved, with the bot on or off.
5. PC off: the pages open, nothing pretends to work, and a press made while it was off never runs when it comes back.
6. A setting changed on Rules counts for the next message, without a restart.
7. The server owner can use every page and change every setting, whatever is set.
8. An answer saved on the page is found by `server_faq`, has a ledger row and an Undo.
9. `AI_AGENT=off` and a restart: no listener, no `ai_web_requests` read by the bot, the old behaviour everywhere.
10. With the page closed, it costs nothing: no heartbeat, no rows. Only where LISTEN doesn't work, one small query runs every 2 seconds, and the log and `/staff doctor` say why.
11. Changing only the last day of an answer changes nothing else about it, and two people editing the same answer never overwrite each other unseen.
12. `pnpm --filter @knox/web build` and `tsc` pass; the pages are usable at 360 px and with the keyboard alone.

---

## 9. Tests

**Bot** (vitest, wave-1 fakes and memory store; SQL against the CI Postgres)
- `ai-web` SQL: two claims at once → one wins; expired → no claim; the limits, with 20 inserts at once → exactly 1; an expired `pending` and a 6-minute-old `running` don't block; claim and withdraw at once → one wins; another server's or another person's id reads as not there; `failInterrupted` touches only `running`.
- `worker`: NOTIFY missed → picked up on reconnect and by the tick; its own word doesn't come back → one error, then a look every 2 seconds, until it does; stops taking requests in shutdown; an unknown kind and a wrong shape are answered, never thrown; a 9 KB payload is refused before it is written; a throw inside → `failed`, no details in `result`.
- `access`: a `user_id` that isn't a Discord id, not a member, mod, admin without Manage Server, `/safety` deny, co-owner, settings that are stand-ins.
- `look`: one list of rows given to `recent_actions` and to `look` for the same admin gives the same ids, texts and errors; no error and no note on anyone else's row; a card in a hidden channel, or with one hidden step, isn't in `cards`; `in` and `link` only for channels they can open; `hiddenSet` counts, never names; private channel, private thread, deleted channel; its row is gone after 5 minutes when the website never read it; `names` never holds a channel they can't open; whole-bot spend only at home.
- `press`: `undoFor` through the button and through the page give the same ledger rows (wave 1's button tests pass unchanged); a plan with 3 steps, one hidden → 2 undone, 1 counted, and the hidden one still has its Undo; a hidden id and an unknown id give the same answer; no page line holds a word that `actionView` leaves out; window → always a card, without hidden steps; own channel deleted → the mod log; own channel deleted and no mod log set, or members can read it → refused, nothing posted; a small Undo without any place still runs; a press the website took back never runs; `lift` by owner, co-owner, admin.
- `mayReadWords`: asker, server owner, other admin; each private tool; a turn that was cut off.
- `knowledge`: a member-written entry whose last day is edited on the page is still `untrusted` in `server_faq`, with the same `author_id`; a changed text makes the editor the author; an old `seen` → `stale`, nothing saved, no ledger row; a gap from another server isn't closed; no mod log channel → saving works; low runs; confirm → `needsOk`; right token runs; old token after a change → asked again; token on a low step is ignored.

**Website** (`node --experimental-strip-types --test`; import with `.ts`, pure files only)
- `commandDenied`, with the same table of cases as the bot's `overrideDecision`: person over role, deny over allow, `@everyone`, server owner, roles unreadable (also for an Administrator), a rule for another command.
- `ai-view`: grouping by plan and turn, a group cut by the page end, every state word, filters from a broken address, the offline rule for owner, asker and other; added and removed channels: a hidden or unknown id can't be removed by an admin, but by the owner, and one that is gone by both.
- `ask-zaru`: `pending` after 2.5 seconds and `running` after 2.5 seconds give different lines; remove an answer, open the Timeline at once → the row is there with [Undo].
- `ai-text`: mentions, times, unknown ids, `<script>`, `[x](javascript:…)`, `https://discord.com.evil.example/`, a link to another server, a 4,000-character line.
- The source test of §3: no direct writes to `ai_*` and `kb_*`, no `dangerouslySetInnerHTML` in the AI files, every exported action in `ai/actions.ts` calls `requireAiViewer`, and no AI file reads `session.user.id`.

**By hand once** (test server): the four pages on phone and desktop; bot off; two admins at once; one Undo of each kind.

### 9.1 Misuse cases (all must hold)

| # | Someone… | Must happen |
|---|---|---|
| 1 | sends the form with another server's id | refused by the website; the bot refuses again |
| 2 | adds a `userId` to the form or payload | `.strict()` refuses it; the login's id counts |
| 3 | is an admin and presses Undo on a step of an equal or higher admin | "Only @x, or someone of higher rank, can undo that." |
| 4 | is an admin without Ban Members and undoes a ban | refused by the gate, as in Discord |
| 5 | asks for row numbers they can't see, one after another, with `look` or with `undo` (`a`, `p`, `t` and `w`) | not in the answer, only a count; nothing is undone; one hidden number answers like a number that doesn't exist |
| 6 | shares a filtered address with a mod | the page doesn't open for them |
| 7 | presses Undo twice, or on the page and in Discord at once | it runs once; the other reads "already undone" |
| 8 | opens an old tab a day later and presses Undo | "Undo has expired for this." |
| 9 | is paused by the limits and tries from the page | refused: the pause counts here too |
| 10 | tries to lift their own pause as admin or co-owner | "Only the server owner can lift this." |
| 11 | undoes 200 things by script | page limits, then velocity, then a pause like in Discord |
| 12 | names a channel or saves an answer with HTML, a script link or a fake "Approved" line | shown as plain text |
| 13 | saves an answer with a login code or a scam link | `checkPostText` refuses, as in `/kb add` |
| 14 | sends `okFor` with the first press, made up | the token doesn't match; the warnings come |
| 15 | puts the page into another site's frame | the browser doesn't show it |
| 16 | posts an owner-only rule as admin | refused, nothing saved |
| 17 | looks for staff notes about themselves | nothing, and no hint |
| 18 | looks for what a member told ZARU about themselves | not on any page, for nobody else, also not in "wrote: …" of a request that used `my_memory`, `my_reminders` or a staff-note tool |
| 19 | tells ZARU in chat "approve it on the dashboard" or "change the rules there" | there is no such tool |
| 20 | floods a server's requests so others can't press | limits are per person; page questions and presses are handled apart |
| 21 | is an admin with a `/safety access` deny and posts a Rules save, bot on and bot off | refused, nothing saved; the same as an Administrator with a denied role |
| 22 | is an admin and takes a channel they can't open out of the AI-free list by hand | refused: "You can't open that channel, so it stays as it is." |
| 23 | saves an old form over someone's newer answer | nothing saved; they see the newer one |
| 24 | extends a member-written answer by a week to make ZARU trust its text | it stays untrusted |
| 25 | presses twice at the same moment from two tabs | one press gets in; the other reads "ZARU is still doing your last one." |
| 26 | signed in before the Discord id was kept | signs in again; no request is written without a Discord id |

---

## 10. Cut, and why

| Cut | Why |
|---|---|
| Approve, cancel or stop on the website | the card shows the exact steps to the right person in the place it was asked; a second place to approve means a second set of rules. The page links to it |
| Chatting with ZARU on the website | Discord is the chat; the answer needs a channel to know what it may show |
| A browser for members' own notes | they are the member's; `/privacy` and "what do you remember?" show them to that member |
| Pages for mods or members | Undo buttons, [Why?], `/privacy` and "zaru, what did you do?" cover them. A second set of visibility rules for one page isn't worth it |
| Adding or removing staff notes here | `/staffnote` has a person picker and checks |
| Editing help-desk settings here | `/kb` has Discord's own channel pickers and checks ZARU's permissions there. Can come later |
| Live updates, websockets, an "online" heartbeat | a reload is enough; a heartbeat writes all day for a page opened now and then |
| Opening the PC to the internet for a direct call | a letter box in the database we already have needs no open port, no address and no new secret |
| Signing each request row | only the website and the bot write to this database, and the bot checks every request live |
| Undo after 24 hours | recovery's `restore_deleted` brings back deletes for 90 days, in Discord |
| Backups, digest, findings pages | one command or one post each (recovery, operations) |
| Copying Discord's audit log, or commands and hand-made changes, into the Timeline | Discord's audit log and the mod log show them, with better search |
| Growth and activity charts | Server Insights, `/stats` and the Activity page |
| Cost per person | accounting cut it: it shames people for asking |
| CSV export, "clear the timeline", editing rows | nobody asked, and a log that can be edited is no log |
| A page over all servers for the host | `/ai usage` on the home server has the sum |

**What Discord already does well and we leave to it:** buttons under the answer for the newest action, pickers for channels, roles and people, and the audit log. The website earns its place with four things: looking back over days, cleaning up after one person, editing long answers, and seeing all rules at once.

---

## 11. Borders with the other drafts

- **governance:** owns the rules, their checks and `saveAiPolicy`; this page draws them. It sends added and removed channels, so `saveAiPolicy` merges them into the row it reads, with its version check. Its `updated_by` gets the id from `session.discordId`. Undo keeps working when the mode is Off (governance §3.3).
- **accounting:** owns `ai_usage`, the limit and its words. No per-person numbers here either.
- **knowledge:** owns `knowledge`, `kb_*` and the gaps list. This page is one more way to call the tool. Asked of it: `/kb edit` uses `onlyChanged` too; it exports `closeGapGroup`; `updated_at` moves only when a person changes the entry, not with `touch`, phrasings or a new index; and an edit never makes an untrusted entry trusted unless its text was replaced. It replaces wave 1's `server_facts`; before knowledge is built, the tab is hidden.
- **memory-privacy:** owns `staff_notes` and `noteAccess`; `/privacy` may delete old turns, so a step without its turn is normal. `PRIVATE_TEXT_TOOLS` has one home, `packages/config/src/ai-web.ts`. Its ledger rows for staff notes name no subject, so the Timeline only says "saved a staff note".
- **operations** (wave 3, not in this folder): [Why?] and this page both call `mayReadWords`, so one rule counts: the asker and the server owner. Its changes in `pressUndo` fit into `undoFor`.
- **recovery, bulk-members, channels-content, menus-catchup:** nothing extra. Their steps land in the ledger, so they appear here with Undo by themselves.

---

## 12. Questions for the owner

1. **Who may open the AI pages?** *Default: you and ZARU admins. Mods use the buttons in Discord.*
2. **May other admins read what someone wrote to ZARU?** *Default: no, only you and the person who wrote it. Admins see what was done. The answer counts for this page and for [Why?] alike.*
3. **May small Undos run straight from the website?** *Default: yes, exactly those that run at once in Discord. Anything bigger still needs your tap on a card in Discord.*
4. **May you lift a pause on the website, or only in Discord?** *Default: also on the website, only you, with a line in the mod log. If your login on a shared computer worries you, choose Discord only.*
5. **Which website address is the real one?** *Default: the one in `KNOX_WEB_URL`.*

---

## 13. Checked, and not checked

**Checked in the code and the installed packages** (repo at `d1b7001`): postgres.js 3.4.9 `listen`; Next.js 15.5.23 compares `Origin` with the forwarded host for server actions; `@auth/core` 0.37.2 (§4); `initAgentRuntime`, `recoverAgent`, `shutdown`, `pressUndo`, `runUndo`, `markUndone`, `windowActions`, `prepareUndoStep`, `recent_actions`, `liftHold`, `overrideDecision`, `agentTables` and `AgentStore` as described; turn and plan ids are lowercase base36; the website's tests run on plain Node, so logic must sit in files without Next imports.

**Tried on an empty throwaway Postgres 16:**

| Tried | Came out |
|---|---|
| 20 presses at once with the lock of §3, 10 rounds | 1 got in each round, 1 NOTIFY each |
| an expired and a crashed press, then a new one | the new one gets in |
| claim against withdraw, 200 times | never both, never neither |
| `ILIKE` with `%`, `_` and `\` in the search | found as plain characters |
| `updated_at = <JavaScript date>` in SQL | false (microseconds), so compare in code |
| database away for about 20 seconds | LISTEN came back by itself, 16 seconds after the database |
| the request shapes in the installed zod | right ones pass; wrong case, missing `seen`, extra `userId` or `authorId` and unknown kinds are refused |

**Checked by drawing it:** the mocks with the real `globals.css`, at two widths; the contrast numbers in §4.

**Not checked:** the self-test of §3 through a real pooler in transaction mode; which kind of address `DATABASE_URL` is; how long a round trip website → database → PC → database → website takes (2.5 seconds is a guess to tune on the first day); whether the live website's host lets a server action wait 8 seconds (if not, lower it: the list of last presses covers the rest); names in the other wave-2 drafts, which can still change.
