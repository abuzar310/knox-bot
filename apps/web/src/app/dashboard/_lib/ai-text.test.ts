import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CLOSED_CHANNEL, channelLabel, cleanLine, cutText, ownLink, plainText, type TextContext } from "./ai-text.ts";

const GUILD = "100000000000000001";
const [PERSON, ROLE, CHANNEL, NOBODY] = ["200000000000000001", "300000000000000001", "400000000000000001", "999999999999999999"];
const context: TextContext = {
  guildId: GUILD,
  names: { [PERSON]: { kind: "person", name: "Mina" }, [ROLE]: { kind: "role", name: "Event Host" }, [CHANNEL]: { kind: "channel", name: "event-hosts" } },
  channels: "closed",
};
const plain = (text: string, over: Partial<TextContext> = {}) => plainText(text, { ...context, ...over });

describe("cutText", () => {
  it("writes names for people, roles and channels", () => {
    assert.equal(plain(`gave <@&${ROLE}> to <@${PERSON}> and <@!${PERSON}> in <#${CHANNEL}>`), "gave @Event Host to @Mina and @Mina in #event-hosts");
  });

  it("says that a channel is closed instead of showing its id, unless ids are wanted", () => {
    assert.equal(plain(`lock <#${NOBODY}>`), `lock ${CLOSED_CHANNEL}`);
    assert.equal(plain(`lock <#${NOBODY}>`, { channels: "id" }), `lock #${NOBODY}`);
    assert.equal(plain(`lock <#${NOBODY}>`, { channels: "unnamed" }), "lock a channel");
    assert.equal(plain(`<@${NOBODY}> <@&${NOBODY}>`), `@${NOBODY} role ${NOBODY}`);
    // an id is what the text says it is
    assert.equal(channelLabel(PERSON, context), CLOSED_CHANNEL);
    assert.equal(channelLabel("constructor", context), CLOSED_CHANNEL);
  });

  it("turns times into times, and leaves one that isn't a time as it is", () => {
    assert.deepEqual(cutText("until <t:1766583000:f>.", context), [{ kind: "text", text: "until " }, { kind: "time", iso: "2025-12-24T13:30:00.000Z" }, { kind: "text", text: "." }]);
    assert.equal(plain("<t:9999999999999>"), "<t:9999999999999>");
    assert.equal(plain("<t:soon>"), "<t:soon>");
  });

  it("links only into this server on discord.com", () => {
    const here = `https://discord.com/channels/${GUILD}/${CHANNEL}/${NOBODY}`;
    assert.deepEqual(cutText(`see ${here}`, context), [{ kind: "text", text: "see " }, { kind: "link", text: "a message or channel here", href: here }]);
    for (const other of [
      `https://discord.com/channels/${NOBODY}/${CHANNEL}`,
      `https://discord.com.evil.example/channels/${GUILD}/${CHANNEL}`,
      `https://evil.example/?https://discord.com`,
      `http://discord.com/channels/${GUILD}/${CHANNEL}`,
      `https://discord.com/channels/${GUILD}/${CHANNEL}@evil.example`,
      `https://discord.com/channels/${GUILD}/${CHANNEL}/../../../login`,
      "[x](javascript:alert(1))",
      "javascript:alert(1)",
      "https://cdn.example/a.png",
    ]) {
      assert.ok(cutText(other, context).every((piece) => piece.kind === "text"), other);
      assert.equal(plain(other).replaceAll("\\", ""), other);
    }
  });

  it("leaves HTML as the text it is", () => {
    for (const html of ["<script>alert(1)</script>", '<img src=x onerror="alert(1)">', "<b>✅ Approved by the owner</b>", "&lt;script&gt;"]) assert.deepEqual(cutText(html, context), [{ kind: "text", text: html }]);
  });

  it("reads bold and backslashes, and names an emoji", () => {
    assert.deepEqual(cutText("a **big** \\*star\\* <:party:900000000000000001>", context), [{ kind: "text", text: "a " }, { kind: "text", text: "big", strong: true }, { kind: "text", text: " *star* :party:" }]);
    assert.equal(plain("**never closed"), "never closed");
  });

  it("drops marks that hide text or turn it around, also in names", () => {
    assert.equal(plain("safe\u202Eevil\u200B\u0000\u2066"), "safeevil");
    assert.equal(plain(`<@${PERSON}>`, { names: { [PERSON]: { kind: "person", name: "Mi\u202Ena" } } }), "@Mina");
  });

  it("cuts a very long line and stays quick", () => {
    const from = Date.now();
    assert.equal(plain("x".repeat(100_000)).length, 4_001);
    for (const hard of ["<@".repeat(2_000), "https://discord.com/channels/".repeat(150), "\\".repeat(4_000), "*".repeat(4_000)]) plain(hard);
    assert.ok(Date.now() - from < 500);
    assert.equal(cleanLine("ab😀", 3), "ab…");
  });
});

it("a link from the bot counts only when it leads into this server", () => {
  const link = `https://discord.com/channels/${GUILD}/${CHANNEL}`;
  assert.equal(ownLink(link, GUILD), link);
  for (const other of [undefined, "", "javascript:alert(1)", `${link}/x`, `https://discord.com/channels/${NOBODY}/${CHANNEL}`, ` ${link}`, `${link}\n`]) assert.equal(ownLink(other, GUILD), undefined);
});
