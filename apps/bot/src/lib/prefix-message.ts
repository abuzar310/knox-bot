import {
  type ChatInputCommandInteraction,
  type Message,
  type MessageCreateOptions,
  type MessagePayload,
} from "discord.js";
import type { KnoxClient } from "../client.js";
import { executeChatCommand } from "../interactions/command-dispatch.js";
import { logger } from "../logger.js";
import { agentReady } from "./agent/entry.js";
import { aliasRewrite } from "./command-aliases.js";
import { parseMusicAsk } from "./music-words.js";
import { runMusicAsk } from "./music-request.js";
import { mayCommand } from "./assistant/run.js";
import { handlePrefixZaruChat, prefixGamesHint, sentenceForAi } from "./prefix-zaru.js";
import { extractInstruction } from "../modules/admin/events/assistant.js";
import {
  DEFAULT_PREFIX,
  leafOptions,
  matchPrefix,
  parsePrefixArgs,
  prefixUsage,
  snowflakeTime,
  tokenize,
  userOptionIds,
  zaruInvocation,
} from "./prefix.js";

/** what the placeholder says while a prefix command runs; it is edited with the real answer */
function placeholderFor(commandName: string) {
  if (["play", "playnext", "search", "lyrics", "playlist", "radio"].includes(commandName)) return "Looking up the song…";
  if (commandName === "zaru") return "Thinking…";
  return "Working on it…";
}

function stripEphemeral(input: string | MessagePayload | Record<string, unknown>) {
  if (typeof input === "string") return { content: input };
  const { ephemeral: _e, flags: _f, fetchReply: _fr, ...rest } = input as Record<
    string,
    unknown
  >;
  return rest;
}

/** what the prefix path throws when a command needs a subcommand the member didn't type; the dispatcher shows the message */
class PrefixUsageError extends Error {
  override name = "PrefixUsageError";
}

function prefixInteraction(
  message: Message,
  commandName: string,
  parsed: ReturnType<typeof parsePrefixArgs>,
  usage = "",
): ChatInputCommandInteraction {
  let replied = false;
  let deferred = false;
  let sent: Message | null = null;

  const send = async (opts: string | MessagePayload | Record<string, unknown>) => {
    const body = stripEphemeral(opts) as MessageCreateOptions;
    if (sent) {
      if (body.embeds && !body.content) body.content = "";
      sent = await sent.edit(body as never);
    } else {
      sent = await message.reply(body);
    }
    replied = true;
    return sent;
  };

  const bool = (name: string) => parsed.values.get(name) === "true";
  const raw = (name: string) => parsed.values.get(name);

  const interaction = {
    commandName,
    /** lets the dispatcher apply the command's default Discord permissions, which slash commands get for free */
    isPrefix: true,
    createdTimestamp: message.createdTimestamp,
    client: message.client,
    guild: message.guild,
    guildId: message.guildId,
    channel: message.channel,
    channelId: message.channelId,
    user: message.author,
    member: message.member,
    memberPermissions: message.member?.permissions ?? null,
    get replied() {
      return replied;
    },
    get deferred() {
      return deferred;
    },
    isChatInputCommand: () => true,
    isRepliable: () => true,
    isButton: () => false,
    isStringSelectMenu: () => false,
    async reply(opts: string | MessagePayload | Record<string, unknown>) {
      return send(opts);
    },
    async deferReply() {
      deferred = true;
      if (message.channel.isTextBased() && "sendTyping" in message.channel) {
        await message.channel.sendTyping().catch(() => undefined);
      }
      sent = await message.reply({ content: placeholderFor(commandName) });
    },
    async editReply(opts: string | MessagePayload | Record<string, unknown>) {
      return send(opts);
    },
    async fetchReply() {
      if (!sent) throw new Error("No reply to fetch");
      return sent;
    },
    async followUp(opts: string | MessagePayload | Record<string, unknown>) {
      if (!message.channel.isTextBased() || !("send" in message.channel)) {
        return send(opts);
      }
      return message.channel.send(stripEphemeral(opts) as MessageCreateOptions);
    },
    options: {
      // like discord.js: a command that can do without one asks with getSubcommand(false) (bare "?mix" shows the mix)
      getSubcommand(required = true) {
        if (parsed.subcommand) return parsed.subcommand;
        if (required) throw new PrefixUsageError(usage);
        return null;
      },
      getSubcommandGroup(required?: boolean) {
        if (parsed.group) return parsed.group;
        if (required) throw new PrefixUsageError(usage);
        return null;
      },
      getString(name: string, required?: boolean) {
        const v = raw(name);
        if (v == null && required) throw new Error(`Missing ${name}`);
        return v ?? null;
      },
      getInteger(name: string, required?: boolean) {
        const v = raw(name);
        if (v == null) {
          if (required) throw new Error(`Missing ${name}`);
          return null;
        }
        return Number.parseInt(v, 10);
      },
      getNumber(name: string, required?: boolean) {
        const v = raw(name);
        if (v == null) {
          if (required) throw new Error(`Missing ${name}`);
          return null;
        }
        return Number(v);
      },
      getBoolean(name: string, required?: boolean) {
        if (!parsed.values.has(name)) {
          if (required) throw new Error(`Missing ${name}`);
          return null;
        }
        return bool(name);
      },
      getUser(name: string, required?: boolean) {
        const id = raw(name);
        if (!id) {
          if (required) throw new Error(`Missing ${name}`);
          return null;
        }
        return (
          message.mentions.users.get(id) ??
          message.client.users.cache.get(id) ??
          null
        );
      },
      // null when that user isn't in the server, as for a slash command (never the author instead)
      getMember(name: string) {
        const id = raw(name);
        if (!id || !message.guild) return null;
        return message.guild.members.cache.get(id) ?? null;
      },
      getChannel(name: string, required?: boolean) {
        const id = raw(name);
        if (!id) {
          if (required) throw new Error(`Missing ${name}`);
          return null;
        }
        return (
          message.mentions.channels.get(id) ??
          message.guild?.channels.cache.get(id) ??
          null
        );
      },
      getAttachment(name: string, required?: boolean) {
        const file = message.attachments.first() ?? null;
        if (!file && required) throw new Error(`Missing ${name}`);
        return file;
      },
      getRole(name: string, required?: boolean) {
        const id = raw(name);
        if (!id) {
          if (required) throw new Error(`Missing ${name}`);
          return null;
        }
        return (
          message.mentions.roles.get(id) ??
          message.guild?.roles.cache.get(id) ??
          null
        );
      },
    },
  };

  return interaction as unknown as ChatInputCommandInteraction;
}

