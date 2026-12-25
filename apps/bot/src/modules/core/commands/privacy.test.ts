// /privacy as people use it: in a server and in a DM, with the AI on and off, with old and made-up ids. The panels read and
// delete on a real Postgres when TEST_DATABASE_URL names a server.
import path from "node:path";
import { aiActions, aiBackups, aiMemberPrefs, aiMemories, aiPolicies, aiTurns, applyMigrations, createDb, guilds, modCases, reminders, type KnoxDb, type KnoxPool } from "@knox/db";
import { ComponentType, type GuildMember } from "discord.js";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executeChatCommand } from "../../../interactions/command-dispatch.js";
import { handleKnoxButton } from "../../../interactions/components.js";
import { hands } from "../../../lib/agent/areas/hands.js";
import { forgetGovernance } from "../../../lib/agent/governance/policy-cache.js";
import { hashOf, packed } from "../../../lib/agent/recovery/capture.js";
import { createWorld, type FakePress, type World } from "../../../lib/agent/testing/fakes.js";
import { emptyBackup } from "../../../lib/agent/testing/recovery-contract.js";
import { resetPrefsForTests } from "../../../lib/ai-prefs.js";
import { privacyId, type PrivacyAction } from "../../../lib/privacy/ids.js";
import { BOXES_FIELD } from "../../../lib/privacy/panel.js";
import { loadModules } from "../../../load/modules.js";
import { logger } from "../../../logger.js";
import { pressPrivacy, privacyCommand, resetPrivacyForTests } from "./privacy.js";

const SERVER = process.env.TEST_DATABASE_URL;
if (process.env.CI && !SERVER) throw new Error("TEST_DATABASE_URL must be set in CI: without it every test here that needs Postgres is skipped");

