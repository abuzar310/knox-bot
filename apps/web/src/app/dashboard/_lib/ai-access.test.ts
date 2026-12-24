import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { LookAnswer } from "@knox/config";
import { aiAccess, commandDenied, type AccessLookups, type CommandRule } from "./ai-access.ts";
import { timelineFor, type BotAnswer, type Readers } from "./ai-view.ts";
import { saveAccess } from "./rules.ts";

const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const ME = "200000000000000001";
const [ADMIN_ROLE, MOD_ROLE, PLAIN_ROLE] = ["300000000000000001", "300000000000000002", "300000000000000003"];
const MANAGE_GUILD = String(0x20);
const ADMINISTRATOR = String(0x8 | 0x20);
const RANKS = [
  { rank: "admin", roleId: ADMIN_ROLE },
  { rank: "mod", roleId: MOD_ROLE },
];

type Person = { owner?: boolean; permissions?: string; roles?: string[] | null; rules?: CommandRule[]; ranks?: typeof RANKS | null; session?: Awaited<ReturnType<AccessLookups["session"]>>; inGuild?: boolean };

const lookups = (person: Person): AccessLookups => ({
  session: async () => (person.session === undefined ? { accessToken: "token", discordId: ME } : person.session),
  guilds: async () => (person.inGuild === false ? [] : [{ id: GUILD, name: "Home", icon: null, owner: person.owner ?? false, permissions: person.permissions ?? "0" }]),
  canManage: (guild) => guild.owner || (BigInt(guild.permissions) & 0x20n) !== 0n,
  adminAccess: (guild) => saveAccess(guild, { rankRoles: async () => (person.ranks === undefined ? RANKS : person.ranks), memberRoleIds: async () => person.roles ?? null }),
  rules: async () => person.rules ?? [],
  memberRoleIds: async () => person.roles ?? null,
});
const deny = (allowType: string, allowId: string, commandName = "zaru"): CommandRule => ({ commandName, allowType, allowId, effect: "deny" });
const allow = (allowType: string, allowId: string): CommandRule => ({ ...deny(allowType, allowId), effect: "allow" });

/** a database and a bot that count who comes to them */
function counted(bot: BotAnswer) {
  const calls: string[] = [];
  const note = <T,>(what: string, value: T) => async () => (calls.push(what), value);
  const readers: Readers = {
    page: note("page", { rows: [], older: null }),
    cards: note("cards", []),
    turns: note("turns", []),
    words: note("words", new Map()),
    holds: note("holds", []),
    ask: note("ask", bot),
  };
  return { calls, readers };
}
const LOOK: LookAnswer = { rank: "owner", serverOwner: true, ai: { mode: "on", actions: true }, rows: {}, words: [], cards: {}, holds: [], names: {} };

describe("who gets to the AI page", () => {
  const refused: Array<[string, Person, string?]> = [
    ["somebody who isn't signed in", { session: null }],
    ["a login from before the Discord id was kept", { owner: true, session: { accessToken: "token" } }],
    ["a login with something else for an id", { owner: true, session: { accessToken: "token", discordId: "me" } }],
    ["a signed-in stranger", { inGuild: false }],
    ["a member", { roles: [PLAIN_ROLE] }],
    ["a mod with Manage Server", { permissions: MANAGE_GUILD, roles: [MOD_ROLE] }],
    ["an admin without Manage Server", { roles: [ADMIN_ROLE] }],
    ["a former admin", { permissions: MANAGE_GUILD, roles: [] }],
    ["an admin denied by name", { permissions: MANAGE_GUILD, roles: [ADMIN_ROLE], rules: [deny("user", ME)] }],
    ["an admin denied by role", { permissions: MANAGE_GUILD, roles: [ADMIN_ROLE], rules: [deny("role", ADMIN_ROLE)] }],
    ["an Administrator with a denied role", { permissions: ADMINISTRATOR, roles: [PLAIN_ROLE], rules: [deny("role", PLAIN_ROLE)] }],
    ["an Administrator whose roles nobody can read", { permissions: ADMINISTRATOR, roles: null, rules: [deny("role", PLAIN_ROLE)] }],
    ["an admin while the ranks can't be read", { permissions: MANAGE_GUILD, ranks: null }],
    ["the owner of one server with another server's id in the address", { owner: true }, OTHER_GUILD],
    ["the owner with something else in the address", { owner: true }, "../../100000000000000001"],
  ];
  for (const [who, person, guildId = GUILD] of refused) {
    for (const [state, bot] of [["on", { kind: "answer", look: LOOK }], ["off", { kind: "none", why: "offline" }]] as Array<[string, BotAnswer]>) {
      it(`${who}, with the bot ${state}: no row is read and no request is written`, async () => {
        const access = await aiAccess(guildId, lookups(person));
        assert.equal(access.ok, false);
        const { calls, readers } = counted(bot);
        assert.equal((await timelineFor(access, {}, readers)).kind, "closed");
        assert.deepEqual(calls, []);
      });
    }
  }

  it("lets in the server owner and admins, with the id from the login", async () => {
    assert.deepEqual(await aiAccess(GUILD, lookups({ owner: true, rules: [deny("user", ME), deny("role", GUILD)] })), { ok: true, guildId: GUILD, userId: ME, serverOwner: true });
    for (const person of [{ permissions: MANAGE_GUILD, roles: [ADMIN_ROLE] }, { permissions: ADMINISTRATOR, roles: [] }]) {
      assert.deepEqual(await aiAccess(GUILD, lookups(person)), { ok: true, guildId: GUILD, userId: ME, serverOwner: false });
    }
  });

  it("sends an old login to sign in again, and a stranger back to their servers", async () => {
    assert.deepEqual(await aiAccess(GUILD, lookups({ owner: true, session: { accessToken: "token" } })), { ok: false, to: "/login?error=expired" });
    assert.deepEqual(await aiAccess(GUILD, lookups({ session: null })), { ok: false, to: "/login" });
    assert.deepEqual(await aiAccess(GUILD, lookups({ inGuild: false })), { ok: false, to: "/dashboard" });
  });

  it("shows nothing when the bot refuses somebody the website let in", async () => {
    const access = await aiAccess(GUILD, lookups({ permissions: MANAGE_GUILD, roles: [ADMIN_ROLE] }));
    const { readers } = counted({ kind: "refused", line: "This page is for the server owner and ZARU admins." });
    assert.deepEqual(await timelineFor(access, {}, readers), { kind: "closed", line: "This page is for the server owner and ZARU admins." });
  });
});

