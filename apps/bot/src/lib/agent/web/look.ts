// What a page of the dashboard may show to one person (drafts/dashboard.md §3.5). The website sends the ids it found;
// the answer holds only what this person may see of them. An id they may not see and one that doesn't exist look the
// same: both are missing.
import type { GuildBasedChannel, GuildMember } from "discord.js";
import { PERSONAL_TOOLS, PRIVATE_TEXT_TOOLS, modeAllows, type LookAnswer, type LookNames, type LookRequest } from "@knox/config";
import { ledgerRows, openHolds, plansOf, turnFacts, turnWords, type LedgerRow, type TurnFacts, type WebPlan } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import { isObfuscated } from "../access-diff.js";
import { aiReadSlot } from "../batch.js";
import { soon } from "../context/soon.js";
import { agentEnabledFor, guildAiPolicy } from "../flags.js";
import { peekPolicy } from "../governance/policy-cache.js";
import { canView } from "../resolve.js";
import { oneLine, withoutTyped } from "../sanitize.js";
import { flat } from "../tools/read/common.js";
import { actionView, openChannels, type Viewer } from "../tools/read/ledger-view.js";
import type { PlannedStep } from "../types.js";
import { isOpenTurn, mayReadWords } from "../words.js";
import type { WebViewer } from "./access.js";

const TEXT_MAX = 500;
const NOTE_MAX = 200;
/** places that aren't cached, like archived threads, cost Discord a request each */
const MAX_LOOKUPS = 10;
const MAX_PEOPLE = 100;
/** names are a help: the answer goes without those Discord is slow with */
const PEOPLE_MS = 1_500;

export type LookSource = {
  rows(ids: readonly number[]): Promise<LedgerRow[]>;
  turns(ids: readonly string[]): Promise<TurnFacts[]>;
  plans(ids: readonly string[]): Promise<WebPlan[]>;
  /** the words of requests this person may read, only to find the names in them */
  words(turnIds: readonly string[], who: { userId: string; serverOwner: boolean }): Promise<string[]>;
  holds(): Promise<Array<{ userId: string; reason: string; createdAt: Date }>>;
};

const fromDatabase = ({ db }: KnoxClient, guildId: string): LookSource => ({
  rows: (ids) => ledgerRows(db, guildId, ids),
  turns: (ids) => turnFacts(db, guildId, ids),
  plans: (ids) => plansOf(db, guildId, ids),
  words: async (turnIds, { userId, serverOwner }) => [...(await turnWords(db, guildId, { turnIds, viewerId: userId, serverOwner, privateTools: PRIVATE_TEXT_TOOLS })).values()],
  holds: () => openHolds(db, guildId),
});

/** the channel when this person (and ZARU) can open it; every doubt is a no */
function finder(member: GuildMember): Viewer["find"] {
  const { channels, id: guildId } = member.guild;
  const known = new Map<string, Promise<GuildBasedChannel | null>>();
  let lookups = MAX_LOOKUPS;
  const look = async (id: string): Promise<GuildBasedChannel | null> => {
    try {
      let channel = channels.cache.get(id) ?? null;
      if (!channel) {
        if (lookups-- <= 0) return null;
        await aiReadSlot();
        channel = await channels.fetch(id);
      }
      return channel && channel.guild.id === guildId && !isObfuscated(channel) && (await canView(member, channel)) ? channel : null;
    } catch {
      return null;
    }
  };
  return (id) => {
    let place = known.get(id);
    if (!place) known.set(id, (place = look(id)));
    return place;
  };
}

/** a waiting card they may know about: its place is open to them, and so is every channel its steps are about */
async function cardFor(viewer: Viewer, serverOwner: boolean, plan: WebPlan): Promise<LookAnswer["cards"][string] | null> {
  if (!plan.waitingSteps) return null;
  const own = plan.requesterId === viewer.userId;
  // the card of a private request stands in its channel without its steps
  if (!own && !serverOwner && plan.replyVisibility === "private") return null;
  const place = await viewer.find(plan.cardChannelId ?? plan.channelId);
  if (!place) return null;
  for (const step of plan.waitingSteps as PlannedStep[]) {
    if (!own && PERSONAL_TOOLS.has(step.tool)) return null;
    const { summary, targets } = step.prepared;
    if (!(await openChannels(viewer, { text: own ? summary : withoutTyped(summary), ids: targets.flatMap((t) => (t.channelId ? [t.id, t.channelId] : [t.id])), own }))) return null;
  }
  return { by: plan.requesterId, in: place.id, steps: plan.waitingSteps.length, ...(plan.cardChannelId && plan.cardMessageId ? { link: linkTo(viewer, place.id, plan.cardMessageId) } : {}) };
}

const linkTo = ({ guild }: Viewer, channelId: string, messageId?: string | null) => `https://discord.com/channels/${guild.id}/${channelId}${messageId ? `/${messageId}` : ""}`;

