// voice_move_all (design-wave2.md §7.5): everyone in one voice channel to another, for example to an event. Who they
// are is bound when it is prepared: someone who joins later stays. A move also lets people into a channel they can't
// open, so whoever that is stands on a card by name.
import { PermissionFlagsBits, type GuildMember, type VoiceBasedChannel } from "discord.js";
import { z } from "zod";
import { auditReason } from "../../audit.js";
import { runBatch, saveProgress } from "../../batch.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, requireChannelPerms, requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { discordCode, isFresh, resolveChannel, targetOf } from "../../resolve.js";
import type { AgentTool, JsonValue, PermissionKey, Prepared, ToolContext } from "../../types.js";
import { MODES, areaStillHere, fingerprint, mentions, plural, undoData } from "./shared.js";
import { someOf } from "./mass-role.js";

const MAX = 100;
const NEEDS: readonly PermissionKey[] = ["ViewChannel", "Connect", "MoveMembers"];
/** Discord: that person isn't in voice any more */
const NOT_IN_VOICE = 40_032;

const moveInput = z.object({ from: z.string(), to: z.string() }).strict();
const moveShape = z.object({ from: z.string(), to: z.string(), people: z.array(z.string()), guests: z.array(z.string()) }).strict();
/** `guests`: who can't open `to` by themselves */
type Move = z.infer<typeof moveShape>;

async function roomOf(ctx: ToolContext, ref: string): Promise<VoiceBasedChannel> {
  if (/^mine$/i.test(ref.trim())) {
    const own = ctx.member.voice.channel;
    if (!own) throw new ToolRefusal("invalid", "You aren't in a voice channel right now.");
    return own;
  }
  return (await resolveChannel(ctx, ref, { kinds: ["voice", "stage"], exact: true })) as VoiceBasedChannel;
}

const canOpen = (member: GuildMember, room: VoiceBasedChannel): boolean => room.permissionsFor(member).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]);

const guestsOf = (members: readonly GuildMember[], room: VoiceBasedChannel): string[] => members.filter((m) => !canOpen(m, room)).map((m) => m.id);

/** the asker moves along; bots, ZARU, the server owner and anyone at or above the asker stay */
function mayMove(ctx: ToolContext, member: GuildMember): boolean {
  if (member.id === ctx.member.id) return true;
  try {
    requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
    return true;
  } catch (err) {
    if (err instanceof ToolRefusal) return false;
    throw err;
  }
}

function moveStep(input: Move, members: readonly GuildMember[], to: VoiceBasedChannel, warnings: readonly string[] = []): Prepared<Move> {
  const fresh = members.filter(isFresh).length;
  const { guests } = input;
  return {
    input,
    summary: `move ${someOf(input.people)} from <#${input.from}> to <#${to.id}>`,
    risk: "low",
    targets: members.map(targetOf),
    count: members.length,
    ...(warnings.length ? { warnings: [...warnings] } : {}),
    effect: stepEffect({
      fanout: members.length,
      grants: guests.length > 0,
      ...(guests.length ? { access: [`${mentions(guests, "@", 10)} can't open <#${to.id}> on their own; being moved lets them in`], gains: fingerprint([to.id, "guests"]) } : {}),
    }),
    velocity: [{ kind: "members", established: members.length - fresh, fresh }],
  };
}

async function moveThem(ctx: ToolContext, { people, from, to }: Pick<Move, "people" | "from" | "to">, why: string) {
  return runBatch(
    people,
    async (id) => {
      const member = ctx.guild.members.cache.get(id);
      if (!member || member.voice.channelId !== from) return "skipped";
      try {
        await member.voice.setChannel(to, auditReason(ctx.auditReason, why));
        return "done";
      } catch (err) {
        if (discordCode(err) === NOT_IN_VOICE) return "skipped";
        throw err;
      }
    },
    {
      idOf: (id) => id,
      signal: ctx.signal,
      onProgress: (n, total, ids) => {
        ctx.progress(`Moved ${n}/${total} members`);
        void saveProgress(ctx, ids);
      },
    },
  );
}

function outcomeLine(result: Awaited<ReturnType<typeof moveThem>>, total: number, to: string): string {
  const rest = total - result.done;
  const why = result.failed ? `Discord refused ${result.failed}` : result.firstError ? result.firstError : "they left that channel";
  return result.done ? `moved ${plural(result.done, "member")} to <#${to}>${rest ? `; ${rest} stayed (${why})` : ""}` : `nobody was moved: ${why}`;
}

