// The whole bot as a process of its own (index.ts), between a small Discord, a small Claude and a database line that can
// go silent. By hand, from apps/bot: TEST_DATABASE_URL=… npx tsx src/lib/agent/stress/whole/rig.ts <run>
import { spawn } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyMigrations, createDb } from "@knox/db";

// ws comes with discord.js
const { WebSocketServer } = createRequire(createRequire(import.meta.url).resolve("discord.js"))("ws") as { WebSocketServer: any };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOT = path.resolve(HERE, "../../../../..");
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let n = 1;
export const id = (at = Date.now()) => `${(BigInt(at) - 1_420_070_400_000n) * 4_194_304n + BigInt(n++ % 4_000_000)}`;
const OLD = Date.UTC(2021, 0, 1);
const BOT_ID = id(OLD), GUILD = id(OLD), OWNER = id(OLD), MOD_ROLE = id(OLD), ZARU_ROLE = id(OLD), NEWBIE = id(OLD);
export const ROOMS = Array.from({ length: 10 }, () => id(OLD));
export const PEOPLE = Array.from({ length: 60 }, () => id(OLD));
const user = (uid: string, bot = false) => ({ id: uid, username: bot ? "ZARU" : `p${uid.slice(-4)}`, discriminator: "0", global_name: null, avatar: null, bot });
const memberOf = (uid: string) => ({ user: user(uid, uid === BOT_ID), nick: null, roles: uid === BOT_ID ? [ZARU_ROLE] : uid === PEOPLE[0] ? [MOD_ROLE] : [], joined_at: "2022-01-01T00:00:00Z", deaf: false, mute: false, flags: 0, pending: false });
const role = (rid: string, name: string, permissions: string, position: number) => ({ id: rid, name, permissions, position, color: 0, colors: { primary_color: 0 }, hoist: false, managed: false, mentionable: false, flags: 0 });

