import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadImage } from "../../../assistant/image.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { recoveryStore, setRecoveryStore } from "../../recovery/store.js";
import { ZARU_PERMS } from "../../testing/fakes.js";
import { createMemoryRecovery } from "../../testing/recovery-store.js";
import { addEmoji, contentWorld, perform, picture, press, refusal, step, takeBack, type ContentWorld } from "./testing/harness.js";

vi.mock("../../../assistant/image.js", async (original) => ({ ...(await original<object>()), downloadImage: vi.fn(async () => ({ bytes: Buffer.from("png"), type: "image/png" })) }));
vi.mock("../../../safe-url.js", async (original) => {
  const real = await original<{ isSafePublicUrl(url: string): Promise<boolean> }>();
  return { ...real, isSafePublicUrl: async (url: string) => /^https?:\/\/cdn\.example\.com\//.test(url) || real.isSafePublicUrl(url) };
});

let w: ContentWorld;
beforeEach(() => {
  w = contentWorld();
  setRecoveryStore(createMemoryRecovery({ actions: w.store.actions }));
  vi.mocked(downloadImage).mockClear();
});
afterEach(clearAgentRuntimeForTests);

const add = (over: object = {}) => ({ action: "add", name: ":Pepe Sad:", image_url: "https://cdn.example.com/p.png", ...over });
const remove = (name: string) => ({ action: "delete", name, image_url: "" });

describe("emoji", () => {
  it("adds one from a link, and the Undo deletes it", async () => {
    const done = await perform(w, "emoji", w.members.admin, add());
    expect(done.prepared).toMatchObject({ risk: "low", creates: [{ kind: "emoji", name: "Pepe_Sad" }] });
    // checked before the card, downloaded once, when it runs
    expect(downloadImage).toHaveBeenCalledTimes(1);
    expect(w.rest.find("POST", /emojis$/)).toMatchObject({ body: { name: "Pepe_Sad", image: expect.stringMatching(/^data:/) }, reason: expect.stringMatching(/^ZARU AI · /) });
    const { id } = done.outcome!.created![0]!;
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared).toMatchObject({ risk: "low", targets: [{ kind: "emoji", id }] });
    expect(w.rest.find("DELETE", new RegExp(`/emojis/${id}$`))).toBeDefined();
  });

  it("won't undo once someone renamed it", async () => {
    const done = await perform(w, "emoji", w.members.admin, add());
    const id = done.outcome!.created![0]!.id;
    w.rest.on("GET", /\/emojis\/\d+$/, () => ({ id, name: "other", roles: [], managed: false, animated: false, available: true }));
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
  });

  it("takes only the asker's own picture or a public link", async () => {
    expect((await step(w, "emoji", w.members.admin, add({ image_url: "" }), { attachments: [picture(w.members.admin)] })).input).toMatchObject({ image: expect.stringContaining("cat.png") });
    expect(await refusal(w, "emoji", w.members.admin, add({ image_url: "" }), { attachments: [picture(w.members.member)] })).toMatch(/Attach/);
    expect(await refusal(w, "emoji", w.members.admin, add({ image_url: "" }), { attachments: [picture(w.members.admin, { size: 300_000 })] })).toMatch(/256 KB/);
    for (const image_url of ["http://cdn.example.com/p.png", "https://127.0.0.1/p.png", "https://169.254.169.254/latest"]) expect(await refusal(w, "emoji", w.members.admin, add({ image_url }))).toMatch(/public https/);
  });

  it("says on the card where the picture comes from", async () => {
    const own = await step(w, "emoji", w.members.admin, add({ image_url: "" }), { attachments: [picture(w.members.admin)] });
    expect(own.summary).toBe("add the emoji :Pepe_Sad: from your attached picture");
    expect(own.warnings ?? []).toEqual([]);
    const linked = await step(w, "emoji", w.members.admin, add({ image_url: "https://cdn.example.com/a/p.png?token=1" }));
    expect(linked).toMatchObject({ summary: "add the emoji :Pepe_Sad:", warnings: ['The picture comes from "cdn.example.com/a/p.png".'] });
  });

  it("says when there is no slot left, still or animated", async () => {
    for (const code of [30008, 30018]) {
      w.rest.fail("POST", /emojis$/, code);
      expect((await perform(w, "emoji", w.members.admin, add({ name: `e${code}` }))).executed.line).toMatch(/no free emoji slot/);
    }
  });

  it("deletes the named one after a card, with its picture kept first, and an Undo", async () => {
    const id = addEmoji(w, "old_one");
    const done = await perform(w, "emoji", w.members.admin, remove(":old_one:"));
    expect(done.prepared).toMatchObject({ risk: "confirm", effect: { destroys: true }, warnings: [expect.stringContaining("only its name")], targets: [{ kind: "emoji", id }] });
    expect(w.rest.find("DELETE", new RegExp(`/emojis/${id}$`))!.reason).toMatch(/^ZARU AI · /);
    expect(done.outcome!.undo).toMatchObject({ tool: "restore_deleted", data: { do: "bring_back", kind: "emoji", id }, fidelity: "partial" });
    const { blob } = done.row!.snapshot as { blob: string };
    expect(done.row!.snapshot).toMatchObject({ what: "emoji", id, name: "old_one" });
    expect((await recoveryStore()!.blobs.get(w.guild.id, blob))!.bytes.toString()).toBe("png");
  });

  it("leaves an emoji whose picture it can't keep", async () => {
    const id = addEmoji(w, "old_one");
    vi.mocked(downloadImage).mockResolvedValue(null as never);
    const done = await perform(w, "emoji", w.members.admin, remove("old_one"));
    vi.mocked(downloadImage).mockResolvedValue({ bytes: Buffer.from("png"), type: "image/png" } as never);
    expect(done.executed).toMatchObject({ ok: false, undoable: false, line: expect.stringContaining("I couldn't save a copy of that emoji first, so I left it") });
    expect(w.rest.find("DELETE", new RegExp(`/emojis/${id}$`))).toBeUndefined();
  });

  it("asks which one when two share a name, and never touches an integration's", async () => {
    addEmoji(w, "twin");
    const second = addEmoji(w, "twin");
    expect(await refusal(w, "emoji", w.members.admin, remove("twin"))).toMatch(/Several/);
    expect((await step(w, "emoji", w.members.admin, remove(`<:twin:${second}>`))).targets[0]!.id).toBe(second);
    addEmoji(w, "twitch", { managed: true });
    expect(await refusal(w, "emoji", w.members.admin, remove("twitch"))).toMatch(/integration/);
    expect(await refusal(w, "emoji", w.members.admin, remove("nothing"))).toMatch(/no emoji/);
  });

  it("needs Create Expressions to add and Manage Expressions to delete, for both", async () => {
    addEmoji(w, "old_one");
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "CreateGuildExpressions"]);
    expect((await step(w, "emoji", w.members.admin, add())).risk).toBe("low");
    expect(await refusal(w, "emoji", w.members.admin, remove("old_one"))).toMatch(/^You need/);
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((p) => p !== "CreateGuildExpressions"));
    expect(await refusal(w, "emoji", w.members.admin, add())).toMatch(/ZARU/);
  });
});