const voiceMoveAll: AgentTool<z.infer<typeof moveInput>, Move> = {
  name: "voice_move_all",
  group: "voice",
  description: "Move everyone in one voice channel to another. Bots and members at or above the asker stay. For one member use voice_action.",
  inputSchema: toolSchema({ from: p.str('A voice or stage channel; "mine" = the one the asker is in'), to: p.str("The same") }),
  input: moveInput,
  modes: MODES,
  minRank: "mod",
  // checked in both channels
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: commandFamily("mute"),
  targetRule: "affect",
  bindsIds: true,
  async prepare(input, ctx) {
    const from = await roomOf(ctx, input.from);
    const to = await roomOf(ctx, input.to);
    if (from.id === to.id) throw new ToolRefusal("invalid", "That's the same channel.");
    for (const room of [from, to]) await requireChannelPerms(ctx, room, NEEDS);
    const inside = [...from.members.values()];
    const members = inside.filter((member) => mayMove(ctx, member));
    if (!members.length) throw new ToolRefusal("not_found", inside.length ? "Nobody in there can be moved for you: only bots, and members at or above you." : `Nobody is in <#${from.id}>.`);
    if (members.length > MAX) throw new ToolRefusal("limit", `That's ${members.length} members; I move ${MAX} at most.`);
    const stay = inside.length - members.length;
    const full = to.userLimit > 0 && to.members.size + members.length > to.userLimit;
    return moveStep(
      { from: from.id, to: to.id, people: members.map((m) => m.id), guests: guestsOf(members, to) },
      members,
      to,
      [...(full ? [`<#${to.id}> is set to ${plural(to.userLimit, "member")}, and this goes over it.`] : []), ...(stay ? [`ℹ️ ${stay} stay: bots, or at or above you`] : [])],
    );
  },
  async recheck(prepared, ctx) {
    const bound = prepared.input;
    const [from, to] = [areaStillHere(ctx, bound.from), areaStillHere(ctx, bound.to)] as VoiceBasedChannel[];
    for (const room of [from!, to!]) await requireChannelPerms(ctx, room, NEEDS);
    const guests = new Set(bound.guests);
    // someone who could open it when the card was made, and can't now, isn't one of the names on it
    const members = bound.people.flatMap((id) => from!.members.get(id) ?? []).filter((m) => mayMove(ctx, m) && (guests.has(m.id) || canOpen(m, to!)));
    if (!members.length) throw new ToolRefusal("drift", "None of them are still there and can be moved.");
    const here = new Set(members.map((m) => m.id));
    return moveStep({ ...bound, people: [...here], guests: bound.guests.filter((id) => here.has(id)) }, members, to!, prepared.warnings);
  },
  async execute({ input }, ctx) {
    const result = await moveThem(ctx, input, "move everyone in a voice channel");
    return {
      ok: result.done > 0,
      summary: outcomeLine(result, input.people.length, input.to),
      data: { moved: result.done, stayed: input.people.length - result.done },
      ...(result.done
        ? {
            undo: {
              tool: "voice_move_all",
              data: { from: input.to, to: input.from, people: result.doneIds, /* worked out when it is undone */ guests: [] } as JsonValue,
              summary: `move whoever is still in <#${input.to}> back to <#${input.from}>`,
              fidelity: "full" as const,
            },
          }
        : {}),
    };
  },
  async prepareUndo(data, ctx) {
    const plan = undoData(moveShape, data);
    const rooms = [plan.from, plan.to].map((id) => ctx.guild.channels.cache.get(id));
    if (!rooms.every((room) => room?.isVoiceBased())) throw new ToolRefusal("drift", "One of the two voice channels is gone.");
    const [from, to] = rooms as VoiceBasedChannel[];
    for (const room of [from!, to!]) await requireChannelPerms(ctx, room, NEEDS);
    const members = plan.people.flatMap((id) => from!.members.get(id) ?? []).filter((m) => mayMove(ctx, m));
    if (!members.length) throw new ToolRefusal("drift", `None of the people ZARU moved are still in <#${plan.from}>.`);
    const out = plan.people.length - members.length;
    // who can't open the old channel any more is on a card by name, as with any other move
    const step = moveStep({ ...plan, people: members.map((m) => m.id), guests: guestsOf(members, to!) }, members, to!, out ? [`ℹ️ ${out} left out: not in <#${plan.from}> any more, or at or above you`] : []);
    return { ...step, input: step.input as JsonValue, effect: { ...step.effect!, restores: true } };
  },
  async undo(prepared, ctx) {
    const plan = undoData(moveShape, prepared.input);
    const result = await moveThem(ctx, plan, "undo of a voice move");
    return { ok: result.done > 0, summary: outcomeLine(result, plan.people.length, plan.to) };
  },
};

export const VOICE_MOVE_TOOLS = [voiceMoveAll];
