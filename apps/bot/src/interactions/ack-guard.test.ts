import { describe, expect, it } from "vitest";
import type { Interaction } from "discord.js";
import { TOO_LATE_FOR_FORM, guardAcks, wantsPrivate } from "./ack-guard.js";

type Call = [string, unknown];

/** the parts of a discord.js interaction the guard touches, with the same deferred/replied bookkeeping */
function fakeInteraction(kind: "command" | "button") {
  const calls: Call[] = [];
  let followUps = 0;
  const i = {
    deferred: false,
    replied: false,
    isRepliable: () => true,
    isMessageComponent: () => kind === "button",
    async reply(options: unknown) {
      if (i.deferred || i.replied) throw new Error("InteractionAlreadyReplied");
      calls.push(["reply", options]);
      i.replied = true;
    },
    async deferReply(options: unknown) {
      if (i.deferred || i.replied) throw new Error("InteractionAlreadyReplied");
      calls.push(["deferReply", options]);
      i.deferred = true;
    },
    async deferUpdate() {
      if (i.deferred || i.replied) throw new Error("InteractionAlreadyReplied");
      calls.push(["deferUpdate", undefined]);
      i.deferred = true;
    },
    async update(options: unknown) {
      if (i.deferred || i.replied) throw new Error("InteractionAlreadyReplied");
      calls.push(["update", options]);
      i.replied = true;
    },
    async showModal(modal: unknown) {
      if (i.deferred || i.replied) throw new Error("InteractionAlreadyReplied");
      calls.push(["showModal", modal]);
      i.replied = true;
    },
    async editReply(options: unknown) {
      calls.push(["editReply", options]);
      i.replied = true;
      return { id: "original" };
    },
    async followUp(options: unknown) {
      calls.push(["followUp", options]);
      i.replied = true;
      followUps += 1;
      return { id: `follow-${followUps}` };
    },
    async fetchReply(message?: string) {
      calls.push(["fetchReply", message]);
      return { id: message ?? "@original" };
    },
    async deleteReply(message?: string) {
      calls.push(["deleteReply", message]);
    },
  };
  const guard = guardAcks(i as unknown as Interaction)!;
  return { i, calls, guard };
}

/** the watchdog fired and Discord took its answer */
async function afterWatchdog(kind: "command" | "button") {
  const fake = fakeInteraction(kind);
  fake.guard.autoAck();
  await Promise.resolve();
  await Promise.resolve();
  return fake;
}

describe("wantsPrivate", () => {
  it("reads ephemeral and the ephemeral flag", () => {
    expect(wantsPrivate({ ephemeral: true })).toBe(true);
    expect(wantsPrivate({ flags: 64 })).toBe(true);
    expect(wantsPrivate({ content: "hi" })).toBe(false);
    expect(wantsPrivate("hi")).toBe(false);
  });
});

