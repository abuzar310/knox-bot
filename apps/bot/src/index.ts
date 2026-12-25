import { createHash } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, setGlobalDispatcher } from "undici";
import { ActivityType, Events, type Guild, type Message } from "discord.js";
import { eq, notInArray } from "drizzle-orm";
import { applyMigrations, createDb, guilds } from "@knox/db";
import { acquireInstanceLock, type InstanceLock } from "./lib/instance-lock.js";
import { KnoxClient, trackMembersSince } from "./client.js";
import { loadEnv } from "./env.js";
import { logger } from "./logger.js";
import { loadModules } from "./load/modules.js";
import { registerInteractionRouter } from "./interactions/router.js";
import { GuildConfigCache } from "./config/guild-cache.js";
import { startGuildConfigListener } from "./config/listen.js";
import { startHealthServer } from "./health.js";
import { startKeepAlive } from "./keepalive.js";
import { startJobs } from "./jobs.js";
import { publishApplicationProfile, applyBotDisplayName } from "./lib/about.js";
import { cutGatewaySocket, dropGatewaySession, replaceGatewayShard } from "./lib/gateway-recover.js";
import { createGatewayWatch } from "./lib/gateway-watch.js";
import { migrateAtStart } from "./lib/migrate-start.js";
import { catchUpRecentPrefix, noteLiveMessage } from "./lib/prefix-message.js";
import { routeZaruSentence } from "./lib/prefix-zaru.js";
import { stopRunningTurns } from "./lib/agent/entry.js";
import { agentEnabledFor, agentFlag } from "./lib/agent/flags.js";

dns.setDefaultResultOrder("ipv4first");
if (process.env.RENDER) {
  setGlobalDispatcher(
    new Agent({
      connect: {
        lookup(
          hostname: string,
          _options: unknown,
          callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
        ) {
          // Node 22 asks for every address (all: true, for autoSelectFamily); answering with one broke every fetch
          dns.lookup(hostname, { family: 4, all: !!(_options as { all?: boolean } | null)?.all }, callback as never);
        },
      } as never,
    }),
  );
}

async function upsertGuild(
  client: KnoxClient,
  guild: { id: string; name: string; icon: string | null; ownerId: string },
) {
  await client.db
    .insert(guilds)
    .values({
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      ownerId: guild.ownerId,
    })
    .onConflictDoUpdate({
      target: guilds.id,
      set: {
        name: guild.name,
        icon: guild.icon,
        ownerId: guild.ownerId,
      },
    });
}

const env = loadEnv();
const client = new KnoxClient();
/** keeps the dashboard's row of one server fresh; one Discord hasn't sent (an outage) has no name or owner yet, and one failure must not stop the rest */
const refreshGuild = async (guild: Guild) => {
  if (!guild.name) return;
  await upsertGuild(client, { id: guild.id, name: guild.name, icon: guild.icon, ownerId: guild.ownerId }).catch((error) =>
    logger.warn({ err: error, guildId: guild.id }, "could not refresh the server's row"),
  );
};
let instanceLock: InstanceLock | null = null;
startHealthServer(env.healthPort, () => ({
  ready: client.isReady(),
  wsPing: client.ws.ping,
  voice:
    [...client.guilds.cache.values()]
      .map((guild) => guild.members.me?.voice.channelId)
      .find(Boolean) ?? null,
  voicePing: client.music?.voicePing() ?? null,
}), env.healthHost);
startKeepAlive();
client.rest.on("rateLimited", (info) => {
  logger.warn(info, "discord rate limited");
});
let restartForGateway: ((why: string) => void) | null = null;
const gatewayWatch = createGatewayWatch();
client.on(Events.Debug, (message) => {
  const shardId = Number(/Shard (\d+)/.exec(message)?.[1] ?? 0);
  if (message.includes("Heartbeat acknowledged")) {
    gatewayWatch.onAck(Date.now());
    const latency = Number(/latency of (\d+)ms/.exec(message)?.[1]);
    // a probe answer is timed from the library heartbeat, so the reported ping can look huge
    if (latency > 5_000) {
      const shard = client.ws.shards.get(shardId);
      const keep = shard?.ping;
      queueMicrotask(() => {
        if (shard && shard.ping > 5_000 && typeof keep === "number" && keep >= 0 && keep <= 5_000) shard.ping = keep;
      });
    }
  }
  if (/Zombie connection/i.test(message)) {
    const action = gatewayWatch.onZombie(Date.now());
    if (action === "unstick") {
      const cut = cutGatewaySocket(client, shardId);
      dropGatewaySession(client, shardId);
      logger.fatal({ shardId, cut }, "zombie gateway; identifying in this process");
    }
  }
  if (/Heartbeat|heartbeatLatency|Provided token|\[VOICE\]/i.test(message)) return;
  logger.info({ message }, "discord debug");
});
client.on(Events.Error, (error) => {
  logger.warn({ err: error }, "discord client error");
});
client.on(Events.ShardDisconnect, (event, shardId) => {
  logger.warn({ shardId, code: event.code, reason: event.reason }, "shard disconnect");
});
client.on(Events.ShardResume, (shardId) => {
  logger.info({ shardId }, "shard resume");
});
const migrated = migrateAtStart(() => applyMigrations(env.DATABASE_URL));
try {
  await Promise.race([
    migrated,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error("migrate timeout")), 8_000);
    }),
  ]);
  logger.info("database migrations applied");
} catch (error) {
  logger.error({ err: error }, "database migrate failed");
}
const { db, pool } = createDb(env.DATABASE_URL);
client.db = db;
client.pool = pool;
client.guildConfig = new GuildConfigCache(db);

