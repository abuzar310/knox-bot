// voice_action (design.md §2.3): one member in voice. Muting, deafening and disconnecting are punishments; lifting a
// voice mute lowers one; a move is a routine change with an Undo.
import type { GuildMember, VoiceBasedChannel } from "discord.js";
import { z } from "zod";
import type { Action } from "../../../assistant/actions.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, memberCanView, requireChannelPerms, requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { resolveChannel, resolveMember, targetOf } from "../../resolve.js";
import { requireNoNewerAction } from "../../undo-kit.js";
import type { AgentTool, JsonValue, PermissionKey, Prepared, StepEffect, ToolContext, UndoPlan } from "../../types.js";
import { MEMBER_REF, MODES, charge, legacy, memberStillHere, undoData, undoneRow } from "./shared.js";

const ACTIONS = ["mute", "unmute", "deafen", "undeafen", "disconnect", "move"] as const;
type VoiceAction = (typeof ACTIONS)[number];

const NEEDS: Record<VoiceAction, PermissionKey> = { mute: "MuteMembers", unmute: "MuteMembers", deafen: "DeafenMembers", undeafen: "DeafenMembers", disconnect: "MoveMembers", move: "MoveMembers" };
const PUNISHES: ReadonlySet<VoiceAction> = new Set<VoiceAction>(["mute", "deafen", "disconnect"]);
const INVERSE: Partial<Record<VoiceAction, VoiceAction>> = { mute: "unmute", unmute: "mute", deafen: "undeafen", undeafen: "deafen", move: "move" };

type Step = { member: string; action: VoiceAction; from: string; to: string | null };
const stepShape = z.object({ member: z.string(), action: z.enum(ACTIONS), from: z.string(), to: z.string().nullable() }).strict();

const doing = (s: Step): string =>
  ({
    mute: `mute <@${s.member}> in voice`,
    unmute: `unmute <@${s.member}> in voice`,
    deafen: `deafen <@${s.member}> in voice`,
    undeafen: `undeafen <@${s.member}> in voice`,
    disconnect: `disconnect <@${s.member}> from <#${s.from}>`,
    move: `move <@${s.member}> from <#${s.from}> to <#${s.to}>`,
  })[s.action];
const done = (s: Step): string =>
  ({
    mute: `muted <@${s.member}> in voice`,
    unmute: `unmuted <@${s.member}> in voice`,
    deafen: `deafened <@${s.member}> in voice`,
    undeafen: `undeafened <@${s.member}> in voice`,
    disconnect: `disconnected <@${s.member}> from voice`,
    move: `moved <@${s.member}> to <#${s.to}>`,
  })[s.action];

const EXECUTOR: Record<VoiceAction, (s: Step) => Action> = {
  mute: (s) => ({ type: "voice_mute", args: { member: s.member, enabled: true } }),
  unmute: (s) => ({ type: "voice_mute", args: { member: s.member, enabled: false } }),
  deafen: (s) => ({ type: "voice_deafen", args: { member: s.member, enabled: true } }),
  undeafen: (s) => ({ type: "voice_deafen", args: { member: s.member, enabled: false } }),
  disconnect: (s) => ({ type: "voice_disconnect", args: { member: s.member } }),
  move: (s) => ({ type: "voice_move", args: { member: s.member, channel: s.to! } }),
};

/** the checks every voice step needs: the target rule, the permission in the room, and for a move the room it goes to */
async function checkStep(ctx: ToolContext, member: GuildMember, action: VoiceAction, room: VoiceBasedChannel, to: VoiceBasedChannel | null): Promise<void> {
  const movingSelf = action === "move" && member.id === ctx.member.id;
  if (!movingSelf) requireMemberTarget(ctx, member, { rule: PUNISHES.has(action) ? "punish" : "affect", protectedApplies: PUNISHES.has(action) });
  await requireChannelPerms(ctx, room, [NEEDS[action]]);
  if (to) await requireChannelPerms(ctx, to, ["Connect", "MoveMembers"]);
}

function requireChange(member: GuildMember, action: VoiceAction): void {
  const { serverMute, serverDeaf } = member.voice;
  const already = { mute: serverMute, unmute: !serverMute, deafen: serverDeaf, undeafen: !serverDeaf, disconnect: false, move: false }[action];
  if (already) throw new ToolRefusal("invalid", `<@${member.id}> ${{ mute: "is already muted", unmute: "isn't muted by the server", deafen: "is already deafened", undeafen: "isn't deafened by the server", disconnect: "", move: "" }[action]}.`);
}

/** a step has no reason of its own in its schema: Discord's audit log names who asked */
function planUndo(step: Step): UndoPlan | undefined {
  const inverse = INVERSE[step.action];
  if (!inverse) return undefined;
  const back: Step = inverse === "move" ? { member: step.member, action: "move", from: step.to!, to: step.from } : { member: step.member, action: inverse, from: step.from, to: null };
  return { tool: "voice_action", data: back as unknown as JsonValue, summary: doing(back), fidelity: "full" };
}

