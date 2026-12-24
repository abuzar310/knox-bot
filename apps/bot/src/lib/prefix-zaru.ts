// Members talk to ZARU with the prefix alone (? what can I play). ?zaru is optional.
import type { Message } from "discord.js";
import { hasMinRank } from "@knox/shared";
import type { KnoxClient } from "../client.js";
import { agentReady, hasRunningTurn, isQuestion, isStop, QUESTION_WORDS, startAgentTurn, whoAsks } from "./agent/entry.js";
import type { TurnEntry } from "./agent/types.js";
import { aliasRewrite } from "./command-aliases.js";
import { DEFAULT_PREFIX, leafOptions, parsePrefixArgs, tokenize, zaruInvocation } from "./prefix.js";
import { replayedByCatchUp } from "./prefix-message.js";
import { conversationalReply, chatOnCooldown } from "./assistant/chat.js";
import { parseMusicAsk } from "./music-words.js";
import { runMusicAsk } from "./music-request.js";
import { NO_MOD_POWER, isModerationAsk } from "./assistant/discord-perm.js";
import { handleInstruction, mayCommand } from "./assistant/run.js";
import { canRunCommand, describeAsker, resolveKnoxRank } from "../permissions/resolve.js";
import { knoxEmbed } from "../interactions/embed.js";
import { logger } from "../logger.js";

/** shown on a bare prefix — quick map of coins + games (UnbelievaBoat-style typing) */
export function prefixGamesHint(prefix: string, embedColor?: string) {
  const p = prefix || "?";
  return {
    embeds: [
      knoxEmbed(embedColor)
        .setTitle("Talk to ZARU")
        .setDescription(
          [
            `**Chat:** \`${p}play song\` or \`zaru play song\`. The ? is optional when you start with zaru.`,
            "",
            "**Coins (earn):**",
            `\`${p}daily\` · \`${p}work\` · \`${p}slut\` · \`${p}crime\` · \`${p}rob @user\` · \`${p}money\` · \`${p}deposit all\``,
            "",
            "**Casino (bet coins):**",
            `\`${p}slots\` · \`${p}bj\` · \`${p}roulette\` · \`${p}cf\` · \`${p}hl\` · \`${p}rr\``,
            "",
            "**More:**",
            `\`${p}chicken buy/fight\` · \`${p}animal buy/race\` · \`${p}lottery\` · \`${p}shop\` · \`/rank\``,
            "",
            "**Music:**",
            `\`${p}musicroom\` makes the 24/7 Music channel. Then \`${p}play song name\` in #music. The panel appears there.`,
            "",
            "**Party (free):**",
            `\`${p}fun rps\` · truth-or-dare · \`${p}help\` for everything`,
          ].join("\n"),
        ),
    ],
    allowedMentions: { parse: [] },
  };
}

// ───────────────────────────────────────────────────────────── command words that start a sentence

/** `message` begins with the word zaru or with @ZARU: what follows, and which of the two it was */
function calledByName(content: string, botId: string | undefined): { rest: string; entry: TurnEntry } | null {
  const mention = botId ? new RegExp(`^\\s*<@!?${botId}>[,:]?\\s*`).exec(content) : null;
  if (mention) return { rest: content.slice(mention[0].length).trim(), entry: "mention" };
  const named = zaruInvocation(content);
  return named && { rest: named.rest, entry: "zaru_word" };
}

const hasPicture = (message: Message): boolean => message.attachments.some((file) => !!file.contentType?.startsWith("image/"));
/** "add this as an emoji" with a picture is not a song */
const aboutPictures = (message: Message, text: string): boolean => /\b(?:emojis?|emotes?|stickers?)\b|<a?:\w+:\d+>/i.test(text) || hasPicture(message);

