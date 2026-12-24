import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setKbRuntime } from "../../../lib/agent/kb/runtime.js";
import { useMemoryKb } from "../../../lib/agent/kb/testing/memory-kb.js";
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
  setKbRuntime(null);
});

type Said = { content?: string; embeds?: Array<{ data: { title?: string; description?: string } }>; flags?: number };
/** the command as the dispatcher calls it; `said` holds every answer */
async function use(sub: string, options: Record<string, string | number> = {}, who: GuildMember = w.members.admin, over: object = {}) {
  const said: Said[] = [];
  const forms: unknown[] = [];
  const interaction = {
    guild: w.guild, guildId: w.guild.id, channel: w.channels.general, channelId: w.channels.general.id, member: who, user: who.user, client: w.client,
    inCachedGuild: () => true, reply: async (body: Said) => void said.push(body), deferReply: async (body: Said) => void said.push(body), editReply: async (body: Said) => void said.push(body), showModal: async (form: unknown) => void forms.push(form),
    options: { getSubcommand: () => sub, getString: (name: string) => options[name] ?? null, getInteger: (name: string) => options[name] ?? null, getChannel: (name: string) => (options[name] ? w.guild.channels.cache.get(String(options[name])) : null), getRole: (name: string) => (options[name] ? w.guild.roles.cache.get(String(options[name])) : null), getBoolean: () => null },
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

  it("says in one line when the AI is off, not here, or typed with a prefix", async () => {
    expect((await use("list", {}, w.members.admin, { isPrefix: true })).text).toMatch(/slash command/);
    vi.stubEnv("AI_AGENT", "members");
    expect((await use("list")).text).toMatch(/switched off/);
    vi.stubEnv("AI_AGENT", "");
    vi.stubEnv("AI_HOME_GUILDS", w.away.guild.id);
    expect((await use("list")).text).toMatch(/isn't available in this server/);
    vi.stubEnv("AI_HOME_GUILDS", "");
    clearAgentRuntimeForTests();
    expect((await use("list")).text).toMatch(/switched off/);
  });
});
