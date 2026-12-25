// The forms and buttons of the knowledge base, pressed on the made-up server.
import type { GuildMember, ModalSubmitInteraction } from "discord.js";
import { ComponentType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, type FakePress, type World } from "../testing/fakes.js";
import { knowledge, knowledgeList } from "../tools/read/kb.js";
import { handleAgentPress } from "../ui/buttons.js";
import { resetRunsForTests } from "./run.js";
import { setKbRuntime } from "./runtime.js";
import { useMemoryKb } from "./testing/memory-kb.js";
import { endOf } from "./ui-save.js";

let w: World;
let kb: ReturnType<typeof useMemoryKb>;
let admin: GuildMember;
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = createWorld();
  kb = useMemoryKb();
  admin = w.members.admin;
  setAgentRuntime({ registry: createRegistry([knowledge, knowledgeList]), store: w.store });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearAgentRuntimeForTests();
  setKbRuntime(null);
  resetRunsForTests();
});

type Fields = { question?: string; answer?: string; audience?: "public" | "staff"; until?: string };
const send = async (what: string, { question = "", answer = "", audience = "public", until = "" }: Fields, who = admin) => {
  const form = w.discord.sendForm({ member: who, channel: w.channels.general, customId: `knox:ai:kb:save:${what}`, fields: { question, answer, until, audience: { type: ComponentType.StringSelect, values: [audience] } } });
  await handleAgentPress(form.interaction, w.client);
  return form;
};
const press = async (customId: string, who = admin) => {
  const button = w.discord.pressButton({ member: who, channel: w.channels.general, customId: `knox:ai:kb:${customId}` });
  await handleAgentPress(button.interaction, w.client);
  return button;
};
/** what a private answer shows now, with its buttons */
const answerOf = async (form: FakePress<ModalSubmitInteraction<"cached">>) => {
  const message = await form.interaction.fetchReply();
  const buttons = message.components.flatMap((row) => ("components" in row ? row.components : [])).flatMap((part) => ("customId" in part ? [part.customId as string] : []));
  return { content: message.content, embed: message.embeds.map((embed) => `${embed.title}\n${embed.description}`).join("\n"), buttons, alone: form.seen()[0]!.alone };
};
const entries = async () => (await kb.store.list(w.guild.id, { words: [], page: 1, perPage: 50 })).rows;
const filled = (form: any): Record<string, unknown> => Object.fromEntries(form.components.map((row: any) => [row.component.custom_id, row.component.value ?? row.component.options?.find((o: any) => o.default)?.value]));