export async function handlePrefixMessage(message: Message, client: KnoxClient, replay = false) {
  if (message.author.bot || !message.guild) return;
  // the gateway delivered it after a catch-up had already answered it
  if (!replay && replayedByCatchUp(message.id)) return;

  const cached = await client.guildConfig.get(message.guild.id);
  const prefix = cached.settings.features.commandPrefix || DEFAULT_PREFIX;
  const botId = client.user?.id;
  const matched =
    matchPrefix(message.content, prefix, botId ? [botId] : []) ??
    zaruCommandCall(message.content, client);
  if (!matched) return;

  if (!matched.rest) {
    await message.reply(prefixGamesHint(prefix, cached.settings.embedColor));
    return;
  }

  const tokens = tokenize(matched.rest);
  let name = (tokens[0] ?? "").toLowerCase();
  let argTokens = tokens.slice(1);
  if (name === "zaru") {
    const chat = argTokens.join(" ").trim();
    await handlePrefixZaruChat(message, client, chat);
    return;
  }
  // UnbelievaBoat-style bare words (!work, !bal, !bj, !rob) rewrite to the real command + subcommand,
  // but only when the word isn't itself a registered command (so !shop buy and the rest stay native)
  if (!client.commands.has(name)) {
    const rewritten = aliasRewrite(name, argTokens);
    if (rewritten) {
      name = rewritten.name;
      argTokens = rewritten.argTokens;
    }
  }
  const command = client.commands.get(name);
  if (!command) {
    const music = parseMusicAsk(matched.rest);
    if (music && (await runMusicAsk(message, client, music))) return;
    await handlePrefixZaruChat(message, client, matched.rest);
    return;
  }

  const json = command.data.toJSON() as {
    name: string;
    options?: Parameters<typeof parsePrefixArgs>[0];
  };
  const parsed = parsePrefixArgs(json.options, argTokens);
  if (parsed.missing) {
    const tail = argTokens.join(" ").trim();
    const numericFirst = /^\d+$/.test(argTokens[0] ?? "");
    const naturalPurge =
      command.data.name === "purge" && parsed.missing === "amount" && !numericFirst && tail.length > 2;
    type Opt = { name: string; type: number; required?: boolean; options?: Opt[]; choices?: { name: string; value: string | number }[] };
    let opts = (json.options as Opt[] | undefined) ?? [];
    const path = [json.name];
    if (parsed.group) {
      opts = opts.find((o) => o.name === parsed.group)?.options ?? [];
      path.push(parsed.group);
    }
    if (parsed.subcommand) {
      opts = opts.find((o) => o.name === parsed.subcommand)?.options ?? [];
      path.push(parsed.subcommand);
    }
    const leafOpts = opts.filter((o) => o.type !== 1 && o.type !== 2); // not SUB/GROUP
    const missingOpt = leafOpts.find((o) => o.name === parsed.missing);
    // "?warn rahul spamming" or "@ZARU kick the guy who spammed" is a sentence, not a user mention: staff say it to
    // ZARU, which can find the member by name, instead of seeing a usage line
    const naturalTarget = missingOpt?.type === USER_OPTION && tail.length > 0;
    const mentionLed = !!client.user && new RegExp(`^<@!?${client.user.id}>`).test(message.content.trimStart());
    if ((naturalPurge || naturalTarget || (mentionLed && tail.length > 0)) && message.member && (await mayCommand(client, message.member))) {
      await handlePrefixZaruChat(message, client, matched.rest);
      return;
    }
    // show the usage for the exact subcommand they used and point at the missing argument
    if (leafOpts.length) {
      const args = leafOpts.map((o) => (o.required ? `<${o.name}>` : `[${o.name}]`)).join(" ");
      // a fixed-choice option says what it accepts, since a word outside the list also lands here
      const choices = missingOpt?.choices?.length ? ` Pick one of: ${missingOpt.choices.map((c) => `\`${c.value}\``).join(", ")}.` : "";
      await message.reply(`\`${prefix}${path.join(" ")} ${args}\` — you're missing **${parsed.missing}**.${choices}`);
    } else if (opts.some((o) => o.type === 1 || o.type === 2)) {
      await message.reply(`Usage: \`${prefix}${path.join(" ")} <${parsed.missing}>\``);
    } else {
      await message.reply(`Usage: ${prefixUsage(prefix, json.name, json.options)}`);
    }
    return;
  }
  // the limits the slash command has (e.g. purge 1–100, bets within the table limits) hold for the prefix too
  if (parsed.invalid) {
    await message.reply(parsed.invalid);
    return;
  }
  // Discord resolves a slash command's users; "?ban <id>" of someone ZARU hasn't seen yet has to fetch them
  for (const { name, id, mentionable } of userOptionIds(json.options, parsed)) {
    if (mentionable && message.guild.roles.cache.has(id)) continue;
    const user = message.mentions.users.get(id) ?? client.users.cache.get(id) ?? (await client.users.fetch(id).catch(() => null));
    if (!user) {
      if (mentionable) continue;
      await message.reply(`I can't find a user with the id \`${id}\` for **${name}**.`);
      return;
    }
    if (!message.guild.members.cache.has(id)) await message.guild.members.fetch(id).catch(() => undefined);
  }

  // said if the command needs a subcommand the member left out (bare "?eco")
  const path = [json.name, parsed.group, parsed.subcommand].filter(Boolean).join(" ");
  let level = json.options ?? [];
  if (parsed.group) level = level.find((o) => o.type === 2 && o.name === parsed.group)?.options ?? [];
  const subs = parsed.subcommand ? [] : level.filter((o) => o.type === 1 || o.type === 2).map((o) => o.name);
  const usage = subs.length ? `Usage: \`${prefix}${path} <${subs.join("|")}>\`` : `Usage: ${prefixUsage(prefix, path, leafOptions(json.options, parsed))}`;
  const interaction = prefixInteraction(message, command.data.name, parsed, usage);
  logger.info({ command: command.data.name, prefix }, "prefix command");
  await executeChatCommand(client, interaction, command);
}

