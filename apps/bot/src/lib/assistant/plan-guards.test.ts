import { describe, expect, it } from "vitest";
import { PermissionFlagsBits as P } from "discord.js";
import { guildSettingsSchema } from "@knox/config";
import { SCAM_EVERYWHERE, channelPermissions, describeAction, needsExactTarget, pingsBeyond, postMentions, postedTexts, sanitizePlan } from "./actions.js";
import { heldReason, recentSetupReply } from "./chat.js";
import { snowflakeAfter } from "./execute.js";
import { isHomeGuild, OWNER_ROLE_ID } from "./owner-mod.js";
import { isScamSweepOrder } from "./run.js";
import { applyText } from "./settings-map.js";
import { snowflakeTime } from "../prefix.js";
import { prefixRouterOwns } from "../../modules/admin/events/assistant.js";

describe("what a plan may do, and where", () => {
  it("needs the asker's own permission inside the channel, not only server-wide", () => {
    expect(channelPermissions("purge")).toEqual([P.ViewChannel, P.ManageMessages]);
    expect(channelPermissions("send_message")).toEqual([P.ViewChannel, P.SendMessages]);
    expect(channelPermissions("edit_last")).toEqual([P.ViewChannel, P.ManageMessages, P.SendMessages]);
    expect(channelPermissions("open_channel")).toEqual([P.ViewChannel, P.ManageRoles]);
  });

  it("takes only exact targets for punishments, deletes and role grants", () => {
    expect(needsExactTarget({ type: "ban", args: {} })).toBe(true);
    expect(needsExactTarget({ type: "delete_role", args: {} })).toBe(true);
    expect(needsExactTarget({ type: "warn", args: {} })).toBe(true);
    expect(needsExactTarget({ type: "give_role", args: {} })).toBe(true);
    // a private channel opened to "Mods" must not go to "Mods Team"
    expect(needsExactTarget({ type: "restrict_channel", args: { role: "Mods" } })).toBe(true);
    expect(needsExactTarget({ type: "set_permission", args: { role: "Mods" } })).toBe(true);
    expect(needsExactTarget({ type: "create_channel", args: { role: "Mods" } })).toBe(true);
    expect(needsExactTarget({ type: "rename_channel", args: {} })).toBe(false);
    expect(needsExactTarget({ type: "voice_mute", args: { enabled: false } })).toBe(false);
  });

  it("checks the words a plan posts, not triggers or word lists", () => {
    expect(postedTexts({ type: "send_message", args: { text: "hi", channel: "general" } })).toEqual(["hi"]);
    expect(postedTexts({ type: "send_embed", args: { name: "Title", text: "Body" } })).toEqual(["Title", "Body"]);
    expect(postedTexts({ type: "add_auto_response", args: { text: "idiot", topic: "be nice" } })).toEqual(["be nice"]);
    expect(postedTexts({ type: "block_words", args: { text: "idiot, loser" } })).toEqual([]);
    expect(postedTexts({ type: "set_text", args: { name: "welcome_message", text: "Welcome {user}" } })).toEqual(["Welcome {user}"]);
    expect(heldReason("claim it at https://discord-gift.example", [])).toBe("scam link");
    expect(heldReason("you idiot", ["idiot"])).toBe("blocked word");
    expect(heldReason("meeting at 9", ["idiot"])).toBeNull();
  });

  it("pings roles only for someone who could ping them by hand", () => {
    const text = "<@&111111111111111111> and <@&222222222222222222> come to voice";
    expect(postMentions(text, true, () => false)).toEqual({ parse: ["users", "roles", "everyone"] });
    expect(postMentions(text, false, (id) => id === "222222222222222222")).toEqual({ parse: ["users"], roles: ["222222222222222222"] });
    expect(postMentions("@everyone hi", false, () => true)).toEqual({ parse: ["users"], roles: [] });
  });

  it("refuses a scheduled post that would ping more than the asker could by hand", () => {
    const mentionable = (id: string) => id === "222222222222222222";
    expect(pingsBeyond("@everyone event at 9", false, mentionable)).toBe(true);
    expect(pingsBeyond("@here quick vote", false, mentionable)).toBe(true);
    expect(pingsBeyond("@everyones turn", false, mentionable)).toBe(true);
    expect(pingsBeyond("<@&111111111111111111> come to voice", false, mentionable)).toBe(true);
    expect(pingsBeyond("<@&222222222222222222> come to voice, <@333333333333333333>", false, mentionable)).toBe(false);
    expect(pingsBeyond("@everyone event at 9", true, () => false)).toBe(false);
  });
});