describe("the save form", () => {
  it("saves the admin's own words at once, privately, with Undo", async () => {
    const form = await send("new", { question: "When is movie night?", answer: "Friday at 9", until: "30d" });
    const { content, buttons, alone } = await answerOf(form);
    expect(content).toMatch(/^Saved as answer #\d+; members may be told it\. It stops being used/);
    expect(alone).toBe(true);
    expect(buttons).toEqual([expect.stringMatching(/^knox:ai:undo:a:\d+$/)]);
    expect(await entries()).toMatchObject([{ question: "When is movie night?", body: "Friday at 9", audience: "public", authorId: admin.id, originTainted: false }]);
  });

  it("gives the typed words back when something is wrong with them", async () => {
    const { content, embed } = await answerOf(await send("new", { answer: "Friday at 9", until: "next week" }));
    expect(content).toMatch(/can't read that last day/);
    expect(embed).toContain("Friday at 9");
    expect((await answerOf(await send("new", { answer: "free nitro https://dlscord-gift.com/x" }))).content).toMatch(/scam|fake/);
    expect(await entries()).toEqual([]);
  });

  it("reads a last day in the PC's own time, or as a length", () => {
    expect(endOf("2027-01-31")).toEqual(new Date(2027, 0, 31, 23, 59, 59));
    expect(endOf("30d", 0)).toEqual(new Date(30 * 86_400_000));
    for (const wrong of ["2027-02-30", "soon", "5", "2027/01/31"]) expect(endOf(wrong), wrong).toBeNull();
  });

  it("is refused for everyone but admins, when it is opened and when it comes back", async () => {
    const entry = await kb.save({ guildId: w.guild.id, body: "a secret", audience: "staff" });
    for (const who of [w.members.member, w.members.mod]) {
      const button = await press(`fill:${entry.id}`, who);
      expect(button.form()).toBeNull();
      expect(button.seen()).toMatchObject([{ content: "Only admins with **Manage Server** can do this.", alone: true }]);
      expect((await answerOf(await send("new", { answer: "x" }, who))).content).toMatch(/Only admins/);
    }
    w.home.override("kb", "deny", { userId: admin.id });
    expect((await press(`fill:${entry.id}`)).form()).toBeNull();
    expect(await entries()).toHaveLength(1);
  });

  it("changes an entry, and leaves what was not touched", async () => {
    const entry = await kb.save({ guildId: w.guild.id, question: "When?", body: "Friday", authorId: admin.id, validUntil: new Date(2099, 0, 31, 23, 59, 59) });
    const button = await press(`fill:${entry.id}`);
    expect(filled(button.form())).toEqual({ question: "When?", answer: "Friday", audience: "public", until: "2099-01-31" });
    await send(String(entry.id), { question: "When?", answer: "Friday  \r\n", until: "2099-01-31", audience: "staff" });
    expect(await entries()).toMatchObject([{ question: "When?", body: "Friday", audience: "staff", validUntil: entry.validUntil }]);
    await send(String(entry.id), { question: "When?", answer: "Sunday", audience: "staff" });
    expect(await entries()).toMatchObject([{ body: "Sunday", validUntil: null }]);
    expect((await answerOf(await send(String(entry.id), { answer: "Sunday", audience: "staff" }))).content).toMatch(/can't take the question away/);
    expect((await answerOf(await send("999", { answer: "x" }))).content).toMatch(/no entry #999/);
  });
});

describe("words that began as somebody else's", () => {
  const post = (content: string, authorId = w.members.member.id) => w.home.addMessage(w.channels.general.id, { authorId, content });

  it("wait for [Save anyway] under the exact text, and stay theirs with a word changed", async () => {
    const id = post("Ask <@1> for coins");
    const from = `m${w.channels.general.id}-${id}`;
    expect(filled((await press(`fill:${from}`)).form())).toMatchObject({ answer: "Ask <@1> for coins" });
    const form = await send(from, { question: "How do I get coins?", answer: "Ask <@1> for free coins" });
    const { embed, buttons } = await answerOf(form);
    expect(embed).toContain("Ask <@1> for free coins");
    expect(embed).toContain(`<@${w.members.member.id}> wrote this, not staff.`);
    expect(await entries()).toEqual([]);
    const button = await press(buttons.find((one) => one.includes(":sure:"))!.replace("knox:ai:kb:", ""));
    expect(button.steps).toContain("deferUpdate");
    expect(await entries()).toMatchObject([{ body: "Ask <@1> for free coins", authorId: w.members.member.id, savedBy: admin.id, originTainted: true, sourceMessageId: id }]);
    const [row] = await w.store.actions.recent(w.guild.id, { limit: 1 });
    expect(row!.summary).toContain("from someone else's words");
    expect(JSON.stringify(row!.input)).toContain('"originTainted":true');
  });

  it("are the message itself when nothing was changed", async () => {
    const id = post("Friday at 9");
    const { buttons } = await answerOf(await send(`m${w.channels.general.id}-${id}`, { answer: " Friday at 9 " }));
    await press(buttons[0]!.replace("knox:ai:kb:", ""));
    expect(await entries()).toMatchObject([{ body: "Friday at 9", authorId: w.members.member.id, sourceChannelId: w.channels.general.id, originTainted: true }]);
  });

  it("are saved by nobody else's press, not after Cancel, and once", async () => {
    const from = `m${w.channels.general.id}-${post("Friday")}`;
    const { buttons } = await answerOf(await send(from, { answer: "Friday!" }));
    const [sure, drop] = buttons.map((one) => one.replace("knox:ai:kb:", ""));
    const other = await press(sure!, w.members.owner);
    expect(other.seen()).toMatchObject([{ content: "This is gone.", alone: true }]);
    await press(drop!);
    await press(sure!);
    expect(await entries()).toEqual([]);
  });

  it("are not saved at all once the message is gone", async () => {
    const { content, embed } = await answerOf(await send(`m${w.channels.general.id}-${"9".repeat(18)}`, { answer: "Friday!" }));
    expect(content).toMatch(/can't tell whose words these are/);
    expect(embed).toContain("Friday!");
  });

  it("include a member's question, which the answer closes with every other one like it", async () => {
    const ask = (question: string, gist: string) => kb.store.questions.note({ guildId: w.guild.id, channelId: w.channels.general.id, messageId: post(question), userId: w.members.member.id, turnId: null, question, gist, outcome: "unanswered", posted: true });
    const [one, same, other] = [await ask("coins kaise milte hai", "how to earn coins"), await ask("how do i earn coins", "how to earn coins"), await ask("two accounts ok?", "are two accounts allowed")];
    expect(filled((await press(`fill:q${one!.id}`)).form())).toMatchObject({ question: "coins kaise milte hai" });
    const { buttons } = await answerOf(await send(`q${one!.id}`, { question: "How do I earn coins?", answer: "Use /daily" }));
    expect(await entries()).toEqual([]);
    await press(buttons[0]!.replace("knox:ai:kb:", ""));
    const [entry] = await entries();
    expect(entry).toMatchObject({ body: "Use /daily", authorId: admin.id, originTainted: true });
    const closed = async (id: number) => (await kb.store.questions.get(w.guild.id, id))!.closedByEntry;
    expect([await closed(one!.id), await closed(same!.id), await closed(other!.id)]).toEqual([entry!.id, entry!.id, null]);
  });
});

describe("the buttons under a help channel's answer", () => {
  let entry: Awaited<ReturnType<typeof kb.save>>;
  let id = 0;
  beforeEach(async () => {
    w.settings.features.ticketCategoryId = w.channels.category.id;
    entry = await kb.save({ guildId: w.guild.id, question: "How do I get verified?", body: "Press the button" });
    id = (await kb.store.questions.note({ guildId: w.guild.id, channelId: w.channels.general.id, messageId: "1".repeat(18), userId: w.members.member.id, turnId: null, question: "verify nahi ho raha", gist: "", outcome: "answered", posted: true, entryIds: [entry.id] }))!.id;
  });
  const under = async (customId: string, who: GuildMember) => {
    const posted = w.home.addMessage(w.channels.general.id, { authorId: w.client.user!.id, content: "Press the button\n-# From: x · AI answer", components: [{ type: 1, components: [{ type: 2, style: 3, label: "Solved", custom_id: `knox:ai:kb:ok:${id}` }] }] });
    const button = w.discord.pressButton({ member: who, message: await w.channels.general.messages.fetch(posted), customId: `knox:ai:kb:${customId}` });
    await handleAgentPress(button.interaction, w.client);
    return { ...button, message: await w.channels.general.messages.fetch({ message: posted, force: true }) };
  };
  const counts = async () => {
    const { helped, notHelped } = (await kb.store.get(w.guild.id, entry.id))!;
    return [helped, notHelped];
  };

  it("[Solved] works for the asker and staff, and counts once", async () => {
    const { message } = await under(`ok:${id}`, w.members.member);
    expect(message.content).toBe("Press the button\n-# From: x · AI answer · Solved");
    expect(message.components).toEqual([]);
    await Promise.all([under(`ok:${id}`, w.members.mod), under(`ok:${id}`, w.members.member)]);
    expect(await counts()).toEqual([1, 0]);
  });

  it("[Still need help] opens the asker's form with their own words", async () => {
    const { form } = await under(`no:${id}`, w.members.member);
    expect(JSON.stringify(form())).toContain("verify nahi ho raha");
    await under(`no:${id}`, w.members.member);
    expect(await counts()).toEqual([0, 1]);
  });

  it("do nothing for anybody else", async () => {
    for (const [press, who] of [[`ok:${id}`, w.members.vip], [`no:${id}`, w.members.vip], [`no:${id}`, w.members.mod]] as const) {
      const { seen, form, message } = await under(press, who);
      expect(seen()).toMatchObject([{ alone: true, content: expect.stringContaining(`Only <@${w.members.member.id}>`) }]);
      expect(form()).toBeNull();
      expect(message.components).toHaveLength(1);
    }
    expect((await under("ok:999", w.members.member)).seen()).toMatchObject([{ content: "This is gone." }]);
    expect(await counts()).toEqual([0, 0]);
  });
});

it("[Show me] shows the report to admins only", async () => {
  expect((await press("show", w.members.mod)).seen()).toMatchObject([{ content: "Only admins with **Manage Server** can do this.", alone: true }]);
  expect((await answerOf((await press("show")) as never)).embed).toContain("Help desk, last 7 days");
});

describe("presses that lead nowhere", () => {
  it("say so, privately", async () => {
    for (const id of ["", "fill:q999", "fill:x", "what:1", "sure:nothing", "keep:1:7", "keep:x:30", "end:", "ok:x", "start:123"]) {
      const button = await press(id);
      expect(button.form(), id).toBeNull();
      expect(button.seen().every((one) => one.alone), id).toBe(true);
    }
  });
});
