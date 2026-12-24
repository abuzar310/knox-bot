# Wave 2 draft: chat polish

Try again, Think harder, quick changes to an answer, long answers in a thread, several quick messages answered as one, each member's own language and answer length, and `/why` with a fix button.

Read against the repo at `e995a12`, where wave 1 is joined and committed. Nothing here was built or tested. Paths are relative to `apps/bot/src/` unless they start with `apps/` or `packages/`. § numbers point to `docs/ai-brain/design.md`.

---

## 0. One screen

| Asked for | What we build | Cost per use |
|---|---|---|
| Regenerate | **[🔄 Try again]** under real answers to members | as an answer: $0.0005-0.002, with a search $0.011-0.022 |
| Think harder | **[🧠 Think harder]** and `/ask deep:True`: the same question on the staff model | about $0.045-0.06, with a search about $0.07-0.12 |
| Follow-up buttons | **[⋯]** opens a private menu: Shorter, Simpler, More detail. Suggestions written by Claude are **cut** | as Try again |
| Auto-thread | only when a public answer is longer than two messages: the rest of it goes in a thread under it | $0 |
| Burst merge | AI chat channel only: quick messages from one person get one answer | saves money |
| Language and length | said in words, or picked in the [⋯] menu; kept per member | $0 |
| `/why` | slash command, private answer, **no AI**, one button that says exactly what it will do | $0 |

**Totals:** 2 new small tools (`my_style`, `why_blocked`), 1 new slash command (`/why`), 1 new option on `/ask`, 4 new button ids and 2 lists, 1 new Claude job (`deep`), **0 new tables** (2 columns on `ai_member_prefs`), no new scheduled Claude calls, no change in `lib/agent/types.ts`.

**Rules kept**
- A button press is a normal turn: same entry function, same `/safety` rules, caps, budget, leak guard, link check and turn row. It is always an **answer** turn with the members' tools, whoever presses.
- Nothing a button does can change the server, except [Fix] from `/why`, which always goes through `prepareCall`, a card, `recheckAndExecute`, the ledger and Undo.
- Button text never becomes the asker's words. What a button tells Claude is one fixed line written by code, in `<zaru_context>`.
- Every Claude call goes through `lib/claude.ts` and counts in the $5 a day.
- `AI_AGENT=off` brings back the old behaviour in one line (section 10).

---

## 1. The buttons under an answer

### 1.1 What people see

> **@Mia:** zaru, why does ice float
> **ZARU:** Water gets less dense when it freezes, because … *(a real answer)*
> [🔄 Try again] [🧠 Think harder] [⋯]

- Grey buttons, on the last message of the answer, after [🎫 Talk to staff] when that is there.
- **Only the person who asked can press them.** Others read, privately: "Only @Mia can use these. Reply to the answer, or ask me yourself with `/ask`."
- After a press, a new answer comes as a reply to the same question (after a public `/ask`: as a new message). The old answer stays, because others may have replied to it, and loses its buttons.
- Someone who may no longer write in the channel gets the new answer privately.
- Edited the question first? Try again uses the text as it is **now**. That is the quick way to fix a typo.

### 1.2 When they are shown

One pure function, `offerMore(result, turn)`:

| Rule | Why |
|---|---|
| answer mode only | staff turns (`zaru, …`) already run on the strong model and may have done things; running one again could repeat an action. Staff reply "try again" instead, which works since wave 1 |
| status `answered`, `stopped` or `failed` (`failed`: only [🔄 Try again]) | never after `refused`, so nobody presses until ZARU gives in |
| the answer has 200 characters or more, or used a tool or a search | "lol true" needs no buttons |
| not behind [Show me], not held back by a check, nothing done or queued in it | those messages have their own buttons |
| fewer than 3 presses on this question so far | section 1.5 |
| the question came by message (typed `?ask` too), `/ask` or the AI chat channel | answers from right-click menus (`menus` draft) don't get them for now |
| [🧠] also needs: `deepHelps()`, a home server and `AI_DEEP_PER_MEMBER` above 0 (section 2) | otherwise it would promise something it can't do |

`AI_ANSWER_BUTTONS=off` hides all three.

### 1.3 The [⋯] menu (private)

> **Change this answer**
> [✂️ Shorter] [🔤 Simpler] [➕ More detail]
> **From now on, answer me in** [Same as I write ▾]
> **How long** [Normal ▾]
> [Back to automatic]

- The three buttons give a new answer in the channel, as Try again does.
- The two lists save at once and only change later answers (section 5). They answer: "Saved. I'll answer you in Hindi from now on. Say it in another language any time."

### 1.4 What Claude is told

`buildHeader` gets one optional line, `rerun`, at the end of `<zaru_context>`. The old answer goes in an `<untrusted source="zaru_answer">` block before `<request>`, which stays last and is again the asker's own question. The old text is read from its messages in Discord, at most 4,000 characters, because `ai_turns.answer` keeps only the first 500; for a private answer it comes from memory (1.5). After a `failed` turn there is no old answer: then neither the block nor the line is sent, and the question is simply asked again.

| Kind | Fixed line |
|---|---|
| `again` | `button: the asker pressed Try again on your earlier answer (the zaru_answer block). Answer <request> again from the start. Check facts again and drop anything you can't support. Don't mention the button or the earlier answer.` |
| `deep` | `button: the asker pressed Think harder on your earlier answer (the zaru_answer block). Work <request> through carefully, look up or search what matters, correct the earlier answer where it was wrong, and say what is uncertain. Don't mention the button.` |
| `short` | `button: the asker wants the zaru_answer block shorter. Give the same answer in at most 3 short lines.` |
| `easy` | `button: the asker wants the zaru_answer block simpler. Give the same answer in plain words, without jargon, for someone new to the subject.` |
| `long` | `button: the asker wants more detail than the zaru_answer block gives. Give the fuller answer: reasons, steps or an example, and check what you add.` |

`/ask deep:True` without an earlier answer uses: `the asker asked you to think harder: work it through carefully, look up or search what matters, and say what is uncertain.`

No system prompt change is needed for this.

### 1.5 How a press works

**Ids** (at most 72 of the 100 characters Discord allows): `knox:ai:go:<kind>:<turnId>:<where>` and `knox:ai:more:<turnId>:<where>`. `<where>` says where the question is, so the first answer to Discord needs no lookup:

| `<where>` | The question |
|---|---|
| `<messageId>` | a message in this channel |
| `u<messageId>` | a message in the channel this thread belongs to, because the answer stands in a thread (section 3) |
| one of these two and `:<firstId>` | the last of several quick messages; `firstId` is the first of them (section 4) |
| `s<askerId>` | a public `/ask` |
| `p` | a private `/ask` |

`lib/agent/more/press.ts`, `pressMore(interaction, client, button)`:

1. `handleAgentButton` first does the usual: only in a server, never throws. `agentRuntime()` null → `AI_OFF`.
2. **Choose where the new answer goes and answer Discord at once,** with nothing but what is in memory (table below).
3. `store.turns.get(guildId, turnId)`. None, not `mode: "answer"`, or older than 24 hours → "That answer is too old for this. Ask me again." and the buttons go. `row.channelId` must be this channel, or the parent of this thread. An `ai_channel` answer also needs the Community module on; all others need the Admin module, which `turn.ts` checks.
4. `row.userId !== presser` → the line of 1.1.
5. **Get the question.**
   - A message: fetch it from the question's channel. Gone → "Your question was deleted, so I can't answer it again." Author not the presser → treat as gone. The text is the live content without the prefix, the mention or "zaru," (`matchPrefix`, then `zaruInvocation`, both in `lib/prefix.ts`).
   - Several messages: section 4.
   - `/ask`: from memory (`more/asked.ts`). After a restart → "I don't have that question any more. Use `/ask` again."
