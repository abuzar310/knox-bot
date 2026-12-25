import { ButtonStyle, Embed, type AnyThreadChannel, type EmbedBuilder, type Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stepEffect } from "../policy.js";
import { createRegistry } from "../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { createWorld, fakeTool, type World } from "../testing/fakes.js";
import type { ExecutedStep, PlannedStep, PlanRecord, Prepared } from "../types.js";
import { CANCELLED, CARD_TITLE, REPLACED, approvalCard, approveButtons, closeCard, closedCard, cutLine, doneBlock, editMessage, markUndone, ownTexts, progressCard, resultCard, rowsOf, safeLine, showButton, ticketButton, undoButton, withNote, withPlanCard, withUndone, withoutButtons } from "./cards.js";
import { resetSchedulerForTests } from "./scheduler.js";

const ASKER = "500000000000000001";
const THEM = "500000000000000002";
const CHANNEL = "600000000000000001";
const ROLE = "700000000000000001";

function step(n: number, prepared: Partial<Prepared>, over: Partial<PlannedStep> = {}): PlannedStep {
  return {
    step: n,
    tool: "fake_tool",
    rawInput: {},
    prepared: { input: {}, summary: `do thing ${n}`, risk: "confirm", targets: [], effect: stepEffect({}), ...prepared },
    why: "risk",
    ...over,
  };
}
function plan(steps: PlannedStep[], over: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: "k3f9a2m1qz",
    guildId: "1",
    channelId: CHANNEL,
    requesterId: ASKER,
    turnId: "turn12345678",
    instruction: "x",
    steps,
    tainted: false,
    taintSources: [],
    status: "pending",
    cardChannelId: null,
    cardMessageId: null,
    askedAt: 0,
    attachments: [],
    replyVisibility: "public",
    createdAt: new Date(1_700_000_000_000),
    expiresAt: new Date(1_700_000_600_000),
    decidedBy: null,
    decidedAt: null,
    results: [],
    ...over,
  };
}
const linesOf = (embed: EmbedBuilder): string[] => embed.data.description!.split("\n");
const kick = step(2, { summary: `kick <@${THEM}>`, irreversible: "they can rejoin with an invite", targets: [{ kind: "member", id: THEM, label: "@rahul" }], effect: stepEffect({ punishes: true }) });

afterEach(() => resetSchedulerForTests());

