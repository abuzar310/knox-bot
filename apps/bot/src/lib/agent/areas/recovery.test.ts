// What the area adds to every turn (its tools and their size), its buttons and daily job, and what it says and deletes
// about one person.
import { afterEach, describe, expect, it, vi } from "vitest";

const counted = vi.hoisted(() => ({ now: { backups: 0, records: 0, blocks: 0 } }));
vi.mock("../recovery/store-db.js", async (original) => ({ ...(await original<object>()), countMember: async () => counted.now }));

import { capture, storeBackup, unpacked } from "../recovery/capture.js";
import { recoveryStore, setRecoveryStore } from "../recovery/store.js";
import { validateToolDefinition } from "../registry.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { recoveryWorld } from "../testing/recovery-store.js";
import { recovery } from "./recovery.js";

afterEach(() => {
  setRecoveryStore(null);
  clearAgentRuntimeForTests();
});

describe("its tools", () => {
  it("are valid, for admins, and take at most 700 tokens", () => {
    const tools = recovery.tools!;
    expect(tools.flatMap(validateToolDefinition)).toEqual([]);
    expect(tools.map((tool) => [tool.name, tool.minRank, tool.risk, [...tool.modes]])).toEqual([
      ["restore_deleted", "admin", "low", ["agent"]],
      ["archive_channel", "admin", "low", ["agent"]],
      ["server_backups", "admin", "read", ["agent"]],
      ["backup", "admin", "low", ["agent"]],
    ]);
    const size = JSON.stringify(tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }))).length / 3.5;
    expect(size).toBeLessThanOrEqual(700);
  });
});

describe("the parts it plugs in", () => {
  it("are three buttons that go with the Admin module, a store at the start, and a daily job nothing waits for", async () => {
    expect(Object.entries(recovery.presses!).map(([word, press]) => [word, press.always ?? false])).toEqual([["arch", false], ["bk", false], ["names", false]]);
    expect(recovery.jobs!.map(({ every, wait }) => [every, wait])).toEqual([["day", false]]);
    expect(recoveryStore()).toBeNull();
    await recovery.init!({ db: {} } as never);
    expect(recoveryStore()).not.toBeNull();
  });
});

describe("one person's data", () => {
  it("is named with how long it stays, and so are the blocks that outlive it", async () => {
    const lines = () => recovery.personal!.lines({} as never, "1", "2");
    expect(await lines()).toEqual([]);
    counted.now = { backups: 3, records: 1, blocks: 2 };
    expect(await lines()).toEqual([
      "which roles you had, and channels opened or closed for you, in 3 backups of this server: up to 90 days. The box for questions and answers deletes it; the next daily backup lists the roles you have then",
      "the same in 1 record of deleted channels and roles: up to 90 days",
      "what stays when you delete your data: 2 blocks against you in channels, inside those backups and records, so that nobody gets back into a channel that way",
    ]);
  });

  it("goes from the records, and someone who was blocked in a channel is still blocked when it comes back", async () => {
    const w = recoveryWorld();
    const { member } = w.members;
    const club = w.home.addChannel({ name: "club", overwrites: [{ id: member.id, type: "member", allow: ["SendMessages"], deny: ["ViewChannel"] }] });
    const role = w.home.addRole({ name: "Fans", position: 2 });
    await member.roles.add(role.id);
    const server = { client: w.client, guild: w.guild, settings: w.settings };
    const saved = await storeBackup(server, await capture(server, { newPictures: 0 }), { kind: "daily", createdBy: null });
    await w.run("delete_channel", { channel: `<#${club.id}>` }, w.members.admin);
    await w.run("delete_role", { role: `<@&${role.id}>` }, w.members.owner);

    expect(await w.recovery.forgetMember(w.guild.id, member.id)).toBeGreaterThan(0);
    const kept = await unpacked((await w.recovery.backups.get(w.guild.id, saved.id))!.data);
    expect(JSON.stringify([kept.holders, kept.holderEnds])).not.toContain(member.id);
    expect(kept.channels.find((one) => one.id === club.id)!.overwrites).toMatchObject([{ id: member.id, allow: "0", deny: "1024" }]);

    await w.run("restore_deleted", { what: "channel", item: "club" }, w.members.owner);
    const back = w.guild.channels.cache.find((one) => one.name === "club") as any;
    expect(back.permissionOverwrites.cache.get(member.id)).toMatchObject({ allow: { bitfield: 0n }, deny: { bitfield: 1024n } });
    await w.run("restore_deleted", { what: "role", item: "Fans" }, w.members.owner);
    const again = w.guild.roles.cache.find((one) => one.name === "Fans")!;
    expect(w.guild.members.cache.get(member.id)!.roles.cache.has(again.id)).toBe(false);
  });
});