// ZARU's AI starts beside the bot and never holds it up: it waits for the migration itself, however long that takes,
// and until it is ready (or when it can't start) every entry point answers as it did before the AI. With AI_AGENT=off
// nothing of it is loaded.
const aiReady: Promise<boolean> =
  agentEnabledFor("answer") || agentEnabledFor("agent")
    ? migrated
        // a failed migration is logged above; the tables may still be there from an earlier start
        .catch(() => undefined)
        .then(() => import("./lib/agent/init.js"))
        .then(({ initAgentRuntime }) => initAgentRuntime(client))
        .catch((error) => {
          logger.error({ err: error }, "ZARU's AI could not be loaded");
          return false;
        })
    : Promise.resolve(false);

/** the parts that plug into the AI, once they are loaded; null with AI_AGENT=off */
let areas: typeof import("./lib/agent/areas/index.js") | null = null;

// ---------------------------------------------------------------- process safety
// Ctrl-C, a supervisor's stop, or a crash: leave voice and Discord cleanly, close the database, then exit.
// An uncaught error exits non-zero so the launcher restarts a fresh process instead of limping on.
let stopping = false;
async function shutdown(code: number, why: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ code, why }, "shutting down");
  const hardStop = setTimeout(() => process.exit(code), 8_000);
  hardStop.unref();
  await areas?.stopAreas().catch((error) => logger.warn({ err: error }, "the parts of ZARU's AI could not be told to stop"));
  // answers still being written get a last line while Discord and the database are there to take it
  await stopRunningTurns().catch((error) => logger.warn({ err: error }, "running AI turns could not be stopped"));
  // another copy may work with the database once the lock is free, so whatever is only in memory is written before that
  await areas?.flushAreas().catch((error) => logger.warn({ err: error }, "the parts of ZARU's AI could not write what they had in memory"));
  try {
    await client.destroy();
  } catch (error) {
    logger.warn({ err: error }, "discord destroy failed");
  }
  try {
    await instanceLock?.release().catch(() => undefined);
    await (pool as unknown as { end?: (o?: { timeout?: number }) => Promise<void> }).end?.({ timeout: 5 });
  } catch (error) {
    logger.warn({ err: error }, "database close failed");
  }
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(0, "SIGINT"));
process.on("SIGTERM", () => void shutdown(0, "SIGTERM"));
// closing the console window (SIGHUP on Windows) or Ctrl+Break: shut down cleanly too, so open games settle
process.on("SIGHUP", () => void shutdown(0, "SIGHUP"));
process.on("SIGBREAK", () => void shutdown(0, "SIGBREAK"));
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "unhandled rejection");
});
process.on("uncaughtException", (error) => {
  logger.fatal({ err: error }, "uncaught exception");
  void shutdown(1, "uncaughtException");
});

// Where the AI may read and work is asked for on its own and counts as unknown from here on, before the login: so it
// also stands when the rest of the AI doesn't start. The bot waits for the file, not for the rules.
if (agentFlag() !== "off") {
  try {
    areas = await import("./lib/agent/areas/index.js");
    void areas.startReach(client);
  } catch (error) {
    logger.error({ err: error }, "the parts of ZARU's AI could not be loaded: it reads nothing and answers nobody");
    await import("./lib/agent/reach.js").then(({ setReach }) => setReach(null)).catch(() => undefined);
  }
}

