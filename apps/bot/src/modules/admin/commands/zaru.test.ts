import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits, type GuildMember } from "discord.js";

const ai = vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
  return { ready: vi.fn(), start: vi.fn(), instruction: vi.fn(), chat: vi.fn() };
});
vi.mock("../../../lib/agent/entry.js", async (original) => ({ ...(await original<object>()), agentReady: ai.ready, startAgentTurn: ai.start }));
vi.mock("../../../lib/assistant/run.js", async (original) => ({ ...(await original<object>()), handleInstruction: ai.instruction }));
vi.mock("../../../lib/assistant/chat.js", async (original) => ({ ...(await original<object>()), conversationalReply: ai.chat }));

import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { NO_MOD_POWER } from "../../../lib/assistant/discord-perm.js";
import { zaruCommand } from "./zaru.js";

describe("/zaru", () => {
  it("is hidden from members and requires an admin", () => {
    const json = zaruCommand.data.toJSON();
    expect(json.default_member_permissions).toBe(PermissionFlagsBits.ManageGuild.toString());
    expect(zaruCommand.requiredRank).toBe("admin");
  });
});

describe("/zaru and the AI", () => {
  let w: World;
  const file = { id: "1" };

  beforeEach(() => {
    w = createWorld();
    ai.ready.mockReturnValue(true);
    ai.start.mockResolvedValue("handled");
    ai.instruction.mockResolvedValue(undefined);
    ai.chat.mockResolvedValue("hello");
  });
  afterEach(() => {
    for (const mock of [ai.ready, ai.start, ai.instruction, ai.chat]) mock.mockReset();
  });

  function use(member: GuildMember, text: string) {
    const steps: Array<[string, any]> = [];
    const note = (step: string) => async (o: any) => {
      steps.push([step, o]);
      if (step === "defer") interaction.deferred = true;
    };
    const interaction: any = {
      guild: w.guild,
      guildId: w.guild.id,
      channel: w.channels.general,
      channelId: w.channels.general.id,
      member,
      user: member.user,
      deferred: false,
      replied: false,
      options: { getString: () => text, getAttachment: () => file, getBoolean: () => null },
      deferReply: note("defer"),
      editReply: note("edit"),
      reply: note("reply"),
      followUp: note("followUp"),
    };
    return { interaction, steps, run: async () => zaruCommand.execute(interaction, { client: w.client } as never) };
  }

  it("hands everything to the AI, which defers and answers by itself", async () => {
    const z = use(w.members.admin, "lock this channel");
    await z.run();
    expect(ai.start).toHaveBeenCalledWith({ client: w.client, source: { kind: "interaction", interaction: z.interaction, attachment: file }, text: "lock this channel", entry: "slash_zaru", private: false });
    expect(z.steps).toEqual([]);
    expect(ai.instruction).not.toHaveBeenCalled();
  });

  it("does what it did before when the AI has no part in it", async () => {
    ai.start.mockResolvedValue("legacy");
    const z = use(w.members.admin, "lock this channel");
    await z.run();
    expect(z.steps[0]![0]).toBe("defer");
    expect(ai.instruction).toHaveBeenCalledTimes(1);
  });

  it("copes with a reply the AI had already deferred", async () => {
    ai.start.mockImplementation(async ({ source }) => {
      await source.interaction.deferReply({});
      return "legacy";
    });
    const staff = use(w.members.admin, "lock this channel");
    await staff.run();
    expect(staff.steps.filter(([step]) => step === "defer")).toHaveLength(1);
    expect(ai.instruction).toHaveBeenCalledTimes(1);

    const member = use(w.members.member, "ban @someone");
    await member.run();
    expect(member.steps.map(([step]) => step)).toEqual(["defer", "edit"]);
    expect(member.steps[1]![1]).toBe(NO_MOD_POWER);
  });

  it("doesn't ask the AI while it isn't ready", async () => {
    ai.ready.mockReturnValue(false);
    await use(w.members.admin, "lock this channel").run();
    expect(ai.start).not.toHaveBeenCalled();
    expect(ai.instruction).toHaveBeenCalledTimes(1);
  });
});