describe("the scam sweep", () => {
  it("is an order about posts, not about a channel called spam", () => {
    expect(isScamSweepOrder("remove these image scam types")).toBe(true);
    expect(isScamSweepOrder("remove scam posts across the whole server")).toBe(true);
    expect(isScamSweepOrder("delete spam messages in this channel")).toBe(true);
    expect(isScamSweepOrder("scam images hatao sare channels se")).toBe(true);
    expect(isScamSweepOrder("delete the #spam channel")).toBe(false);
    expect(isScamSweepOrder("delete the spam channel")).toBe(false);
    expect(isScamSweepOrder("remove the spam role from rahul")).toBe(false);
    expect(isScamSweepOrder("delete <#123456789012345678>, it's spam")).toBe(false);
    expect(isScamSweepOrder("?purge 100")).toBe(false);
  });

  it("leaves one member's spam to the planner, as a purge with that member", () => {
    expect(isScamSweepOrder("delete rahul's spam messages")).toBe(false);
    expect(isScamSweepOrder("delete spam messages from <@123456789012345678>")).toBe(false);
    expect(isScamSweepOrder("remove the spam posts by rahul")).toBe(false);
    expect(isScamSweepOrder("delete spam messages from here and from rahul")).toBe(false);
    expect(isScamSweepOrder("remove scam posts from every channel")).toBe(true);
    expect(isScamSweepOrder("remove scam posts from the whole server")).toBe(true);
    expect(isScamSweepOrder("delete spam messages from our server")).toBe(true);
    expect(isScamSweepOrder("delete these messages, it's spam")).toBe(true);
    expect(isScamSweepOrder("delete today's spam posts")).toBe(true);
  });

  it("runs as a purge, so rank, /safety, Yes / No and the log all apply", () => {
    const plan = sanitizePlan({ reply: "", actions: [{ type: "purge", args: { kind: "scam", channel: SCAM_EVERYWHERE, amount: 100 } }] });
    expect(plan.actions[0]).toEqual({ type: "purge", args: expect.objectContaining({ kind: "scam", channel: SCAM_EVERYWHERE }) });
    expect(describeAction(plan.actions[0]!)).toBe("delete @everyone image-scam posts in every channel (last 100 messages of each)");
    expect(describeAction({ type: "purge", args: { kind: "scam", channel: "here" } })).toBe("delete @everyone image-scam posts in this channel (last 100 messages)");
  });

  it("removes only what was there when the instruction was given", () => {
    const asked = snowflakeTime("1300000000000000000");
    const before = snowflakeAfter(asked);
    expect(snowflakeTime(before)).toBe(asked + 1);
    expect(BigInt(before)).toBeGreaterThan(1300000000000000000n);
  });
});

describe("canned replies and settings", () => {
  it("answers 'what's new' with the home server's setup, and leaves 'what new members joined' to the model", () => {
    expect(recentSetupReply("what's new")).toMatch(/^I set it up\./);
    expect(recentSetupReply("whats new in the server")).toMatch(/^I set it up\./);
    expect(recentSetupReply("what new members joined today")).toBe("");
    expect(recentSetupReply("what's new members joined")).toBe("");
    expect(recentSetupReply("what we recently added into you", false)).toBe("");
    const home = { roles: { cache: new Map([[OWNER_ROLE_ID, {}]]) } };
    expect(isHomeGuild(home)).toBe(true);
    expect(isHomeGuild({ roles: { cache: new Map() } })).toBe(false);
  });

  it("resets a text that can't be empty to what a new server starts with", () => {
    const base = guildSettingsSchema.parse({});
    const changed = applyText(base, "welcome message", "Hi {user}");
    const reset = applyText(changed as typeof base, "welcome_message", "reset");
    expect(typeof reset === "object" && reset?.community.welcomeMessage).toBe(base.community.welcomeMessage);
    const color = applyText(base, "embed color", "default");
    expect(typeof color === "object" && color?.embedColor).toBe(base.embedColor);
    const dm = applyText(base, "welcome dm", "reset");
    expect(typeof dm === "object" && dm?.community.welcomeDmMessage).toBeNull();
    expect(applyText(base, "welcome message", "off")).toBe("welcome message can't be empty");
  });
});

describe("one owner for each message", () => {
  it("leaves @ZARU and prefixed messages to the prefix router", () => {
    expect(prefixRouterOwns("<@1> lock this channel", "?", "1")).toBe(true);
    expect(prefixRouterOwns("<@!1> warn rahul", "?", "1")).toBe(true);
    expect(prefixRouterOwns("!zaru hi", "!", "1")).toBe(true);
    expect(prefixRouterOwns("zaru, lock this channel", "?", "1")).toBe(false);
    expect(prefixRouterOwns("zaru create a channel", "zaru", "1")).toBe(true);
  });
});
