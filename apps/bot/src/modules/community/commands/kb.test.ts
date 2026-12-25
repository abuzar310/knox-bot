import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setKbRuntime } from "../../../lib/agent/kb/runtime.js";
import { useMemoryKb } from "../../../lib/agent/kb/testing/memory-kb.js";
import { resetReachForTests, setReach } from "../../../lib/agent/reach.js";
import { createRegistry } from "../../../lib/agent/registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../../../lib/agent/runtime.js";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { knowledge, knowledgeList } from "../../../lib/agent/tools/read/kb.js";
import { kbCommand } from "./kb.js";

let w: World;
let kb: ReturnType<typeof useMemoryKb>;
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = createWorld();
  kb = useMemoryKb();
  setAgentRuntime({ registry: createRegistry([knowledge, knowledgeList]), store: w.store });
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearAgentRuntimeForTests();
  resetReachForTests();
  setKbRuntime(null);
});

type Said = { content?: string; embeds?: Array<{ data: { title?: string; description?: string } }>; flags?: number };
/** the command as the dispatcher calls it; `said` holds every answer */
async function use(sub: string, options: Record<string, string | number | boolean> = {}, who: GuildMember = w.members.admin, over: object = {}) {
  const said: Said[] = [];
  const forms: unknown[] = [];
  const interaction = {
    guild: w.guild, guildId: w.guild.id, channel: w.channels.general, channelId: w.channels.general.id, member: who, user: who.user, client: w.client,
    inCachedGuild: () => true, reply: async (body: Said) => void said.push(body), deferReply: async (body: Said) => void said.push(body), editReply: async (body: Said) => void said.push(body), showModal: async (form: unknown) => void forms.push(form),
    options: { getSubcommand: () => sub, getString: (name: string) => options[name] ?? null, getInteger: (name: string) => options[name] ?? null, getChannel: (name: string) => (options[name] ? w.guild.channels.cache.get(String(options[name])) : null), getRole: (name: string) => (options[name] ? w.guild.roles.cache.get(String(options[name])) : null), getBoolean: (name: string) => options[name] ?? null },
    ...over,
  };
  await kbCommand.execute(interaction as never, { client: w.client, settings: w.settings });
  return { said, forms, last: said.at(-1), text: said.map((one) => `${one.content ?? ""} ${(one.embeds ?? []).map((embed) => `${embed.data.title} ${embed.data.description}`).join(" ")}`).join("\n") };
}