const input = z.object({ member: z.string(), action: lowerEnum(ACTIONS), channel: z.string() }).strict();

const voiceAction: AgentTool<z.infer<typeof input>, Step> = {
  name: "voice_action",
  group: "voice",
  description:
    "Server-mute, unmute, deafen, undeafen, disconnect or move one member in voice. mute, deafen and disconnect go on the approval card, and so do unmute and undeafen, which lift a punishment; move runs at once. Use timeout_member to silence someone everywhere.",
  inputSchema: toolSchema({
    member: p.str(`${MEMBER_REF}; "me" only for move`),
    action: p.str("What to do", ACTIONS),
    channel: p.str("move: the voice channel to move them to (a mention, an id or the exact name); empty string for every other action"),
  }),
  input,
  strict: true,
  modes: MODES,
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: commandFamily("mute"),
  targetRule: "punish",
  async prepare({ member: ref, action, channel }, ctx) {
    const member = await resolveMember(ctx, ref, { exact: true, allowSelf: action === "move" });
    // who it is comes first: a refusal about the target never says where they are
    if (!(action === "move" && member.id === ctx.member.id)) {
      requireMemberTarget(ctx, member, { rule: PUNISHES.has(action) ? "punish" : "affect", protectedApplies: PUNISHES.has(action) });
    }
    if (action !== "move" && channel.trim()) throw new ToolRefusal("invalid", "Only a move needs a channel; leave it empty.");
    const room = member.voice.channel;
    // a room the asker can't see counts as none
    if (!room || !(await memberCanView(ctx.member, room))) throw new ToolRefusal("invalid", `<@${member.id}> isn't in a voice channel you can see.`);
    let to: VoiceBasedChannel | null = null;
    if (action === "move") {
      if (!channel.trim()) throw new ToolRefusal("invalid", "Say which voice channel to move them to.");
      to = (await resolveChannel(ctx, channel, { kinds: ["voice", "stage"], exact: true })) as VoiceBasedChannel;
      if (to.id === room.id) throw new ToolRefusal("invalid", `<@${member.id}> is already in <#${to.id}>.`);
    }
    await checkStep(ctx, member, action, room, to);
    requireChange(member, action);
    const step: Step = { member: member.id, action, from: room.id, to: to?.id ?? null };
    const punishes = PUNISHES.has(action);
    return {
      input: step,
      summary: doing(step),
      risk: "low",
      targets: [targetOf(member)],
      ...(action === "disconnect" ? { irreversible: "they can join again themselves" } : {}),
      effect: stepEffect({ punishes, lowers: action === "unmute" || action === "undeafen" }),
      ...(punishes ? { velocity: [charge("punish", member)] } : {}),
    };
  },
  async execute({ input: step }, ctx) {
    const { line } = await legacy(ctx, EXECUTOR[step.action](step));
    return { ok: true, summary: done(step), cardLine: line, undo: planUndo(step) };
  },
  async prepareUndo(data, ctx) {
    const step = undoData(stepShape, data);
    const row = await undoneRow(ctx);
    const member = await memberStillHere(ctx, step.member);
    const room = member.voice.channel;
    if (!room || !(await memberCanView(ctx.member, room))) throw new ToolRefusal("drift", `<@${member.id}> isn't in voice now where you can see it, so I can't change that.`);
    let to: VoiceBasedChannel | null = null;
    if (step.action === "move") {
      if (room.id !== step.from) throw new ToolRefusal("drift", `<@${member.id}> has moved to another voice channel since.`);
      const old = ctx.guild.channels.cache.get(step.to!);
      if (!old?.isVoiceBased()) throw new ToolRefusal("drift", "The voice channel they came from is gone.");
      to = old;
    }
    await checkStep(ctx, member, step.action, room, to);
    const changed = { mute: member.voice.serverMute, unmute: !member.voice.serverMute, deafen: member.voice.serverDeaf, undeafen: !member.voice.serverDeaf, disconnect: false, move: false }[step.action];
    if (changed) throw new ToolRefusal("drift", `Someone changed <@${member.id}>'s voice state since.`);
    await requireNoNewerAction(ctx, row, [member.id]);
    const punishes = PUNISHES.has(step.action);
    const effect: StepEffect = stepEffect({ punishes, lowers: step.action === "unmute" || step.action === "undeafen", restores: true });
    return {
      input: step as unknown as JsonValue,
      summary: doing(step),
      risk: "low",
      targets: [targetOf(member)],
      effect,
      ...(punishes ? { velocity: [charge("punish", member)] } : {}),
    };
  },
  async undo(prepared: Prepared, ctx) {
    const step = undoData(stepShape, prepared.input);
    const { line } = await legacy(ctx, EXECUTOR[step.action](step));
    return { ok: true, summary: done(step), cardLine: line };
  },
};

export const VOICE_TOOLS = [voiceAction];