/** a mention, an id, a number, a duration, on or off, or words in quotes: typed as a command's argument, not as a sentence */
const ARGUMENT = /^(?:<(?:@[!&]?|#)\d+>|-?\d+(?:\.\d+)?|(?:\d+(?:\.\d+)?(?:s|secs?|m|mins?|h|hrs?|d|days?|w|weeks?|mo|months?))+|true|false|yes|no|on|off|"[^"]*")$/i;
/** said around a command without changing it: "daily do", "stop the song pls" */
const FILLER = new Set("the this my a song songs music track gana gaana pls plz please now abhi do de kar karo kardo krdo kr bhai bro yaar".split(" "));
/** a question mark and the Hinglish question words can stand anywhere in a sentence; the English ones only count where one starts */
const ASKS_ANYWHERE = /\?(?=\s|$)|(?:^|\s)(?:kya|kyu|kyun|kyon|kaise|kab|kaun|kon|kaunsa|konsa|kahan|kidhar|kitna|kitne|kitni|matlab)(?=\s|[?!.,]|$)/i;

type Options = Parameters<typeof parsePrefixArgs>[0];
const STRING = 3;

/**
 * "zaru lock this channel, they are fighting" starts with a command's name and still is a sentence. The prefix router
 * would run /lock with the rest as its reason; with the AI on, this decides who takes it. Staff reach the AI unless
 * everything after the word is that command's plain arguments; a member's complete call stays a command, while their
 * question, or a call without what it needs, is answered. The server's prefix and "?" always mean a command.
 */
export async function sentenceForAi(message: Message, client: KnoxClient): Promise<{ text: string; entry: TurnEntry } | null> {
  if (!agentReady() || !message.guild || !message.member || message.author.bot || message.webhookId) return null;
  const called = calledByName(message.content, client.user?.id);
  if (!called) return null;
  const { settings, permissionRows, overrides } = await client.guildConfig.get(message.guild.id);
  if (!settings.moduleFlags.admin || message.content.trimStart().startsWith(settings.features.commandPrefix || DEFAULT_PREFIX)) return null;
  const who = whoAsks(client, message.member, message.channelId, called.entry);
  if (!who?.enabled || who.blocked) return null;

  const { rest } = called;
  const claim = { text: rest, entry: called.entry };
  if (!rest) return hasPicture(message) ? { ...claim, text: "what is this?" } : null;
  if (isStop(rest) && hasRunningTurn(message.guild.id, message.author.id)) return claim;

  const [first = "", ...typed] = tokenize(rest);
  let name = first.toLowerCase();
  let args = typed;
  if (name === "zaru") return null;
  const alias = !client.commands.has(name);
  if (alias) {
    const rewritten = aliasRewrite(name, args);
    // not a command either way: the music short forms go to the player, everything else already reaches the AI
    if (!rewritten) return parseMusicAsk(rest) && aboutPictures(message, rest) ? claim : null;
    name = rewritten.name;
    args = rewritten.argTokens;
  }
  const command = client.commands.get(name);
  if (!command) return null;
  if (!args.length) return null;
  if (name === "ask") return /(?:^|\s)private\s*[:=]/i.test(rest) ? null : claim;
  if (name === "music") {
    if (aboutPictures(message, rest)) return claim;
    if (parseMusicAsk(rest)) return null;
  }

  const { options, default_member_permissions: needed } = command.data.toJSON() as { options?: Options; default_member_permissions?: string | null };
  const parsed = parsePrefixArgs(options, args);
  const leaf = leafOptions(options, parsed);
  // an alias ("slots") already stands for the subcommand; otherwise its words come first
  const given = alias ? typed : typed.slice((parsed.group ? 1 : 0) + (parsed.subcommand ? 1 : 0));
  const plain = (arg: string): boolean => {
    const value = /^([a-z][\w-]*)[:=]([\s\S]+)$/i.exec(arg);
    if (value && leaf.some((o) => o.name.toLowerCase() === value[1]!.toLowerCase())) return true;
    return ARGUMENT.test(arg) || leaf.some((o) => o.choices?.some((c) => [String(c.value), c.name].some((word) => word.toLowerCase() === arg.toLowerCase())));
  };
  const words = given.filter((arg) => !plain(arg));
  const freeText = leaf.filter((o) => o.type === STRING && !o.choices?.length);

  if (who.mode === "agent") {
    const gate = canRunCommand({ member: message.member, command, settings, permissionRows, overrides });
    if (!gate.ok && gate.reason.startsWith("Needs ZARU rank")) return claim;
    // "poll bgmi or valo, 3 hours" fills the options of /poll word by word; the AI reads it as it is meant
    const forStaff = !!needed || hasMinRank(command.requiredRank ?? "member", "mod") || name === "poll";
    if (forStaff && words.length > 0) return claim;
  }
  if (parsed.missing) return claim;
  // "fun 8ball will I win?": the subcommand was picked on purpose and wants exactly these words
  if ((parsed.subcommand && freeText.some((o) => o.required)) || given.some((arg) => arg.startsWith('"'))) return null;
  if (isQuestion(rest) || ASKS_ANYWHERE.test(given.join(" ")) || QUESTION_WORDS.has(given[0]?.toLowerCase() ?? "")) return claim;
  // two or more words the command has no use for: "rank of rahul", "stay with us tonight"
  return !freeText.length && words.filter((word) => !FILLER.has(word.toLowerCase().replace(/[^\p{L}]/gu, ""))).length > 1 ? claim : null;
}

/** index.ts puts this in front of the prefix router: a sentence goes to the AI, everything else runs as before */
export async function routeZaruSentence(message: Message, client: KnoxClient, run: () => Promise<void> | void): Promise<void> {
  if (agentReady()) {
    // Discord wrote it, in the name of whoever made the thread, pinned the message or joined: it asks for nothing
    if (message.system) return;
    let sentence: Awaited<ReturnType<typeof sentenceForAi>> = null;
    try {
      // what the reconnect catch-up has taken is the router's to drop
      sentence = replayedByCatchUp(message.id) ? null : await sentenceForAi(message, client);
    } catch (err) {
      logger.warn({ err, guildId: message.guildId }, "could not tell a sentence from a command: it runs as a command");
    }
    if (sentence && (await startAgentTurn({ client, source: { kind: "message", message }, ...sentence, private: false })) === "handled") return;
  }
  await run();
}

/** how this message reached ZARU; a prefix, a mention and the word zaru all end here */
function entryOf(message: Message, botId: string | undefined): TurnEntry {
  if (replayedByCatchUp(message.id)) return "catch_up";
  return calledByName(message.content, botId)?.entry ?? "prefix";
}

export async function handlePrefixZaruChat(message: Message, client: KnoxClient, text: string) {
  if (!message.guild || !message.member) return;
  const channel = message.channel;
  if (!channel.isTextBased() || channel.isDMBased()) return;
  const trimmed = text.trim();
  const music = parseMusicAsk(trimmed);
  if (music && !(agentReady() && aboutPictures(message, trimmed))) {
    const handled = await runMusicAsk(message, client, music);
    if (handled) return;
  }
  if (trimmed.length < 2) {
    const cached = await client.guildConfig.get(message.guild.id);
    await message.reply(prefixGamesHint(cached.settings.features.commandPrefix || "?", cached.settings.embedColor));
    return;
  }

  if (agentReady()) {
    const entry = entryOf(message, client.user?.id);
    if ((await startAgentTurn({ client, source: { kind: "message", message }, text: trimmed, entry, private: false })) === "handled") return;
  }

  const staff = await mayCommand(client, message.member);
  if (!staff && isModerationAsk(trimmed)) {
    await message.reply({ content: NO_MOD_POWER, allowedMentions: { repliedUser: false } });
    return;
  }
  if (!staff && chatOnCooldown(channel.id, message.author.id)) return;

  try {
    if (staff) {
      const attachments = [...message.attachments.values()].map((a) => a.url);
      const result = await handleInstruction(client, message.member, channel, trimmed, attachments, message.id);
      await message.reply({ ...result, allowedMentions: { parse: [], repliedUser: false } });
      return;
    }
    const cached = await client.guildConfig.get(message.guild.id);
    // the Admin module switch turns the assistant off on every path, member chat included
    if (!cached.settings.moduleFlags.admin) return;
    const asker = describeAsker(message.member, resolveKnoxRank(message.member, cached.permissionRows));
    const reply = await conversationalReply({
      client,
      guild: message.guild,
      channel,
      speaker: message.member.displayName,
      speakerId: message.author.id,
      text: trimmed,
      prefix: cached.settings.features.commandPrefix || "?",
      excludeId: message.id,
      rank: asker.rank,
      roles: asker.roles,
      powers: asker.powers,
    });
    if (reply) await message.reply({ content: reply.slice(0, 1900), allowedMentions: { parse: [], repliedUser: false } });
  } catch (err) {
    logger.warn({ err, guildId: message.guild.id }, "prefix zaru chat failed");
    await message.reply({ content: "That went wrong on my side. Try again.", allowedMentions: { repliedUser: false } }).catch(() => undefined);
  }
}
