// emoji (design.md §2.6): add one from the asker's picture or a public link, or delete one, after its picture is kept, so
// that Undo can bring it back. Adding needs Create Expressions, deleting Manage Expressions, for the asker and for ZARU.
import type { GuildEmoji } from "discord.js";
import { z } from "zod";
import { MAX_EMOJI_BYTES } from "../../../assistant/image.js";
import { isSafePublicUrl } from "../../../safe-url.js";
import { plainName } from "../../../server-brain.js";
import { assetFromTurn } from "../../assets.js";
import { ToolRefusal } from "../../errors.js";
import { checkPostText, missingPermsLine } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { saveEmoji } from "../../recovery/blobs.js";
import { bringBackPlan, emojiShapeOf } from "../../recovery/shapes.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { discordCode, requireSeen } from "../../resolve.js";
import { label } from "../../sanitize.js";
import type { AgentTool, JsonObject, JsonValue, Prepared, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { P, RESTORES, driftSince, readUndo, requireLatest, requireServerPerms, settingTarget, shownLink } from "./shared.js";

type EmojiInput = { action: "add" | "delete"; name: string; image_url: string };
type EmojiPlan = { action: "add"; name: string; image: string } | { action: "delete"; emojiId: string };

const EMOJI_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];

const undoSchema = z.object({ emojiId: z.string(), name: z.string() }).strict();

const emojiTarget = (emoji: { id: string; name: string | null }): TargetRef => ({ kind: "emoji", id: emoji.id, label: label(`:${emoji.name ?? "?"}:`, 60) });

/** ":Pepe Sad:" → "Pepe_Sad", the form Discord takes */
function emojiName(raw: string): string {
  const name = raw.trim().replace(/^:|:$/g, "").replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (name.length < 2 || name.length > 32) throw new ToolRefusal("invalid", "An emoji's name has 2 to 32 letters, numbers or underscores.");
  return name;
}

/** one emoji of this server by <:name:id>, id or name */
function findEmoji(ctx: ToolContext, raw: string): GuildEmoji {
  const want = raw.trim();
  const cache = ctx.guild.emojis.cache;
  const id = /^<a?:\w+:(\d{17,20})>$/.exec(want)?.[1] ?? (/^\d{17,20}$/.test(want) ? want : null);
  if (id) {
    const found = cache.get(id);
    if (!found) throw new ToolRefusal("not_found", "This server has no such emoji.");
    if (/^\d+$/.test(want)) requireSeen(ctx, id);
    return found;
  }
  const name = want.replace(/:/g, "");
  const exact = cache.filter((e) => e.name === name);
  const hits = exact.size ? exact : cache.filter((e) => !!e.name && !!plainName(name) && plainName(e.name) === plainName(name));
  if (!hits.size) throw new ToolRefusal("not_found", `This server has no emoji called ${label(name, 40) || "that"}.`);
  if (hits.size > 1) throw new ToolRefusal("ambiguous", "Several emojis have that name; give the emoji itself.", [...hits.values()].slice(0, 10).map((e) => ({ id: e.id, label: e.toString() })));
  return hits.first()!;
}