describe("/kb", () => {
  it("opens the forms, lists with their numbers, and removes with Undo", async () => {
    expect((await use("add")).forms).toHaveLength(1);
    const entry = await kb.save({ guildId: w.guild.id, question: "How do I get verified?", body: "Press the button" });
    await kb.save({ guildId: w.guild.id, body: "Keys are with the boss", audience: "staff" });
    expect((await use("edit", { id: entry.id })).forms).toHaveLength(1);
    expect((await use("edit", { id: 99 })).text).toContain("There's no entry #99 here.");
    const { text, said } = await use("list");
    expect(text).toContain("Saved answers (2)");
    expect(text).toContain(`**#${entry.id}** How do I get verified?`);
    expect(text).toMatch(/Keys are with the boss\n-# staff only/);
    expect(said[0]!.flags).toBe(64);
    expect((await use("list", { search: "verify" })).text).toContain("Saved answers (1)");
    expect((await use("list", { page: 9 })).text).toContain("There are only 1 pages.");
    expect((await use("remove", { id: entry.id })).text).toContain(`Answer #${entry.id} is removed.`);
    expect(await kb.store.get(w.guild.id, entry.id)).toBeNull();
  });

  it("is for admins with Manage Server", async () => {
    for (const sub of ["add", "list", "remove"]) expect((await use(sub, { id: 1 }, w.members.mod)).text).toMatch(/Only admins/);
  });

  it.each(["members", "staff"])("works whichever part of the AI runs (AI_AGENT=%s)", async (part) => {
    vi.stubEnv("AI_AGENT", part);
    const { id } = await kb.save({ guildId: w.guild.id, body: "Movie night is on Friday" });
    expect((await use("remove", { id })).text).toContain(`Answer #${id} is removed.`);
    const { id: channel } = w.channels.general;
    expect((await use("channel", { channel, mode: "answer" })).text).toMatch(/I answer questions/);
    expect((await use("channel", { channel, mode: "off" })).text).toMatch(/ordinary channel again/);
  });

  it("says in one line when the AI is off, not here, or typed with a prefix", async () => {
    expect((await use("list", {}, w.members.admin, { isPrefix: true })).text).toMatch(/slash command/);
    vi.stubEnv("AI_AGENT", "off");
    expect((await use("list")).text).toMatch(/switched off/);
    vi.stubEnv("AI_AGENT", "");
    vi.stubEnv("AI_HOME_GUILDS", w.away.guild.id);
    expect((await use("list")).text).toMatch(/isn't available in this server/);
    vi.stubEnv("AI_HOME_GUILDS", "");
    clearAgentRuntimeForTests();
    expect((await use("list")).text).toMatch(/switched off/);
  });
});

describe("/kb channel", () => {
  const channels = async () => (await kb.store.settings.get(w.guild.id)).helpChannels.map(({ id, mode }) => [id, mode]);
  const set = async (channel: string, mode?: string, who?: GuildMember) => (await use("channel", { channel, ...(mode ? { mode } : {}) }, who)).last!.content!;
  const lines = () => w.discord.postsIn(w.channels.log.id).map((post) => post.embeds[0].description as string);

  it("only watches unless told otherwise, and leaves a line in the log for every change", async () => {
    const { id } = w.channels.general;
    expect(await set(id)).toMatch(/watching <#\d+> now and post nothing there.*\nNothing is saved yet/);
    expect(await channels()).toEqual([[id, "watch"]]);
    expect(await set(id, "watch")).toMatch(/already watching/);
    expect(await set(id, "answer")).toMatch(/^I answer questions/);
    expect(await channels()).toEqual([[id, "answer"]]);
    expect(await set(id, "off")).toMatch(/ordinary channel again/);
    expect(await channels()).toEqual([]);
    expect(await set(id, "off")).toMatch(/isn't a help channel/);
    expect(lines()).toHaveLength(3);
    expect(lines()[1]).toBe(`ZARU answers questions in <#${id}> now (it was: watch), by <@${w.members.admin.id}>`);
  });

  it("refuses a channel with another job, one ZARU can't use, one that is AI-free and a sixth", async () => {
    const { id } = w.channels.general;
    expect(await set(w.channels.log.id)).toMatch(/channel for staff/);
    expect(await set(w.channels.voice.id)).toMatch(/text channel or a forum/);
    w.settings.features.aiChatChannelId = id;
    expect(await set(id)).toMatch(/AI chat channel/);
    w.settings.features.aiChatChannelId = null;
    w.home.setOverwrites(id, [{ id: w.roles.zaru.id, deny: ["SendMessages", "EmbedLinks"] }]);
    expect(await set(id)).toMatch(/ZARU is missing \*\*Send Messages\*\* and \*\*Embed Links\*\*/);
    w.home.setOverwrites(id, []);
    setReach({ aiStaysOut: async () => true } as never);
    expect(await set(id)).toMatch(/AI-free/);
    resetReachForTests();
    expect(await channels()).toEqual([]);
    for (let i = 0; i < 5; i++) await set(w.home.addChannel({ name: `help${i}` }).id);
    expect(await set(id)).toMatch(/at most 5/);
  });

  it("lets nobody have a role pinged that they can't ping", async () => {
    const small = w.home.addMember({ username: "smalladmin", roles: [w.home.addRole({ name: "Manager", position: 7, perms: ["ManageGuild"] }).id] });
    w.home.mapRank(small.roles.highest.id, "admin");
    await use("settings", { helper_role: w.roles.mod.id }, small);
    expect(await set(w.channels.general.id, "answer", small)).toMatch(/can't do that yourself/);
    expect(await channels()).toEqual([]);
    expect(await set(w.channels.general.id, "answer")).toMatch(/^I answer/);
  });

  it("keeps two changes at once", async () => {
    await Promise.all([set(w.channels.general.id), set(w.home.addChannel({ name: "help" }).id), use("settings", { topics: false })]);
    expect(await channels()).toHaveLength(2);
    expect((await kb.store.settings.get(w.guild.id)).starterTopics).toBe(false);
  });

  it("says that members' answers are off, and what a dearer model means", async () => {
    vi.stubEnv("AI_AGENT", "staff");
    expect(await set(w.channels.general.id)).toMatch(/help channels wait/);
    vi.stubEnv("AI_AGENT", "");
    vi.stubEnv("CLAUDE_ANSWER_MODEL", "claude-opus-5-5");
    expect(await set(w.channels.general.id, "answer")).toMatch(/much cheaper/);
    vi.stubEnv("CLAUDE_ANSWER_MODEL", "claude-haiku-5-5");
    await set(w.channels.general.id, "off");
    expect(await set(w.channels.general.id, "answer")).not.toMatch(/cheaper/);
  });

  it("is for admins", async () => {
    expect(await set(w.channels.general.id, "answer", w.members.mod)).toMatch(/Only admins/);
    expect(await channels()).toEqual([]);
  });
});

describe("/kb settings", () => {
  const now = () => kb.store.settings.get(w.guild.id);
  const set = async (options: Record<string, string | boolean>, who?: GuildMember) => (await use("settings", options, who)).last!.content!;

  it("shows what is set, changes it and takes it away", async () => {
    expect(await set({})).toMatch(/No help channel yet/);
    expect(await set({ helper_role: w.roles.mod.id, staff_channel: w.channels.staff.id, topics: false })).toMatch(/is pinged when I have no answer.*\n.*go to <#\d+>\.\n.*like any other question/);
    expect(await now()).toMatchObject({ helperRoleId: w.roles.mod.id, staffChannelId: w.channels.staff.id, starterTopics: false });
    expect(await set({})).toContain(`**Staff hear about it in:** <#${w.channels.staff.id}>`);
    await set({ clear: "helper_role" });
    await set({ clear: "staff_channel" });
    expect(await now()).toMatchObject({ helperRoleId: null, staffChannelId: null });
    expect(await set({ clear: "helper_role" })).toBe("Nothing changed.");
  });

  it("takes no role that can't or shouldn't be pinged, and then saves nothing", async () => {
    await use("channel", { channel: w.channels.general.id });
    const admin = w.home.addMember({ username: "smalladmin", roles: [w.home.addRole({ name: "Manager", position: 7, perms: ["ManageGuild"] }).id] });
    w.home.mapRank(admin.roles.highest.id, "admin");
    expect(await set({ helper_role: w.guild.id })).toMatch(/not @everyone/);
    expect(await set({ helper_role: w.roles.zaru.id })).toMatch(/Discord or a bot manages/);
    expect(await set({ helper_role: w.roles.mod.id, topics: false }, admin)).toMatch(/You can't ping/);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.zaru.id, deny: ["MentionEveryone"] }]);
    expect(await set({ helper_role: w.roles.mod.id })).toMatch(/^I can't ping/);
    expect(await now()).toMatchObject({ helperRoleId: null, starterTopics: true });
  });

  it("takes no staff channel that members can read", async () => {
    expect(await set({ staff_channel: w.channels.general.id })).toMatch(/Members can read/);
    expect((await now()).staffChannelId).toBeNull();
  });
});

it("/kb report is private", async () => {
  const { said } = await use("report");
  expect(said[0]!.flags).toBe(64);
  expect(said.at(-1)!.embeds![0]!.data.title).toBe("Help desk, last 7 days");
});