describe("plain text", () => {
  it("shows markdown as typed, and keeps mentions, channels and times", () => {
    expect(safeLine(`**bold** _x_ \`c\` ||s|| <@${THEM}> <#${CHANNEL}> <@&${ROLE}> <t:1700000000:R>`)).toBe(`\\*\\*bold\\*\\* \\_x\\_ \\\`c\\\` \\|\\|s\\|\\| <@${THEM}> <#${CHANNEL}> <@&${ROLE}> <t:1700000000:R>`);
    expect(safeLine("[Free](https://evil.example)")).toContain("\\[Free]");
    expect(safeLine("# big\n-# small")).toBe("\\# big -# small");
  });
  it("doesn't escape a label twice", () => {
    expect(safeLine("some\\_name")).toBe("some\\_name");
    expect(safeLine(safeLine("a_b*c"))).toBe(safeLine("a_b*c"));
  });
  it("never cuts through a mention or leaves a spoiler open", () => {
    expect(cutLine(`ban <@${THEM}> now`, 15)).toBe("ban…");
    const cut = cutLine("||one|| ||two three four||", 18);
    expect((cut.match(/\|\|/g) ?? []).length % 2).toBe(0);
    expect(cut.length).toBeLessThanOrEqual(18);
  });
  it("closes a quote it cut, and leaves a lone quote mark alone", () => {
    const text = 'rename the role "Night Shift Crew" to "Early Birds"';
    for (let max = 8; max <= text.length; max++) {
      const cut = cutLine(text, max);
      expect((cut.match(/"/g) ?? []).length % 2).toBe(0);
      expect(cut.length).toBeLessThanOrEqual(max);
    }
    expect(cutLine(text, 28)).toBe('rename the role "Night S"…');
    expect(cutLine(text, text.length)).toBe(text);
    expect(cutLine('a 5" pipe and more words', 14)).toBe('a 5" pipe…');
    // quotes and spoilers together still fit
    expect(cutLine('||"one two three four five"||', 16)).toBe('||"one two t"||…');
  });
});

describe("the approval card", () => {
  it("opens with what can't be undone, then who acts, then the steps", () => {
    const { embed, buttons } = approvalCard(plan([step(1, { summary: `lock <#${CHANNEL}>` }), kick, step(3, { summary: `delete <#${CHANNEL}>`, irreversible: "the messages are gone" })]), { color: "#112233" });
    const lines = linesOf(embed);
    expect(embed.data.title).toBe(CARD_TITLE);
    expect(lines[0]).toBe(`⚠️ Can't be undone: step 2 (kick <@${THEM}>), step 3 (delete <#${CHANNEL}>)`);
    expect(lines[1]).toBe(`Acting as <@${ASKER}> with their own Discord permissions.`);
    expect(lines[3]).toBe(`1. ⛔ lock <#${CHANNEL}>`);
    expect(lines[4]).toBe(`2. ⛔ kick <@${THEM}> (@rahul) · can't be fully undone (they can rejoin with an invite)`);
    expect(embed.data.color).toBe(0xff3b30);
    expect(lines.at(-1)).toBe(`Only <@${ASKER}> can approve · expires <t:1700000600:R>`);
    expect(embed.data.footer?.text).toBe("plan #k3f9a2m1qz");
    expect(buttons.map((b) => b.toJSON())).toMatchObject([
      { custom_id: "knox:ai:ok:k3f9a2m1qz", label: "Approve", style: ButtonStyle.Danger },
      { custom_id: "knox:ai:edit:k3f9a2m1qz", label: "Change...", style: ButtonStyle.Secondary },
      { custom_id: "knox:ai:no:k3f9a2m1qz", label: "Cancel", style: ButtonStyle.Secondary },
    ]);
  });

  it("starts with the acting-as line and the server's colour when everything can be undone", () => {
    const { embed } = approvalCard(plan([step(1, {})]), { color: "#112233" });
    expect(linesOf(embed)[0]).toBe(`Acting as <@${ASKER}> with their own Discord permissions.`);
    expect(embed.data.color).toBe(0x112233);
  });

  it("marks a low step that only waits, and says why", () => {
    const { embed } = approvalCard(plan([step(1, { risk: "low" }, { why: "tainted" })], { tainted: true, taintSources: [`messages by <@${THEM}> in <#${CHANNEL}>`] }), {});
    expect(linesOf(embed)).toContain("1. 🔶 do thing 1");
    expect(embed.data.description).toContain(`I read messages by <@${THEM}> in <#${CHANNEL}>, so I need your OK.`);
  });

  it("shows the exact text a step posts: 300 characters, the length, markdown as typed", () => {
    const text = `**Hi** [click](https://evil.example)\n${"x".repeat(400)}`;
    const { embed } = approvalCard(plan([step(1, { summary: `post in <#${CHANNEL}>`, text })]), {});
    const body = embed.data.description!;
    expect(body).toContain(`posts this text (the first 300 of ${text.length} characters):`);
    expect(body).toContain("> \\*\\*Hi\\*\\* \\[click](https://evil.example)");
    expect(body).toContain(`> ${"x".repeat(300 - 37)}\n`);
    expect(body).not.toContain("x".repeat(300));
    expect(approvalCard(plan([step(1, { text: "Hello" })]), {}).embed.data.description).toContain("posts this text (5 characters):\n> Hello");
  });

  describe("the asker's own notes and reminders", () => {
    beforeEach(() => setAgentRuntime({ registry: createRegistry([fakeTool(), fakeTool({ name: "fake_note", targetRule: "self_only" })], { env: {} }), store: createWorld().store }));
    afterEach(() => clearAgentRuntimeForTests());
    const steps = [step(1, { text: "Welcome all" }), step(2, { text: "Call the dentist" }, { tool: "fake_note" })];

    it("asked for in private: the card leaves their text to the private reply", () => {
      const own = plan(steps, { replyVisibility: "private" });
      const text = approvalCard(own, {}).embed.data.description!;
      expect(text).toContain("posts this text (11 characters):\n> Welcome all");
      expect(text).toContain("2. ⛔ do thing 2\n   ↳ (their own text, 16 characters: only they see it)");
      expect(text).not.toContain("dentist");
      expect(ownTexts(own)!.data.description).toBe("2. ⛔ do thing 2\n   ↳ with this text (16 characters):\n> Call the dentist");
    });

    it("asked for in the open: the card shows it, and doesn't say it is posted", () => {
      expect(approvalCard(plan(steps), {}).embed.data.description).toContain("   ↳ with this text (16 characters):\n> Call the dentist");
      expect(ownTexts(plan(steps))).toBeNull();
      expect(ownTexts(plan([steps[0]!], { replyVisibility: "private" }))).toBeNull();
    });
  });

  it("shows who gains and loses access, how many it touches, and the warnings", () => {
    const access = [`<@&${ROLE}> gain View Channel in <#${CHANNEL}>`, "@everyone can now send messages", "held by about 214 members"];
    const { embed } = approvalCard(plan([step(1, { summary: `give <@&${ROLE}> View`, count: 214, velocity: [{ kind: "members", established: 214, fresh: 0 }], effect: stepEffect({ grants: true, fanout: 214, access }), warnings: ["sends staff logs where non-staff members can read them"] })]), {});
    const lines = linesOf(embed);
    const at = lines.findIndex((l) => l.startsWith("1. "));
    expect(lines[at]).toBe(`1. ⛔ give <@&${ROLE}> View · affects about 214 members`);
    expect(lines.slice(at + 1, at + 5)).toEqual([...access.map((l) => `   ↳ ${l}`), "   ↳ ⚠️ sends staff logs where non-staff members can read them"]);
    expect(embed.data.description).toContain("Needs a tap: gives access or power, touches several things at once.");
  });

  it("says what a lowering lifts: the ban's case and reason, the words as spoilers, the first ten people", () => {
    const people = Array.from({ length: 14 }, (_, i) => ({ kind: "member" as const, id: `5000000000000001${10 + i}`, label: `@user${i}` }));
    const { embed } = approvalCard(
      plan([
        step(1, { summary: `unban <@${THEM}>`, effect: stepEffect({ lowers: true }), warnings: ["📄 Ban case #12: raiding with [alts](https://evil.example)"] }),
        step(2, { summary: "remove 2 blocked words", effect: stepEffect({ lowers: true }), warnings: ["Removes ||badword|| ||worse_word||"] }),
        step(3, { summary: `give <@&${ROLE}> to 14 members`, count: 14, targets: people }),
      ]),
      {},
    );
    const body = embed.data.description!;
    expect(body).toContain("   ↳ 📄 Ban case #12: raiding with [alts]\u200b(https://evil.example)");
    expect(body).toContain("||badword|| ||worse_word||");
    expect(body).toContain("<@500000000000000110> (@user0)");
    expect(body).toContain("<@500000000000000119> (@user9) and 4 more");
    expect(body).not.toContain("@user10)");
    expect(body).toContain("lowers a protection");
  });

  describe("a step for many people", () => {
    const crowd = (n: number, name: (i: number) => string) => Array.from({ length: n }, (_, i) => ({ kind: "member" as const, id: `5000000000000${10_000 + i}`, label: `@${name(i)}` }));
    const mass = (n: number, count: number, name: (i: number) => string, over: Partial<Prepared> = {}) => step(1, { summary: `ban ${count} members`, count, targets: crowd(n, name), effect: stepEffect({ punishes: true, fanout: count }), ...over });
    /** the names a card shows, and how many it says there are besides */
    const shownOn = (text: string) => ({ names: text.match(/\(@[^)]*\)/g)?.length ?? 0, more: Number(/ and ([\d,]+) more$/m.exec(text)?.[1]?.replace(",", "") ?? 0) });

    it("shows the first ten of 24 with the longest names there are, and counts the rest", () => {
      const body = approvalCard(plan([mass(20, 24, (i) => `${String(i).padStart(2, "0")}${"n".repeat(30)}`)]), {}).embed.data.description!;
      expect(shownOn(body)).toEqual({ names: 10, more: 14 });
      for (let i = 0; i < 10; i++) expect(body).toContain(`(@0${i}${"n".repeat(30)})`);
    });

    it("200 people fit on one card", () => {
      const { embed, buttons } = approvalCard(plan([mass(20, 200, () => "w".repeat(32), { warnings: Array.from({ length: 8 }, (_, i) => `left out ${i}: ${"<@500000000000000009>, ".repeat(12)}`) })]), {});
      expect(embed.data.description!.length).toBeLessThanOrEqual(4_096);
      expect(embed.data.description).toContain("affects about 200 members");
      expect(shownOn(embed.data.description!)).toEqual({ names: 10, more: 190 });
      expect(buttons[0]!.toJSON()).toMatchObject({ label: "Approve" });
    });

    it("on a fuller card whole names go and are counted, never half of one", () => {
      for (const others of [4, 7, 10, 14]) {
        const rest = Array.from({ length: others }, (_, i) => step(i + 2, { summary: `post ${"word ".repeat(30)}`, text: "t".repeat(400) }));
        const body = approvalCard(plan([mass(20, 60, (i) => `${i}_${"_".repeat(29)}`), ...rest]), {}).embed.data.description!;
        const { names, more } = shownOn(body);
        expect(names ? names + more : 60).toBe(60);
        expect(body).toContain("affects about 60 members");
      }
    });
  });

  describe("a DM from the staff", () => {
    const TEXT = `Hi, ${"please read this. ".repeat(84).slice(0, 1_489)}THE END`;
    const dm = (n: number, text = TEXT, over: Partial<Prepared> = {}) => step(n, { summary: `send <@${THEM}> a message from the staff`, text, targets: [{ kind: "member", id: THEM, label: "@some\\_one" }], ...over }, { tool: "dm_member" });
    const labels = (buttons: ReturnType<typeof approveButtons>) => buttons.map((b) => (b.toJSON() as { label: string }).label);

    it("stands on the card in full, also beside other steps, with its links on lines of their own", () => {
      const { embed, buttons, file } = approvalCard(plan([dm(1, TEXT, { warnings: ["It links to https://discord.gg/abc"] }), ...Array.from({ length: 6 }, (_, i) => step(i + 2, { text: "t".repeat(900) }))]), {});
      expect(TEXT).toHaveLength(1_500);
      expect(embed.data.description).toContain(`   ↳ this text (1,500 characters):\n> ${TEXT}`);
      expect(embed.data.description).toContain("   ↳ ⚠️ It links to https://discord.gg/abc");
      expect(labels(buttons)).toEqual(["Approve", "Change...", "Cancel"]);
      expect(file).toBeNull();
    });

    it("several long ones go in a file, posted with the card", () => {
      const steps = [dm(1), dm(2, TEXT.replace("Hi", "Yo")), dm(3)];
      const { embed, buttons, file } = approvalCard(plan(steps), { sendsFile: true });
      expect(embed.data.description).toContain("The full texts are in the file.");
      expect(embed.data.description).toContain("the first 300 of 1,500 characters");
      expect(labels(buttons)).toContain("Approve");
      for (const one of steps) expect(file).toContain(`Step ${one.step}, to @some_one (${THEM}):\n\n${one.prepared.text}`);
    });

    it("where no file can go with the card, nobody approves what the card doesn't show", () => {
      const { embed, buttons, file } = approvalCard(plan([dm(1), dm(2), dm(3)]), {});
      expect(embed.data.description).toContain("too long to show here, so this card can't be approved");
      expect(labels(buttons)).toEqual(["Change...", "Cancel"]);
      expect(file).toBeNull();
    });

    it("an answer to save is read whole too, on the card or in the file, and says what is done with it", () => {
      const save = (n: number, text: string) => step(n, { summary: `save an answer (members may be told it): "Rule \\_${n}\\_"`, text, targets: [{ kind: "zaru_row", id: "kb-list:1", label: "the saved answers" }] }, { tool: "knowledge" });
      const answer = `${"a".repeat(1_790)} THE END`;
      const one = approvalCard(plan([save(1, answer)]), {});
      expect(one.embed.data.description).toContain(`   ↳ saves this text (1,798 characters):\n> ${answer}`);
      expect(labels(one.buttons)).toEqual(["Approve", "Cancel"]);
      const several = plan([save(1, answer), save(2, answer), dm(3)]);
      const { embed, buttons, file } = approvalCard(several, { sendsFile: true });
      expect(embed.data.description).toContain("The full texts are in the file.");
      expect(labels(buttons)).toContain("Approve");
      expect(file).toContain(`Step 2, save an answer (members may be told it): "Rule _2_":\n\n${answer}\n`);
      expect(file).toContain(`Step 3, to @some_one (${THEM}):\n\n${TEXT}\n`);
      expect(labels(approvalCard(several, {}).buttons)).toEqual(["Change...", "Cancel"]);
      // one that is taken away has no text to read
      expect(approvalCard(plan([step(1, { summary: "remove answer #4" }, { tool: "knowledge" }), ...Array.from({ length: 24 }, (_, i) => step(i + 2, { text: "t".repeat(900) }))]), {}).buttons.map((b) => (b.toJSON() as { label: string }).label)).toContain("Approve");
    });
  });

  it("puts Claude's words below the steps, and leaves them out of a tainted plan", () => {
    const prose = "I'll lock it because of the raid.";
    const { embed, proseShown } = approvalCard(plan([step(1, {})]), { prose });
    const lines = linesOf(embed);
    expect(proseShown).toBe(true);
    expect(lines.indexOf(`**ZARU:** ${prose}`)).toBeGreaterThan(lines.findIndex((l) => l.startsWith("1. ")));
    const tainted = approvalCard(plan([step(1, {})], { tainted: true }), { prose });
    expect(tainted.proseShown).toBe(false);
    expect(tainted.embed.data.description).not.toContain("raid");
    expect(approvalCard(plan([step(1, {})]), { prose: "y".repeat(3_000) }).proseShown).toBe(false);
  });

  it("keeps every step when 25 long ones don't fit", () => {
    const steps = Array.from({ length: 25 }, (_, i) =>
      step(i + 1, { summary: `post in <#${CHANNEL}> ${"word ".repeat(40)}`, text: "t".repeat(900), irreversible: "gone", effect: stepEffect({ access: Array.from({ length: 8 }, () => "a".repeat(200)) }), warnings: Array.from({ length: 6 }, () => "w".repeat(200)) }),
    );
    const { embed } = approvalCard(plan(steps), { prose: "hello" });
    expect(embed.data.description!.length).toBeLessThanOrEqual(4_096);
    for (let i = 1; i <= 25; i++) expect(embed.data.description).toMatch(new RegExp(`^${i}\\. ⛔`, "m"));
    expect(linesOf(embed)[0]).toMatch(/^⚠️ Can't be undone: steps 1, 2/);
  });

  it("keeps the warnings and access lines of one step beside 24 long posts", () => {
    const post = { summary: `post in <#${CHANNEL}>`, text: "t".repeat(900) };
    const access = ["held by about 214 members", `<@&${ROLE}> lose Speak`, `<@&${ROLE}> gain View Channel in <#${CHANNEL}>`];
    const { embed } = approvalCard(plan(Array.from({ length: 25 }, (_, i) => step(i + 1, i === 24 ? { ...post, warnings: ["This pings @everyone or @here."], effect: stepEffect({ access }) } : post))), {});
    const lines = linesOf(embed);
    const last = lines.slice(lines.findIndex((l) => l.startsWith("25. ")));
    expect(last).toContain("   ↳ ⚠️ This pings @everyone or @here.");
    // what someone gains comes first when there isn't room for all
    expect(last).toContain(`   ↳ ${access[2]}`);
    expect(last).toContain("   ↳ (and 1 more access changes)");
  });

  it("counts what a full card has no room for, on every step, and says so", () => {
    const steps = Array.from({ length: 25 }, (_, i) => step(i + 1, { summary: `post in <#${CHANNEL}> ${"word ".repeat(40)}`, text: "t".repeat(900), irreversible: "gone", effect: stepEffect({ access: Array.from({ length: 8 }, () => "a".repeat(200)) }), warnings: Array.from({ length: 6 }, () => "w".repeat(200)) }));
    for (const notes of [[], Array.from({ length: 7 }, () => "n".repeat(700))]) {
      const { embed } = approvalCard(plan(steps), { notes });
      expect(embed.data.description!.length).toBeLessThanOrEqual(4_096);
      for (let i = 1; i <= 25; i++) expect(embed.data.description).toMatch(new RegExp(`^${i}\\. ⛔ .*\\(not shown: 6 warnings, 8 access changes, its text\\)$`, "m"));
      expect(embed.data.description).toContain("⚠️ Too much for one card");
    }
  });

  it("says nothing of the links in a text that only the asker sees", () => {
    const w = createWorld();
    setAgentRuntime({ registry: createRegistry([fakeTool({ name: "fake_note", targetRule: "self_only" })], { env: {} }), store: w.store });
    const note = plan([step(1, { text: `${"x ".repeat(400)} https://second.example/b` }, { tool: "fake_note" })], { replyVisibility: "private" });
    expect(approvalCard(note, {}).embed.data.description).not.toContain("second.example");
    expect(ownTexts(note)!.data.description).toContain("links to second.example");
  });

  it("names the sites a text links to after the part it shows", () => {
    const body = (text: string) => approvalCard(plan([step(1, { text })]), {}).embed.data.description!;
    expect(body(`https://first.example/a ${"x ".repeat(200)} https://second.example/b https://first.example/c`)).toContain("   ↳ ⚠️ The part not shown links to second.example\n");
    expect(body("see https://first.example/a")).not.toContain("not shown");
  });

  it("fills Discord's 4,096 characters to the last one, and never passes them", () => {
    // building an embed throws when its description is one character too long
    const lengthOf = (last: number) => approvalCard(plan(Array.from({ length: 9 }, (_, i) => step(i + 1, { summary: "x".repeat(i === 8 ? last : 430) }))), { notes: ["Left out: one"] }).embed.data.description!.length;
    const room = 4_096 - lengthOf(100);
    expect(lengthOf(100 + room)).toBe(4_096);
    for (const more of [1, 2, 3]) expect(lengthOf(100 + room + more)).toBeLessThan(4_096);
  });
});

describe("[Change...]", () => {
  const two = [step(1, {}), step(2, {})];
  const labels = (buttons: ReturnType<typeof approveButtons>) => buttons.map((b) => (b.toJSON() as { label: string }).label);

  it("stands on a card with two or more steps, and not on one that takes earlier actions back", () => {
    expect(labels(approvalCard(plan([step(1, {})]), {}).buttons)).toEqual(["Approve", "Cancel"]);
    expect(labels(approvalCard(plan(two), {}).buttons)).toEqual(["Approve", "Change...", "Cancel"]);
    expect(labels(approvalCard(plan(two.map((s) => ({ ...s, undoOf: s.step }))), {}).buttons)).toEqual(["Approve", "Cancel"]);
  });

  it("is there only while the card waits", async () => {
    const w = createWorld();
    const p = plan(two);
    const waiting = approvalCard(p, {});
    const message = await w.channels.general.send({ embeds: [waiting.embed], components: rowsOf([...waiting.buttons, showButton("turn1")]) });
    const after = (card: Parameters<typeof withPlanCard>[2]) => withPlanCard(message, p.id, card).components.flatMap((row) => row.toJSON().components.map((c) => (c as { label?: string }).label));
    const results = [{ step: 1, ok: true, line: "✅ a", actionId: 1 }, { step: 2, ok: true, line: "✅ b", actionId: 2 }];
    expect(after(waiting)).toEqual(["Approve", "Change...", "Cancel", "Show me"]);
    expect(after(progressCard(p, { results: [], current: 1 }))).toEqual(["Stop", "Show me"]);
    expect(after(resultCard(p, { title: "Done", results, undoable: true }))).toEqual(["Undo all", "Show me"]);
    for (const line of [CANCELLED, REPLACED, "Expired. Ask again."]) expect(after(closedCard(p.id, line))).toEqual(["Show me"]);
  });
});

describe("[Archive instead] and [Which ones?]", () => {
  const labels = (steps: PlannedStep[]) => approvalCard(plan(steps), {}).buttons.map((b) => (b.toJSON() as { label: string }).label);
  const remove = (kind: "channel" | "category" = "channel", over: Partial<PlannedStep> = {}) => step(1, { targets: [{ kind, id: CHANNEL, label: "old" }] }, { tool: "delete_channel", ...over });
  const counted = (unnamed: number) => step(1, { input: { unnamed } }, { tool: "restore_deleted" });

  it("archiving stands on a card that deletes one channel and does nothing else", () => {
    expect(labels([remove()])).toEqual(["Approve", "Archive instead", "Cancel"]);
    expect(labels([remove("category")])).toEqual(["Approve", "Cancel"]);
    expect(labels([remove("channel", { undoOf: 4 })])).toEqual(["Approve", "Cancel"]);
    expect(labels([remove(), step(2, {})])).toEqual(["Approve", "Change...", "Cancel"]);
    expect(labels([step(1, { targets: [{ kind: "channel", id: CHANNEL, label: "old" }] })])).toEqual(["Approve", "Cancel"]);
  });

  it("the names stand behind a button when the card only counts them, also on an Undo", () => {
    expect(labels([counted(2)])).toEqual(["Approve", "Which ones?", "Cancel"]);
    expect(labels([counted(0)])).toEqual(["Approve", "Cancel"]);
    expect(labels([{ ...counted(1), undoOf: 7 }])).toEqual(["Approve", "Which ones?", "Cancel"]);
  });

  it("both go with the card, in every state it can end in", async () => {
    const w = createWorld();
    for (const p of [plan([remove()]), plan([counted(1)])]) {
      const waiting = approvalCard(p, {});
      const message = await w.channels.general.send({ embeds: [waiting.embed], components: rowsOf([...waiting.buttons, showButton("turn1")]) });
      const after = (card: Parameters<typeof withPlanCard>[2]) => withPlanCard(message, p.id, card).components.flatMap((row) => row.toJSON().components.map((c) => (c as { label?: string }).label));
      expect(after(progressCard(p, { results: [], current: 1 }))).toEqual(["Stop", "Show me"]);
      expect(after(resultCard(p, { title: "Done", results: [{ step: 1, ok: true, line: "✅ a", actionId: 1 }], undoable: true }))).toEqual(["Undo all", "Show me"]);
      for (const line of [CANCELLED, REPLACED, "Expired. Ask again."]) expect(after(closedCard(p.id, line))).toEqual(["Show me"]);
    }
  });
});

describe("running and finished cards", () => {
  const p = plan([step(1, { effect: stepEffect({ grants: true, access: ["@everyone can now speak"] }) }), step(2, { summary: "second_thing" }), step(3, {})], { decidedBy: ASKER });

  it("shows done, running and waiting steps with Stop", () => {
    const { embed, buttons } = progressCard(p, { results: [{ step: 1, ok: true, line: "✅ did thing 1", actionId: 1 }], current: 2, note: "120/500 members" });
    expect(linesOf(embed)).toEqual(["1. ✅ did thing 1", "   ↳ @everyone can now speak", "2. ▸ second\\_thing", "   ↳ 120/500 members", "3. ▢ do thing 3"]);
    expect(buttons.map((b) => (b.toJSON() as { custom_id: string }).custom_id)).toEqual(["knox:ai:stop:p:k3f9a2m1qz"]);
  });

  it("ends with the result, what never ran, and Undo all when something can be undone", () => {
    const results = [
      { step: 1, ok: true, line: "✅ did thing 1", actionId: 1, detail: "case #12" },
      { step: 2, ok: false, line: "❌ second_thing: they outrank you", actionId: 2 },
      { step: 3, ok: false, line: "⏭ x", actionId: null, skipped: true },
    ];
    const { embed, buttons } = resultCard(p, { title: "Stopped at step 2", note: "Step 2 didn't work.", results, undoable: true });
    expect(linesOf(embed)).toEqual(["Step 2 didn't work.", "", "1. ✅ did thing 1", "   ↳ @everyone can now speak", "   ↳ case #12", "2. ❌ second\\_thing: they outrank you", "3. ⏭ do thing 3", "", `Approved by <@${ASKER}>`]);
    expect((buttons[0]!.toJSON() as { custom_id: string; label: string })).toMatchObject({ custom_id: "knox:ai:undo:p:k3f9a2m1qz", label: "Undo all" });
    expect(resultCard(p, { title: "Done", results, undoable: false }).buttons).toEqual([]);
  });
});

describe("what a tool adds for people", () => {
  const detailOf = (detail: string) => {
    const { embed } = resultCard(plan([step(1, {})]), { title: "Done", results: [{ step: 1, ok: true, line: "✅ did thing 1", actionId: 1, detail }], undoable: false });
    return linesOf(embed).filter((line) => line.startsWith("   ↳ "));
  };

  it("has a line of the card for each of its lines, and counts what doesn't fit", () => {
    expect(detailOf("ℹ️ <#1>: one\nℹ️ <#2>: two")).toEqual(["   ↳ ℹ️ <#1>: one", "   ↳ ℹ️ <#2>: two"]);
    const long = detailOf(Array.from({ length: 60 }, (_, i) => `note ${i} ${"x".repeat(100)}`).join("\n"));
    const shown = long.length - 1;
    expect(long[0]).toBe(`   ↳ note 0 ${"x".repeat(100)}`);
    expect(long.at(-1)).toBe(`   ↳ (and ${60 - shown} more notes)`);
  });
});

describe("a full result card", () => {
  it("fills Discord's 4,096 characters to the last one, and never passes them", () => {
    const steps = Array.from({ length: 9 }, (_, i) => step(i + 1, {}));
    const p = plan(steps, { decidedBy: ASKER });
    const views = (last: number) => steps.map(({ step: n }) => ({ step: n, ok: true, line: "x".repeat(n === 9 ? last : 470), actionId: n }));
    for (const lengthOf of [
      (last: number) => resultCard(p, { title: "Done", note: "n", results: views(last), undoable: true }).embed.data.description!.length,
      (last: number) => progressCard(p, { results: views(last).map((v) => ({ ...v, line: v.step === 9 ? v.line : "x".repeat(480) })), current: null, note: "waiting" }).embed.data.description!.length,
    ]) {
      const room = 4_096 - lengthOf(50);
      expect(lengthOf(50 + room)).toBe(4_096);
      for (const more of [1, 2, 3]) expect(lengthOf(50 + room + more)).toBeLessThan(4_096);
    }
  });
});

describe("the button to staff", () => {
  it("opens the ticket form, or what the id it is given stands for", () => {
    expect(ticketButton().toJSON()).toMatchObject({ custom_id: "knox:ticket:open", label: "Talk to staff", emoji: { name: "🎫" } });
    expect(ticketButton("knox:ai:kb:staff:turn1").toJSON()).toEqual({ ...ticketButton().toJSON(), custom_id: "knox:ai:kb:staff:turn1" });
  });
});

describe("the Done block", () => {
  const ran = (n: number, over: Partial<ExecutedStep> = {}): ExecutedStep => ({ step: n, tool: "t", summary: `s${n}`, ok: true, line: `✅ did ${n}`, actionId: n, undoable: false, ...over });

  it("lists what ran and offers Undo only when something can be undone", () => {
    const block = doneBlock([ran(1), ran(2, { ok: false, line: "❌ s2: no" })], { turnId: "turn1" })!;
    expect(block.embed.data).toMatchObject({ title: "Done, except for some", description: "1. ✅ did 1\n2. ❌ s2: no" });
    expect(block.buttons).toEqual([]);
    const one = doneBlock([ran(1, { undoable: true, access: ["@everyone can no longer speak"] })], { turnId: "turn1" })!;
    expect(one.embed.data).toMatchObject({ title: "Done", description: "✅ did 1\n   ↳ @everyone can no longer speak" });
    expect(one.buttons.map((b) => (b.toJSON() as { custom_id: string }).custom_id)).toEqual(["knox:ai:undo:t:turn1"]);
    expect(doneBlock([], { turnId: "turn1" })).toBeNull();
  });

  it("marks undone lines once, by step", () => {
    const by = `↩️ undone by <@${THEM}>`;
    expect(markUndone("1. ✅ a\n   ↳ x\n2. ✅ b\n12. ✅ c", new Set([2]), THEM)).toBe(`1. ✅ a\n   ↳ x\n2. ✅ b · ${by}\n12. ✅ c`);
    expect(markUndone(markUndone("✅ only", new Set([7]), THEM), new Set([7]), THEM)).toBe(`✅ only · ${by}`);
    expect(markUndone("1. ❌ a", new Set([1]), THEM)).toBe("1. ❌ a");
  });
});

describe("editing a posted card", () => {
  let w: World;
  let message: Message;
  const p = plan([step(1, {})]);
  const ids = (patch: { components: Array<{ toJSON(): unknown }> }) => patch.components.flatMap((row) => (row.toJSON() as { components: Array<{ custom_id: string }> }).components.map((c) => c.custom_id));

  beforeEach(async () => {
    w = createWorld();
    const done = doneBlock([{ step: 1, tool: "t", summary: "s", ok: true, line: "✅ did it", actionId: 1, undoable: true }], { turnId: "turn1" })!;
    const card = approvalCard(p, {});
    message = await w.channels.general.send({ embeds: [card.embed, done.embed], components: rowsOf([...card.buttons, showButton("turn1"), ...done.buttons]) });
  });

  it("replaces only the plan's card and buttons", () => {
    const patch = withPlanCard(message, p.id, closedCard(p.id, "Cancelled."));
    expect(patch.embeds.map((e) => e.data.description)).toEqual(["Cancelled.", "✅ did it"]);
    expect(ids(patch)).toEqual(["knox:ai:show:turn1", "knox:ai:undo:t:turn1"]);
    expect(patch.allowedMentions).toEqual({ parse: [], repliedUser: false });
  });

  it("marks the turn's own block, not the card, and drops the finished Undo", () => {
    const patch = withUndone(message, { turnId: "turn1" }, new Set([1]), THEM, true);
    expect(patch.embeds[1]!.data.description).toBe(`✅ did it · ↩️ undone by <@${THEM}>`);
    expect(patch.embeds[0]!.data.description).not.toContain("undone by");
    expect(ids(patch)).toEqual([...approveButtons(p).map((b) => (b.toJSON() as { custom_id: string }).custom_id), "knox:ai:show:turn1"]);
  });

  it("closes a card by where its plan says it is, and leaves the rest of the message alone", async () => {
    await closeCard(w.guild, { id: p.id, cardChannelId: message.channelId, cardMessageId: message.id }, REPLACED);
    const now = await w.channels.general.messages.fetch({ message: message.id, force: true });
    expect(now.embeds.map((e) => e.description)).toEqual([REPLACED, "✅ did it"]);
    // a message that is gone, or a card that was never posted, is nothing to close
    await closeCard(w.guild, { id: p.id, cardChannelId: message.channelId, cardMessageId: "600000000000000009" }, REPLACED);
    await closeCard(w.guild, { id: p.id, cardChannelId: null, cardMessageId: null }, REPLACED);
  });

  it("leaves out the link previews Discord added", () => {
    (message.embeds as unknown[]).push(Reflect.construct(Embed, [{ type: "article", title: "a preview", url: "https://example.org" }]));
    const patches = [withPlanCard(message, p.id, closedCard(p.id, "Cancelled.")), withUndone(message, { turnId: "turn1" }, new Set([1]), THEM, false), withoutButtons(message, []), withNote(message, "note")];
    for (const patch of patches) expect(patch.embeds).toHaveLength(2);
  });

  it("stays within Discord's 6,000 characters with every line marked undone", () => {
    const steps = Array.from({ length: 12 }, (_, i) => ({ step: i + 1, tool: "t", summary: "s", ok: true, line: `✅ ${"x".repeat(130)}`, actionId: i + 1, undoable: true }));
    const marked = markUndone(doneBlock(steps, { turnId: "t" })!.embed.data.description!, new Set(steps.map((s) => s.step)), THEM);
    // beside the fullest card there can be
    expect(marked.length + "Done".length + 4_096 + CARD_TITLE.length + 40).toBeLessThanOrEqual(6_000);
  });

  it("opens an archived thread just for an edit that stays, where ZARU may archive it again", async () => {
    const thread = w.threads.open as unknown as AnyThreadChannel;
    const card = await thread.send("the card");
    await thread.setArchived(true);
    w.rest.clear();
    const archived = () => w.rest.writes(/^\/channels\/\d+$/).map((call) => call.body.archived);
    const shows = async () => (await thread.messages.fetch({ message: card.id, force: true })).content;
    // progress is not worth it
    expect(await editMessage(card, () => ({ content: "step 1" }) as never, false)).toBe(false);
    expect(await editMessage(card, () => ({ content: "done" }) as never)).toBe(true);
    expect([await shows(), archived(), thread.archived]).toEqual(["done", [false, true], true]);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.me.id, type: "member", deny: ["ManageThreads"] }]);
    expect(await editMessage(card, () => ({ content: "undone" }) as never)).toBe(false);
    expect([await shows(), archived()]).toEqual(["done", [false, true]]);
  });

  it("adds a note to an alert and takes its button away", async () => {
    const dm = await w.channels.general.send({ content: "🛑 paused", components: rowsOf([undoButton("a", 1)]) });
    expect(withNote(dm, "Lifted by <@1>")).toMatchObject({ content: "🛑 paused\nLifted by <@1>", components: [] });
    expect(withNote(message, "Lifted by <@1>").embeds[0]!.data.description).toMatch(/\nLifted by <@1>$/);
  });
});