const MENTION = /<(@&|@!?|#)(\d{17,20})>/g;

/** names for every id that stands in the answer; a channel only when they can open it */
async function namesFor(viewer: Viewer, answer: Omit<LookAnswer, "names">, others: Iterable<string>, questions: readonly string[]): Promise<LookNames> {
  const { guild } = viewer;
  const texts = [...questions, ...Object.values(answer.rows).flatMap((row) => [row.text, row.error ?? "", row.note ?? ""])];
  const ids = new Set<string>(others);
  for (const text of texts) for (const match of text.matchAll(MENTION)) ids.add(match[2]!);
  for (const row of Object.values(answer.rows)) if (row.in) ids.add(row.in);
  for (const card of Object.values(answer.cards)) ids.add(card.by).add(card.in);
  for (const hold of answer.holds) ids.add(hold.userId);

  const names: LookNames = {};
  const people: string[] = [];
  for (const id of ids) {
    const role = guild.roles.cache.get(id);
    const cached = guild.channels.cache.has(id);
    // only what the texts call a channel is looked for at Discord; any other id that isn't known is a person's
    const channel = cached || texts.some((text) => text.includes(`<#${id}>`)) ? await viewer.find(id) : null;
    if (role) names[id] = { kind: "role", name: oneLine(role.name) };
    else if (channel) names[id] = { kind: "channel", name: oneLine(channel.name) };
    else if (!cached) people.push(id);
  }
  const missing = people.filter((id) => !guild.members.cache.has(id)).slice(0, MAX_PEOPLE);
  const fetched = missing.length ? await soon(guild.members.fetch({ user: missing }), PEOPLE_MS).catch(() => null) : null;
  for (const id of people) {
    const member = guild.members.cache.get(id) ?? fetched?.get(id);
    // someone who left stays an id
    if (member) names[id] = { kind: "person", name: oneLine(member.displayName) };
  }
  return names;
}

function aiState({ guild, moduleOn }: WebViewer): LookAnswer["ai"] {
  const mode = peekPolicy(guild)?.mode ?? "on";
  const actions = moduleOn && agentEnabledFor("agent") && guildAiPolicy(guild).agent && modeAllows(mode, "staffActions");
  const answers = moduleOn && agentEnabledFor("answer") && modeAllows(mode, "memberAnswers");
  return { mode: actions && answers ? "on" : actions ? "staff" : answers ? "answers" : "off", actions };
}

export async function look(client: KnoxClient, who: WebViewer, request: LookRequest, source: LookSource = fromDatabase(client, who.guild.id)): Promise<LookAnswer> {
  const { guild, member, serverOwner } = who;
  const viewer: Viewer = { guild, userId: member.id, everything: serverOwner || member.permissions.has("Administrator"), find: finder(member) };
  const rows = await source.rows(request.actionIds);
  const turnIds = [...new Set([...request.turnIds, ...rows.flatMap((row) => row.turnId ?? [])])];
  const planIds = [...new Set([...request.planIds, ...rows.flatMap((row) => row.planId ?? [])])];
  const [turnList, planList, holds] = await Promise.all([source.turns(turnIds), source.plans(planIds), source.holds()]);
  const turns = new Map(turnList.map((turn) => [turn.id, turn]));
  const plans = new Map(planList.map((plan) => [plan.id, plan]));

  const answer: Omit<LookAnswer, "names"> = {
    rank: who.rank,
    serverOwner,
    ai: aiState(who),
    rows: {},
    words: request.turnIds.filter((id) => turns.has(id) && mayReadWords({ userId: member.id, serverOwner }, turns.get(id)!)),
    cards: {},
    holds: holds.map((hold) => ({ userId: hold.userId, reason: flat(hold.reason, NOTE_MAX), since: hold.createdAt.toISOString() })),
  };
  const people = new Set<string>(request.ids);
  for (const row of rows) {
    if (row.guildId !== guild.id) continue;
    const own = row.requesterId === member.id;
    const turn = row.turnId ? turns.get(row.turnId) : undefined;
    // the server owner reads everything but what may come from someone's private notes: then the typed words stay out
    const view = await actionView(viewer, row, { full: own || (serverOwner && !!turn && isOpenTurn(turn)), details: own || serverOwner });
    if (!view) continue;
    const made = view.made.filter((mention) => !view.text.includes(mention));
    const plan = row.planId ? plans.get(row.planId) : undefined;
    // the card it ran from, else the answer, else the channel
    const [placeId, messageId] = plan?.cardChannelId && plan.cardMessageId ? [plan.cardChannelId, plan.cardMessageId] : [turn?.messageChannelId, turn?.messageId];
    const at = placeId && messageId && (await viewer.find(placeId)) ? linkTo(viewer, placeId, messageId) : view.askedIn ? linkTo(viewer, view.askedIn.id) : undefined;
    answer.rows[row.id] = {
      text: flat(`${view.text}${made.length ? `: ${made.join(", ")}` : ""}`, TEXT_MAX),
      ...(view.askedIn ? { in: view.askedIn.id, link: at } : {}),
      ...(view.error ? { error: flat(view.error, NOTE_MAX) } : {}),
      ...(view.note ? { note: flat(view.note, NOTE_MAX) } : {}),
    };
    for (const id of [row.requesterId, row.approverId, row.undoneBy]) if (id) people.add(id);
  }
  for (const id of request.planIds) {
    const plan = plans.get(id);
    const card = plan && (await cardFor(viewer, serverOwner, plan));
    if (card) answer.cards[id] = card;
  }
  const questions = await source.words(answer.words, { userId: member.id, serverOwner });
  return { ...answer, names: await namesFor(viewer, answer, people, questions) };
}