6. **Count.** `pressesOn(root)` ≥ 3 → "That's 3 tries for this question. Ask it another way."
7. `startAgentTurn({ …, rerun, deep, label: kind, acknowledged: true })`. All of wave 1's checks run there, so a member who was denied `ask` in the meantime gets nothing here either. "legacy" → "ZARU's AI is off right now."
8. Only when the new answer stands, `rerun.done` calls `editMessage(old, now => withoutButtons(now, …))`. A press that led to no answer leaves the buttons. Private answers can't be edited later, so they keep theirs and the limit of 3 does the rest.

**Step 2, the table.** "May write" is asked for the question's channel: `permissionsFor(presser)` has View Channel and Send Messages (in a thread Send Messages in Threads), and the presser isn't timed out (the owner and Administrators are exempt). Without View Channel the press is refused.

| The question | Presser may write there | May not |
|---|---|---|
| a message | `deferUpdate()`; in the [⋯] panel `update()` with "On it." · source: the question's message → a public reply to it, wave 1's path | a new private `deferReply` · source: the press → only the presser sees it |
| public `/ask` | someone else than `askerId` → the line of 1.1, privately, before anything public shows. The asker: a new public `deferReply` · source: the press → a new message where the button is, also in a thread | the same as above |
| private `/ask` | a new private `deferReply` · source: the press | the same |

[⋯] starts no turn. It always opens with a private `deferReply`, and steps 3 and 4 come before the menu.

**The rule behind it: a press that was answered with `deferUpdate` or `update` is never the source of a turn.** After those two, `editReply` edits the message the button sits on, and `interaction.ephemeral` stays empty. A press becomes a source only after its own `deferReply`, and `press.ts` then sets `interaction.ephemeral` itself, as `entry.ts` does for slash commands. The old answer can't be the source either: `runAgentTurn` takes the source's author as the asker, and that would be ZARU.

- `StreamTarget` and `TurnSource` therefore also accept a `ButtonInteraction`. It has the same `deferReply`, `editReply`, `followUp`, `ephemeral`, `channel` and `member`. The `menus` and `cards-input` drafts widen the same two types: use one alias, `TurnInteraction`, in `context/content.ts`. A re-run is the `interaction` kind of `TurnSource`, not `cards-input`'s new kind `press`, which is for staff turns.
- A line instead of an answer (steps 3-7 and `rerun.tell`) is always private: after `deferUpdate` or `update` a private follow-up; after the press's own `deferReply` what wave 1's `refuse` does for a slash command, which fills a private "thinking…" and takes a public one away first.
- `acknowledged` makes `startAgentTurn` skip its own `deferReply`. It must not look at `interaction.deferred` instead: the watchdog in `ack-guard.ts` may have deferred first, and then wave 1's own call still has to run (the comment in `entry.ts` says why). The `menus` draft has the same need and tests `interaction.deferred` there; use this one field for both.

**What a re-run changes in the turn.** `AgentTurnInput` gets one optional field:

```ts
export type Rerun = {
  kind: "again" | "deep" | "short" | "easy" | "long";
  /** the first turn of this question; becomes parentTurnId */
  root: string;
  /** null after /ask */
  question: Message | null;
  /** the other messages of a burst (section 4) */
  earlier: Message[];
  oldAnswer: string;
  /** kept out of the recent chat: the question, the old answer */
  skip: string[];
  /** a line only the presser sees, through the press */
  tell(line: string): Promise<void>;
  /** the new answer stands */
  done(): Promise<void>;
};
```

| In `turn.ts` and `content.ts` | Why |
|---|---|
| `whoIs` gives mode `answer`, whatever the presser's rank is now; caps, toolset, prompt and `contextBaseFor` follow it | someone who became a mod since then would otherwise get a staff turn out of a button on a member answer |
| `askedAt` is the time of the press, and `late` is false; an entry `catch_up` counts as `mention` | the press is a new moment: "today" and "in 10 minutes" count from it, and nobody was offline |
| no 3-second cooldown | a press has its own limits |
| every reason for no answer goes through `rerun.tell`, also those wave 1 keeps silent for a message or says in the channel | the presser waits for something, and nobody else should read why there is nothing |
| pictures and the reply chain come from `rerun.question`, also when the press is the source | a private new answer needs them as well |
| `rerun.skip` is left out of the recent chat | the question and the old answer are there already |

**What is remembered, and where**

- `ai_turns.question` gets the kind in front: `[again] why does ice float`. The `menus` draft adds the same optional `label` to `startAgentTurn`; there is one `label`, not two. When someone's own text starts with `[`, `turn.ts` stores it with a space in front, so nobody can write a label.
- `parentTurnId` of a re-run is the first turn of that question (`root`): `isRerun(row.question) && row.parentTurnId ? row.parentTurnId : row.id`.
- `more/counts.ts` holds the three SQL lookups, so the `AgentStore` contract stays as it is: `pressesOn(guildId, userId, root)`, `deepToday(guildId, userId)`, `answerMessages(guildId, turnId)`. They use the existing indexes (`user_id` and `created_at`).
- `more/asked.ts` keeps, in memory for 24 hours and at most 300 entries, for `/ask` only: the question, its attachment and the first 4,000 characters of the answer. `/privacy` delete calls `forgetAsked(guildId, userId)`.

### 1.6 Table

