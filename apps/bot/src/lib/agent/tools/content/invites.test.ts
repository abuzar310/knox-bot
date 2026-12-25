import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contentWorld, perform, press, refusal, step, takeBack, type ContentWorld } from "./testing/harness.js";

let w: ContentWorld;
beforeEach(() => {
  w = contentWorld();
});
afterEach(clearAgentRuntimeForTests);

const ask = (over: object = {}) => ({ channel: "general", max_age_minutes: 60, max_uses: 5, ...over });

describe("invite", () => {
  it("creates one with exactly the limits asked for, and is undone by deleting it", async () => {
    const done = await perform(w, "invite", w.members.mod, ask());
    expect(done.prepared).toMatchObject({ risk: "low", summary: `create an invite to <#${w.channels.general.id}> for 60 min, 5 uses` });
    expect(w.rest.find("POST", /invites$/)).toMatchObject({ body: { max_age: 3_600, max_uses: 5, unique: true }, reason: expect.stringMatching(/^ZARU AI · /) });
    const code = done.outcome!.created![0]!.id;
    expect(done.outcome!.summary).toContain(`https://discord.gg/${code}`);
    await takeBack(w, done.row!.id, w.members.mod);
    expect(w.rest.find("DELETE", new RegExp(`/invites/${code}$`))!.reason).toMatch(/^ZARU AI · /);
  });

  it("knows 0 as never and unlimited, and stops at 7 days and 100 uses", async () => {
    await perform(w, "invite", w.members.mod, ask({ max_age_minutes: 0, max_uses: 0 }));
    expect(w.rest.find("POST", /invites$/)!.body).toMatchObject({ max_age: 0, max_uses: 0 });
    expect(await refusal(w, "invite", w.members.mod, ask({ max_age_minutes: 10_081 }))).toMatch(/7 days/);
    expect(await refusal(w, "invite", w.members.mod, ask({ max_uses: 101 }))).toMatch(/100 uses/);
  });

  it("needs Create Invite in that channel", async () => {
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["CreateInstantInvite"] }, { id: w.roles.zaru.id, allow: ["CreateInstantInvite"] }]);
    expect(await refusal(w, "invite", w.members.mod, ask())).toMatch(/Invite/);
    expect((await step(w, "invite", w.members.mod, ask({ channel: "Lounge" }))).risk).toBe("low");
    expect(await refusal(w, "invite", w.members.mod, ask({ channel: "vault" }))).toMatch(/can't find|no channel/i);
  });

  it("won't delete an invite that is gone or isn't ZARU's", async () => {
    const done = await perform(w, "invite", w.members.mod, ask());
    [...w.invites.values()][0]!.inviter = { id: w.members.member.id, username: "x", discriminator: "0", avatar: null };
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("isn't ZARU's") });
    w.invites.clear();
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("already gone") });
  });
});