/**
 * true when the prefix router answers this message: the server's prefix, the ever-present "?", "@ZARU …", a bare
 * "zaru" or "zaru play …". Other chat handlers (the AI chat channel) stay out of it, or it is answered twice.
 */
/** Discord's option type for a user */
const USER_OPTION = 6;

export function prefixRouterTakes(content: string, prefix: string, client: KnoxClient): boolean {
  const botId = client.user?.id;
  return Boolean(matchPrefix(content, prefix || DEFAULT_PREFIX, botId ? [botId] : []) ?? zaruCommandCall(content, client));
}

/** "zaru play …" runs the command. "zaru create a channel" stays a sentence for the assistant. */
function zaruCommandCall(content: string, client: KnoxClient): { rest: string } | null {
  const named = zaruInvocation(content);
  if (!named) return null;
  if (!named.rest) return named;
  const tokens = tokenize(named.rest);
  const name = (tokens[0] ?? "").toLowerCase();
  if (client.commands.has(name) || aliasRewrite(name, tokens.slice(1)) || parseMusicAsk(named.rest)) return named;
  return null;
}

const CATCHUP_MS = 15 * 60_000;
let catchingUp: Promise<void> | null = null;

/**
 * who took each recent message: "live" = the gateway delivered it, "replay" = a catch-up ran it. Kept as long as the
 * catch-up looks back. A delivered message belongs to the live handlers, whether they are still planning it, answered
 * it, or ignored it on purpose ("zaru hi", a cooldown), so a catch-up after a reconnect never runs it a second time;
 * and a message a catch-up already ran is skipped if the gateway delivers it late.
 */