describe("commandDenied", () => {
  const who = { guildId: GUILD, userId: ME, serverOwner: false, roleIds: [ADMIN_ROLE] as string[] | null };
  const cases: Array<[string, CommandRule[], Partial<typeof who>, ReturnType<typeof commandDenied>]> = [
    ["no rule", [], {}, "no"],
    ["a rule for another command", [deny("user", ME, "ask")], {}, "no"],
    ["a rule for somebody else", [deny("user", OTHER_GUILD)], {}, "no"],
    ["an allow for the person over a deny for the role", [allow("user", ME), deny("role", ADMIN_ROLE)], {}, "no"],
    ["a deny for the person over an allow for the role", [allow("role", ADMIN_ROLE), deny("user", ME)], {}, "denied"],
    ["deny over allow for the person", [allow("user", ME), deny("user", ME)], {}, "denied"],
    ["deny over allow for roles", [allow("role", ADMIN_ROLE), deny("role", ADMIN_ROLE)], {}, "denied"],
    ["@everyone, although the list leaves it out", [deny("role", GUILD)], { roleIds: [] }, "denied"],
    ["@everyone with unreadable roles", [deny("role", GUILD)], { roleIds: null }, "denied"],
    ["unreadable roles", [deny("role", MOD_ROLE)], { roleIds: null }, "need-roles"],
    ["unreadable roles and only an allow", [allow("role", MOD_ROLE)], { roleIds: null }, "no"],
    ["the server owner", [deny("user", ME), deny("role", GUILD)], { serverOwner: true }, "no"],
  ];
  for (const [what, rules, over, answer] of cases) it(`${what}: ${answer}`, () => assert.equal(commandDenied(rules, { ...who, ...over }, "zaru"), answer));
});

describe("the website's files", () => {
  const src = path.resolve(import.meta.dirname, "../../..");
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((file) => /\.tsx?$/.test(file) && !/\.test\.ts$/.test(file)).map((file) => ({ file: file.replaceAll("\\", "/"), code: readFileSync(path.join(src, file), "utf8") }));
  const aiFiles = files.filter(({ file }) => /\/ai\/|\/(?:ai-|ask-zaru)|discord-text|local-time/.test(file));

  it("only ask-zaru.ts reads or writes what the AI stored", () => {
    const tables = /\b(?:ai(?:Actions|Turns|TurnMessages|Plans|Holds|Memories|Velocity|WebRequests|Policies|Usage|Blobs|Backups|Forwards|MemberPrefs)|kb(?:Entries|Questions|Settings)|addWebRequest|ledgerPage|ledgerRows|turnWords|waitingCards|plansOf)\b/;
    assert.deepEqual(files.filter(({ code }) => tables.test(code)).map(({ file }) => file), ["app/dashboard/_lib/ask-zaru.ts"]);
  });

  it("everything that asks the bot or reads a row begins with the door, and so does the page", () => {
    const { code } = files.find(({ file }) => file.endsWith("_lib/ask-zaru.ts"))!;
    const exported = [...code.matchAll(/^export (?:async )?(?:function|const) .*\n(.*)$/gm)];
    assert.ok(exported.length > 0);
    for (const [, line] of exported) assert.match(line!, /const viewer = await requireAiViewer\(guildId\);/);
    const page = files.find(({ file }) => file.endsWith("[guildId]/ai/page.tsx"))!.code;
    assert.match(page, /const \{ guildId \} = await params;\n {2}const viewer = await requireAiViewer\(guildId\);/);
  });

  it("the AI pages write no HTML, send no form anywhere and never use the login's other id", () => {
    assert.ok(aiFiles.length >= 6);
    for (const { file, code } of aiFiles) assert.doesNotMatch(code, /dangerouslySetInnerHTML|innerHTML|"use server"|method="post"|user\.id\b/i, file);
  });

  it("knows no bot token", () => {
    for (const { file, code } of files) assert.doesNotMatch(code, /process\.env\.(?:DISCORD_|BOT_)?TOKEN\b|process\.env\.\w*BOT_TOKEN\b|`Bot \$\{/, file);
  });
});