// A quiet socket is cut here and Discord is logged in again without leaving the process.
// The process exits only when that new login never finishes, or the socket keeps dying.
let gatewayWasReady = false;
let gatewayDownSince = 0;
restartForGateway = (why: string) => {
  if (!gatewayWasReady) return;
  logger.fatal({ why }, "discord gateway lost; restarting");
  void shutdown(1, why);
};
setInterval(() => {
  if (!gatewayWasReady || stopping) return;
  if (client.isReady()) {
    gatewayDownSince = 0;
    return;
  }
  if (!gatewayDownSince) gatewayDownSince = Date.now();
  if (Date.now() - gatewayDownSince > 20_000) restartForGateway?.("gateway stayed down");
}, 5_000).unref();
setInterval(() => {
  if (!gatewayWasReady || stopping) return;
  const shard = client.ws.shards.get(0);
  if (!shard) return;
  const action = gatewayWatch.tick(Date.now(), shard.status === 0);
  if (action === "probe") {
    const sequence = (shard as unknown as { sessionInfo?: { sequence?: number } | null }).sessionInfo?.sequence ?? null;
    try {
      shard.send({ op: 1, d: sequence });
    } catch (error) {
      logger.warn({ err: error }, "gateway probe failed");
    }
    return;
  }
  if (action === "replace") {
    logger.fatal("heartbeat ack missing; replacing gateway socket");
    void replaceGatewayShard(client, shard.id, "heartbeat ack timeout").catch((error) => {
      logger.warn({ err: error }, "gateway replace failed");
    });
    return;
  }
  if (action === "restart") restartForGateway?.("gateway replace failed");
}, 1_000).unref();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modulesDir = path.join(__dirname, "modules");

logger.info({ modulesDir }, "loading modules");
const modules = await loadModules(modulesDir);
logger.info({ count: modules.length }, "modules loaded");
for (const mod of modules) {
  client.modules.set(mod.id, mod);
  for (const command of mod.commands) {
    client.commands.set(command.data.name, command);
  }
  for (const event of mod.events ?? []) {
    const run = (...args: unknown[]) => event.execute(...args);
    // the core module's message handler is the prefix router: "zaru lock this channel, …" is a sentence for the AI,
    // not /lock with a reason
    const runner = mod.id === "core" && event.name === Events.MessageCreate ? (...args: unknown[]) => routeZaruSentence(args[0] as Message, client, () => run(...args)) : run;
    // discord.js event unions are too wide for dynamic module binding
    const emitter = client as unknown as {
      on: (event: string, listener: (...args: unknown[]) => void) => void;
      once: (event: string, listener: (...args: unknown[]) => void) => void;
    };
    if (event.once) emitter.once(event.name, runner);
    else emitter.on(event.name, runner);
  }
  if (mod.onLoad) {
    try {
      await mod.onLoad(client);
    } catch (error) {
      logger.error({ err: error, module: mod.id }, "module onLoad failed");
    }
  }
}

registerInteractionRouter(client);
// every message the gateway delivers is a live handler's; the catch-up after a reconnect replays only the ones it missed
client.on(Events.MessageCreate, (message) => noteLiveMessage(message.id));
// cooldowns and other per-member maps drop entries nothing reads any more (a slow leak over weeks otherwise)
setInterval(() => client.sweepStale(), 10 * 60_000).unref();

client.once(Events.ClientReady, async (readyClient) => {
  // whatever the AI left "running" before this moment was cut off by the restart
  const startedAt = new Date();
  void aiReady.then(async (ready) => {
    if (!ready) return;
    const { recoverAgent } = await import("./lib/agent/init.js");
    await recoverAgent(client, startedAt);
  }).catch((error) => {
    logger.error({ err: error }, "AI steps a restart cut off could not be closed");
  });
  gatewayWasReady = true;
  logger.info({ user: readyClient.user.tag }, `${readyClient.user.username} online`);
  readyClient.user.setPresence({
    activities: [{ name: "/help · /setup start", type: ActivityType.Listening }],
    status: "online",
  });
  // the app profile, avatar, username and nicknames are PATCHed only when asked (ZARU_SYNC_PROFILE=1 after a
  // branding change), not on every boot: each is a rate-limited write Discord remembers
  if (process.env.ZARU_SYNC_PROFILE === "1") {
    await publishApplicationProfile(client.rest);
    await applyBotDisplayName(readyClient);
  }
  // slash commands are re-registered only when their definitions changed since the last boot
  const commandJson = [...client.commands.values()].map((c) => c.data.toJSON());
  const commandHash = createHash("sha256").update(JSON.stringify(commandJson)).digest("hex");
  const hashFile = path.join(__dirname, "..", ".commands-hash");
  const lastHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, "utf8").trim() : "";
  if (lastHash === commandHash) {
    logger.info({ count: client.commands.size }, "slash commands unchanged, not re-registered");
  } else {
    try {
      await readyClient.application.commands.set(commandJson);
      fs.writeFileSync(hashFile, commandHash);
      logger.info({ count: client.commands.size }, "slash commands synced");
    } catch (error) {
      logger.warn({ err: error }, "slash command sync failed");
    }
  }
  // the dashboard tells the bot about setting changes over LISTEN; a slow first connection must not mean giving up
  void (async () => {
    for (let attempt = 1; attempt <= 20; attempt++) {
      try {
        await Promise.race([
          startGuildConfigListener(pool, client.guildConfig),
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error("guild config listener timeout")), 15_000);
          }),
        ]);
        logger.info({ attempt }, "guild config listener ready");
        return;
      } catch (error) {
        logger.warn({ err: error, attempt }, "guild config listener not up yet, retrying in 30 s");
        await new Promise((resolve) => setTimeout(resolve, 30_000));
      }
    }
    logger.error("guild config listener gave up: dashboard changes reach the bot only after a restart");
  })();
  startJobs(client);
  try {
    await attachPlayer(client);
  } catch (error) {
    logger.error({ err: error }, "music player failed to start");
  }
  // a server that removed ZARU while it wasn't running sent no GuildDelete. READY names every server it is still in,
  // one in an outage included
  const here = [...readyClient.guilds.cache.keys()];
  if (here.length) {
    await client.db
      .update(guilds)
      .set({ ownerId: "unknown" })
      .where(notInArray(guilds.id, here))
      .catch((error) => logger.warn({ err: error }, "could not mark the servers ZARU has left"));
  }
  for (const guild of readyClient.guilds.cache.values()) await refreshGuild(guild);
  void catchUpRecentPrefix(client);
});

