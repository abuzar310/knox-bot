import { SlashCommandBuilder, SlashCommandSubcommandGroupBuilder, type ChatInputCommandInteraction } from "discord.js";
import type { CommandContext, KnoxCommand } from "../../../types.js";
import { applyLeafOptions, mergeIntoSubcommands } from "../../../lib/slash-merge.js";
import { canRunCommand } from "../../../permissions/resolve.js";
import {
  playCommand,
  addCommand,
  playNextCommand,
  playSkipCommand,
  skipCommand,
  stopCommand,
  queueCommand,
  pauseCommand,
  nowPlayingCommand,
} from "./play.js";
import { searchCommand } from "./search.js";
import { stayCommand } from "./stay.js";
import { roomCommand } from "./room.js";
import { filterCommand, playlistCommand } from "./collection.js";
import {
  removeCommand,
  skipToCommand,
  clearCommand,
  volumeCommand,
  loopCommand,
  shuffleCommand,
  seekCommand,
  lyricsCommand,
  leaveCommand,
  moveCommand,
  removeDupesCommand,
  autoplayCommand,
  joinCommand,
  reconnectCommand,
  mixCommand,
} from "./extras.js";

const PLAYBACK = [
  playCommand,
  addCommand,
  playNextCommand,
  playSkipCommand,
  searchCommand,
  skipCommand,
  stopCommand,
  pauseCommand,
  nowPlayingCommand,
  lyricsCommand,
  leaveCommand,
  joinCommand,
  reconnectCommand,
  autoplayCommand,
  filterCommand,
];

const QUEUE_GROUP = [
  queueCommand,
  removeCommand,
  skipToCommand,
  clearCommand,
  volumeCommand,
  loopCommand,
  shuffleCommand,
  seekCommand,
  moveCommand,
  removeDupesCommand,
];

const GROUPED = [mixCommand, playlistCommand, stayCommand, roomCommand];

const dispatch = new Map<string, KnoxCommand>();
for (const c of [...PLAYBACK, ...QUEUE_GROUP, ...GROUPED]) dispatch.set(c.data.name, c);

// Folded into /music, an inner command loses what Discord and the dispatcher checked for it on its own (/music room
// and /music stay are admin-rank and Manage Server). Those are checked here before it runs.
const innerPermissions = new Map<string, string>();
for (const c of dispatch.values()) {
  const needed = c.data.toJSON().default_member_permissions;
  if (needed) innerPermissions.set(c.data.name, needed);
}

async function innerRefusal(interaction: ChatInputCommandInteraction, ctx: CommandContext, cmd: KnoxCommand) {
  const needed = innerPermissions.get(cmd.data.name);
  if (!cmd.requiredRank && !needed) return null;
  const guild = interaction.guild;
  if (!guild) return "This command only works in a server.";
  const member = guild.members.cache.get(interaction.user.id) ?? (await guild.members.fetch(interaction.user.id).catch(() => null));
  if (!member) return "Could not check your permissions. Try again.";
  if (needed && !member.permissions.has(BigInt(needed))) return "You don't have the Discord permission this command needs.";
  const cached = await ctx.client.guildConfig.get(guild.id);
  const gate = canRunCommand({
    member,
    command: cmd,
    settings: cached.settings,
    permissionRows: cached.permissionRows,
    overrides: cached.overrides,
  });
  return gate.ok ? null : gate.reason;
}

function appendAsSubcommand(group: SlashCommandSubcommandGroupBuilder, cmd: KnoxCommand) {
  const j = cmd.data.toJSON();
  group.addSubcommand((s) => {
    s.setName(j.name).setDescription(j.description);
    applyLeafOptions(s, j.options);
    return s;
  });
}

const data = (() => {
  const root = new SlashCommandBuilder().setName("music").setDescription("Play YouTube/Spotify in voice — queue, filters, playlists, 24/7 stay");
  mergeIntoSubcommands(root, PLAYBACK);
  root.addSubcommandGroup((grp) => {
    grp.setName("queue").setDescription("Queue and playback controls");
    for (const cmd of QUEUE_GROUP) appendAsSubcommand(grp, cmd);
    return grp;
  });
  mergeIntoSubcommands(root, GROUPED);
  return root;
})();

export const musicUnifiedCommand: KnoxCommand = {
  moduleId: "music",
  guildOnly: true,
  data,
  async execute(interaction, ctx) {
    const group = interaction.options.getSubcommandGroup(false);
    // a folded group typed bare by prefix (?mix, ?playlist, ?stay) has no subcommand: the group's own command decides
    const sub = interaction.options.getSubcommand(!group || group === "queue") ?? "";
    const cmd = group === "queue" ? dispatch.get(sub) : group ? dispatch.get(group) : dispatch.get(sub);
    if (!cmd) {
      await interaction.reply({ content: "Unknown music subcommand.", ephemeral: true });
      return;
    }
    const refusal = await innerRefusal(interaction, ctx, cmd);
    if (refusal) {
      await interaction.reply({ content: refusal, ephemeral: true });
      return;
    }
    await cmd.execute(interaction, ctx);
  },
};