export type Seen = { at: number; method: string; route: string; body: any };
export async function rig(claudeMs = 6_000) {
  const seen: Seen[] = [];
  const messages = new Map<string, any>();
  const sockets = new Set<any>();
  /** what each request to Claude was: with ZARU's tools it is the AI brain's */
  const asked: Array<{ tools: number; stream: boolean }> = [];
  /** Discord's answer to the next requests instead of its own: how many of them, and which */
  const trouble = { left: 0, status: 503 };
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const route = req.url!.replace(/^\/api\/v10/, "").split("?")[0]!;
    const send = (status: number, body?: unknown) => (res.writeHead(status, status === 204 ? {} : { "content-type": "application/json" }), res.end(body === undefined ? undefined : JSON.stringify(body)));
    if (route.startsWith("/v1/messages")) {
      const { tools = [], stream = false, messages: said = [] } = JSON.parse(raw || "{}") as { tools?: Array<{ name?: string }>; stream?: boolean; messages?: Array<{ content: unknown }> };
      asked.push({ tools: tools.length, stream });
      if (!stream) return send(200, { id: `msg_${n++}`, type: "message", role: "assistant", model: "rig", content: [{ type: "text", text: "from the chat before" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 100, output_tokens: 10 } });
      const words = JSON.stringify(said.at(-1)?.content ?? "");
      const order = tools.some((t) => t.name === "mass_role") && /newbie role/.test(words) && !words.includes("tool_result");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event("message_start", { message: { id: `msg_${n++}`, type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } });
      if (order) {
        const input = { role: "Newbie", action: "add", joined_within_hours: 0, account_younger_than_days: 0, has_role: "", lacks_role: "", no_roles: false, no_avatar: false, include_bots: false, members: [], limit: 500 };
        event("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${n++}`, name: "mass_role", input: {} } });
        event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
        event("content_block_stop", { index: 0 });
        event("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 50 } });
        event("message_stop", {});
        return void res.end();
      }
      event("content_block_start", { index: 0, content_block: { type: "text", text: "", citations: null } });
      for (let i = 0; i < 10 && !res.destroyed; i++) {
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: `part ${i} of the answer. ` } });
        await sleep(claudeMs / 10);
      }
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } });
      event("message_stop", {});
      return void res.end();
    }
    const body = raw && req.headers["content-type"]?.includes("json") ? JSON.parse(raw) : raw || null;
    seen.push({ at: Date.now(), method: req.method!, route, body });
    if (route === "/gateway/bot") return send(200, { url: `ws://127.0.0.1:${port}`, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 1, max_concurrency: 1 } });
    if (trouble.left > 0) {
      trouble.left--;
      if (trouble.status === 429) return void res.writeHead(429, { "content-type": "application/json", "retry-after": "0.001", "x-ratelimit-scope": "user" }).end(JSON.stringify({ message: "slow down", retry_after: 0.001, global: false }));
      return send(trouble.status, { message: "not now" });
    }
    if (route.endsWith("/typing") || route.endsWith("/callback") || /^\/guilds\/\d+\/members\/\d+\/roles\/\d+$/.test(route)) return send(204);
    if (route.startsWith("/webhooks/")) return send(200, { id: id(), channel_id: ROOMS[0], author: user(BOT_ID, true), content: "", timestamp: new Date().toISOString(), attachments: [], embeds: [], components: [], mentions: [], mention_roles: [], type: 0, ...body });
    const post = /^\/channels\/(\d+)\/messages$/.exec(route);
    if (post && req.method === "POST") {
      const made = { id: id(), channel_id: post[1], guild_id: GUILD, author: user(BOT_ID, true), content: "", timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 0, ...body };
      messages.set(made.id, made);
      return send(200, made);
    }
    if (post) return send(200, [...messages.values()].filter((m) => m.channel_id === post[1]).slice(-50).reverse());
    const one = /^\/channels\/\d+\/messages\/(\d+)$/.exec(route);
    if (one) {
      const found = messages.get(one[1]!);
      if (!found) return send(404, { code: 10008, message: "Unknown Message" });
      if (req.method === "PATCH") Object.assign(found, body);
      return send(200, found);
    }
    const member = /^\/guilds\/\d+\/members\/(\d+|@me)$/.exec(route);
    if (member) return send(200, memberOf(member[1] === "@me" ? BOT_ID : member[1]!));
    if (req.method === "PUT" && route.endsWith("/commands")) return send(200, []);
    return send(404, { code: 0, message: "not in the rig" });
  });
  const gateway = new WebSocketServer({ server });
  let seq = 0;
  const dispatch = (socket: any, t: string, d: unknown) => socket.send(JSON.stringify({ op: 0, s: ++seq, t, d }));
  gateway.on("connection", (socket: any) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 41_250 } }));
    socket.on("message", (data: Buffer) => {
      const { op, d } = JSON.parse(String(data));
      if (op === 1) socket.send(JSON.stringify({ op: 11 }));
      if (op === 8) dispatch(socket, "GUILD_MEMBERS_CHUNK", { guild_id: GUILD, members: [BOT_ID, OWNER, ...PEOPLE].map(memberOf), chunk_index: 0, chunk_count: 1, nonce: d.nonce });
      if (op !== 2) return;
      dispatch(socket, "READY", { v: 10, user: user(BOT_ID, true), guilds: [{ id: GUILD, unavailable: true }], session_id: "s", resume_gateway_url: `ws://127.0.0.1:${port}`, application: { id: BOT_ID, flags: 0 } });
      dispatch(socket, "GUILD_CREATE", {
        id: GUILD, unavailable: false, name: "Rig", owner_id: OWNER, icon: null, features: [], mfa_level: 0, verification_level: 1, explicit_content_filter: 0, default_message_notifications: 0, premium_tier: 0, premium_subscription_count: 0, preferred_locale: "en-US", member_count: PEOPLE.length + 2, afk_timeout: 300, nsfw_level: 0, system_channel_flags: 0, emojis: [], stickers: [], threads: [], presences: [], voice_states: [], stage_instances: [], guild_scheduled_events: [], large: false, joined_at: "2022-01-01T00:00:00Z",
        roles: [role(GUILD, "@everyone", "3263552", 0), role(MOD_ROLE, "Mod", "8", 5), role(ZARU_ROLE, "ZARU", "8", 10), role(NEWBIE, "Newbie", "0", 1)],
        channels: ROOMS.map((cid, i) => ({ id: cid, guild_id: GUILD, name: `room-${i}`, type: 0, position: i, parent_id: null, permission_overwrites: [], topic: null, nsfw: false, rate_limit_per_user: 0 })),
        members: [BOT_ID, OWNER, ...PEOPLE].map(memberOf),
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;

  // the database: one of its own, behind a line that can go silent
  const base = new URL(process.env.TEST_DATABASE_URL!);
  const name = `zaru_rig_${process.pid}`;
  const admin = createDb(base.href);
  await admin.pool.unsafe(`create database ${name}`);
  const real = new URL(base.href);
  real.pathname = `/${name}`;
  await applyMigrations(real.href);
  const own = createDb(real.href);
  await own.pool`insert into guilds (id, name, owner_id) values (${GUILD}, 'Rig', ${OWNER})`;
  const state = { silent: false };
  const line = net.createServer((near) => {
    const far = net.connect(Number(base.port || 5432), base.hostname);
    let dead = false;
    const pass = (to: net.Socket) => (data: Buffer) => {
      dead ||= state.silent;
      if (!dead) to.write(data);
    };
    near.on("data", pass(far)).on("close", () => far.destroy()).on("error", () => undefined);
    far.on("data", pass(near)).on("close", () => near.destroy()).on("error", () => undefined);
  });
  await new Promise<void>((resolve) => line.listen(0, "127.0.0.1", resolve));
  const through = new URL(real.href);
  through.hostname = "127.0.0.1";
  through.port = String((line.address() as net.AddressInfo).port);

  const start = (env: Record<string, string> = {}) => {
    const log: Array<{ at: number; msg: string; level: number; err?: { message?: string; stack?: string } }> = [];
    const began = Date.now();
    const child = spawn(process.execPath, ["--import", "tsx", "--import", path.join(HERE, "preload.mjs"), path.join(BOT, "src/index.ts")], {
      cwd: BOT,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "development", RIG_PORT: String(port), DISCORD_TOKEN: "rig.rig.rig", DISCORD_CLIENT_ID: BOT_ID, DATABASE_URL: through.href, ANTHROPIC_API_KEY: "rig", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, AI_SPEND_FILE: `/tmp/${name}.json`, BOT_HEALTH_PORT: String(20_000 + (process.pid % 20_000)), AI_ANSWERS_PER_GUILD: "50", AI_ANSWERS_PER_HOST: "50", AI_CHANNEL_ANSWERS_PER_MIN: "100", AI_DAILY_BUDGET_USD: "500", ...env },
    });
    let rest = "";
    const read = (data: Buffer) => {
      const lines = (rest + String(data)).split("\n");
      rest = lines.pop()!;
      for (const text of lines) {
        try {
          log.push({ at: Date.now() - began, ...JSON.parse(text) });
        } catch {
          log.push({ at: Date.now() - began, msg: text, level: 0 });
        }
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    const exit = new Promise<{ code: number | null; signal: string | null; at: number }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal, at: Date.now() })));
    const until = async (words: RegExp, ms = 60_000) => {
      for (const from = Date.now(); Date.now() - from < ms; await sleep(50)) {
        const hit = log.find((l) => words.test(l.msg));
        if (hit) return hit;
      }
      throw new Error(`the bot never said ${words}: ${log.slice(-8).map((l) => `${l.at} ${l.msg} ${l.err?.message ?? ""}`).join(" | ")}`);
    };
    return { child, log, exit, until };
  };
  const tell = (uid: string, room: string, content: string) => {
    const message = { id: id(), channel_id: room, guild_id: GUILD, author: user(uid), member: { ...memberOf(uid), user: undefined }, content, timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 0 };
    messages.set(message.id, message);
    for (const socket of sockets) dispatch(socket, "MESSAGE_CREATE", message);
    return message;
  };
  /** a press on the button of this message whose id begins like this */
  const push = (uid: string, message: any, button: string) => {
    const custom_id = message.components.flatMap((row: any) => row.components).find((c: any) => c.custom_id?.startsWith(button))?.custom_id;
    if (!custom_id) throw new Error(`no ${button} on ${JSON.stringify(message.components)}`);
    for (const socket of sockets) dispatch(socket, "INTERACTION_CREATE", { id: id(), application_id: BOT_ID, type: 3, token: `t${n++}`, version: 1, guild_id: GUILD, channel_id: message.channel_id, channel: { id: message.channel_id, type: 0 }, member: { ...memberOf(uid), permissions: "8" }, message, data: { custom_id, component_type: 2 }, locale: "en-US", guild_locale: "en-US", entitlements: [], attachment_size_limit: 1e7, authorizing_integration_owners: {}, context: 0 });
  };
  const close = async () => {
    for (const socket of sockets) socket.terminate();
    gateway.close();
    server.closeAllConnections();
    server.close();
    line.close();
    await own.pool.end({ timeout: 1 });
    await admin.pool.unsafe(`drop database ${name} with (force)`);
    await admin.pool.end({ timeout: 1 });
  };
  return { seen, messages, start, tell, close, state, trouble, push, db: own.pool, asked, botId: BOT_ID, guild: GUILD, user };
}
