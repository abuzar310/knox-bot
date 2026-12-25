# Wave 3: the drafts that are ready

Nothing in this folder is built. Both texts were written before wave 2 was built, so read them with the list of names below. The repo is public: they say what the new parts should do, and every example is made up.

| File | What it plans |
|---|---|
| [`menus-catchup.md`](menus-catchup.md) | right-click menus on a message (ask, explain, translate, summarize, report to staff) and `/catchup` |
| [`operations.md`](operations.md) | `/staff` with doctor, security check and digest; [Why?] and [Undo] in the mod log; `who_has`, `recent_events`, `staff_activity`; role presets and copies |

## Order (from [`design.md`](../design.md) §5)

1. **First:** `menus-catchup.md` · two people for big steps, off by default, with `gate_server` · Components V2 cards.
2. **Then what wave 2 left:** asking an admin, the other tools, reports and explainers (`operations.md`), the second half of the dashboard page, knowledge, privacy, work under the hood.
3. **Then the new parts:** AI moderation 2.0, scheduled AI jobs, standing orders, the incident commander, events and reminders in plain words, every other module in words.

More drafts for 1 and 2 are in [`../wave2/drafts/`](../wave2/drafts/): `governance.md` §4-§7, `channels-content.md` §2 (`gate_server` and the tools not built yet), `cards-input.md` §2, §4, §5 and §7, `recovery.md` §5, `chat-polish.md` §6, `memory-privacy.md` §1, `knowledge.md` §5.6-§5.7 and `dashboard.md`. Decisions in [`design-wave2.md`](../wave2/design-wave2.md) §3-§8 and §12 count more than any draft.

## What the code calls it today

Checked by reading `apps/bot/src/lib/agent` at `dd2df1a`. Paths start there unless they begin with `lib/`. What isn't listed was found under its name, or is new in the draft.

| In the drafts | Today |
|---|---|
| `tools/ops/index.ts`, patterns in `ui/buttons.ts`, agent steps in `jobs.ts` | a new part plugs in as one file in `areas/` (tools, `knox:ai:` presses, jobs) and a name in `areas/types.ts`. Area jobs rest with `AI_AGENT=off` |
| `loadGovernance`, `isAiFree`, the lines of a refusal | `governance/policy-cache.ts`, `governance/allowed.ts` (`whyNot`); the rest of the code asks `reach.ts` |
| `aiHidden(client, guildId)`, `hidden` in `loadRecentChat` | `aiHidden(db, guildId)` in `lib/ai-prefs.ts`; `skipAuthors`. There is no `before` yet |
| `imageBlocks`, `NO_SUCH_CHANNEL` | `attachedFiles` in `context/files.ts`; `noSuchChannel(ctx)` in `gate.ts` |
| `TurnInteraction`, `label` | in `context/content.ts` (without message menus yet) and `entry.ts`; `label` is written without brackets. `about` and `noWrites` are still to add |
| "deferred already" in `startAgentTurn` | `acknowledged: true`, with `interaction.ephemeral` set |
| two tools of the member's own | three: `my_style` came with wave 2. The list is `PERSONAL_TOOLS` in `@knox/config` |
| `menuLanguage`, the 25 languages, `componentText` | `prefsOf` in `lib/ai-prefs.ts` and `lib/ai-languages.ts`; `componentText` was not built |
| cost of a broken-off call, `ClaudeError.costUsd` | `askClaude` counts it (`countCost`); the field is `spent`, filled by the tool loop only |
| `pressFix` | `runPressed` in `ui/pressed.ts` runs one tool from a press, with a card only when its risk asks for one; Fix wants a card every time |
| own clean-up jobs for new tables | `pruneAgentData` in `retention.ts` runs once a day, also with `AI_AGENT=off`: it may be enough to add them there |
| who reads an asker's words; dollar amounts | `mayReadWords` in `words.ts`; `showsHostSpend` in `flags.ts` |
| `00NN`, the next migration | `0035` |

**Room for tools:** the admin list measures 21,055 of 22,000 tokens as `invariants.test.ts` counts them. The five tools of `operations.md` need about 1,300, so shorten texts or build tool search first.