const taken = new Map<string, { by: "live" | "replay"; at: number }>();
let takenSinceSweep = 0;

function take(id: string, by: "live" | "replay", now = Date.now()) {
  if (!taken.has(id)) taken.set(id, { by, at: now });
  if (++takenSinceSweep < 500) return;
  takenSinceSweep = 0;
  for (const [key, entry] of taken) if (now - entry.at > CATCHUP_MS + 60_000) taken.delete(key);
}

/** call for every message the gateway delivers (index.ts) */
export function noteLiveMessage(id: string, now = Date.now()) {
  take(id, "live", now);
}

/** true when a catch-up already ran this message, so a live handler that sees it late must not run it again */
export function replayedByCatchUp(id: string): boolean {
  return taken.get(id)?.by === "replay";
}

/** commands sent while Discord dropped the gateway never arrive, so look for unanswered ones */
export function catchUpRecentPrefix(client: KnoxClient) {
  if (catchingUp) return catchingUp;
  catchingUp = runCatchUp(client).finally(() => {
    catchingUp = null;
  });
  return catchingUp;
}

async function runCatchUp(client: KnoxClient) {
  if (!client.user) return;
  const botId = client.user.id;
  const cutoff = Date.now() - CATCHUP_MS;
  for (const guild of client.guilds.cache.values()) {
    const cached = client.guildConfig.peek(guild.id) ?? (await client.guildConfig.get(guild.id));
    const channels = guild.channels.cache.filter((channel) => {
      if (!channel.isTextBased() || channel.isDMBased() || channel.isThread()) return false;
      const lastId = "lastMessageId" in channel ? channel.lastMessageId : null;
      return Boolean(lastId && snowflakeTime(lastId) >= cutoff);
    });
    for (const channel of channels.values()) {
      if (!channel.isTextBased() || channel.isDMBased()) continue;
      const recent = await channel.messages.fetch({ limit: 20 }).catch(() => null);
      if (!recent) continue;
      const ordered = [...recent.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
      for (const message of ordered) {
        if (message.author.bot || message.webhookId || message.createdTimestamp < cutoff) continue;
        // Discord wrote it (a new thread's title, say) and nobody asks for anything: as routeZaruSentence does live
        if (message.system && agentReady()) continue;
        // only what the gateway never delivered: anything else is a live handler's (possibly still being planned)
        if (taken.has(message.id)) continue;
        const prefix = cached.settings.features.commandPrefix || DEFAULT_PREFIX;
        const text = message.content.trim();
        const named = zaruInvocation(text);
        if (!text.startsWith(prefix) && !text.startsWith("?") && !named) continue;
        const answered = ordered.some((other) => {
          if (other.author.id !== botId || other.reference?.messageId !== message.id) return false;
          return other.content !== "This command only works in a server.";
        });
        if (answered) continue;
        // the same route, with the same filters, the message would have taken live. "zaru, <sentence>" is the
        // assistant's (modules/admin/events/assistant.ts), which stays quiet when the Admin module is off or the
        // sentence is under 3 letters ("zaru hi")
        const asCommand = Boolean(matchPrefix(text, prefix, [botId]) || zaruCommandCall(text, client));
        const instruction = asCommand ? null : extractInstruction(text, botId);
        if (!asCommand && (!cached.settings.moduleFlags.admin || !instruction || instruction.length < 3)) continue;
        // taken now, so neither a later catch-up nor a late live delivery runs it again while this one works on it
        take(message.id, "replay");
        if (message.guild && !message.member) await message.guild.members.fetch(message.author.id).catch(() => undefined);
        // "zaru lock this channel, they are fighting" is a sentence, live and late; null while the AI is off
        const sentence = asCommand ? await sentenceForAi(message, client).catch(() => null) : null;
        if (sentence) {
          logger.info({ channelId: channel.id }, "answering zaru missed while the gateway was down");
          await handlePrefixZaruChat(message, client, sentence.text);
        } else if (asCommand) {
          logger.info({ channelId: channel.id }, "answering a command missed while the gateway was down");
          await handlePrefixMessage(message, client, true);
        } else {
          logger.info({ channelId: channel.id }, "answering zaru missed while the gateway was down");
          await handlePrefixZaruChat(message, client, instruction!);
        }
      }
    }
  }
}