let w: World;
beforeEach(() => {
  for (const name of ["AI_AGENT", "AI_HOME_GUILDS", "AI_AGENT_GUILDS", "AI_POLICY_OWNER_IDS", "AI_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY"]) vi.stubEnv(name, "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  vi.spyOn(logger, "info").mockImplementation(() => undefined);
  resetPrivacyForTests();
  resetPrefsForTests();
  w = createWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  Reflect.deleteProperty(hands, "personal");
});

type Shown = { text: string; ids: string[]; labels: string[]; body: any };
const shown = (body: any): Shown => {
  const plain = JSON.parse(JSON.stringify(body));
  const parts = (plain.components ?? []).flatMap((row: any) => row.components);
  return { text: [plain.content, ...(plain.embeds ?? []).flatMap((one: any) => [one.title, one.description])].filter(Boolean).join("\n"), ids: parts.map((one: any) => one.custom_id), labels: parts.map((one: any) => one.label ?? one.placeholder), body: plain };
};

/** /privacy, through the bot's own way to a command */
async function use(who: GuildMember, over: { dm?: boolean; isPrefix?: boolean } = {}): Promise<Shown & { alone: boolean }> {
  const said: any[] = [];
  let alone = false;
  const note = async (body: any) => {
    said.push(body);
    if (body.flags === 64 || body.ephemeral) alone = true;
  };
  const here = over.dm ? { guild: null, guildId: null } : { guild: w.guild, guildId: w.guild.id, channel: w.channels.general, channelId: w.channels.general.id, member: who };
  await executeChatCommand(w.client, { ...here, user: who.user, client: w.client, commandName: "privacy", isPrefix: over.isPrefix, reply: note, deferReply: note, editReply: note } as never, privacyCommand);
  return { ...shown(said.at(-1)), alone };
}

/** what the person sees after a press: the panel as it was edited last, or the line only they read */
async function after(press: FakePress<any>, dm = false): Promise<Shown> {
  if (dm) for (const key of ["guildId", "guild"]) Object.defineProperty(press.interaction, key, { value: null });
  const from = w.rest.calls.length;
  await (press.interaction.isButton() ? handleKnoxButton(press.interaction, w.client) : pressPrivacy(press.interaction, w.client));
  const bodies = w.rest.calls.slice(from).map((call: any) => call.body?.data ?? call.body).filter((body: any) => body?.embeds?.length || body?.content);
  return shown(bodies.at(-1) ?? {});
}
const press = (who: GuildMember, action: PrivacyAction, guildId = w.guild.id, on?: boolean, dm = false) => after(w.discord.pressButton({ member: who, channel: w.channels.general, customId: privacyId(action, guildId, on) }), dm);
const pick = (who: GuildMember, action: PrivacyAction, value: string, guildId = w.guild.id, dm = false) => after(w.discord.pickFromMenu({ member: who, channel: w.channels.general, customId: privacyId(action, guildId), values: [value] }), dm);
const send = (who: GuildMember, boxes: string[], guildId = w.guild.id) => after(w.discord.sendForm({ member: who, channel: w.channels.general, customId: privacyId("erase", guildId), fields: { [BOXES_FIELD]: { type: ComponentType.CheckboxGroup, values: boxes } } }));

describe("the command", () => {
  it("is there with the AI off too, and leaves room below Discord's 100 commands", async () => {
    const names = async () => (await loadModules(path.join(import.meta.dirname, "../.."))).flatMap((mod) => mod.commands).map((command) => command.data.name);
    const on = await names();
    expect(on).toContain("privacy");
    expect(new Set(on).size).toBeLessThanOrEqual(95);
    vi.stubEnv("AI_AGENT", "off");
    expect(await names()).toContain("privacy");
  }, 60_000);

  it("typed with a prefix it shows nothing in the channel", async () => {
    const { text, ids } = await use(w.members.member, { isPrefix: true });
    expect(text).toBe("Use `/privacy`, so that only you see it.");
    expect(ids).toEqual([]);
  });

  it("says one line when nothing can be read, and never a wrong \"nothing\"", async () => {
    w.db.failing.on = true;
    for (const dm of [false, true]) expect((await use(w.members.member, { dm })).text).toMatch(/^I can't read or change your data right now/);
    expect((await press(w.members.member, "home")).text).toMatch(/^I can't read or change/);
  });

  it("a panel of another server, or a made-up id, does nothing", async () => {
    const remove = vi.spyOn(w.client.db, "delete");
    for (const customId of [privacyId("allyes", w.away.guild.id), "knox:privacy:drop:1", `knox:privacy:allyes:${w.guild.id}:on`]) {
      expect((await after(w.discord.pressButton({ member: w.members.member, channel: w.channels.general, customId }))).text).toMatch(/^This panel is from somewhere else/);
    }
    // the form's id on a button deletes nothing: only the form does
    await press(w.members.member, "erase");
    expect(remove).not.toHaveBeenCalled();
  });
});

describe.skipIf(!SERVER)("the panels, on Postgres", () => {
  const name = `zaru_privacy_cmd_${process.pid}_${Date.now().toString(36)}`;
  const admin = SERVER ? createDb(SERVER) : null!;
  let db: KnoxDb;
  let pool: KnoxPool;
  beforeAll(async () => {
    await admin.db.execute(sql.raw(`create database ${name}`));
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    await applyMigrations(url.href);
    ({ db, pool } = createDb(url.href));
  }, 60_000);
  afterAll(async () => {
    await pool.end();
    await admin.db.execute(sql.raw(`drop database ${name} with (force)`));
    await admin.pool.end();
  }, 60_000);
  beforeEach(async () => {
    await db.delete(guilds);
    for (const { guild } of [w, w.away]) await db.insert(guilds).values({ id: guild.id, name: guild.name, ownerId: guild.ownerId });
    Object.assign(w.client, { db });
  });
  const note = async (who: GuildMember, text: string, guildId = w.guild.id): Promise<number> =>
    (await db.insert(aiMemories).values({ guildId, scope: "self", subjectId: who.id, authorId: who.id, text }).returning({ id: aiMemories.id }))[0]!.id;
  const notes = async () => (await db.select().from(aiMemories).orderBy(aiMemories.id)).map((row) => row.text);
  const ask = (who: GuildMember, question: string) => db.insert(aiTurns).values({ id: `t${question.length}`, guildId: w.guild.id, channelId: "1", userId: who.id, mode: "answer", entry: "mention", question, status: "answered", answer: "yes" });

  it("shows what is read and kept here, to the asker alone, whatever the server forbade", async () => {
    const { member, vip } = w.members;
    await note(member, "likes tea");
    await note(vip, "likes coffee");
    await ask(member, "is tea healthy");
    w.home.override("privacy", "deny", { userId: member.id });
    w.settings.moderation.aiModeration = true;
    const { text, alone, ids, labels } = await use(member);
    expect(alone).toBe(true);
    expect(text).toContain("Anthropic (Claude)");
    expect(text).toContain("New messages are also checked automatically");
    expect(text).toContain("1 note, 1 question, 0 reminders, 0 highlight words");
    expect(text).toContain("The second switch below counts in answers");
    // what they said is behind the button, and nobody else's is anywhere
    expect(text).not.toMatch(/tea|coffee/);
    expect(ids).toEqual([privacyId("notes", w.guild.id), privacyId("delete", w.guild.id), privacyId("memory", w.guild.id, false), privacyId("readable", w.guild.id, false)]);
    expect(labels.slice(2)).toEqual(["Remember things about me: on", "Other people's answers may use my messages: on"]);
  });

  it("goes by the server's own settings, and leaves the AI's out with AI_AGENT=off", async () => {
    await db.insert(aiPolicies).values({ guildId: w.guild.id, policy: { mode: "off" }, version: 1, ownerId: w.guild.ownerId, updatedBy: w.guild.ownerId });
    forgetGovernance(w.client, w.guild.id);
    expect((await use(w.members.member)).text).toContain("keeps ZARU's AI off");
    vi.stubEnv("AI_AGENT", "off");
    const { text } = await use(w.members.member);
    expect(text).not.toContain("keeps ZARU's AI off");
    expect(text).not.toContain("look something up");
    expect(text).toContain("**What it keeps**");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await use(w.members.member)).text).toContain("Nothing for an AI: none is set up.");
  });

  it("says who may ask in mode staff, and promises no answers in an AI channel ZARU stays out of", async () => {
    const chat = w.channels.general.id;
    w.settings.features.aiChatChannelId = chat;
    const set = async (policy: object) => {
      await db.delete(aiPolicies);
      await db.insert(aiPolicies).values({ guildId: w.guild.id, policy, version: 1, ownerId: w.guild.ownerId, updatedBy: w.guild.ownerId });
      forgetGovernance(w.client, w.guild.id);
      return (await use(w.members.member)).text;
    };
    expect(await set({})).toContain(`In <#${chat}> ZARU answers every message`);
    const staff = await set({ mode: "staff" });
    expect(staff).toContain("for its staff");
    for (const text of [staff, await set({ aiFreeChannelIds: [chat] })]) expect(text).not.toContain("ZARU answers every message");
  });

  it("names a part that can't be read, and shows the rest", async () => {
    Object.assign(hands, { personal: { lines: async () => Promise.reject(new Error("no")), forget: async () => ({}) } });
    const { text } = await use(w.members.member);
    expect(text).toContain("Something more that I can't read right now");
    expect(text).toContain("0 notes");
  });

  it("the switches carry the state they ask for, so an old panel or a double tap can't turn one back", async () => {
    const { member } = w.members;
    const off = await press(member, "memory", w.guild.id, false);
    expect(off.text).toContain("Saved: ZARU keeps nothing new about you");
    expect(off.labels[2]).toBe("Remember things about me: off");
    expect((await press(member, "memory", w.guild.id, false)).labels[2]).toBe("Remember things about me: off");
    await press(member, "readable", w.guild.id, false);
    expect(await db.select().from(aiMemberPrefs)).toMatchObject([{ guildId: w.guild.id, userId: member.id, memory: false, readable: false }]);
    expect((await press(member, "memory", w.guild.id, true)).labels.slice(2)).toEqual(["Remember things about me: on", "Other people's answers may use my messages: off"]);
    // not from a DM
    expect((await press(member, "memory", w.guild.id, false, true)).text).toMatch(/in the server itself/);
    expect(await db.select().from(aiMemberPrefs)).toMatchObject([{ memory: true }]);
  });

  it("forgets one note or all, only the presser's own, and asks before all", async () => {
    const { member, vip } = w.members;
    const [first] = [await note(member, "likes tea"), await note(member, "**plays** chess")];
    const theirs = await note(vip, "likes coffee");
    const list = await press(member, "notes");
    expect(list.text).toContain(`**#${first}** likes tea`);
    expect(list.text).not.toContain("coffee");
    expect((await pick(member, "one", String(theirs))).text).toContain("That note is gone already.");
    expect((await pick(member, "one", String(first))).text).toContain("Forgotten.");
    expect(await notes()).toEqual(["**plays** chess", "likes coffee"]);
    const sure = await press(member, "all");
    expect(sure.text).toContain("There is no Undo");
    expect(await notes()).toHaveLength(2);
    expect(sure.ids).toEqual([privacyId("allyes", w.guild.id), privacyId("notes", w.guild.id)]);
    expect((await press(member, "allyes")).text).toContain("Everything is forgotten.");
    expect(await notes()).toEqual(["likes coffee"]);
  });

  it("deletes what is ticked, says what stays, and makes a second form wait", async () => {
    const { member } = w.members;
    const open = w.discord.pressButton({ member, channel: w.channels.general, customId: privacyId("delete", w.guild.id) });
    await handleKnoxButton(open.interaction, w.client);
    const form = JSON.stringify(open.form());
    expect(form).toContain("There is no Undo");
    expect(form).toContain(privacyId("erase", w.guild.id));
    await note(member, "likes tea");
    await ask(member, "is tea healthy");
    await db.insert(reminders).values({ guildId: w.guild.id, userId: member.id, channelId: "1", text: "x", fireAt: new Date() });

    expect((await send(member, [])).text).toContain("You ticked nothing");
    expect((await send(member, ["everything", "guilds"])).text).toContain("You ticked nothing");
    const { text } = await send(member, ["notes", "questions"]);
    expect(text).toMatch(/✅ .*: 1 entry deleted\n✅ .*: 1 entry deleted/);
    expect(text).toContain("**What stays**");
    expect(await notes()).toEqual([]);
    expect(await db.$count(reminders)).toBe(1);
    expect((await send(member, ["reminders"])).text).toMatch(/Wait a minute/);
    expect(await db.$count(reminders)).toBe(1);
    // the panel doesn't count what is only left for today's limits
    expect((await use(member)).text).toContain("0 notes, 0 questions, 1 reminder,");
  });

  it("asks in a DM which server when there is more than one, a server ZARU left included", async () => {
    const { member, vip } = w.members;
    expect((await use(member, { dm: true })).text).toContain("nothing stored about you");
    await note(member, "likes tea");
    await note(vip, "likes coffee", w.away.guild.id);
    const only = await use(member, { dm: true });
    expect(only.text).toContain(w.guild.name);
    expect(only.text).toContain("1 note");
    expect(only.ids).toEqual([privacyId("notes", w.guild.id), privacyId("delete", w.guild.id)]);
    // also where they only stand as the one who did something
    await db.insert(modCases).values({ guildId: w.away.guild.id, caseNumber: 1, type: "warn", targetId: vip.id, moderatorId: w.members.mod.id, reason: "x" } as typeof modCases.$inferInsert);
    expect((await use(w.members.mod, { dm: true })).text).toContain(w.away.guild.name);
    await db.insert(guilds).values({ id: "323456789012345678", name: "Gone", ownerId: "unknown" });
    await note(member, "likes rain", "323456789012345678");
    const menu = await use(member, { dm: true });
    const [options] = menu.body.components.map((row: any) => row.components[0].options);
    expect(options.map((one: any) => one.value).sort()).toEqual([w.guild.id, "323456789012345678"].sort());
    const gone = await pick(member, "server", "323456789012345678", "0", true);
    expect(gone.text).toContain("a server ZARU has left");
    expect(gone.text).toContain("Nothing any more: it isn't in that server.");
    expect((await press(member, "allyes", "323456789012345678", undefined, true)).text).toContain("Everything is forgotten.");
    expect(await db.select().from(aiMemories).where(eq(aiMemories.subjectId, member.id))).toHaveLength(1);
    // somebody else's server in the id: still the presser's own rows only
    await press(member, "allyes", w.away.guild.id, undefined, true);
    expect(await notes()).toEqual(["likes tea", "likes coffee"]);
  });

  it("asks in a DM about a server that has them only in its backups or its records of deletes", async () => {
    const { member, vip } = w.members;
    const [here, away] = [w.guild.id, w.away.guild.id];
    const backup = async (guildId: string, content = emptyBackup({ holders: [["5", [vip.id]]] })) => {
      const data = await packed(content);
      await db.insert(aiBackups).values({ guildId, kind: "daily", counts: {}, hash: hashOf(content), size: data.length, data });
    };
    await backup(away);
    const only = await use(vip, { dm: true });
    expect(only.text).toContain(w.away.guild.name);
    expect(only.text).toContain("which roles you had, and channels opened or closed for you, in 1 backup of this server");
    expect((await use(member, { dm: true })).text).toContain("nothing stored about you");
    await db.insert(aiActions).values({ guildId: here, channelId: "1", step: 1, tool: "delete_role", requesterId: "2", summary: "delete", risk: "confirm", status: "done", snapshot: { name: "x", holders: [vip.id] }, auditReason: "x" });
    const menu = await use(vip, { dm: true });
    expect(menu.body.components[0].components[0].options.map((one: any) => one.value).sort()).toEqual([here, away].sort());
    // one that can't be read is offered as well, and its panel says so
    await db.delete(aiBackups);
    Object.assign(hands, { personal: { lines: async () => Promise.reject(new Error("no")), forget: async () => ({}) } });
    const unsure = await use(member, { dm: true });
    expect(unsure.text).toContain(w.guild.name);
    expect(unsure.text).toContain("Something more that I can't read right now");
  });
});