describe("guardAcks: a slow command", () => {
  it("the watchdog's thinking… is private", async () => {
    const { calls } = await afterWatchdog("command");
    expect(calls[0]).toEqual(["deferReply", { ephemeral: true }]);
  });

  it("a private reply stays private: it fills in the private thinking…", async () => {
    const { i, calls } = await afterWatchdog("command");
    await i.reply({ content: "only you", ephemeral: true });
    expect(calls.at(-1)).toEqual(["editReply", { content: "only you" }]);
    expect(calls.some(([name]) => name === "followUp")).toBe(false);
  });

  it("a public reply is posted publicly and the private placeholder removed", async () => {
    const { i, calls } = await afterWatchdog("command");
    await i.reply({ content: "for everyone" });
    const names = calls.map(([name]) => name);
    expect(names).toEqual(["deferReply", "editReply", "followUp", "deleteReply"]);
    expect(calls[2]).toEqual(["followUp", { content: "for everyone" }]);
    // the giveaway / suggestion commands read the posted message back
    await i.fetchReply();
    expect(calls.at(-1)).toEqual(["fetchReply", "follow-1"]);
    await i.editReply({ content: "edited" });
    expect(calls.at(-1)).toEqual(["editReply", { content: "edited", message: "follow-1" }]);
  });

  it("the handler's own deferReply no longer throws, and its public answer is posted publicly", async () => {
    const { i, calls } = await afterWatchdog("command");
    await expect(i.deferReply({})).resolves.toBeUndefined();
    await i.editReply({ content: "plan done" });
    expect(calls.map(([name]) => name)).toEqual(["deferReply", "editReply", "followUp", "deleteReply"]);
    expect(calls[2]).toEqual(["followUp", { content: "plan done" }]);
  });

  it("a private deferReply after the watchdog just keeps the private thinking…", async () => {
    const { i, calls } = await afterWatchdog("command");
    await i.deferReply({ ephemeral: true });
    await i.editReply({ content: "secret" });
    expect(calls.map(([name]) => name)).toEqual(["deferReply", "editReply"]);
  });

  it("a form that can no longer open says so instead of throwing", async () => {
    const { i, calls } = await afterWatchdog("command");
    await expect(i.showModal({})).resolves.toBeUndefined();
    expect(calls.at(-1)).toEqual(["editReply", { content: TOO_LATE_FOR_FORM }]);
  });

  it("a handler that edits a reply it never made (music's ack) posts publicly and keeps the panel's id", async () => {
    const { i, calls } = await afterWatchdog("command");
    // /play saw deferred === true and went straight to editReply
    await i.editReply({ content: "Searching…" });
    await i.editReply({ embeds: ["panel"], components: ["buttons"] });
    const panel = await i.fetchReply();
    expect(calls.filter(([name]) => name === "followUp")).toEqual([["followUp", { content: "Searching…" }]]);
    expect(calls).toContainEqual(["editReply", { embeds: ["panel"], components: ["buttons"], message: "follow-1" }]);
    expect(calls.at(-1)).toEqual(["fetchReply", "follow-1"]);
    expect(panel).toEqual({ id: "follow-1" });
  });

  it("a public follow-up with nothing answered yet is posted publicly; a private one fills the private thinking…", async () => {
    const pub = await afterWatchdog("command");
    await pub.i.followUp({ content: "for everyone" });
    expect(pub.calls.map(([name]) => name)).toEqual(["deferReply", "editReply", "followUp", "deleteReply"]);

    const priv = await afterWatchdog("command");
    await priv.i.followUp({ content: "ZARU hit a snag", ephemeral: true });
    expect(priv.calls).toEqual([
      ["deferReply", { ephemeral: true }],
      ["followUp", { content: "ZARU hit a snag", ephemeral: true }],
    ]);
  });

  it("an edit after the handler's own private answer stays private", async () => {
    const { i, calls } = await afterWatchdog("command");
    await i.reply({ content: "only you", ephemeral: true });
    await i.editReply({ content: "still only you" });
    expect(calls.map(([name]) => name)).toEqual(["deferReply", "editReply", "editReply"]);
    expect(calls.at(-1)).toEqual(["editReply", { content: "still only you" }]);
  });
});

describe("guardAcks: a slow button", () => {
  it("the watchdog acks silently", async () => {
    const { calls } = await afterWatchdog("button");
    expect(calls).toEqual([["deferUpdate", undefined]]);
  });

  it("a private reply is a new private message, never an edit of the shared panel", async () => {
    const { i, calls } = await afterWatchdog("button");
    await i.reply({ content: "Added @Gamer.", ephemeral: true });
    expect(calls.at(-1)).toEqual(["followUp", { content: "Added @Gamer.", ephemeral: true }]);
    expect(calls.some(([name]) => name === "editReply")).toBe(false);
  });

  it("update() becomes an edit of the panel, deferUpdate() a no-op", async () => {
    const { i, calls } = await afterWatchdog("button");
    await expect(i.deferUpdate()).resolves.toBeUndefined();
    await i.update({ content: "Hit!" });
    expect(calls).toEqual([
      ["deferUpdate", undefined],
      ["editReply", { content: "Hit!" }],
    ]);
  });

  it("deferReply makes a new message that later edits go to", async () => {
    const { i, calls } = await afterWatchdog("button");
    await i.deferReply({});
    await i.editReply({ content: "Tidy-up done" });
    expect(calls[1]).toEqual(["followUp", { content: "Working on it…", ephemeral: false }]);
    expect(calls[2]).toEqual(["editReply", { content: "Tidy-up done", message: "follow-1" }]);
  });

  it("a form that can no longer open says so privately", async () => {
    const { i, calls } = await afterWatchdog("button");
    await i.showModal({});
    expect(calls.at(-1)).toEqual(["followUp", { content: TOO_LATE_FOR_FORM, ephemeral: true }]);
  });
});

describe("guardAcks: a fast handler", () => {
  it("passes every call straight through", async () => {
    const { i, calls, guard } = fakeInteraction("command");
    await i.reply({ content: "pong", ephemeral: true });
    guard.autoAck();
    expect(calls).toEqual([["reply", { content: "pong", ephemeral: true }]]);
  });

  it("the watchdog stays out while the handler's own answer is on its way", async () => {
    const { i, calls, guard } = fakeInteraction("button");
    const pending = i.showModal({ title: "form" });
    guard.autoAck();
    await pending;
    expect(calls).toEqual([["showModal", { title: "form" }]]);
  });

  it("a handler that deferred itself and then replies edits its own thinking… (as before)", async () => {
    const { i, calls } = fakeInteraction("command");
    await i.deferReply({});
    await i.reply({ content: "done", ephemeral: true });
    expect(calls.at(-1)).toEqual(["editReply", { content: "done" }]);
  });
});