client.on(Events.ShardReady, () => {
  client.user?.setPresence({
    activities: [{ name: "/help · /setup start", type: ActivityType.Listening }],
    status: "online",
  });
  gatewayWatch.onShardReady(Date.now());
  if (!client.music) return;
  logger.info("gateway ready again, checking recent commands");
  void client.music.rejoinAfterGateway();
  void catchUpRecentPrefix(client);
});

trackMembersSince(client);

// a server that was in an outage when ZARU started
client.on(Events.GuildAvailable, (guild) => {
  if (client.isReady()) void refreshGuild(guild);
});

client.on(Events.GuildCreate, async (guild) => {
  await refreshGuild(guild);
  logger.info({ guildId: guild.id, name: guild.name }, "joined guild");
});

// left (kicked or the server was deleted): the dashboard counts a server as "bot present" only while its owner id
// is known, so mark it unknown. An outage (guild.available false) is not a leave.
client.on(Events.GuildDelete, (guild) => {
  if (guild.available === false) return;
  void client.db
    .update(guilds)
    .set({ ownerId: "unknown" })
    .where(eq(guilds.id, guild.id))
    .catch((err) => logger.warn({ err, guildId: guild.id }, "could not mark the server as left"));
  logger.info({ guildId: guild.id }, "left guild");
});

// login with backoff: a rate limit or a network blip waits and retries instead of crash-looping; a bad token stops
// the music stack (voice, opus, ffmpeg, yt-dlp) loads before logging in: on this PC the antivirus can hold that first
// load for minutes, and such a stall must not happen while a gateway session is waiting for heartbeats
const { attachPlayer } = await import("./lib/player.js");
const { warmUpVoice } = await import("./lib/music-session.js");
warmUpVoice();

// a copy started without an AI key is a misconfigured duplicate (wrong/partial env): it would answer every
// "ZARU, ..." with "I can't understand without an AI key" and spam the server. Refuse to run unless the operator
// explicitly wants a no-AI instance. The real deployment always has a key, so this only stops rogue copies.
{
  const { aiProvider } = await import("./lib/ai-moderation.js");
  if (!aiProvider() && process.env.KNOX_ALLOW_NO_AI !== "1") {
    logger.fatal("no AI key (GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY) found — refusing to start so a misconfigured copy can't spam the server. Set KNOX_ALLOW_NO_AI=1 to run without AI.");
    await shutdown(1, "no AI key");
  }
}

// one ZARU at a time: a second copy with this token waits here instead of answering everything twice
instanceLock = await acquireInstanceLock(pool);
logger.info("discord login starting");
for (let attempt = 1; ; attempt++) {
  try {
    await client.login(env.DISCORD_TOKEN.trim());
    break;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "TokenInvalid" || code === "DisallowedIntents") {
      logger.fatal({ err: error }, "discord login refused; fix the token or intents");
      await shutdown(1, code);
    }
    const waitMs = Math.min(10 * 60_000, 15_000 * 2 ** (attempt - 1));
    logger.error({ err: error, attempt, waitMs }, "discord login failed, retrying");
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}
logger.info("discord login returned");