/** the picture, and whether it is the asker's own attachment: checked here, uploaded in execute() */
async function pictureOf(ctx: ToolContext, raw: string): Promise<{ image: string; own: boolean }> {
  const want = raw.trim();
  const own = ctx.attachments.some((a) => a.authorId === ctx.asker.userId && a.url === want);
  if (own || !/^[a-z][a-z0-9+.-]*:/i.test(want)) return { image: String((await assetFromTurn(ctx, want, MAX_EMOJI_BYTES)).attachment), own: true };
  if (!/^https:\/\//i.test(want) || !(await isSafePublicUrl(want))) throw new ToolRefusal("invalid", "The picture has to be a public https:// link, or one attached to your message.");
  return { image: want, own: false };
}

export const emoji: AgentTool<EmojiInput, EmojiPlan> = {
  name: "emoji",
  group: "expressions",
  description: "Add an emoji from the asker's attached image or a link, or delete one. Deleting goes on the approval card; Undo brings it back.",
  inputSchema: toolSchema({
    action: p.str("add a new one, or delete one", ["add", "delete"]),
    name: p.str("add: its name, 2 to 32 letters, numbers or underscores. delete: the emoji itself or its name"),
    image_url: p.str("add: a public https link to the picture (at most 256 KB), or empty for the asker's attached image. Empty for delete"),
  }),
  input: z.object({ action: lowerEnum(["add", "delete"]), name: z.string().trim().min(1, "say which emoji").max(80), image_url: z.string().max(2_000) }).strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  mfa: true,
  status: () => "Working on an emoji",
  async prepare(input, ctx) {
    if (input.action === "delete") {
      requireServerPerms(ctx, ["ManageGuildExpressions"]);
      const found = findEmoji(ctx, input.name);
      if (found.managed) throw new ToolRefusal("protected", "That emoji belongs to an integration, so ZARU can't delete it.");
      return {
        input: { action: "delete", emojiId: found.id },
        summary: `delete the emoji ${found.toString()}`,
        risk: "confirm",
        targets: [emojiTarget(found)],
        warnings: ["ℹ️ If you undo this, messages that used it keep showing only its name."],
        effect: stepEffect({ destroys: true }),
      };
    }
    requireServerPerms(ctx, ["CreateGuildExpressions"]);
    const name = emojiName(input.name);
    checkPostText(ctx, name);
    const { image, own } = await pictureOf(ctx, input.image_url);
    return {
      input: { action: "add", name, image },
      summary: `add the emoji :${name}:${own ? " from your attached picture" : ""}`,
      risk: "low",
      targets: [settingTarget(ctx, `new_emoji:${name.toLowerCase()}`, `new emoji :${name}:`)],
      creates: [{ kind: "emoji", name }],
      ...(own ? {} : { warnings: [`The picture comes from ${shownLink(image)}.`] }),
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx): Promise<ToolOutcome> {
    if (input.action === "delete") {
      const live = ctx.guild.emojis.cache.get(input.emojiId);
      if (!live) throw new ToolRefusal("drift", "That emoji is already gone.");
      const blob = await saveEmoji(ctx, live);
      if (!blob) throw new ToolRefusal("unsupported", "I couldn't save a copy of that emoji first, so I left it. Try again, or delete it in Server Settings.");
      const snapshot = emojiShapeOf(live, blob);
      await ctx.guild.emojis.delete(input.emojiId, ctx.auditReason);
      return { ok: true, summary: "deleted that emoji", sensitive: false, snapshot, undo: bringBackPlan("emoji", input.emojiId) };
    }
    const { attachment } = await assetFromTurn(ctx, input.image, MAX_EMOJI_BYTES, EMOJI_TYPES);
    let made: GuildEmoji;
    try {
      made = await ctx.guild.emojis.create({ attachment, name: input.name, reason: ctx.auditReason });
    } catch (err) {
      // 30008: no still slot left, 30018: no animated one
      if ([30008, 30018].includes(discordCode(err) ?? 0)) throw new ToolRefusal("limit", "This server has no free emoji slot for that; delete one first.");
      throw err;
    }
    return {
      ok: true,
      summary: `added the emoji ${made.toString()}`,
      data: { emoji_id: made.id },
      sensitive: false,
      created: [{ kind: "emoji", name: input.name, id: made.id }],
      undo: { tool: "emoji", data: { emojiId: made.id, name: input.name }, summary: `delete the emoji :${input.name}:`, fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { emojiId, name } = readUndo(undoSchema, data);
    // someone with either permission may delete an emoji they (here: ZARU) added
    const may = (who: typeof ctx.me) => who.permissions.has(P.CreateGuildExpressions) || who.permissions.has(P.ManageGuildExpressions);
    if (ctx.member.id !== ctx.guild.ownerId && !may(ctx.member)) throw new ToolRefusal("asker_permission", missingPermsLine("asker", ["CreateGuildExpressions"], "server"));
    if (!may(ctx.me)) throw new ToolRefusal("bot_permission", missingPermsLine("bot", ["CreateGuildExpressions"], "server"));
    let live: GuildEmoji;
    try {
      live = await ctx.guild.emojis.fetch(emojiId, { force: true });
    } catch (err) {
      if (discordCode(err) === 10014) throw new ToolRefusal("drift", "That emoji is already gone.");
      throw new ToolRefusal("not_found", "I couldn't check that emoji right now; try again in a moment.");
    }
    if (live.name !== name) throw driftSince("someone renamed that emoji");
    await requireLatest(ctx, [emojiId]);
    return { input: { emojiId } as JsonObject, summary: `delete the emoji ${live.toString()} ZARU added`, risk: "low", targets: [emojiTarget(live)], effect: RESTORES() };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { emojiId } = prepared.input as { emojiId: string };
    await ctx.guild.emojis.delete(emojiId, ctx.auditReason);
    return { ok: true, summary: "deleted the emoji ZARU added", sensitive: false };
  },
  redact: (plan): JsonValue => (plan.action === "add" ? { action: "add", name: plan.name } : { action: "delete", emojiId: plan.emojiId }),
};