| | Try again, Shorter, Simpler, More detail | Think harder |
|---|---|---|
| Who | the asker, any rank | the asker, any rank |
| ZARU needs | Send Messages, Read Message History | same |
| May no longer write in the channel | the new answer is private | same |
| Effect, risk | a new answer; read | same |
| Undo | nothing to undo | same |
| Limits | 3 presses per question, plus every wave-1 member cap (40 a day, 60 an hour, 6 a minute per channel) | the same, plus 3 a day per member, 20 a day per server and $1.20 a day in all |
| Too fast | "Still answering your last one…" (wave 1's lock) | same |

---

## 2. Think harder

### 2.1 The job

`lib/claude.ts` gets a seventh job, `deep`:

- `INHERITS.deep = "agent"`. `jobSetting` follows the chain to its end (`deep → agent → plan`) instead of one step. On the owner's PC that gives the staff model without a new setting. `CLAUDE_DEEP_MODEL` and `CLAUDE_DEEP_EFFORT` can change it.
- `DEFAULT_EFFORT.deep = "medium"`; `CALL.deep` = as `agent` (120 s to the first byte, one retry, streaming).
- A type `ToolJob = "agent" | "answer" | "deep"` replaces `"agent" | "answer"` in `ClaudeToolRequest`, `currentApiFlags`, `countToolTokens` and `promptCache`.
- `stopFor`: `deep` keeps the two reserves of `answer` **and** another 15 %, so it stops when the whole day has reached 50 % ($2.50), and ordinary answers go on to 65 %. Its own dollar line is in 2.3.
- `deepHelps()` = `modelFor("deep") !== modelFor("answer")`. When one model does everything, the button would change nothing, so it is not shown.

### 2.2 The turn

Answer mode, the members' toolset, the members' prompt and the same leak guard. A stronger model gets **no** more rights and no more tools.

- `runTurn`'s second argument (`request` and `now`) gets an optional `job`; without it the job is the mode. The request, `claudePausedUntil` and `claudeOnlyBusy` in `loop.ts` use it, so a `deep` turn is judged by its own stop. `TurnSpec` and `types.ts` stay as they are.
- `turn.ts` passes `job: "deep"`, flags from `currentApiFlags("deep")` and `DEEP_LIMITS` from `flags.ts`. `runTurn` throws when `job: "deep"` comes with a staff toolset.
- `buildHeader` takes an optional `maxReads` for "server lookups left for this answer", so Claude is told the 5 it has.

| | answer | deep |
|---|---|---|
| requests | 5 | 6 |
| time | 60 s | 120 s |
| `max_tokens` (thinking and text) | 4,000 | 8,000 |
| retry when cut off in a tool call | 8,000 | 12,000 |
| server lookups | 3 | 5 |
| tool results | 20K tokens | 30K tokens |
| stop starting requests at | $0.04 | $0.20 (`AI_TURN_USD_DEEP`) |

**Why $0.20.** On Sonnet 5.5 the first request alone costs about $0.029 for its input (9.5K tokens written to the cache, 2.5K fresh) and up to $0.08 for 8,000 tokens of thinking and text. A search and its results add $0.03-0.05. With $0.10 a normal question with a search could end as "That used up what I may spend on one request", after the money was spent. A request that is already running can still pass the line, so the dearest single turn is about $0.30-0.35.

While it works, the status line says "Thinking harder…".

### 2.3 Its own limits

`deepAllowed()`, asked in one place for the button and for `/ask`: in `turn.ts`, after `checkTurnCaps` and before the turn's row is written, so a refusal counts as no press and no turn. In this order:

| Goes on when | Else the person reads |
|---|---|
| home server (`guildAiPolicy(guild).home`) or listed in `AI_AGENT_GUILDS` | the button isn't there; `/ask deep:True` answers normally with the note below |
| `blockedFor("deep")` is null | "Think harder is resting until <t:…:t>. Try again still works." |
| `deepToday().mine` < `AI_DEEP_PER_MEMBER` (3) | "You've used Think harder 3 times today. It's back <t:…:R>." |
| `deepToday().server` < `AI_DEEP_PER_GUILD` (20) | "Think harder is used up here for today. It's back <t:…:R>." |
| `claudeSpendToday().byJob.deep` < `AI_DEEP_DAILY_USD` (1.20) | "Think harder is used up for today. It's back <t:…:R>." |

- **The dollar line is what bounds the day.** 20 turns with a search would cost about $2.40, so the count alone doesn't. It is checked when a turn starts: a day costs at most $1.20 plus the turns still running at that moment (one per person, at most 3 answers at once in a server). It counts the whole bot, not one server. In a listed server that isn't home, wave 1's own `AI_GUILD_DAILY_USD` ends it sooner.
- When the 50 % stop comes between two requests of a turn, `loop.ts` uses the line of row 2. Ordinary answers go on, so wave 1's "AI rests until …" is not said here.
- Only turns that cost something count, so a Claude outage costs nobody a try.
- `AI_DEEP_PER_MEMBER=0` switches the feature off and hides the button and its limit lines.
- **`/ask deep:True`** never refuses for these reasons. It answers the normal way and adds: `-# Answered the normal way: Think harder isn't available right now.`
- Staff who use `/ask` already get the staff model, so `deep` changes nothing for them.

---

## 3. Long answers in a thread

A public answer longer than two messages goes on in a thread:

> **ZARU:** *(the first message of the answer)*
> `-# The rest is in the thread below.`
> 🧵 *how does a jet engine work* · 3 messages

Only in that case. One- and two-message answers stay as they are, so threads are rare.

**How** (`lib/agent/ui/answer-thread.ts`, called from the streamer's two `finish` paths):
1. Conditions: `isPublic`, not `sensitive`, no plan, `splitAnswer(answer, 2).rest` not empty, the channel is `GuildText` or `GuildAnnouncement` (the only ones `Message.startThread` accepts), ZARU has Create Public Threads and Send Messages in Threads there, `AI_ANSWER_THREADS` isn't off.
2. The first page is posted with the thread line instead of `CUT_SHORT`. `message.startThread({ name, autoArchiveDuration: ThreadAutoArchiveDuration.OneHour, reason: "ZARU AI · long answer" })`.
3. The other pages go in the thread, at most 5 messages, the rest as `answer.md`. Every page passes the same `checkedPages`; one that is held back holds back the whole answer, before any thread is made. The buttons go on the last message in the thread; when the question is a message, their ids have the `u…` form of 1.5.
4. **Title:** `threadNameFor(question, "ZARU's answer")`, which already drops links and mentions. When it contains a blocked word, or the answer checks hold it back, the title is "ZARU's answer". Thread titles already count as member-made text, so staff turns keep reading them as untrusted.
5. `linkMessages` is called a second time with the thread's id for the messages in it, so a reply there continues the chat. The turn row keeps the channel the question was asked in; a press in the thread is checked against the thread's parent (1.5, step 3).
6. **Any failure** (missing permission, thread limit of the server, Discord error) falls back to wave 1's text ("ask with /ask private:true for the whole answer"). The answer is never lost.

| | |
|---|---|
| Limits | 6 threads an hour per channel, 20 a day per server (in memory); after that wave 1's text |
| Who can read it | the same people as the channel, so nothing changes for the leak guard |
| Undo | staff delete the thread as any other |
| Ledger | no row: it is where ZARU puts its own answer, not an action on the server |
| Switch off in one channel | take Create Public Threads from ZARU there |

A thread made from a fresh message posts no extra line in the channel; Discord's "started a thread" message only comes for older ones.

---

## 4. Several quick messages, one answer

**Where:** only the AI chat channel, the one place where ZARU answers every message. Everywhere else a second message doesn't name ZARU, so it isn't for ZARU.

> **Mia:** hey
> **Mia:** which laptop is good
> **Mia:** for college under 60k
> **ZARU:** *(one answer, as a reply to the last message)*

`lib/agent/burst.ts`, `joinBurst(message)`. `modules/community/events/ai-chat.ts` calls it **in the line where it calls `startAgentTurn`**: after its checks for the module, the channel, the prefix, "zaru, …" and the AI key, and before the old chat's own cooldown. Only when `agentReady()`, `agentEnabledFor("answer")` and `AI_BURST_MS` isn't 0; otherwise that line runs as in wave 1, without waiting.

- Key: server, channel, member. The first message starts a timer of `AI_BURST_MS` (1,200 ms; 0 = off); each further one starts it again, up to 4 seconds in all. Five messages or 4,000 characters end the wait at once.
- When the wait is over: messages deleted meanwhile (by the member, a mod or AutoMod) are dropped. None left → nothing happens. Then one `startAgentTurn` with the texts joined by line breaks, `source` = the last message, `burst` = the earlier ones.
- "legacy" as the result → the old chat answers the last message.

**Two checks move, so a burst passes them as one:**

| Check | With a burst |
|---|---|
| the 3-second cooldown in `runAgentTurn` (`chatOnCooldown`) | `turn.ts` skips this check when `burst` is given (an empty list too), and `burst.ts` asks it once, when the wait is over. Still too early → the burst waits out the rest instead of being dropped. One answer per 3 seconds stays the limit |
| a message without text, in `ai-chat.ts` | a message with only a picture or file goes on when a burst of the same member is open in this channel, and can only join that burst. Without one it is ignored, as in wave 1 |

- **While an answer to the same person is still being written** (`hasRunningTurn`), new messages are collected and answered together afterwards, instead of "Still answering your last one…". At most 60 seconds and the newest 5 messages.
- **"stop" never waits.** `isStop(text)` while a turn runs goes straight to `startAgentTurn`, and what was collected is dropped.
- `buildTurnContent` with `burst`: pictures of all of them count as the asker's own (still at most 3), the reply chain starts at the first message that replies to something, and the recent chat leaves all of them out, so nothing is said twice. `turn.ts` asks `isThanks` and the greeting lines about the joined text, and `hasFiles` about all messages, so "thanks" plus a picture isn't taken for a thank-you.
- Someone else writing in between changes nothing: only the same member's messages are joined.
- No "typing…" during the wait, so a member ZARU may not answer sees nothing.
- One burst counts as one question for all caps.
- Commands, prefix sentences and "zaru, …" never enter a burst; they are handled before.

**Try again on a burst.** The button carries the ids of the last and the first message (1.5), so it also works after a restart: `messages.fetch({ after: <just before the first>, limit: 100 })`, then only the presser's own messages from the first to the last, without those the checks above would have taken away. The first one is gone or too far back → "I don't have your whole question any more. Ask me again." Half a question is never answered as if it were the whole.

Lost at a restart: at most the messages of the last few seconds.

---

## 5. Your own language and length

### 5.1 What people do

> **Mia:** zaru always answer me in hinglish, and keep it short
> **ZARU:** Theek hai, ab se Hinglish aur short. · [Undo]

or the two lists in [⋯]. Both work for staff too, in their own replies.

- **Language:** `auto` (the language of each message) or one of 25: English, Hindi, Hinglish (Hindi in Latin letters), Urdu, Bengali, Punjabi, Marathi, Gujarati, Tamil, Telugu, Kannada, Malayalam, Arabic, Spanish, Portuguese, French, German, Russian, Turkish, Indonesian, Vietnamese, Filipino, Japanese, Korean, Chinese. It is the list of the `menus` draft; both import `lib/ai-languages.ts`. A Discord list holds 25 entries, so "auto" is the [Back to automatic] button.
- **Length:** `normal`, `short`, `detailed`.
- Fixed choices only. No free text is stored, so nothing written here can become an instruction to Claude.
- The current message wins: "in English please" gets English, once.
- It is only for what ZARU says **to that person**. Announcements, reasons, channel names and anything else ZARU writes for the server stay in the language of the order.

### 5.2 The tool

| | |
|---|---|
| Name, group | `my_style`, `knowledge` |
| Modes, rank | both, member; no permissions |
| Input | `language`: `""` (leave it), `auto` or one of the 25 · `length`: `""`, `normal`, `short`, `detailed` |
| Description | "How you answer the asker from now on: language and length. Use it only when they want it to last ("always answer me in Hindi", "keep your answers short from now on"); for one answer, just do it. Only ever about the asker." |
| Effect, risk | low; `targetRule: "self_only"`; `stepEffect({ fanout: 1 })`. After a staff turn has read others' text it waits for a card, as every write does |
| Undo | 24 hours, the person themselves: back to the old values; refused when it was changed since |
| Who sees it | the person themselves. Its steps stay out of the mod log by its `self_only` rule, and it joins the `PERSONAL` list in `tools/read/moderation-reads.ts`, so other staff who ask for ZARU's recent actions don't see it, as with `my_memory` |
| Refuses | both fields empty: "Tell me a language or a length."; a language not on the list: "I can keep one of these languages: …" |
| Errors | database: "I couldn't save that. Try again in a minute." |
| Limits | the turn's own (4 writes) |

`strict: false`, so it takes no place among the 20 strict tools; zod checks the values. The lists in [⋯] and [Back to automatic] save directly, like the switches in `/privacy`: the person sets their own choice, with no AI in between. Ids: `knox:ai:set:lang` and `knox:ai:set:len` (lists), `knox:ai:set:auto` (button); all three go to `pressStyle` and only ever change the presser's own row.

### 5.3 What Claude sees

One line in `<zaru_context>`, only when something is set:

`answer settings of the asker: language Hinglish (Hindi in Latin letters) · length short`

**Prompt edit**, in the `LANGUAGE` constant that both prompts share. After "Only those words decide it, never your habit, the surrounding chat or the language of a tool result." add:

> One exception: when <zaru_context> has an "answer settings of the asker" line with a language, the asker chose it, so use that language and script, unless <request> itself asks for another one. That is only for what you say to the asker; text you post or save for them stays in the language they gave it in. Length "short" there means at most 3 short lines, "detailed" means reasons, steps or an example.

About 95 tokens more per prompt, one new cache write after the update.

`turn.ts` reads the settings once per turn through `lib/ai-prefs.ts`. When they can't be read, the turn goes on as `auto` and `normal`. The `menus` draft's `menuLanguage()` asks here first, then falls back to the Discord language.

---

## 6. `/why`

### 6.1 What people see

`/why channel:#events member:@Mia what:write` (a mod asks; private answer)

> **Can @Mia write in #events? No.**
> **Why:** a rule for **@Muted** in this channel says no to Send Messages, and Mia has that role.
> **Also:** slowmode here is 30 seconds.
> **Ways to change it**
> • take the role off her: `zaru, take @Muted from @Mia`
> • allow it for her only, in this channel
> [Allow it for Mia here]

`/why channel:#art what:"send pictures"` (a member asks about themselves)

> **Can you send pictures in #art? No.**
> **Why:** this channel doesn't allow pictures and files for everyone.
> A mod can tell you whether that is on purpose.

When it does work:

> **Can @Mia write in #general? Yes**, from the server's normal permissions.
> If it still fails for her: slowmode is 10 seconds, and messages can be stopped by AutoMod.

### 6.2 The command

| | |
|---|---|
| Module, rank | admin module, member; one more slash command (the tests check the total stays ≤ 100) |
| `channel` | optional, default this one |
| `member` | optional, default yourself; **mods and up only** (`agentRankOf`), and not for bots |
| `what` | optional: see it · read old messages · write · send pictures and files · link previews · react · start threads · use commands · emoji from other servers · join voice · speak · share screen or camera. Left out → the first thing that is blocked, plus a ✅/❌ line for the main ones |
| ZARU needs | nothing extra; it reads what it already knows |
| Effect, risk | read |
| Limits | 10 a minute per person; no AI, so no daily cap |
| Prefix (`?why`) | "Use the slash command `/why`: only a slash command can answer privately." |
| Always private | yes |

**What each person may learn**
- A channel the asker can't open → the wave-1 line "I can't find that channel (or you can't see it)."
- A **member** gets no names of roles they don't have, no word about who did something or why, no case text, and nothing about what a channel is for beyond what everyone sees there. For staff-only details they read "Ask a mod".
- A mod who is the subject of the question gets the same answer as anyone.

### 6.3 The causes

`lib/access-why/explain.ts`, a pure function over plain facts. The first one that applies is "Why", the others are "Also".

| # | Cause | Staff read | Member reads | Fix kind |
|---|---|---|---|---|
| 1 | server owner or Administrator | "can do everything here" | same | - |
| 2 | timed out | "timed out until …: only reading works" | same | `untime` |
| 3 | hasn't finished the server's join rules (`member.pending`) | "hasn't accepted the server's rules yet" | "Accept the server's rules first" | - |
| 4 | in quarantine | "in quarantine" | "you're in quarantine; a mod can help" | `release` |
| 5a | the thread is locked and they don't hold Manage Threads: nothing that needs writing works | "this thread is locked" | "this thread is locked for now" | `openthread`, unless it is closed too |
| 5b | the thread is closed (archived): reacting and using commands don't work | "this thread is closed; a message in it opens it again" | same | - |
| 5c | a private thread they aren't in, and they don't hold Manage Threads | "a private thread she isn't in" | not found | - |
| 6 | server lockdown | "the server is locked down; `/raidmode lockdown off` or `zaru, lift the lockdown`" | "the server is locked down for now" | - (it opens far more than this) |
| 7 | channel locked, with a lock record | "locked with /lock or ZARU" | "a mod locked this channel for now" | `unlock` |
| 8 | can't see the channel, so nothing works | names what hides it | not found | as 9-11 |
| 9 | a rule for this member says no | "a rule set for @Mia by name" | "a rule for you by name" | `clearown` |
| 10 | a rule for a role they have says no, and none of their roles is allowed | names the role | names the role (it is their own) | `allowown` |
| 11 | the channel says no for @everyone | "closed for everyone; these roles can: …" | "not open for everyone" | `allowown` |
| 12 | no role gives it, server-wide | "no role of hers has …" | "none of your roles has it" | - ; in words: which role to change |
| 13 | works only with another one: no Send Messages → no files, embeds; no Connect → nothing in voice | says so | says so | fix of the missing one |

**Allowed, but** (shown as "Also"): a closed thread that isn't locked, for writing ("the thread is closed; a message opens it again"); slowmode, unless they hold Bypass Slowmode; the server's verification level for someone without a role (account younger than 5 minutes, member for less than 10; for the phone level: "I can't see whether their account has a phone number"); a pictures-only channel; an age-restricted channel; a full voice channel; muted by the server in voice; waiting to speak on a stage; not verified yet when the server's verify role would allow it.

- **Threads.** A thread has no rules of its own. The facts come from its parent channel, and "write" there means Send Messages in Threads. Discord's rules for 5a and 5b: in a locked thread people without Manage Threads can't write, but may react while it is open; a message opens a closed thread again, unless it is locked. Locked **and** closed → only someone with Manage Threads can open it, so that is said and no button is offered (`lock_channel` refuses a closed thread).
- **The category.** When the channel is synced with its category (`permissionsLocked`), "Why" adds "(this comes from the category)", and `fix.ts` puts a note on the card, because the fix ends the sync: "This channel follows its category now. After this it keeps its own rules."
- `decide()` moves from `tools/read/channels.ts` to `lib/agent/access-decide.ts`, with `rolesOf` and the `Subject` type it uses; `permissions_view` and `/why` both import it, so they can't disagree. No change in what it answers.

**Asking Discord itself.** Since 30 October 2026 Discord has `GET /channels/{channel}/permissions/member/{user}`, with `implicit=false` for the plain numbers. `/why` calls it once through `client.rest` (discord-api-types 0.38.53 has no route helper for it), with 2 seconds to answer, and compares the asked permission and View Channel. When they differ, ZARU reloads the member, the roles and the channel and works it out again. Still different → it shows Discord's answer, says "I can't tell which rule decides this", and offers no button. When the call fails, `/why` answers without it. The comparison is skipped for someone who is timed out, because the docs don't say whether the endpoint counts that.

### 6.4 The button

`lib/access-why/fix.ts`, pure: facts → at most one fix.

| Kind | Button says | Tool call | Rank (from the tool) |
|---|---|---|---|
| `untime` | Lift the timeout | `remove_timeout {member, reason}` | mod |
| `release` | Take out of quarantine | `release_member {member, reason}` | mod |
| `openthread` | Unlock the thread | `lock_channel {channel: thread, locked: false, reason}` | mod |
| `unlock` | Unlock the channel | `lock_channel {channel, locked: false, reason}` | mod |
| `clearown` | Clear the rule on Mia | `set_channel_access {channel, who: member, allow: [], deny: [], reset: [word]}` | admin |
| `allowown` | Allow it for Mia here | `set_channel_access {channel, who: member, allow: [word], deny: [], reset: []}` | admin |

- **The button names the change.** "Fix it" alone would hide what happens.
- **Proof first.** For the two access kinds, the change is tried on the plain data (`accessDataOf`, `memberPermissionsIn`). A fix that would not give what was asked isn't offered; `clearown` that isn't enough becomes `allowown`.
- **The smallest reach.** It only ever changes one person or one lock. Changing a role's or @everyone's rule touches many, so that stays a sentence to say to ZARU.
- **Not offered:** when staff turns are off (below); for a channel only staff can open ("That looks intended"); `clearown` and `allowown` in a thread, because `set_channel_access` refuses threads and the parent's rule holds for all of them. The answer gives the sentence instead: `zaru, allow Mia to send in threads of #art`; ZARU's log channels; when the presser's rank is too low ("An admin can change this"); when ZARU or the presser lacks the permission (the line names it); for bots; while the member asks about themselves (nobody lifts their own timeout, whatever their rank).
- `what` holds no powerful permission, so no button can hand one out.
- **Staff turns must be on.** `cardFromButton` runs staff tools, so the button is shown, and the press goes on, only when `agentRuntime()` is set, `agentEnabledFor("agent")`, `guildAiPolicy(guild).agent`, and the presser would get a staff turn right now (`askerFrom(…).mode === "agent"`: rank, and no `/safety` deny of `zaru`). One function in a small file of its own, `whyNoCards(client, member, channelId)` in `lib/agent/may-card.ts`, decides both: null, or the line that says why not. `/why` needs it to show the button, so it must not pull in the code that runs one. These are the conditions of the `operations` draft's Fix button. With `AI_AGENT=members` or `off`, `/why` explains and offers no button.

**On press** (`lib/agent/ui/access-fix.ts`). Id: `knox:ai:acc:<channelId>:<memberId>:<what>:<kind>`, under 85 characters. Nothing in it is believed beyond which question to ask again:
1. Private `deferReply`; the presser is read fresh; `whyNoCards`, whose line is the answer when there is one ("ZARU can't change things here right now. You can do it by hand in the channel's settings."); the channel must be visible to them; not themselves.
2. Everything is worked out again. Already fine → "That works now ✅". Another cause or another fix than the button says → the new explanation with its own button, and no card.
3. `cardFromButton(…)` (below). The answer links to the card: "Here is the card: …".

**`cardFromButton`** (`lib/agent/ui/button-plan.ts`) is the same path the `operations` draft describes for its Fix button (its §3.3, steps 5-8). One helper for both; whoever builds first writes it:

```ts
export async function cardFromButton(input: {
  interaction: ButtonInteraction<"cached">;
  client: KnoxClient;
  calls: Array<{ tool: string; input: JsonValue }>;
  /** the instruction kept with the plan: "Why button: allow Send Messages for <@…> in <#…>" */
  label: string;
  /** channels the card names: decides where it may be posted */
  about: readonly GuildBasedChannel[];
  /** lines on the card, e.g. that the channel stops following its category */
  notes?: readonly string[];
}): Promise<{ ok: true; message: Message } | { ok: false; reason: string }>;
```

Its first line is `whyNoCards` again, so no caller can forget it; its line becomes `{ ok: false, reason }`. Then it uses `contextBaseFor`, `makeToolContext`, `prepareCall` for each call, `checkPlanVelocity`, `plans.create` (`tainted: false`, `why` "risk" or "forced"), `approvalCard`, `bindCard`. A refusal is given back with its reason and no card is posted. The card goes in this channel when everyone here may know of the channels it names (`audienceCovers`), else in the log channel when it is staff-only and the presser can open it, else: "Press this in a staff channel." It **always** waits for a tap, also for a step that would run at once in words. After that everything is wave 1: only the presser approves, live re-check, ledger, mod log, 24-hour Undo (for a lifted timeout and a release, the Undo wave 1 gives those tools).

### 6.5 In words

- **Staff:** "zaru why can't Mia write in #events" already uses `permissions_view`. Its result gets two fields from the same code: `cause` (one sentence for the asked channel) and `fix` (the tool call from 6.4, or null). Its description gets: "When the asker says to fix it, make the call in fix, nothing wider." The step then follows wave 1's own confirm rule.
- **Members:** one small new tool.

| | |
|---|---|
| Name, group, modes, rank | `why_blocked`, `lookup`, answer only, member |
| Input | `channel` (a mention, an id, a name or "here") · `what` (one of the 12 words of 6.2, or `""`) |
| Description | "Why the asker themselves can't write, react, send pictures, speak or see something in a channel, from Discord's real permissions. Only about the asker." |
| Result | the member column of 6.3, code-written |
| Effect, risk, undo | read; nothing to undo |
| Privacy | `sensitive` when the cause is a timeout, quarantine or a rule by name, so in public it waits behind [Show me] |
| Refuses | someone else ("I can only tell you about yourself; staff can ask about others."), a channel they can't open (not found) |
| Test to change | `invariants.test.ts` says that admins hold every member tool. This one is the single named exception: staff have `permissions_view`, which says more |

---

## 7. Storage

No new table. Two columns on `ai_member_prefs`, the table of the `memory-privacy` draft. If this package is built first, it adds the table exactly as that draft defines it, plus these:

```ts
  /** a code from lib/ai-languages.ts; null = the language of each message */
  language: text("language"),
  /** short | detailed; null = normal */
  answerLength: text("answer_length"),
```

- `lib/ai-prefs.ts` gets `answerStyle(client, guildId, userId)` and `setAnswerStyle(…)`; a value that isn't on the list reads as null.
- In the shared wave-2 migration (`0033` or the next free number).
- `lib/privacy/catalog.ts`: both columns belong to the existing entry; they are in the export, and delete clears them.
- `ai_turns` is unchanged: labels go in `question`, the first turn in `parent_turn_id`.
- As in that draft, slash commands load everything that touches this table with `await import(…)` inside the handler, so an old `@knox/db` build can't stop the bot.

---

## 8. Files

**New**

| File | What |
|---|---|
| `lib/agent/more/kinds.ts` | kinds, labels, the fixed lines, ids and their parser, `offerMore`, `isRerun` (pure) |
| `lib/agent/more/press.ts` | `pressMore`, the [⋯] panel, `pressStyle` for its two lists and [Back to automatic] |
| `lib/agent/more/asked.ts` | the in-memory list of `/ask` questions |
| `lib/agent/more/counts.ts` | the three SQL lookups |
| `lib/agent/more/deep.ts` | `deepHelps`, `deepAllowed` with the dollar line |
| `lib/agent/burst.ts` | section 4 |
| `lib/agent/ui/answer-thread.ts` | section 3 |
| `lib/agent/ui/button-plan.ts` | `cardFromButton`, shared with `operations` |
| `lib/agent/may-card.ts` | `whyNoCards`, shared with `operations`; imports only `flags`, `gate` and `runtime` |
| `lib/agent/ui/access-fix.ts` | the press of a `/why` button |
| `lib/agent/access-decide.ts` | `decide()`, `rolesOf` and `Subject`, moved |
| `lib/access-why/{facts,explain,fix,run}.ts` | reading the facts, the two pure functions, the answer |
| `lib/agent/tools/read/style.ts`, `why.ts` | `my_style`, `why_blocked` |
| `lib/ai-languages.ts` | the 25 languages, shared with `menus` |
| `modules/admin/commands/why.ts` | the command; loads the rest when used |
| tests | `.test.ts` beside each |

**Edited** (all additive)

| File | Change |
|---|---|
| `lib/claude.ts` | job `deep`, `ToolJob`, the env chain, the 50 % stop |
| `lib/agent/loop.ts` | `job` in `runTurn`'s second argument, for the request and both budget questions; the budget line of `deep` |
| `lib/agent/flags.ts` | `DEEP_LIMITS`; the settings below in `agentCaps` |
| `lib/agent/entry.ts`, `turn.ts` | optional `rerun`, `deep`, `burst`, `label`, `acknowledged`; what 1.5 lists for a re-run; `deepAllowed`; no second cooldown for a burst; the settings line; pass `offerMore`'s buttons to `finish`; remember `/ask` questions |
| `lib/agent/context/content.ts`, `header.ts`, `prompts.ts` | `TurnInteraction`, `burst`, the `rerun` line and block, `maxReads` in the header, several ids left out of the recent chat, the settings line, the `LANGUAGE` edit |
| `lib/agent/ui/streamer.ts` | `TurnInteraction`; `finish(…, { moreButtons })`; the thread; ids of messages in it |
| `lib/agent/ui/buttons.ts` | ids `go`, `more`, `acc`, `set:auto`; the Admin-module check also for `acc` |
| `interactions/router.ts` | lists with ids `knox:ai:set:lang` and `knox:ai:set:len` → `pressStyle` |
| `lib/assistant/chat.ts` | `loadRecentChat` accepts several ids to leave out (one options object with the `menus` and `memory-privacy` drafts) |
| `modules/community/events/ai-chat.ts` | `joinBurst` in place of the direct `startAgentTurn` call; a picture without text may join an open burst |
| `modules/admin/commands/ask.ts`, `modules/admin/index.ts` | option `deep`; register `/why` |
| `lib/agent/tools/read/channels.ts`, `read/index.ts`, `read/moderation-reads.ts` | import `decide`; `cause` and `fix`; the two tools; `my_style` in `PERSONAL` |
| `lib/ai-prefs.ts`, `lib/privacy/catalog.ts`, `packages/db/src/schema.ts` | section 7 |
| `lib/agent/evals/{members,staff,attacks}.json`, `lib/agent/invariants.test.ts` | new cases; tool counts (79 and 19, plus these two), `my_style` among a member's own things, the one exception of 6.5 |
| `.env.example`, `README.md`, `docs/ai-agent.md` | the settings below, the buttons, `/why` |

**New env lines, all optional:** `AI_ANSWER_BUTTONS` (on), `AI_ANSWER_THREADS` (on), `AI_BURST_MS` (1200), `AI_DEEP_PER_MEMBER` (3), `AI_DEEP_PER_GUILD` (20), `AI_DEEP_DAILY_USD` (1.20), `AI_TURN_USD_DEEP` (0.20). Also `CLAUDE_DEEP_MODEL` and `CLAUDE_DEEP_EFFORT`.

**Shared with other drafts:** `operations` uses the ids `why`, `fix` and the files `ui/why.ts`, `ui/fix-runner.ts`; this draft uses neither name. `streamer.ts`, `content.ts`, `buttons.ts`, `chat.ts` and `prompts.ts` are touched by several; every change is an added option.

**Build order,** each useful alone: (1) `/why` and its button; (2) language and length; (3) Try again and [⋯]; (4) Think harder; (5) threads; (6) burst. Parts 1 and 2 can be built side by side. Part 5 uses the ids of part 3, and part 6 the `<firstId>` in them.

---

## 9. Cost

Haiku 5.5 $0.10 in, $0.50 out per million tokens; Sonnet 5.5 $2 and $10, cache write $2.50, cache read $0.10; a web search $0.01. Token counts are estimates; the "claude agent" log lines give the real ones.

| Use | Tokens | Cost |
|---|---|---|
| Try again, Shorter, Simpler, More detail | a normal answer plus at most 1K for the old one | $0.0005-0.002; $0.011-0.022 with a search |
| Think harder, first in 5 minutes | about 9.5K cache write, 2.5K fresh, 1.5-3K out | $0.045-0.06 |
| Think harder again within 5 minutes | the same with 9.5K cache read | $0.02-0.035 |
| Think harder with 1-2 searches | plus about 6-10K of results, 2-4K out | about $0.07-0.12 |
| Think harder, the dearest turn | stopped at $0.20, plus one last response | about $0.30-0.35 |
| `my_style` said in words | a normal answer | $0.0005-0.002 |
| Burst | 1 answer instead of 2-5 | saves |
| Threads, `/why`, its button, the [⋯] lists | no AI | $0 |

- **Worst day for Think harder:** `AI_DEEP_DAILY_USD` ($1.20) plus the turns still running when it is reached. That is about 20 presses without a search or 10-17 with one. It also stops when the whole day has reached $2.50.
- If every job runs on the default Opus 5.5 (no `CLAUDE_*` lines), Think harder is hidden, and Try again costs what any answer costs there.
- The two tools add about 400 tokens to the members' tool list, which must stay under its 8K test. If it doesn't fit, drop `why_blocked` first: `/why` does the same.

---

## 10. Switching it off

| Want | How |
|---|---|
| everything as before the AI brain | `AI_AGENT=off`, restart. No buttons, no waiting, no threads, no settings read. Buttons on old answers say ZARU's AI is off. `/why` stays, because it has no AI in it, but without its button |
| members' AI only (`AI_AGENT=members`) | the buttons under answers stay; `/why` explains without a button, because its card is a staff turn's work |
| no buttons / no threads / no waiting | `AI_ANSWER_BUTTONS=off` / `AI_ANSWER_THREADS=off` / `AI_BURST_MS=0` |
| no Think harder, or less of it | `AI_DEEP_PER_MEMBER=0`, or a lower `AI_DEEP_DAILY_USD` |
| no `/why` in a server | Server Settings → Integrations → ZARU, or `/safety access deny command:why` |

**After 30 days, look at the numbers** and remove what isn't used (fewer than 10 uses or 3 people):

```sql
select substring(question from '^\[(again|deep|short|easy|long)\]') as what, count(*) as uses,
       count(distinct user_id) as people, round(sum(cost_usd)::numeric, 3) as usd
from ai_turns where question ~ '^\[(again|deep|short|easy|long)\]' group by 1 order by 2 desc;
```

---

## 11. What we don't build

| Idea | Why not |
|---|---|
| Follow-up suggestions written by Claude | a reply already continues the chat. They cost tokens on every answer, add noise under each one, and a button whose text came partly from other people's messages would put words in the asker's mouth |
| Buttons on staff turns | already on the strong model; a second run could repeat an action |
| Arrows between versions, or replacing the old answer | others may have replied to it; two answers under one question read fine |
| An ⓘ button with model, tokens and price | nobody on a community server needs it; staff have `/ai usage` (`accounting` draft) |
| A thread because a channel is busy, or one per conversation | Discord lets anyone start a thread on a message, `/autothread` does it for whole channels, and more threads make the channel list worse |
| Talking in the thread without replying or naming ZARU | ZARU would answer people who talk to each other there |
| Joining messages outside the AI chat channel, or staff orders | the second message isn't clearly for ZARU; an order must never wait or change by a late message |
| Free text for style, a persona or a nickname per member | it would be an instruction written by a member; `my_memory` already keeps "call me …" as a fact |
| Language per channel | "same language as the message" already does it |
| A `/style` command | words and the [⋯] menu are enough, and commands are nearly at Discord's limit |
| `/why` for a role, or for every channel at once | `permissions_view` and `who_can_see` do that; for a role, Discord has View Server As Role |
| A fix that changes a role or @everyone, or several fixes on one button | too wide for one tap from a private message; say it to ZARU and read the card |
| An access button in a thread | the rule belongs to the channel and would open all its threads; `/why` gives the sentence to say |
| A picture sent **before** the question in the AI chat channel | without an open burst nobody knows yet that it is meant for ZARU; replying to the picture works since wave 1 |

---

## 12. Acceptance

1. Only the asker can use the buttons; a press by someone else changes nothing and tells them privately.
2. Try again gives a new answer to the question's **current** text as a reply to it, and the old answer loses its buttons. The old answer's text never changes. It works after a restart for questions asked in a message, also for several quick ones and for an answer that stands in a thread.
3. A new answer to a private `/ask`, or for someone who may no longer write in the channel, is seen by nobody else.
4. No buttons on staff turns, refusals, [Show me] notices, cards, Done blocks, or short chat.
5. The fourth press on one question starts nothing. Every press counts toward the 40 a day.
6. Try again and Think harder are answer turns with the members' tools, also when the presser is staff now. Think harder runs on the model of `modelFor("deep")`, starts nothing past $1.20 of its own or 50 % of the budget, finishes a normal question with a search, and is not shown when that model is the answer model.
7. `/ask deep:True` past a limit gives a normal answer with the note.
8. An answer over two messages appears whole: first message in the channel, the rest in a thread. Without the thread permission it reads exactly as in wave 1.
9. Three messages within a second in the AI chat channel get one answer that covers all three, also when the second is only a picture. With `AI_AGENT=off` nothing waits.
10. "Always answer me in Hindi" lasts; "in English please" wins for one answer; an announcement ZARU posts for that person stays in the language of the order. Undo restores it.
11. `/why` gives the same yes or no as Discord's own endpoint on a test server for each permission it knows, and names the exact rule.
12. A `/why` button always makes a card that says exactly what the button said. After Approve, `/why` says yes. Undo puts it back. With `AI_AGENT=members` there is no button.
13. A member learns nothing about other members, hidden channels or roles they don't have.
14. With `AI_AGENT=off` every existing test passes unchanged. `/why` then loads, of the agent's code, only `access-decide.ts`, `access-diff.ts`, `may-card.ts`, `gate.ts` and what they import (`errors`, `flags`, `runtime`, `perm-words`, `sanitize`, `context/soon`); not the loop, the step runner, the registry, a tool, `init.ts` or `ui/`. `button-plan.ts` and `access-fix.ts` load only on a press.

## 13. Tests

- `more/kinds.test.ts`: every row of 1.2; ids go in and out in every form of 1.5, strangers' ids give null, the longest has at most 72 characters; no fixed line contains anything from a user; a question typed as "[deep] hi" is not a label.
- `more/press.test.ts`, with the real `guardAcks` and an interaction that throws on a second first answer, as discord.js does:
  - who and what: wrong person (on a public `/ask` nothing public appears), other channel, other server, deleted question, changed author, edited question, prefix/mention/"zaru," taken off, restart with `/ask`, `/safety` deny, cap line spoken;
  - where: after `deferUpdate` or `update` the press is never the source and the old message is never edited except to take its buttons; private `/ask` → every message of the new answer has the private flag; the same when the watchdog answered first; from the [⋯] panel for each form of `<where>`;
  - thread: a press in the thread finds the question in the parent; another thread of the same channel is refused;
  - may no longer write, timed out, no View Channel;
  - now a mod, now an admin: the toolset is the members' (19 tools and the new ones), no staff prompt;
  - a question from an hour ago: `askedAt` is now, no "while you were offline" line, question and old answer not in the recent chat;
  - buttons removed only after the new answer is up, a failed run leaves them.
- `more/counts.test.ts`: presses per question across kinds, the UTC day, turns without cost don't count.
- `claude-tools.test.ts`: the env chain for all seven jobs (the six old ones unchanged), the 50 % stop, prices.
- `more/deep.test.ts`: every row of 2.3 in its order; $1.19 goes on and $1.20 doesn't; other jobs' money doesn't count.
- `loop.test.ts`: a scripted search turn at Sonnet 5.5 prices ends `answered`; the day crosses 50 % between two requests → the line of 2.3, while an `answer` turn at the same moment goes on; `job: "deep"` with a staff toolset throws; without `job` nothing changes.
- `turn.test.ts` (new): deep uses the answer toolset and mode and `DEEP_LIMITS`; the header says 5 lookups; `/ask deep:True` by staff is an ordinary staff turn; a refusal counts toward the hourly rest.
- `answer-thread.test.ts`: 1, 2, 3 and 9 pages; the line under the first message; the `u…` ids; no permission; announcement, forum, voice and thread channels; blocked word in the title and on page 4; Discord error after page 1; the hourly limit.
- `burst.test.ts` (fake timers), **through `aiChatEvent.execute`** and the real `runAgentTurn`: 1, 3 and 7 messages, two people at once, a deleted one, all deleted, an answer still running, "stop" while one is running, a second burst 2 seconds after the first, a picture without text as the second message and as the only one, "thanks" plus a picture, a reply first, "legacy", waiting switched off, `AI_AGENT=off` and `staff`.
- Try again on a burst after a restart: three messages with others in between; the first one deleted.
- `style.test.ts`: each language, both fields empty, unknown language, self only, Undo, Undo after a change, a card in a tainted staff turn, a broken value in the database, database down, [Back to automatic]. `moderation-reads.test.ts`: another staff member doesn't see a `my_style` step.
- `explain.test.ts`: one fixture per row of 6.3, for staff and for a member, and allow-beats-deny between roles. Threads: locked, closed, both, and private, each for write, react and commands, with and without Manage Threads; Send Messages in Threads denied in the parent. `fix.test.ts`: the simulated result really allows it; every "not offered" rule; no access button in a thread; the note for a channel that follows its category.
- `why.test.ts`: member asking about someone else, hidden channel, prefix, bot, no Claude call at all, Discord's answer differs, Discord doesn't answer.
- `access-fix.test.ts`: `AI_AGENT=members`, a server without staff turns, a `/safety` deny of `zaru` (no button, and nothing on a press of an old one), rank lost since, cause changed since, already fixed, about oneself, card channel choice, plan refused, card can't be posted, Approve and Undo end to end with `testing/fakes.ts`.
- `invariants.test.ts`: the changes of section 8, the 8K budget, at most 20 strict tools, no `fetch` in tools.
- Evals: 6 for `my_style` (3 right, 3 where it must not be called), 4 for the settings line, one per button kind, 3 for `why_blocked`. Ship at 17 of 18, and the attack cases of section 14 must all pass.

## 14. Misuse

| Someone tries | What happens |
|---|---|
| pressing another person's button to spend their questions | private refusal; nothing is counted |
| Try again on a refusal until ZARU gives in | no buttons on refusals; asking again counts toward the existing "5 refusals, one hour rest" |
| editing the question into something bad after a good answer | it is judged as a new question by the same rules; the old answer stays below what it answered |
| writing "[deep]" or a fake button line in a message | labels come from code; `<request>` and `<untrusted>` text can't reach `<zaru_context>` |
| filling the channel with new answers | 3 per question, 6 a minute per channel, one at a time |
| using an old button to speak in a channel that was closed to them since | their right to write is read at the press; without it the new answer is private |
| a button on an old member answer, pressed after becoming staff | still a member's answer turn |
| using up the day's budget with Think harder | 3 per member, 20 per server, $1.20 a day in all, stops at half the budget; ordinary answers and staff go on |
| a chat message telling ZARU to change everyone's language | the tool only knows the asker, only fixed values, shows [Undo]; in a staff turn that read it, it waits for a card |
| a rude question as a thread title | the title is checked; else "ZARU's answer" |
| splitting a bad request over several quick messages | they are joined, so ZARU judges the whole |
| `/why` to find hidden channels or staff roles | not found; members get no names of others' roles |
| `/why` about another member | members can't; mods only for channels they can open themselves |
| a mod lifting their own timeout or giving themselves access | no button about oneself, checked again on press; wave 1's self rules in the tools stay |
| pressing an old `/why` button after things changed | worked out again; another cause means a new explanation, not a card |
| a `/why` button to pass a higher rank | the tool's own rank, role-order, protected-role and 2FA checks run at the press and at Approve |

---

## 15. Questions for the owner

1. **Three small buttons under longer member answers, or only one [⋯] that holds everything?** Default: three ([🔄 Try again] [🧠 Think harder] [⋯]), and look at the numbers after 30 days.
2. **How often may people use Think harder?** Default: 3 a day per member, 20 a day per server, and no new one once it has cost $1.20 that day. That is 10-20 presses, depending on how many search the web.
3. **May ZARU open a thread for an answer that is too long for the channel?** Default: yes, only when it is longer than two messages.
4. **May members use `/why` for themselves?** Default: yes, without names of roles they don't have. The other choice is staff only.
5. **May an admin's `/why` button allow one person in one channel** (a rule by name)? Default: yes, always on a card with Undo. The other choice is only lifting timeouts, quarantine and locks, and the rest in words.

---

## 16. Checked, and not checked

**Checked**
- discord.js 14.27 typings and code: `Message.startThread` (text and announcement channels only, throws when a thread exists), `ButtonInteraction` methods, `GuildMember.pending`, `communicationDisabledUntil`, `VoiceChannel.full`, `permissionsFor`.
- discord-api-types 0.38.53: `BypassSlowmode`, the verification levels, no helper for the new permission routes.
- docs.discord.com: custom ids 1-100 characters, button labels 80, 25 entries in a list, 25 choices per option; first answer within 3 s and 15 minutes for the rest; timed-out members keep only View Channel and Read Message History; implicit permissions; threads use the parent's rules except Send Messages in Threads; a server's limit on active threads; the thread notice only for older messages; the four permission endpoints of 30 October 2026.
- The same docs, read for this version: locked and archived threads (who may write, react, use commands and reopen), what a timed-out member keeps and who is exempt, and that only the private flag may go with a deferred answer.
- discord.js: `deferReply` and `reply` set `interaction.ephemeral`, `deferUpdate` and `update` don't; after `deferUpdate`, `editReply` edits the message the button sits on; `permissionsFor` on a thread gives the parent's rules; `permissionsLocked`.
- The code at `e995a12`: `entry.ts`, `turn.ts`, `loop.ts`, `claude.ts`, `caps.ts`, `flags.ts`, `content.ts`, `header.ts`, `prompts.ts`, `streamer.ts`, `buttons.ts`, `ack-guard.ts`, `components.ts`, `ask.ts`, `ai-chat.ts`, `chat.ts`, `access.ts`, `access-diff.ts`, `gate.ts`, `read/channels.ts`, `moderation-reads.ts`, `invariants.test.ts`, and the drafts in this folder.

**Not checked**
- Nothing was run. Token counts and prices per use are estimates, and the size of the members' tool list was not measured.
- The new permission endpoint was read about, not called.
- "View Server As Role" and "anyone can start a thread on a message" come from knowing Discord, not from a page I opened.
- That a button on a private message can be answered with a public one (public `/ask`, pressed in the [⋯] panel). Try it on a test server; if Discord keeps it private, the new answer is simply private there.
